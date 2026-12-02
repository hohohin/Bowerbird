import hashlib
import io
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from urllib3.exceptions import MaxRetryError, NewConnectionError

import check_expiry
import check_proxy_expiry as qa
import run_live
from test_check_expiry import Clock, SOURCE, response


class TransportRecoveryTests(unittest.TestCase):
    def setUp(self):
        self.probe = run_live.load_probe(SOURCE, hashlib.sha256(SOURCE.read_bytes()).hexdigest())
        self.probe.emit = Mock()
        self.clock = Clock()
        self.enterContext(patch.object(self.probe.time, "monotonic", self.clock.monotonic))
        self.enterContext(patch.object(self.probe.time, "sleep", self.clock.sleep))
        self.errors = self.probe.requests.exceptions

    def access(self):
        return check_expiry.Access("synthetic-id", "synthetic-secret", "synthetic-refresh", "synthetic-old", 120)

    def test_get_retries_once_with_same_candidate_and_fresh_pool(self):
        http = Mock()
        http.request.side_effect = [self.errors.ReadTimeout("token-never-logged"), response({})]
        connection = SimpleNamespace(url="https://test.colab.dev/base", headers=lambda: {"Proxy-Token": "secret"})
        self.probe.runtime_request(http, connection, "original_artifact", "GET", "/files/synthetic", 130,
                                   retry_transport=True)
        first, second = http.request.call_args_list
        self.assertEqual(first.args, second.args)
        self.assertEqual(first.kwargs, second.kwargs)
        self.assertFalse(second.kwargs["allow_redirects"])
        http.close.assert_called_once_with()
        self.assertEqual(self.clock.now, 101)
        self.assertEqual(self.probe.emit.call_args.kwargs["code"], "HTTP_READ_TIMEOUT")
        self.assertNotIn("token-never-logged", str(self.probe.emit.call_args_list))

    def test_get_does_not_retry_a_second_disconnect(self):
        http = Mock()
        http.request.side_effect = self.errors.ConnectionError("private-url")
        with self.assertRaisesRegex(self.probe.ProbeError, "HTTP_CONNECTION_ERROR"):
            self.probe.request(http, "read", "GET", self.probe.COLAB, retry_transport=True)
        self.assertEqual(http.request.call_count, 2)
        http.close.assert_called_once_with()

    def test_tls_proxy_and_http_401_are_not_retried(self):
        for error, code in ((self.errors.SSLError, "HTTP_TLS_ERROR"), (self.errors.ProxyError, "HTTP_PROXY_ERROR")):
            with self.subTest(code=code):
                http = Mock()
                http.request.side_effect = error("private-details")
                with self.assertRaisesRegex(self.probe.ProbeError, code):
                    self.probe.request(http, "read", "GET", self.probe.COLAB, retry_transport=True)
                http.request.assert_called_once()
                http.close.assert_not_called()
        http = Mock()
        http.request.return_value = response({}, 401)
        self.probe.request(http, "old", "GET", self.probe.COLAB, expected=(401,), retry_transport=True)
        http.request.assert_called_once()

    def test_business_post_never_retries_even_when_retry_enabled(self):
        http = Mock()
        http.request.side_effect = self.errors.ConnectTimeout("private-url")
        with self.assertRaisesRegex(self.probe.ProbeError, "HTTP_CONNECT_TIMEOUT"):
            self.probe.request(http, "submit", "POST", "https://test.colab.dev/prompt", retry_transport=True)
        http.request.assert_called_once()

    def test_refresh_retries_only_pre_send_and_uses_a_replacement_grant(self):
        for exception in (self.errors.ConnectTimeout("private"), self.errors.ConnectionError(
                MaxRetryError(None, "private-url", NewConnectionError(None, "private")))):
            with self.subTest(error=type(exception).__name__):
                http = Mock()
                http.request.side_effect = [exception, response({"access_token": "synthetic-new", "expires_in": 3600,
                                                                  "refresh_token": "synthetic-replacement"})]
                access = self.access()
                access.refresh(self.probe, http)
                auth = http.request.call_args_list
                self.assertEqual(len(auth), 2)
                self.assertEqual(auth[0].kwargs["data"], auth[1].kwargs["data"])
                self.assertEqual(http.close.call_count, 2)
                self.assertEqual(access.refresh_token, "synthetic-replacement")
                self.assertNotIn("synthetic-", str(self.probe.emit.call_args_list))

    def test_ambiguous_post_does_not_replay_and_cleanup_uses_reserved_access(self):
        probe = self.probe
        http = Mock()
        http.request.side_effect = [
            response({"access_token": "synthetic-reserved", "expires_in": 3600}), response({}), response({}, 401),
            self.errors.ReadTimeout("secret-never-logged"), response({}), response({}, 404),
        ]
        session = {"access": self.access(), "initial_access": ("synthetic-old", 120)}
        colab = probe.Colab(http, "synthetic-old", "test-project")
        qa.refresh_control(probe, colab, session, 119, "oauth_refresh_before_expiry")
        self.clock.now = 130
        self.assertFalse(qa.record_oauth_expiry(probe, colab, session, 160))
        with self.assertRaisesRegex(probe.ProbeError, "OAUTH_REFRESH_NOT_SAFE_TO_REPEAT"):
            session["access"].refresh(probe, http, 160)
        self.assertTrue(probe.cleanup(colab, "runtimes/test-owned"))
        calls = http.request.call_args_list
        self.assertEqual([call.args[0] for call in calls], ["POST", "GET", "GET", "POST", "DELETE", "GET"])
        self.assertEqual(calls[2].kwargs["headers"]["Authorization"], "Bearer synthetic-old")
        for call in calls[-2:]:
            self.assertEqual(call.kwargs["headers"]["Authorization"], "Bearer synthetic-reserved")
        self.assertNotIn("secret-never-logged", str(probe.emit.call_args_list))

    def test_old_access_must_have_been_accepted_after_proactive_refresh(self):
        probe = self.probe
        for before_status in (200, 401):
            with self.subTest(before_status=before_status):
                http = Mock()
                http.request.side_effect = [response({}, before_status), response({}, 401),
                                            response({"access_token": "synthetic-new", "expires_in": 3600}), response({})]
                session = {"access": self.access(), "initial_access": ("synthetic-old", 120)}
                colab = probe.Colab(http, "synthetic-reserved", "test-project")
                self.clock.now = 100
                qa.verify_original_oauth_before(probe, colab, session, 119)
                self.clock.now = 130
                self.assertEqual(qa.record_oauth_expiry(probe, colab, session, 160), before_status == 200)

    def test_preflight_failure_ends_without_allocation_or_old_expiry_wait(self):
        self.check_preflight(prior_exists=True)

    def test_optional_prior_id_absent_checks_exact_name_before_any_allocation(self):
        self.check_preflight(prior_exists=False)

    def test_failed_immediate_refresh_never_waits_for_old_expiry_or_creates(self):
        self.check_preflight(prior_exists=False, grant_fails=True)

    def check_preflight(self, *, prior_exists, grant_fails=False):
        probe = self.probe
        prior_id, new_id = uuid4(), uuid4()
        old_name = f"runtimes/bb-colab-phase0-{prior_id.hex}"
        colab = Mock()
        colab.runtime.return_value = {"name": old_name} if prior_exists else None
        args = SimpleNamespace(evidence_dir=Path("mock-evidence"), run_id=new_id)
        baseline = SimpleNamespace(balance=2, rate=0)

        def runner(configured, parsed, evidence):
            configured.authorize(colab.http, "synthetic-client", "synthetic-secret")
            with self.assertRaisesRegex(probe.ProbeError, "EXPERIMENT_INCOMPLETE"):
                configured.run_cpu(colab, parsed.run_id, 90, None)
            return 1

        stop = probe.ProbeError("create", "SYNTHETIC_STOP")
        grant_error = probe.ProbeError("oauth_refresh_preflight", "HTTP_CONNECT_TIMEOUT") if grant_fails else None
        with (
            patch.object(run_live, "run", side_effect=runner),
            patch.object(run_live, "main", side_effect=lambda _: run_live.run(probe, args, io.StringIO())),
            patch.object(probe, "run_cpu", side_effect=stop) as allocate,
            patch.object(qa, "meter_checkpoint", return_value=baseline),
            patch.object(qa, "refresh_control", side_effect=grant_error),
            patch.object(check_expiry, "authorize_offline", return_value=self.access()),
            patch.object(check_expiry, "await_deadline") as await_old,
            patch.dict(sys.modules, {"paramiko": SimpleNamespace(__version__="5.1.0")}),
        ):
            self.assertEqual(qa.main(["--remaining-approved-cu", "2", "--verify-released-run-id", str(prior_id)]), 1)
        if grant_fails:
            colab.runtime.assert_not_called()
        else:
            colab.runtime.assert_called_once_with(old_name, "prior_cpu_cleanup_readback", 140, missing_ok=True,
                                                 retry_transport=True)
        await_old.assert_not_called()
        self.assertEqual(allocate.call_count, 0 if prior_exists or grant_fails else 1)


if __name__ == "__main__":
    unittest.main()
