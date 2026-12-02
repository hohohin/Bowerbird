import hashlib
import io
import json
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import check_proxy_expiry as qa
from test_check_expiry import Clock, SOURCE


class ProxyExpiryTests(unittest.TestCase):
    def setUp(self):
        self.probe = qa.run_live.load_probe(SOURCE, hashlib.sha256(SOURCE.read_bytes()).hexdigest())
        self.probe.emit = Mock()
        self.clock = Clock()
        self.enterContext(patch.object(qa.time, "monotonic", self.clock.monotonic))
        self.enterContext(patch.object(qa.time, "sleep", self.clock.sleep))
        self.name = "runtimes/test-original"
        self.origin = datetime.now(timezone.utc)
        self.settings = SimpleNamespace(remaining_approved_cu=Decimal(2), in_flight=False)
        self.before = qa.Usage(Decimal(200), Decimal(0), 0, self.origin)
        self.enterContext(patch.object(qa, "verify_original_oauth_before"))

    def runtime(self, key, expiry):
        return {"name": self.name, "connectionInfo": {"url": "https://test.colab.dev/base",
                "token": key, "expireTime": (self.origin + timedelta(seconds=expiry)).isoformat()}}

    def prove_candidate(self, candidate_works, old_status, *, late_candidate=False):
        colab = Mock()
        def runtime(name, stage, deadline, *, missing_ok, retry_transport):
            if stage == "proxy_renew_before_expiry":
                if late_candidate:
                    self.clock.now = 3701
                return self.runtime("candidate", 7200)
            return self.runtime("recovery", 8000)

        colab.runtime.side_effect = runtime
        self.probe.runtime_request = Mock(return_value=SimpleNamespace(status_code=old_status))
        session = {"initial_access": ("oauth-original", 3650)}
        touches = []

        def local_digest(probe, http, connection, path, deadline, **kwargs):
            touches.append((connection.token, path, self.clock.now))
            if connection.token == "candidate" and not candidate_works:
                raise probe.ProbeError("artifact", "HTTP_STATUS", 404)
            return b"same synthetic artifact"

        def record_oauth(probe, colab, session, deadline):
            self.assertGreaterEqual(self.clock.now, 3655)
            session["oauth_verified"] = True
            return True

        with (
            patch.object(qa, "remaining_proxy_seconds", side_effect=lambda _: 3700 - self.clock.now),
            patch.object(qa.check_b_forward, "check_forward"),
            patch.object(qa, "meter_checkpoint", return_value=qa.Usage(Decimal(200), Decimal(0), 1, self.origin)),
            patch.object(qa, "artifact_hash", side_effect=local_digest),
            patch.object(qa, "record_oauth_expiry", side_effect=record_oauth),
            patch.object(qa, "refresh_control", side_effect=self.set_control_reserve),
        ):
            complete = candidate_works and not late_candidate and old_status == 404
            with (nullcontext() if complete else
                  self.assertRaisesRegex(self.probe.ProbeError, "EXPIRY_EVIDENCE_INCOMPLETE")):
                qa.observe_expiry(self.probe, colab, self.name, self.runtime("initial", 3600), 4300,
                                  session, Mock(), self.before, self.settings, Mock())
        self.assertEqual(touches[0][0], "initial")
        self.assertEqual(touches[1][0], "candidate")
        self.assertGreaterEqual(touches[1][2], 3705)
        self.assertTrue(all(touch[1] == touches[0][1] for touch in touches))
        self.assertEqual(session["proxy_verified"], candidate_works and not late_candidate)
        return colab, touches

    def set_control_reserve(self, probe, colab, session, deadline, purpose):
        session["control_access"] = ("synthetic-control", self.clock.now + 10000)

    def test_candidate_survives_original_expiry_and_old_proxy_returns_404(self):
        colab, touches = self.prove_candidate(True, 404)
        self.assertEqual(len(touches), 2)
        colab.runtime.assert_called_once()

    def test_candidate_response_after_boundary_cannot_prove_proactive_renewal(self):
        colab, touches = self.prove_candidate(True, 404, late_candidate=True)
        self.assertEqual(touches[2][0], "recovery")
        self.assertEqual(colab.runtime.call_count, 2)

    def test_old_proxy_401_does_not_hide_successful_pre_expiry_candidate(self):
        colab, touches = self.prove_candidate(True, 401)
        self.assertEqual(len(touches), 2)
        self.assertEqual([call.args[1] for call in colab.runtime.call_args_list], ["proxy_renew_before_expiry"])

    def test_late_recovery_does_not_count_as_pre_expiry_candidate(self):
        colab, touches = self.prove_candidate(False, 404)
        self.assertEqual(touches[2][0], "recovery")
        self.assertEqual([call.args[1] for call in colab.runtime.call_args_list],
                         ["proxy_renew_before_expiry", "proxy_recovery_after_expiry"])

    def test_inflight_uses_same_runtime_and_pre_expiry_candidate_without_a_second_short_b_submit(self):
        colab = Mock()
        colab.runtime.return_value = self.runtime("candidate", 7200)
        self.probe.runtime_request = Mock(return_value=SimpleNamespace(status_code=404))
        session = {"initial_access": ("oauth-original", 3650)}
        self.settings.in_flight = True
        with (
            patch.object(qa, "remaining_proxy_seconds", side_effect=lambda _: 3700 - self.clock.now),
            patch.object(qa.check_b_forward, "check_forward") as short_b,
            patch.object(qa.check_inflight, "paid_profile"),
            patch.object(qa.check_inflight, "prove_crossing", return_value=qa.check_inflight.Crossing(True, True)) as work,
            patch.object(qa, "meter_checkpoint", return_value=qa.Usage(Decimal(200), Decimal(0), 1, self.origin)),
            patch.object(qa, "record_oauth_expiry", return_value=True),
            patch.object(qa, "refresh_control", side_effect=self.set_control_reserve),
        ):
            qa.observe_expiry(self.probe, colab, self.name, self.runtime("initial", 3600), 4300,
                              session, Mock(), self.before, self.settings, Mock())
        short_b.assert_not_called()
        colab.runtime.assert_called_once()
        work.assert_called_once()
        self.assertEqual(work.call_args.args[2], self.name)
        self.assertEqual(work.call_args.args[3].token, "initial")
        self.assertEqual(work.call_args.args[4].token, "candidate")
        self.assertTrue(session["proxy_verified"] and session["in_flight_verified"])

    def test_cpu_failure_releases_then_keeps_same_oauth_for_fallback(self):
        self.check_combined_fallback(after_balance=199, separate_usage_file=True)

    def test_after_balance_increase_stays_incomplete(self):
        self.check_combined_fallback(after_balance=201)

    def test_missing_after_reading_stays_incomplete(self):
        self.check_combined_fallback(after_balance=None)

    def check_combined_fallback(self, after_balance, separate_usage_file=False):
        probe = self.probe
        colab = Mock()
        access = qa.check_expiry.Access("synthetic-client", "synthetic-secret", "synthetic-refresh", "synthetic-old", 3700)
        lifecycle = []
        args = SimpleNamespace(evidence_dir=Path("mock-evidence"), run_id=uuid4())
        usage_cli = ["--usage-file", "mock-usage/readings.json"] if separate_usage_file else []
        usage_path = Path(usage_cli[1]) if usage_cli else args.evidence_dir / f"usage-{args.run_id.hex}.json"

        def cleanup(colab, name):
            lifecycle.append("released")
            return True

        def run_cpu(colab, run_id, seconds, bridge):
            try:
                bridge(colab, self.name, self.runtime("fake", 3600), self.clock.now + seconds)
            finally:
                probe.cleanup(colab, self.name)

        def observe(probe, colab, name, runtime, deadline, session, *args):
            if after_balance == 199:
                raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE")
            session.update(active_metered=True, mid_metered=True, proxy_verified=True)

        def meter(probe, path, stage, count, deadline):
            self.assertEqual(path, usage_path)
            if stage == "before":
                return self.before
            self.assertEqual(lifecycle, ["released"])
            if after_balance is None:
                raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE")
            return qa.Usage(Decimal(after_balance), Decimal(0), 0, self.origin)

        def verify(probe, colab, session, ceiling):
            self.assertIs(session["access"], access)
            self.assertEqual(session["initial_access"], ("synthetic-old", 3700))
            self.assertGreaterEqual(self.clock.now, 3705)
            lifecycle.append("oauth")
            session["oauth_verified"] = True
            return True

        def live_runner(configured, parsed, evidence):
            configured.authorize(colab.http, "synthetic-client", "synthetic-secret")
            with self.assertRaisesRegex(probe.ProbeError, "EXPERIMENT_INCOMPLETE"):
                configured.run_cpu(colab, parsed.run_id, 90, None)
            return 1

        with (
            patch.object(qa.run_live, "run", side_effect=live_runner),
            patch.object(qa.run_live, "main", side_effect=lambda _: qa.run_live.run(probe, args, io.StringIO())),
            patch.object(qa, "meter_checkpoint", side_effect=meter),
            patch.object(qa, "observe_expiry", side_effect=observe),
            patch.object(qa, "record_oauth_expiry", side_effect=verify),
            patch.object(qa.check_expiry, "authorize_offline", return_value=access),
            patch.object(qa, "refresh_control"),
            patch.object(probe, "cleanup", side_effect=cleanup),
            patch.object(probe, "run_cpu", side_effect=run_cpu),
            patch.dict(sys.modules, {"paramiko": SimpleNamespace(__version__="5.1.0")}),
        ):
            self.assertEqual(qa.main(["--remaining-approved-cu", "2", *usage_cli]), 1)
        self.assertEqual(lifecycle, ["released", "oauth"])
        self.assertEqual(access.token, "")
        self.assertEqual(access.refresh_token, "")
        final = next(call.kwargs for call in probe.emit.call_args_list if call.args[0] == "combined_expiry_summary")
        self.assertTrue(final["oauth_expiry_verified"])
        self.assertFalse(final["ui_metering_complete"])
        self.assertEqual(final["provider_cleanup"], "released")
        self.assertNotIn("synthetic-", str(probe.emit.call_args_list))

    def test_meter_rejects_other_sessions_and_future_samples(self):
        for sessions, offset, error in [(2, 0, "OTHER_SESSIONS_ACTIVE"), (1, 20, "OFFICIAL_READING_IN_FUTURE")]:
            with self.subTest(error=error):
                path = Mock()
                row = {"source": qa.SOURCE, "captured_at": (self.origin + timedelta(seconds=offset)).isoformat(),
                       "balance_cu": 200, "cu_per_hour": 1, "active_sessions": sessions}
                path.open.return_value = io.BytesIO(json.dumps({"active": row}).encode())
                with self.assertRaisesRegex(self.probe.ProbeError, error):
                    qa.meter_checkpoint(self.probe, path, "active", 1, self.clock.now + 3)

    def test_budget_rejects_charge_projected_over_limit(self):
        current = qa.Usage(Decimal(199), Decimal(2), 1, self.origin)
        with self.assertRaisesRegex(self.probe.ProbeError, "APPROVED_CU_LIMIT"):
            qa.check_budget(self.probe, self.before, current, Decimal(2), self.clock.now + 3600)

    def test_borrowed_grant_never_prompts_and_cumulative_budget_blocks_create(self):
        probe = self.probe
        access = qa.check_expiry.Access("synthetic-client", "synthetic-secret", "synthetic-refresh", "synthetic-token", 3700)
        previous = qa.Usage(Decimal("199.1"), Decimal(0), 0, self.origin + timedelta(seconds=1))
        before = qa.Usage(Decimal("198.9"), Decimal(0), 0, self.origin + timedelta(seconds=2))
        args = SimpleNamespace(evidence_dir=Path("mock-evidence"), run_id=uuid4(), quota_project="synthetic-project",
                               seconds=90)
        audit = io.StringIO()
        http = Mock()
        http.__enter__ = Mock(return_value=http)
        http.__exit__ = Mock(return_value=False)
        websocket = Mock(__version__="1.9.2")
        runner = qa.run_live.run
        with (
            patch.object(qa.run_live, "main", side_effect=lambda _: qa.run_live.run(probe, args, audit)),
            patch.object(qa.run_live.sys.stdin, "isatty", return_value=True),
            patch.object(qa.run_live, "inspect_profile", return_value=True),
            patch.object(probe.requests, "Session", return_value=http),
            patch.object(probe.requests, "__version__", "2.32.5"),
            patch.object(probe, "authorize") as authorize,
            patch.object(probe, "run_cpu") as allocate,
            patch.object(qa, "meter_checkpoint", return_value=before) as meter,
            patch.object(qa, "record_oauth_expiry") as wait_for_expiry,
            patch.object(qa.check_expiry.Access, "refresh", autospec=True) as refreshed,
            patch("builtins.input") as operator_id,
            patch.object(qa.run_live.getpass, "getpass") as secret,
            patch.dict(sys.modules, {"paramiko": SimpleNamespace(__version__="5.1.0"), "websocket": websocket}),
        ):
            result = qa.main(["--in-flight", "--remaining-approved-cu", "1"], borrowed_access=access,
                             prior_usage=(self.before, previous))
        self.assertEqual(result, 1)
        refreshed.assert_called_once_with(access, probe, http, self.clock.now + 30, stage="oauth_refresh_followup")
        self.assertEqual(meter.call_args.kwargs, {"newer_than": previous.captured_at})
        for operation in (operator_id, secret, authorize, allocate, wait_for_expiry):
            operation.assert_not_called()
        self.assertIs(qa.run_live.run, runner)
        self.assertEqual(access.token, "synthetic-token")
        self.assertIn("APPROVED_CU_LIMIT", audit.getvalue())
        self.assertNotIn("synthetic-", audit.getvalue())

    def test_silent_access_replacement_requires_original_runtime_and_preserves_old_token_on_failure(self):
        for status in (404, 200):
            with self.subTest(status=status):
                probe = self.probe
                http = Mock()
                http.request.return_value = SimpleNamespace(status_code=status, json=lambda: {"name": self.name})
                access = qa.check_expiry.Access("synthetic-id", "synthetic-secret", "", "synthetic-old", 3700)
                new = qa.check_expiry.Access("synthetic-id", "synthetic-secret", "", "synthetic-new", 7000)
                colab = probe.Colab(http, access.token, "synthetic-project")
                session = {"access": access, "authorize_native": probe.authorize, "control_access": (access.token, access.deadline)}
                with (patch.object(qa.check_expiry, "authorize_offline", return_value=new) as authorize,
                      self.assertRaisesRegex(probe.ProbeError, "ORIGINAL_RUNTIME_NOT_ACCESSIBLE") if status != 200 else nullcontext()):
                    qa.reacquire_silent_control(probe, colab, self.name, session, 3660, 4300)
                authorize.assert_called_once()
                self.assertEqual(authorize.call_args.kwargs["deadline"], 3660)
                self.assertEqual(http.request.call_args.args, ("GET", probe.COLAB + "/v1beta/" + self.name))
                self.assertEqual(http.request.call_args.kwargs["headers"]["Authorization"], "Bearer synthetic-new")
                expected = "synthetic-new" if status == 200 else "synthetic-old"
                self.assertEqual(access.token, expected)
                self.assertEqual(colab.headers["Authorization"], f"Bearer {expected}")
                self.assertEqual(new.token, "")

    def test_proxy_only_mode_checks_synthetic_completion_without_repeating_oauth_expiry(self):
        probe = self.probe
        colab = Mock()
        colab.runtime.return_value = self.runtime("candidate", 7000)
        probe.runtime_request = Mock(return_value=SimpleNamespace(status_code=404))
        access = qa.check_expiry.Access("synthetic-id", "synthetic-secret", "", "synthetic-old", 3650)
        session = {"reuse_google_consent": True, "access": access, "initial_access": (access.token, access.deadline)}
        self.settings.in_flight = True

        def renew(probe, colab, name, session, deadline, required_validity):
            self.assertEqual(name, self.name)
            self.assertLessEqual(deadline + probe.DELETE_SECONDS + 16, access.deadline)
            self.assertLess(self.clock.now + qa.SILENT_CALLBACK_WINDOW, deadline)
            self.assertEqual(required_validity, 4300 + probe.DELETE_SECONDS)
            self.set_control_reserve(probe, colab, session, deadline, None)

        with (
            patch.object(qa, "remaining_proxy_seconds", side_effect=lambda _: 3700 - self.clock.now),
            patch.object(qa, "meter_checkpoint", return_value=qa.Usage(Decimal(199), Decimal(0), 1, self.origin)),
            patch.object(qa.check_inflight, "paid_profile"),
            patch.object(qa.check_inflight, "prove_crossing", return_value=qa.check_inflight.Crossing(True, True)),
            patch.object(qa, "reacquire_silent_control", side_effect=renew) as silent,
            patch.object(qa, "record_oauth_expiry") as expiry,
        ):
            qa.observe_expiry(probe, colab, self.name, self.runtime("initial", 3600), 4300,
                              session, Mock(), self.before, self.settings, Mock())
        silent.assert_called_once()
        expiry.assert_not_called()
        self.assertEqual(probe.emit.call_args.args, ("expiry_result",))
        self.assertTrue(probe.emit.call_args.kwargs["ok"])
        self.assertFalse(probe.emit.call_args.kwargs["oauth_expiry_verified"])
        self.assertEqual(probe.emit.call_args.kwargs["oauth_expiry_check"], "not_repeated")

    def test_short_bearer_does_not_wait_past_its_safe_cleanup_window(self):
        access = qa.check_expiry.Access("synthetic-id", "synthetic-secret", "", "synthetic-old", self.clock.now + 600)
        session = {"reuse_google_consent": True, "access": access, "initial_access": (access.token, access.deadline)}
        self.settings.in_flight = True
        with (
            patch.object(qa, "remaining_proxy_seconds", return_value=3600),
            patch.object(qa, "meter_checkpoint", return_value=qa.Usage(Decimal(199), Decimal(0), 1, self.origin)),
            patch.object(qa.check_inflight, "paid_profile"),
            patch.object(qa.check_expiry, "await_deadline") as await_mid,
            patch.object(qa, "reacquire_silent_control") as new_token,
            self.assertRaisesRegex(self.probe.ProbeError, "ACTUAL_EXPIRY_WINDOW_TOO_SHORT"),
        ):
            qa.observe_expiry(self.probe, Mock(), self.name, self.runtime("initial", 3600), 4300,
                              session, Mock(), self.before, self.settings, Mock())
        await_mid.assert_not_called()
        new_token.assert_not_called()
        self.assertEqual(access.token, "synthetic-old")
        self.assertEqual(access.deadline - self.clock.now, 600)

    def test_fresh_before_is_accepted_without_waiting(self):
        self.check_before_gate(replace_at=0, expected_create_at=0)

    def test_stale_before_waits_for_a_fresh_replacement_before_create(self):
        self.check_before_gate(replace_at=3, expected_create_at=3)

    def test_before_timeout_never_creates(self):
        for replacement in (None, qa.METER_TIMEOUT):
            with self.subTest(replacement=replacement):
                self.check_before_gate(replace_at=replacement, expected_create_at=None)

    def check_before_gate(self, *, replace_at, expected_create_at):
        probe = self.probe
        started = self.clock.now
        run_id = uuid4()
        args = SimpleNamespace(evidence_dir=Path("mock-evidence"), run_id=run_id)
        colab = Mock()
        colab.runtime.return_value = None
        create_times = []
        fresh_read = False

        def read_usage(path, mode):
            nonlocal fresh_read
            self.assertEqual(path, args.evidence_dir / f"usage-{run_id.hex}.json")
            self.assertEqual(mode, "rb")
            fresh_read = replace_at is not None and self.clock.now - started >= replace_at
            stamp = datetime.now(timezone.utc)
            if not fresh_read:
                stamp -= timedelta(minutes=10)
            row = {"source": qa.SOURCE, "captured_at": stamp.isoformat(), "balance_cu": 200,
                   "cu_per_hour": 0, "active_sessions": 0}
            return io.BytesIO(json.dumps({"before": row}).encode())

        def create(*_args, **_kwargs):
            self.assertTrue(fresh_read)
            create_times.append(self.clock.now - started)
            raise probe.ProbeError("create", "SYNTHETIC_CREATE_REFUSED")

        def live_runner(configured, parsed, evidence):
            configured.authorize(colab.http, "synthetic-client", "synthetic-secret")
            with self.assertRaisesRegex(probe.ProbeError, "EXPERIMENT_INCOMPLETE"):
                configured.run_cpu(colab, parsed.run_id, 90, None)
            return 1

        colab.create.side_effect = create
        access = qa.check_expiry.Access("synthetic-client", "synthetic-secret", "synthetic-refresh", "synthetic-old",
                                       started + 10000)
        probe.emit.reset_mock()
        with (
            patch.object(Path, "open", autospec=True, side_effect=read_usage),
            patch.object(qa.run_live, "run", side_effect=live_runner),
            patch.object(qa.run_live, "main", side_effect=lambda _: qa.run_live.run(probe, args, io.StringIO())),
            patch.object(qa.check_expiry, "authorize_offline", return_value=access),
            patch.object(qa, "refresh_control"),
            patch.dict(sys.modules, {"paramiko": SimpleNamespace(__version__="5.1.0")}),
        ):
            self.assertEqual(qa.main(["--remaining-approved-cu", "2"]), 1)
        if expected_create_at is None:
            colab.create.assert_not_called()
            colab.runtime.assert_not_called()
            self.assertEqual(self.clock.now - started, qa.METER_TIMEOUT)
            self.assertIn("OFFICIAL_READING_UNAVAILABLE", str(probe.emit.call_args_list))
        else:
            colab.create.assert_called_once()
            self.assertEqual(create_times, [expected_create_at])


if __name__ == "__main__":
    unittest.main()
