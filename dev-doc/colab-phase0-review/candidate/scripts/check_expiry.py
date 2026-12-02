"""Read-only Phase 0 Google OAuth refresh and access-token expiry checks."""

import argparse
from dataclasses import dataclass, field
import json
import sys
import time
from types import SimpleNamespace
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import run_live


@dataclass
class Access:
    client_id: str = field(repr=False)
    client_secret: str = field(repr=False)
    refresh_token: str = field(repr=False)
    token: str = field(repr=False)
    deadline: float
    refresh_blocked: bool = field(default=False, init=False, repr=False)

    def refresh(self, probe, http, deadline=None, *, stage="oauth_refresh"):
        if not self.refresh_token:
            raise probe.ProbeError(stage, "REFRESH_TOKEN_MISSING")
        if self.refresh_blocked:
            raise probe.ProbeError(stage, "OAUTH_REFRESH_NOT_SAFE_TO_REPEAT")
        http.close()
        try:
            response = probe.request(
                http, stage, "POST", probe.TOKEN, deadline=deadline, retry_transport=True,
                data={"client_id": self.client_id, "client_secret": self.client_secret,
                      "refresh_token": self.refresh_token, "grant_type": "refresh_token"},
            )
            payload = probe.json_object(response, stage)
            renewed = token_field(probe, payload, "access_token", stage)
            next_deadline = deadline_field(probe, payload, stage)
            replacement = payload.get("refresh_token")
            if replacement is not None:
                self.refresh_token = token_field(probe, payload, "refresh_token", stage)
        except probe.ProbeError as error:
            if error.code not in probe.OAUTH_PRE_SEND_ERRORS and error.code != "TIME_LIMIT":
                self.refresh_blocked = True
            raise
        changed = renewed != self.token
        self.token = renewed
        self.deadline = next_deadline
        probe.emit(stage, ok=True, http_status=response.status_code, access_changed=changed)

    def clear(self):
        self.client_secret, self.refresh_token, self.token = "", "", ""


def token_field(probe, payload, name, stage):
    value = payload.get(name)
    if not isinstance(value, str) or not value or "\r" in value or "\n" in value:
        code = "REFRESH_TOKEN_MISSING" if name == "refresh_token" else "ACCESS_TOKEN_MISSING"
        raise probe.ProbeError(stage, code)
    return value


def deadline_field(probe, payload, stage):
    lifetime = payload.get("expires_in")
    if type(lifetime) is not int or not 1 <= lifetime <= 86400:
        raise probe.ProbeError(stage, "OAUTH_LIFETIME_UNAVAILABLE")
    return time.monotonic() + lifetime


def authorize_offline(probe, http, client_id, client_secret, *, reuse_google_consent=False, deadline=None,
                      authorize=None, login_hint=None):
    original_browser, original_request = probe.webbrowser, probe.request
    authorize = authorize or probe.authorize
    captured = {}

    def open_consent(url):
        parts = urlsplit(url)
        if urlunsplit(parts._replace(query="")) != probe.CONSENT:
            raise probe.ProbeError("oauth_callback", "UNEXPECTED_CONSENT_ORIGIN")
        fields = [(key, value) for key, value in parse_qsl(parts.query)
                  if key not in ("access_type", "prompt", "login_hint")]
        fields.extend((("access_type", "online" if reuse_google_consent else "offline"),
                       ("prompt", "none" if reuse_google_consent else "consent select_account")))
        if reuse_google_consent and login_hint:
            fields.append(("login_hint", login_hint))
        return original_browser.open(urlunsplit(parts._replace(query=urlencode(fields))))

    def capture_exchange(session, stage, method, url, **kwargs):
        response = original_request(session, stage, method, url, **kwargs)
        if stage == "oauth_exchange" and method == "POST" and url == probe.TOKEN:
            payload = probe.json_object(response, stage)
            if reuse_google_consent:
                scope = payload.get("scope")
                if not isinstance(scope, str) or set(scope.split()) != {probe.SCOPE}:
                    raise probe.ProbeError(stage, "DESKTOP_OAUTH_SCOPE_UNCONFIRMED")
            captured["refresh"] = ("" if reuse_google_consent and "refresh_token" not in payload
                                   else token_field(probe, payload, "refresh_token", stage))
            captured["deadline"] = deadline_field(probe, payload, stage)
        return response

    probe.webbrowser, probe.request = SimpleNamespace(open=open_consent), capture_exchange
    try:
        access_token = (authorize(http, client_id, client_secret, deadline=deadline) if deadline is not None
                        else authorize(http, client_id, client_secret))
    finally:
        probe.webbrowser, probe.request = original_browser, original_request
    return Access(client_id, client_secret, captured["refresh"], access_token, captured["deadline"])


def subscription(probe, http, quota_project, token, stage, expected=(200,), *, deadline=None):
    colab = probe.Colab(http, token, quota_project)
    response = colab.call(stage, "GET", "/v1beta/subscription", expected=expected, deadline=deadline,
                         retry_transport=True)
    if response.status_code == 200:
        probe.json_object(response, stage)
    return response.status_code


def await_deadline(deadline, checkpoint=None):
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            return
        time.sleep(min(5, remaining))
        if checkpoint is not None:
            checkpoint()


def verify_access(probe, access, http, project, cross, maximum):
    stage = "oauth_access_before"
    status = subscription(probe, http, project, access.token, stage)
    probe.emit(stage, ok=True, http_status=status)

    old = None
    if cross:
        expire_at = access.deadline
        remaining = expire_at - time.monotonic()
        if remaining + 5 > maximum:
            raise probe.ProbeError("oauth_access_wait", "OAUTH_EXPIRY_EXCEEDS_LIMIT")
        probe.emit("oauth_access_wait", expires_in_seconds=max(0, round(remaining)))
        await_deadline(expire_at + 5)
        old = subscription(probe, http, project, access.token, "oauth_access_old_after",
                           expected=(200, 401, 403))
        probe.emit("oauth_access_old_after", ok=old == 401, http_status=old,
                   crossed_declared_expiry=time.monotonic() >= expire_at)
    access.refresh(probe, http)
    status = subscription(probe, http, project, access.token, "oauth_access_new_after")
    probe.emit("oauth_access_new_after", ok=True, http_status=status)
    if cross and old != 401:
        raise probe.ProbeError("oauth_access_expiry", "OLD_ACCESS_REJECTION_UNCONFIRMED", old)
    probe.emit("oauth_access_expiry", ok=True, crossed_declared_expiry=cross,
               old_access_rejected=old == 401)


def read_only(probe, args, evidence, settings):
    original_emit = probe.emit
    recording_failed = False

    def record(stage, **fields):
        nonlocal recording_failed
        try:
            evidence.write(json.dumps({"stage": stage, **fields}) + "\n")
            evidence.flush()
        except OSError:
            recording_failed = True
        try:
            original_emit(stage, **fields)
        except OSError:
            recording_failed = True

    probe.emit = record
    access = None
    outcome = 1
    try:
        if not sys.stdin.isatty():
            raise probe.ProbeError("operator_input", "INTERACTIVE_CONSOLE_REQUIRED")
        client_id, client_secret = run_live.desktop_credentials(probe, args)
        probe.emit("read_only_mode", ok=True, cpu_attempted=False)
        if recording_failed:
            raise probe.ProbeError("read_only_mode", "EVIDENCE_OR_CONSOLE_UNAVAILABLE")
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            try:
                access = authorize_offline(probe, http, client_id, client_secret)
            finally:
                del client_secret
            verify_access(probe, access, http, args.quota_project, settings.cross_access_expiry,
                          settings.max_access_wait_seconds)
        outcome = 0
    except probe.ProbeError as error:
        probe.report_error(error)
    except (KeyboardInterrupt, EOFError):
        probe.emit("live_interrupted", ok=False, code="OPERATOR_INTERRUPTED")
        outcome = 130
    except Exception:
        probe.emit("live_error", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
    finally:
        if access is not None:
            access.clear()
        try:
            probe.emit("live_final", ok=outcome == 0 and not recording_failed,
                       cpu_attempted=False, cpu_cleanup="not_started")
        finally:
            probe.emit = original_emit
    return 1 if outcome == 0 and recording_failed else outcome


def main(argv=None):
    options = argparse.ArgumentParser(add_help=False)
    options.add_argument("--cross-access-expiry", action="store_true",
                         help="Wait for the actual OAuth access-token expires_in before refreshing.")
    options.add_argument("--max-access-wait-seconds", type=int, default=4200,
                         help="Fixed bound on the read-only wait (default 4200 seconds).")
    settings, shared = options.parse_known_args(argv)
    if "--help" in shared or "-h" in shared:
        options.print_help()
        return run_live.main(["--help"])
    if not 1 <= settings.max_access_wait_seconds <= 4500:
        options.error("--max-access-wait-seconds must be between 1 and 4500")
    run = run_live.run
    run_live.run = lambda probe, args, evidence: read_only(probe, args, evidence, settings)
    try:
        return run_live.main(shared)
    finally:
        run_live.run = run


if __name__ == "__main__":
    sys.exit(main())
