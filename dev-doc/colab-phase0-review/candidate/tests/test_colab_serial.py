import contextlib
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import hashlib
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import check_proxy_expiry as qa
import gpu_inventory
from test_check_expiry import Clock, SOURCE
from test_gpu_inventory import MemoryEvidence


class SerialTests(unittest.TestCase):
    def setUp(self):
        self.digest = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
        self.probe = qa.run_live.load_probe(SOURCE, self.digest)
        self.clock = Clock()
        self.enterContext(patch.object(qa.time, "monotonic", self.clock.monotonic))
        self.enterContext(patch.object(qa.time, "sleep", self.clock.sleep))
        self.output = self.enterContext(io.StringIO())
        self.enterContext(contextlib.redirect_stdout(self.output))
        self.evidence = Path(".")
        self.receipts = {}
        self.cpu, self.a100, self.l4 = (uuid4() for _ in range(3))
        self.now = datetime.now(timezone.utc)

    def usage(self, value, offset, rate=0):
        return qa.Usage(Decimal(value), Decimal(rate), 0, self.now + timedelta(seconds=offset))

    def rows(self, run_id):
        path = self.evidence / f"live-{run_id.hex}.ndjson"
        return [json.loads(line) for line in self.receipts[path].getvalue().splitlines()]

    def call_serial(self, *, cpu_released=True, idle_rate=0, gpu_passed=True, only_l4=False, in_flight_ok=True,
                    reuse_consent=False):
        probe = self.probe
        before, after = self.usage("200", 0), self.usage("199.8", 10, rate=idle_rate)
        access = qa.check_expiry.Access("synthetic-id", "synthetic-secret", "" if reuse_consent else "synthetic-refresh",
                                       "synthetic-old", 3700)
        cpu_http, gpu_http = Mock(), Mock()
        cpu_http.request.return_value = SimpleNamespace(status_code=200, json=lambda: {"runtimes": []})
        gpu_http.request.return_value = SimpleNamespace(status_code=200, json=lambda: {"tier": "SUBSCRIPTION_TIER_PRO"})

        def bridge(probe, colab, name, runtime, deadline, session, *args):
            session.update(active_metered=True, mid_metered=True, oauth_checked=not reuse_consent,
                           oauth_verified=not reuse_consent,
                           proxy_verified=True, in_flight_verified=True)
            access.token = "synthetic-refreshed"
            colab.headers["Authorization"] = "Bearer synthetic-refreshed"
            if not in_flight_ok:
                session["in_flight_verified"] = False
                raise probe.ProbeError("expiry_result", "EXPIRY_EVIDENCE_INCOMPLETE")

        def cleanup(colab, name):
            if cpu_released:
                probe.emit("delete_readback", ok=True, http_status=404)
            return cpu_released

        def run_cpu(colab, run_id, seconds, callback):
            self.assertEqual(run_id, self.cpu)
            self.assertEqual(colab.headers["Authorization"], "Bearer synthetic-old")
            name = f"runtimes/bb-colab-phase0-{run_id.hex}"
            try:
                callback(colab, name, {}, self.clock.now + seconds)
            finally:
                probe.cleanup(colab, name)

        def run_gpu(configured, colab, args, require_audit, *, initial, previous):
            require_audit()
            self.assertEqual(self.rows(self.cpu)[-1], {"stage": "live_final", "ok": in_flight_ok,
                                                       "cpu_attempted": True, "cpu_cleanup": "released"})
            self.assertEqual((args.gpu, args.run_id, args.second_run_id),
                             ("L4", self.l4, None) if only_l4 else ("both", self.a100, self.l4))
            self.assertEqual(args.remaining_approved_cu, Decimal(5))
            self.assertIs(initial, before)
            self.assertIs(previous, after)
            self.assertEqual(colab.headers["Authorization"], "Bearer synthetic-refreshed")
            self.assertEqual(colab.headers["X-Goog-User-Project"], "synthetic-project")
            return gpu_passed

        def open_receipt(path, mode, **kwargs):
            self.assertEqual(mode, "x")
            if path in self.receipts:
                raise FileExistsError
            self.receipts[path] = MemoryEvidence()
            return self.receipts[path]

        with (
            patch.object(qa.run_live, "load_probe", return_value=probe),
            patch.object(qa.run_live, "inspect_profile", return_value=True),
            patch.object(Path, "open", autospec=True, side_effect=open_receipt),
            patch.object(probe.requests, "Session", side_effect=[contextlib.nullcontext(cpu_http),
                                                                 contextlib.nullcontext(gpu_http)]),
            patch.object(probe, "run_cpu", side_effect=run_cpu),
            patch.object(probe, "cleanup", side_effect=cleanup),
            patch.object(qa.check_expiry, "authorize_offline", return_value=access) as authorize,
            patch.object(qa, "observe_expiry", side_effect=bridge),
            patch.object(qa, "refresh_control"),
            patch.object(qa, "meter_checkpoint", side_effect=[before, after]),
            patch.object(gpu_inventory, "run_inventory", side_effect=run_gpu) as gpu,
            patch.object(qa.sys.stdin, "isatty", return_value=True),
            patch.dict(qa.sys.modules, {"paramiko": SimpleNamespace(__version__="5.1.0"),
                                        "websocket": Mock(__version__="1.9.2")}),
            patch.dict(qa.os.environ, {"COLAB_DESKTOP_LOGIN_HINT": "synthetic-user@example.test"}),
            patch("builtins.input", return_value="synthetic-id"),
            patch.object(qa.run_live.getpass, "getpass", return_value="synthetic-secret"),
        ):
            gpu_cli = ["--l4-run-id", str(self.l4)] if only_l4 else ["--gpu-run-ids", str(self.a100), str(self.l4)]
            consent_cli = ["--reuse-google-consent"] if reuse_consent else []
            code = qa.main(["--in-flight", *gpu_cli, *consent_cli, "--cpu-approved-cu", "2",
                            "--remaining-approved-cu", "5", "--quota-project", "synthetic-project",
                            "--probe-sha256", self.digest, "--evidence-dir", str(self.evidence), "--run-id", str(self.cpu)])
        self.assertEqual(access.token, "")
        self.assertEqual(access.refresh_token, "")
        consent = {"reuse_google_consent": True, "login_hint": "synthetic-user@example.test", "deadline": 130} if reuse_consent else {}
        authorize.assert_called_once_with(probe, cpu_http, "synthetic-id", "synthetic-secret", **consent)
        ready = cpu_released and idle_rate == 0
        self.assertEqual(gpu.call_count, int(ready))
        self.assertEqual(gpu_http.request.call_count, int(ready))
        return code

    def test_one_authorization_and_two_independent_receipts(self):
        self.assertEqual(self.call_serial(), 0)
        self.assertEqual(self.rows(self.a100)[-1]["stage"], "gpu_live_final")
        self.assertTrue(self.rows(self.a100)[-1]["ok"])
        self.assertNotIn("gpu_handoff", [row["stage"] for row in self.rows(self.cpu)])
        self.assertNotIn("synthetic-", self.output.getvalue())

    def test_gpu_failure_preserves_cpu_success_and_separate_serial_failure(self):
        self.assertEqual(self.call_serial(gpu_passed=False), 1)
        self.assertTrue(self.rows(self.cpu)[-1]["ok"])
        self.assertFalse(self.rows(self.a100)[-1]["ok"])
        serial = [json.loads(line) for line in self.output.getvalue().splitlines()][-1]
        self.assertEqual(serial, {"stage": "colab_serial_final", "ok": False, "cpu_ok": True,
                                  "gpu_phase_started": True, "gpu_ok": False})

    def test_nonzero_idle_rate_blocks_gpu(self):
        self.assertEqual(self.call_serial(idle_rate=1), 1)
        self.assertTrue(self.rows(self.cpu)[-1]["ok"])
        self.assertNotIn(self.evidence / f"live-{self.a100.hex}.ndjson", self.receipts)

    def test_unconfirmed_cpu_release_blocks_gpu(self):
        self.assertEqual(self.call_serial(cpu_released=False), 1)
        self.assertNotIn(self.evidence / f"live-{self.a100.hex}.ndjson", self.receipts)

    def test_only_l4_runs_after_failed_synthetic_cpu_and_confirmed_release(self):
        self.assertEqual(self.call_serial(only_l4=True, in_flight_ok=False), 1)
        self.assertEqual(self.rows(self.cpu)[-1]["cpu_cleanup"], "released")
        self.assertFalse(self.rows(self.cpu)[-1]["ok"])
        self.assertTrue(self.rows(self.l4)[-1]["ok"])
        self.assertNotIn(self.evidence / f"live-{self.a100.hex}.ndjson", self.receipts)

    def test_silent_browser_grant_and_l4_report_prior_oauth_expiry_as_not_repeated(self):
        self.assertEqual(self.call_serial(only_l4=True, reuse_consent=True), 0)
        cpu = next(row for row in self.rows(self.cpu) if row["stage"] == "combined_expiry_summary")
        self.assertEqual(cpu["oauth_expiry_check"], "not_repeated")
        self.assertFalse(cpu["oauth_expiry_verified"])
        self.assertTrue(self.rows(self.l4)[-1]["ok"])
        self.assertNotIn("synthetic-user@example.test", self.output.getvalue())

    def test_delayed_cpu_usage_can_exhaust_budget_before_a100(self):
        args = SimpleNamespace(gpu="both", run_id=self.a100, second_run_id=self.l4, shape=None,
                               usage_dir=self.evidence, remaining_approved_cu=Decimal(5))
        paid, released, fresh = self.usage("200", 0), self.usage("199", 10), self.usage("195", 20)
        with (patch.object(gpu_inventory, "idle_sample", return_value=fresh),
              patch.object(gpu_inventory, "check_available") as eligible):
            with self.assertRaisesRegex(self.probe.ProbeError, "NO_APPROVED_CU_REMAINING"):
                gpu_inventory.run_inventory(self.probe, Mock(), args, initial=paid, previous=released)
            eligible.assert_not_called()

    def test_reused_cpu_usage_timestamp_blocks_a100(self):
        args = SimpleNamespace(gpu="both", run_id=self.a100, second_run_id=self.l4, shape=None,
                               usage_dir=self.evidence, remaining_approved_cu=Decimal(5))
        paid, released = self.usage("200", 0), self.usage("199", 10)
        with (patch.object(gpu_inventory, "idle_sample", return_value=released),
              patch.object(gpu_inventory, "check_available") as eligible):
            with self.assertRaisesRegex(self.probe.ProbeError, "BASELINE_CONFLICTS_WITH_PREVIOUS_GPU"):
                gpu_inventory.run_inventory(self.probe, Mock(), args, initial=paid, previous=released)
            eligible.assert_not_called()

    def test_ineligible_a100_allows_l4_to_use_shared_initial_balance(self):
        args = SimpleNamespace(gpu="both", run_id=self.a100, second_run_id=self.l4, shape=None,
                               usage_dir=self.evidence, remaining_approved_cu=Decimal(5))
        paid, released = self.usage("200", 0), self.usage("199", 10)
        before_a100, before_l4 = self.usage("198.8", 20), self.usage("198.6", 30)
        after_l4 = self.usage("198", 40)
        colab = Mock()
        spec = {"accelerator": "L4"}
        with (patch.object(gpu_inventory, "idle_sample", side_effect=[before_a100, before_l4]),
              patch.object(gpu_inventory, "check_available", side_effect=[
                  self.probe.ProbeError("gpu_specs", "GPU_SPEC_NOT_ELIGIBLE"), spec,
              ]), patch.object(gpu_inventory, "run_one", return_value=(after_l4, True)) as allocate):
            passed = gpu_inventory.run_inventory(self.probe, colab, args, initial=paid, previous=released)
        self.assertFalse(passed)
        allocate.assert_called_once_with(self.probe, colab, self.l4, spec,
                                         self.evidence / f"usage-{self.l4.hex}.json", paid, before_l4,
                                         Decimal(5), None)
        report = [json.loads(line) for line in self.output.getvalue().splitlines()][-1]
        self.assertEqual(report, {"stage": "gpu_inventory_series", "ok": False, "released_gpus": 1,
                                  "unavailable_gpus": ["A100"], "observed_cu": 2.0,
                                  "observed_cu_includes_cpu": True})


if __name__ == "__main__":
    unittest.main()
