"""Run one live Colab acceptance check in an operator-controlled Windows console."""

import argparse
import getpass
import hashlib
import json
import os
from pathlib import Path
import re
import sys
from types import ModuleType
import uuid
import warnings


QA_DIR = Path(__file__).resolve().parent
RESOURCES = {
    "subscription": "subscription",
    "specs": "runtimespecs",
    "runtimes": "runtimes",
}
DESKTOP_ENV_KEYS = ("COLAB_DESKTOP_CLIENT_ID", "COLAB_DESKTOP_CLIENT_SECRET", "COLAB_DESKTOP_PROJECT_ID")
ENV_ASSIGNMENT = re.compile(r"^(?:export[ \t]+)?(" + "|".join(DESKTOP_ENV_KEYS) + r")\b(.*)")
ENV_VALUE = re.compile(r'''[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s#]+)|())[ \t]*(?:\#.*)?''')
CLIENT_ID = re.compile(r"[A-Za-z0-9_-]+\.apps\.googleusercontent\.com", re.ASCII)
CLIENT_SECRET = re.compile(r"[A-Za-z0-9._~-]{1,512}", re.ASCII)


def credential_text(path):
    with path.open("rb") as handle:
        data = handle.read(65537)
    if len(data) > 65536:
        raise ValueError
    return data.decode("utf-8-sig")


def dotenv_credentials(path):
    fields = {}
    for line in credential_text(path).splitlines():
        assignment = ENV_ASSIGNMENT.fullmatch(line.lstrip())
        if assignment is None:
            continue
        name, raw = assignment.groups()
        value = ENV_VALUE.fullmatch(raw)
        if value is None or name in fields:
            raise ValueError
        fields[name] = next(part for part in value.groups() if part is not None)
    return tuple(fields.get(key) for key in DESKTOP_ENV_KEYS)


def desktop_credentials(probe, args):
    stage = "operator_input"
    desktop_json = getattr(args, "oauth_desktop_json", None)
    env_file = getattr(args, "oauth_env_file", None)
    try:
        if desktop_json is not None:
            payload = json.loads(credential_text(desktop_json))
            if not isinstance(payload, dict) or "web" in payload or not isinstance(payload.get("installed"), dict):
                raise probe.ProbeError(stage, "DESKTOP_OAUTH_JSON_REQUIRED")
            config = payload["installed"]
            project = config.get("project_id")
            if project != args.quota_project:
                raise probe.ProbeError(stage, "DESKTOP_OAUTH_PROJECT_MISMATCH")
            client_id, client_secret = config.get("client_id"), config.get("client_secret")
        else:
            client_id, client_secret, project = (dotenv_credentials(env_file) if env_file is not None
                                                else tuple(os.environ.get(key) for key in DESKTOP_ENV_KEYS))
            if project and project != args.quota_project:
                raise probe.ProbeError(stage, "DESKTOP_OAUTH_PROJECT_MISMATCH")
    except (OSError, ValueError):
        raise probe.ProbeError(stage, "DESKTOP_CREDENTIALS_FILE_INVALID") from None
    if any(value is not None and (not isinstance(value, str) or (value and not valid.fullmatch(value)))
           for value, valid in ((client_id, CLIENT_ID), (client_secret, CLIENT_SECRET))):
        raise probe.ProbeError(stage, "DESKTOP_CREDENTIALS_INVALID")

    if not client_id:
        client_id = input("Google Desktop OAuth client ID: ").strip()
    if not client_secret:
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            client_secret = getpass.getpass("Google Desktop OAuth client secret: ").strip()
    if not client_id or not client_secret:
        raise probe.ProbeError(stage, "DESKTOP_CLIENT_REQUIRED")
    if getattr(args, "oauth_wait_for_enter", False):
        input("Press Enter when ready to open Google authorization: ")
    return client_id, client_secret


def load_probe(path, approved_hash):
    source = path.read_bytes()
    if hashlib.sha256(source).hexdigest() != approved_hash:
        raise ValueError("unapproved probe")
    module = ModuleType("colab_phase0_reviewed_probe")
    module.__file__ = str(path)
    sys.modules[module.__name__] = module
    exec(compile(source, str(path), "exec"), module.__dict__)
    return module


def cpu_standard_eligible(payload, expected_key):
    return any(
        spec.get("eligible") is True
        and isinstance(spec.get("key"), dict)
        and all(spec["key"].get(name) == value for name, value in expected_key.items())
        for spec in payload.get("runtimeSpecs", []) if isinstance(spec, dict)
    )


def inspect_profile(probe, colab, quota_header):
    probe.emit("readonly_profile", quota_header=quota_header)
    passed = True
    cpu_eligible = False
    for stage, endpoint in RESOURCES.items():
        try:
            response = colab.call(stage, "GET", f"/v1beta/{endpoint}")
            payload = probe.json_object(response, stage)
            if stage == "specs":
                specs = payload.get("runtimeSpecs", [])
                if not isinstance(specs, list) or any(
                    not isinstance(spec, dict) or not isinstance(spec.get("key"), dict) for spec in specs
                ):
                    raise probe.ProbeError(stage, "INVALID_RUNTIME_SPECS", response.status_code)
            details = probe.inspect_result(stage, payload)
            if stage == "specs":
                cpu_eligible = cpu_standard_eligible(payload, probe.CPU)
                details["cpu_standard_eligible"] = cpu_eligible
            probe.emit(stage, quota_header=quota_header, ok=True,
                       http_status=response.status_code, **details)
        except probe.ProbeError as error:
            probe.emit(error.stage, quota_header=quota_header, ok=False,
                       code=error.code, http_status=error.http_status)
            passed = False
    probe.emit("readonly_profile_result", quota_header=quota_header, ok=passed,
               cpu_standard_eligible=cpu_eligible)
    return passed and cpu_eligible


def run(probe, args, evidence, *, acquire_access=None):
    console_emit = probe.emit
    cpu_cleanup = "not_started"
    cpu_attempted = False
    output_failed = False

    def record(stage, **fields):
        nonlocal cpu_cleanup, output_failed
        if stage == "delete_readback" and fields.get("ok") and fields.get("http_status") == 404:
            cpu_cleanup = "released"
        if stage == "preflight" and fields.get("ok") is False:
            cpu_cleanup = ("preexisting_untouched" if fields.get("code") == "RUNTIME_ALREADY_EXISTS"
                           else "no_create")
        if stage == "cleanup" and fields.get("ok") is False and cpu_cleanup != "released":
            cpu_cleanup = "unconfirmed"
        try:
            evidence.write(json.dumps({"stage": stage, **fields}) + "\n")
            evidence.flush()
        except OSError:
            output_failed = True
        try:
            console_emit(stage, **fields)
        except OSError:
            output_failed = True

    outcome = 1
    probe.emit = record
    try:
        if not sys.stdin.isatty():
            raise probe.ProbeError("operator_input", "INTERACTIVE_CONSOLE_REQUIRED")
        try:
            import websocket as ws_client
        except ImportError:
            raise probe.ProbeError("dependency", "WEBSOCKET_CLIENT_REQUIRED") from None
        if probe.requests.__version__ != "2.32.5" or ws_client.__version__ != "1.9.2":
            raise probe.ProbeError("dependency", "QA_DEPENDENCY_VERSION_MISMATCH")
        ws_client.enableTrace(False)
        probe.emit("dependency", ok=True)

        if acquire_access is None:
            client_id, client_secret = desktop_credentials(probe, args)

        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            if acquire_access is None:
                try:
                    token = probe.authorize(http, client_id, client_secret)
                finally:
                    del client_secret
            else:
                token = acquire_access(http)
            profiles = [
                (True, probe.Colab(http, token, args.quota_project)),
                (False, probe.Colab(http, token, None)),
            ]
            candidates = [
                (quota_header, colab) for quota_header, colab in profiles
                if inspect_profile(probe, colab, quota_header)
            ]
            if not candidates:
                raise probe.ProbeError("cpu_gate", "NO_PASSING_PROFILE_WITH_CPU_STANDARD")
            quota_header, colab = candidates[0]
            probe.emit("cpu_gate", ok=True, quota_header=quota_header, cpu_standard_eligible=True)
            if output_failed:
                raise probe.ProbeError("cpu_gate", "EVIDENCE_OR_CONSOLE_UNAVAILABLE")
            cpu_attempted = True
            cpu_cleanup = "unconfirmed"
            probe.run_cpu(colab, args.run_id, args.seconds, probe.probe_a)
            if cpu_cleanup != "released":
                raise probe.ProbeError("cleanup", "RELEASE_UNCONFIRMED")
        outcome = 0
    except probe.ProbeError as error:
        probe.report_error(error)
    except (KeyboardInterrupt, EOFError):
        probe.emit("live_interrupted", ok=False, code="OPERATOR_INTERRUPTED")
        outcome = 130
    except Exception:
        probe.emit("live_error", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
    finally:
        try:
            probe.emit("live_final", ok=outcome == 0 and not output_failed,
                       cpu_attempted=cpu_attempted, cpu_cleanup=cpu_cleanup)
        finally:
            probe.emit = console_emit
    return 1 if outcome == 0 and output_failed else outcome


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--probe-file", type=Path, default=QA_DIR / "probe.py", help="Path of the reviewed probe.py")
    parser.add_argument("--probe-sha256", required=True, help="Approved SHA-256 of probe.py")
    parser.add_argument("--quota-project", required=True)
    parser.add_argument("--evidence-dir", required=True, type=Path, help="Existing local folder for redacted evidence")
    parser.add_argument("--run-id", required=True, type=uuid.UUID, help="Fresh UUID4 retained by the operator")
    parser.add_argument("--seconds", type=int, choices=range(30, 121), default=90, metavar="30..120")
    desktop = parser.add_mutually_exclusive_group()
    desktop.add_argument("--oauth-desktop-json", type=Path, help="Existing Google Desktop client JSON for the QA project")
    desktop.add_argument("--oauth-env-file", type=Path, help="Existing local file with COLAB_DESKTOP_CLIENT_ID and COLAB_DESKTOP_CLIENT_SECRET")
    parser.add_argument("--oauth-wait-for-enter", action="store_true",
                        help="Wait for Enter before opening the Google browser or starting the OAuth callback window")
    args = parser.parse_args(argv)
    approved_hash = args.probe_sha256.lower()
    if not re.fullmatch(r"[0-9a-f]{64}", approved_hash):
        parser.error("--probe-sha256 must be a SHA-256 hex digest")
    if args.run_id.version != 4:
        parser.error("--run-id must be a version 4 UUID")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project):
        parser.error("--quota-project must be a Google Cloud project ID")

    try:
        probe = load_probe(args.probe_file, approved_hash)
    except Exception:
        print('{"stage":"local_setup","ok":false,"code":"PROBE_LOAD_OR_DIGEST_FAILED"}', file=sys.stderr)
        return 2

    evidence_path = args.evidence_dir / f"live-{args.run_id.hex}.ndjson"
    try:
        with evidence_path.open("x", encoding="utf-8", newline="\n") as evidence:
            return run(probe, args, evidence)
    except OSError:
        print('{"stage":"local_setup","ok":false,"code":"EVIDENCE_FILE_UNAVAILABLE"}', file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
