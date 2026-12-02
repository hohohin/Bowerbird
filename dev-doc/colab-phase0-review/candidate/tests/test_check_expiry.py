import contextlib
import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from urllib.parse import parse_qs, urlsplit

import check_expiry as qa


SOURCE = Path(__file__).resolve().with_name("probe.py")


def response(payload, status=200):
    return SimpleNamespace(status_code=status, json=lambda: payload)


class Clock:
    now = 100.0

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.now += seconds


class AccessTests(unittest.TestCase):
    def setUp(self):
        self.probe = qa.run_live.load_probe(SOURCE, hashlib.sha256(SOURCE.read_bytes()).hexdigest())
        self.clock = Clock()
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))
        self.enterContext(patch.object(qa.time, "monotonic", self.clock.monotonic))
        self.enterContext(patch.object(qa.time, "sleep", self.clock.sleep))

    def test_existing_pkce_browser_flow_requests_offline_access(self):
        probe = self.probe
        http = Mock()
        http.request.return_value = response({
[REDACTED: potential credential]
            "expires_in": 3600,
        })
        def authorize(http, client_id, client_secret):
            query = "?access_type=online&prompt=select_account&state=fake&code_challenge=fake"
            probe.webbrowser.open(probe.CONSENT + query)
            reply = probe.request(http, "oauth_exchange", "POST", probe.TOKEN, data={"fake": True})
            return reply.json()["access_token"]
        with patch.object(probe, "authorize", side_effect=authorize), patch.object(probe.webbrowser, "open") as browser:
            access = qa.authorize_offline(probe, http, "synthetic-client", "synthetic-secret-marker")
        params = parse_qs(urlsplit(browser.call_args.args[0]).query)
        self.assertEqual(params["access_type"], ["offline"])
        self.assertEqual(set(params["prompt"][0].split()), {"select_account", "consent"})
        self.assertEqual(params["state"], ["fake"])
        self.assertEqual(params["code_challenge"], ["fake"])
        self.assertEqual(access.deadline, 3700)
        self.assertNotIn("marker", repr(access))
        self.assertNotIn("marker", self.output.getvalue())

    def test_actual_access_expiry_keeps_same_project_and_never_calls_runtime(self):
        self.check_access_cross(401)

    def test_acceptance_by_old_access_is_explicitly_unconfirmed(self):
        with self.assertRaises(self.probe.ProbeError) as raised:
            self.check_access_cross(200)
        self.assertEqual(raised.exception.code, "OLD_ACCESS_REJECTION_UNCONFIRMED")

    def test_expiry_past_operator_limit_exits_before_refresh(self):
        access = qa.Access("synthetic-client", "synthetic-secret", "synthetic-refresh", "synthetic-old", 3700)
        http = Mock()
        http.request.return_value = response({"tier": "SUBSCRIPTION_TIER_PRO"})
        with self.assertRaises(self.probe.ProbeError) as raised:
            qa.verify_access(self.probe, access, http, "qa-project", True, 90)
        self.assertEqual(raised.exception.code, "OAUTH_EXPIRY_EXCEEDS_LIMIT")
        http.request.assert_called_once()

    def test_missing_offline_refresh_is_rejected(self):
        probe = self.probe
        http = Mock()
[REDACTED: potential credential]
        with patch.object(probe, "authorize", side_effect=lambda *args: probe.request(
            http, "oauth_exchange", "POST", probe.TOKEN
        )), self.assertRaises(probe.ProbeError) as raised:
            qa.authorize_offline(probe, http, "synthetic-client", "synthetic-secret")
        self.assertEqual(raised.exception.code, "REFRESH_TOKEN_MISSING")

    def test_silent_callback_preserves_pkce_and_never_requires_a_refresh_token(self):
        probe = self.probe
        http = Mock()
[REDACTED: potential credential]
                                              "scope": probe.SCOPE})

        def authorize(http, client_id, client_secret, *, deadline):
            self.assertEqual(deadline, 130)
            probe.webbrowser.open(probe.CONSENT + "?prompt=select_account&state=fake&code_challenge=fake")
            reply = probe.request(http, "oauth_exchange", "POST", probe.TOKEN, deadline=deadline)
            return reply.json()["access_token"]

        with patch.object(probe.webbrowser, "open") as browser:
            access = qa.authorize_offline(probe, http, "synthetic-client", "synthetic-secret-marker",
                                          reuse_google_consent=True, deadline=130, authorize=authorize,
                                          login_hint="synthetic-marker@example.test")
        params = parse_qs(urlsplit(browser.call_args.args[0]).query)
        self.assertEqual(params, {"prompt": ["none"], "access_type": ["online"], "state": ["fake"],
                                  "code_challenge": ["fake"], "login_hint": ["synthetic-marker@example.test"]})
        browser.assert_called_once()
        self.assertEqual(access.refresh_token, "")
        self.assertNotIn("marker", repr(access) + self.output.getvalue())

    def test_silent_boundary_is_not_retried_or_upgraded_to_interactive(self):
        probe = self.probe
        http = Mock()

        def reject(*_args):
            probe.webbrowser.open(probe.CONSENT + "?prompt=select_account&state=fake")
            raise probe.ProbeError("oauth_callback", "interaction_required")

        with (patch.object(probe, "authorize", side_effect=reject) as authorize,
              patch.object(probe.webbrowser, "open") as browser,
              self.assertRaises(probe.ProbeError) as denied):
            qa.authorize_offline(probe, http, "synthetic-client", "synthetic-secret", reuse_google_consent=True)
        self.assertEqual(denied.exception.code, "interaction_required")
        authorize.assert_called_once()
        browser.assert_called_once()
        http.request.assert_not_called()

    def check_access_cross(self, old_status):
        probe = self.probe
        access = qa.Access("synthetic-client", "synthetic-secret-marker", "synthetic-refresh-marker",
                           "synthetic-old-marker", 130)
        http = Mock()
        calls = []

        def exchange(method, url, **kwargs):
            calls.append((method, url, self.clock.now, kwargs))
            self.assertFalse(kwargs["allow_redirects"])
            if method == "POST":
                self.assertEqual(url, probe.TOKEN)
                self.assertGreaterEqual(self.clock.now, 135)
                self.assertEqual(kwargs["data"]["grant_type"], "refresh_token")
                self.assertEqual(kwargs["data"]["refresh_token"], "synthetic-refresh-marker")
[REDACTED: potential credential]
            self.assertEqual(url, probe.COLAB + "/v1beta/subscription")
            self.assertEqual(kwargs["headers"]["X-Goog-User-Project"], "qa-project")
            is_old = kwargs["headers"]["Authorization"] == "Bearer synthetic-old-marker"
            return response({"tier": "SUBSCRIPTION_TIER_PRO"}, old_status if is_old and self.clock.now >= 130 else 200)

        http.request.side_effect = exchange
        try:
            qa.verify_access(probe, access, http, "qa-project", True, 90)
        finally:
            self.assertEqual([item[0] for item in calls], ["GET", "GET", "POST", "GET"])
            self.assertNotIn("marker", self.output.getvalue())
            stages = [json.loads(line)["stage"] for line in self.output.getvalue().splitlines()]
            self.assertIn("oauth_access_new_after", stages)
            access.clear()
            self.assertFalse(access.refresh_token or access.token or access.client_secret)


if __name__ == "__main__":
    unittest.main()
