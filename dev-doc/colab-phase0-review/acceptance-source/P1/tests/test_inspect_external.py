from contextlib import redirect_stderr, redirect_stdout
from hashlib import sha256
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import inspect_external as external


LOCAL = Path(__file__).resolve().parent
STABLE = LOCAL.parents[2] / "Bowerbird-worktrees" / "colab-phase0" / "spikes" / "colab-phase0"
PROJECT = "synthetic-qa-project"
CLIENT_ID = "synthetic-client.apps.googleusercontent.com"
[REDACTED: potential credential]
ACCESS = "synthetic-access-token"
PRIVATE_RESPONSE = "private-response-sentinel"


def response(probe, status, payload):
    value = probe.requests.Response()
    value.status_code = status
    value._content = json.dumps(payload).encode()
    return value


class ExternalInspectTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.digest = sha256((STABLE / "probe.py").read_bytes()).hexdigest()
        cls.runner, cls.probe = external.load_stable(STABLE, cls.digest)

    def invoke(self, first, second, auth_error=None, rest_error=None):
        probe = self.probe
        with tempfile.TemporaryDirectory(dir=LOCAL) as directory:
            root = Path(directory)
            config = root / "synthetic-desktop.json"
            config.write_text(json.dumps({"installed": {"project_id": PROJECT, "client_id": CLIENT_ID,
                                                       "client_secret": CLIENT_SECRET}}), encoding="utf-8")
            receipt = root / "test.ndjson"
            argv = ["--stable-dir", str(STABLE), "--probe-sha256", self.digest, "--quota-project", PROJECT,
                    "--oauth-desktop-json", str(config), "--receipt", str(receipt)]
            session = Mock()
            session.__enter__ = Mock(return_value=session)
            session.__exit__ = Mock(return_value=None)
            replies = []
            for tier in (first, second):
                status, payload = tier
                replies.extend((response(probe, status, {**payload, "private": PRIVATE_RESPONSE}),
                                response(probe, 403, {"error": {"status": "PERMISSION_DENIED",
                                                                "message": PRIVATE_RESPONSE}}),
                                response(probe, 200, {"runtimes": [{"name": PRIVATE_RESPONSE}]})))
            if rest_error is not None:
                replies[1] = rest_error
            session.request.side_effect = replies
            output, errors = io.StringIO(), io.StringIO()
            with (patch.object(external, "load_stable", return_value=(self.runner, probe)),
                  patch.object(external.sys.stdin, "isatty", return_value=True),
                  patch.object(probe.requests, "Session", return_value=session),
                  patch.object(probe, "authorize", return_value=ACCESS, side_effect=auth_error) as auth,
                  redirect_stdout(output), redirect_stderr(errors)):
                status = external.main(argv)
                actual = receipt.read_text(encoding="utf-8")
                self.assertEqual(actual, output.getvalue())
                self.assertEqual(list(root.glob(".inspect-*")), [])
                self.assertEqual(external.main(argv), 2)
                self.assertEqual(receipt.read_text(encoding="utf-8"), actual)
            auth.assert_called_once_with(session, CLIENT_ID, CLIENT_SECRET)
            for secret in (PROJECT, CLIENT_ID, CLIENT_SECRET, ACCESS, PRIVATE_RESPONSE, str(config)):
                self.assertNotIn(secret, actual + errors.getvalue())
            return status, [json.loads(line) for line in actual.splitlines()], session.request.call_args_list

    def test_six_gets_same_access_one_authorization_even_after_403(self):
        status, rows, calls = self.invoke((403, {"error": {"status": "PERMISSION_DENIED"}}),
                                         (200, {"tier": "SUBSCRIPTION_TIER_FREE"}))
        self.assertEqual(status, 0)
        self.assertEqual([row["http_status"] for row in rows[:-1]], [403, 403, 200, 200, 403, 200])
        self.assertEqual([row["stage"] for row in rows[:-1]], ["subscription", "specs", "runtimes"] * 2)
        self.assertEqual([row["tier_free"] for row in rows if row["stage"] == "subscription"], [None, True])
        self.assertEqual([call.args[0] for call in calls], ["GET"] * 6)
        self.assertEqual([call.args[1].rsplit("/", 1)[-1] for call in calls],
                         ["subscription", "runtimespecs", "runtimes"] * 2)
        for index, call in enumerate(calls):
            expected = {"Authorization": f"Bearer {ACCESS}"}
            if index < 3:
                expected["X-Goog-User-Project"] = PROJECT
            self.assertEqual(call.kwargs["headers"], expected)
            self.assertFalse(call.kwargs["allow_redirects"])
        self.assertTrue(rows[-1]["http_complete"])

    def test_missing_tier_and_404_remain_unknown(self):
        status, rows, _calls = self.invoke((404, {}), (200, {}))
        self.assertEqual(status, 1)
        self.assertIsNone(rows[0]["tier_free"])
        self.assertIsNone(rows[3]["tier_free"])
        self.assertEqual(rows[3]["code"], "SUBSCRIPTION_TIER_UNAVAILABLE")
        self.assertTrue(rows[-1]["http_complete"])
        self.assertIsNone(rows[-1]["tier_free"])

    def test_known_paid_and_conflicting_tiers(self):
        paid = (200, {"tier": "SUBSCRIPTION_TIER_PRO_PLUS"})
        for first, expected, conflict in ((paid, False, False),
                                          ((200, {"tier": "SUBSCRIPTION_TIER_FREE"}), None, True)):
            with self.subTest(conflict=conflict):
                status, rows, _calls = self.invoke(first, paid)
                self.assertEqual(status, 1)
                self.assertIs(rows[-1]["tier_free"], expected)
                self.assertIs(rows[-1]["tier_conflict"], conflict)

    def test_oauth_failure_keeps_its_stage_and_never_sends_rest(self):
        error = self.probe.ProbeError("oauth_callback", "access_denied")
        status, rows, calls = self.invoke((200, {}), (200, {}), auth_error=error)
        self.assertEqual(status, 1)
        self.assertEqual(calls, [])
        self.assertEqual(rows[0]["stage"], "oauth_callback")
        self.assertFalse(rows[-1]["oauth_ok"])

    def test_transport_failure_keeps_remaining_calls_and_unconfirmed_http(self):
        free = (200, {"tier": "SUBSCRIPTION_TIER_FREE"})
        status, rows, calls = self.invoke(free, free, rest_error=self.probe.requests.ReadTimeout())
        self.assertEqual(status, 1)
        self.assertEqual(len(calls), 6)
        self.assertIsNone(rows[1]["http_status"])
        self.assertFalse(rows[-1]["http_complete"])


if __name__ == "__main__":
    unittest.main()
