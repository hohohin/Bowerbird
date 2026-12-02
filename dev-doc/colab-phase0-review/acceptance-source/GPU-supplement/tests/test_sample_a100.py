from contextlib import redirect_stderr
from datetime import datetime, timezone
from decimal import Decimal
from http.client import HTTPConnection
from io import StringIO
from types import SimpleNamespace
import unittest
from unittest.mock import Mock
from urllib.parse import urlsplit
from uuid import uuid4

from local_browser import authorize_at_local_start
from read_a100_operations import ERROR_INFO
from sample_a100 import A100ResponseAudit, confirm_failed_lro_absent


class AuditTests(unittest.TestCase):
    def setUp(self):
        self.run_id = uuid4()
        self.emit = Mock()
        self.audit = A100ResponseAudit(self.run_id, "Bearer synthetic", self.emit)
        self.operation = "operations/synthetic"
        self.create_url = ("https://colaboratory.googleapis.com/v1beta/runtimes?"
                           f"requestId={self.run_id}&runtimeId={self.audit.runtime_id}")
        self.get_url = f"https://colaboratory.googleapis.com/v1/{self.operation}"
        self.error = {"code": 9, "message": "SENSITIVE", "details": [
            {"@type": ERROR_INFO, "reason": "GPU_UNAVAILABLE", "metadata": {"account": "SENSITIVE"}},
            {"@type": ERROR_INFO, "reason": "NEW_RESERVATION_CLASS_BLOCKED"},
            {"@type": ERROR_INFO, "reason": "RAWTOKEN_UC27JQA5M8DNRE4HBKTFWSZYXP"},
            {"@type": ERROR_INFO, "reason": "HEX_ID_83A1D1C28F1564E968BE2BD159FF77EA"},
            {"@type": ERROR_INFO, "reason": "Raw error for REDACTED_EMAIL"},
        ]}

    def response(self, method, url, status, payload, auth="Bearer synthetic"):
        return SimpleNamespace(request=SimpleNamespace(url=url, method=method, headers={"Authorization": auth}),
                               status_code=status, json=Mock(return_value=payload))

    def test_only_reads_original_authenticated_create_and_matching_poll(self):
        terminal = {"name": self.operation, "done": True, "error": self.error}
        unrelated = (self.response("GET", self.get_url, 200, terminal),
                     self.response("POST", self.create_url.replace(str(self.run_id), str(uuid4())), 200, terminal),
                     self.response("POST", self.create_url, 200, terminal, auth="Bearer different"),
                     self.response("POST", self.create_url.replace("googleapis.com", "example.com"), 200, terminal))
        for row in unrelated:
            self.audit.capture(row)
            row.json.assert_not_called()
        self.audit.capture(self.response("POST", self.create_url, 200, {"name": self.operation, "done": False}))
        self.audit.capture(self.response("GET", self.get_url, 200, {**terminal, "name": "operations/another"}))
        self.emit.assert_not_called()
        self.audit.capture(self.response("GET", self.get_url, 200, terminal))
        self.audit.capture(self.response("GET", self.get_url, 200, terminal))
        self.assertTrue(self.audit.failed_lro)
        self.emit.assert_called_once_with("a100_error_info", source="operation", http_status=200, grpc_code=9,
                                         error_info_present=True,
                                         reasons=["GPU_UNAVAILABLE", "NEW_RESERVATION_CLASS_BLOCKED"])

    def test_create_http_error_and_success_outputs_stay_distinct(self):
        self.audit.capture(self.response("POST", self.create_url, 200, {"name": self.operation, "done": True,
                                                                       "response": {"proxy": "SENSITIVE"}}))
        self.emit.assert_not_called()
        self.audit.capture(self.response("POST", self.create_url, 403, {"error": {**self.error, "code": 403}}))
        self.assertFalse(self.audit.failed_lro)
        self.emit.assert_called_once_with("a100_error_info", source="create_http", http_status=403, grpc_code=None,
                                         error_info_present=True,
                                         reasons=["GPU_UNAVAILABLE", "NEW_RESERVATION_CLASS_BLOCKED"])

    def test_terminal_rejection_reads_same_runtime_before_and_after_official_idle(self):
        events = []
        name = f"runtimes/{self.audit.runtime_id}"
        colab = SimpleNamespace(runtime=Mock(side_effect=lambda runtime, stage, *_args, **_kwargs:
                                              events.append((runtime, stage))))
        meter = SimpleNamespace(METER_TIMEOUT=150, meter_checkpoint=Mock(side_effect=lambda *_args, **_kwargs:
                                events.append("official_idle") or SimpleNamespace(rate=0, balance=Decimal("4.99"))))
        probe = SimpleNamespace(emit=self.emit, DELETE_SECONDS=24)
        before = SimpleNamespace(captured_at=datetime.now(timezone.utc), balance=Decimal("5"))
        confirm_failed_lro_absent(probe, meter, colab, name, None, before, Decimal("0.1"))
        self.assertEqual(events, [(name, "a100_lro_absence_first"), "official_idle", (name, "a100_lro_absence_final")])
        self.assertEqual(colab.runtime.call_args.kwargs, {"missing_ok": True, "retry_transport": True})
        self.assertTrue(self.emit.call_args.kwargs["allocation_absent"])


class LocalBrowserTests(unittest.TestCase):
    def test_redirect_once_and_no_system_browser_or_oauth_parameters_in_console(self):
        console = StringIO()
        browser = SimpleNamespace(open=Mock())
        probe = SimpleNamespace(webbrowser=browser, emit=Mock(), ProbeError=RuntimeError)
        destination = "https://accounts.google.com/o/oauth2/v2/auth?state=synthetic-state"

        def authorize(_http, _client_id, _secret):
            self.assertTrue(probe.webbrowser.open(destination))
            address = urlsplit(console.getvalue().split()[1])
            self.assertEqual(address.path, "/start")
            connection = HTTPConnection(address.hostname, address.port, timeout=2)
            try:
                for path, expected in (("/start?because=wrong", 404), ("/start", 303), ("/start", 410)):
                    connection.request("GET", path)
                    response = connection.getresponse()
                    self.assertEqual(response.status, expected)
                    self.assertEqual(response.getheader("Location"), destination if expected == 303 else None)
                    response.read()
            finally:
                connection.close()
            return "synthetic-token"

        probe.authorize = authorize
        with redirect_stderr(console):
            self.assertEqual(authorize_at_local_start(probe, None, "synthetic-id", "synthetic-secret", 0),
                             "synthetic-token")
        browser.open.assert_not_called()
        self.assertIs(probe.webbrowser, browser)
        self.assertNotIn("accounts.google.com", console.getvalue())
        self.assertNotIn("synthetic-", console.getvalue())

    def test_redirect_rejects_non_google_origin(self):
        probe = SimpleNamespace(webbrowser=SimpleNamespace(open=Mock()), emit=Mock(), ProbeError=RuntimeError)
        probe.authorize = lambda *_args: probe.webbrowser.open("https://accounts.google.com.example.com/o/oauth2/v2/auth")
        with self.assertRaisesRegex(RuntimeError, "UNEXPECTED_GOOGLE_AUTHORIZATION_ORIGIN"):
            authorize_at_local_start(probe, None, "synthetic-id", "synthetic-secret", 0)
        probe.emit.assert_not_called()


if __name__ == "__main__":
    unittest.main()
