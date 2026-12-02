from contextlib import redirect_stderr
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from hashlib import sha256
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import check_comfy_followup as qa
from check_proxy_expiry import SOURCE
import run_live


class FollowupTests(unittest.TestCase):
    def setUp(self):
        source = Path(__file__).with_name("probe.py")
        self.probe = run_live.load_probe(source, sha256(source.read_bytes()).hexdigest())
        self.probe.emit = Mock()
        self.now = datetime.now(timezone.utc) - timedelta(seconds=60)
        self.cpu, self.a100, self.l4 = (uuid4() for _ in range(3))
        self.folder = Path("mock-followup-evidence")
        self.args = SimpleNamespace(run_id=self.cpu, evidence_dir=self.folder, quota_project="synthetic-project",
                                    probe_file=Path("synthetic-probe.py"), probe_sha256="0" * 64)
        self.settings = SimpleNamespace(cpu_approved_cu=Decimal("0.5"), remaining_approved_cu=Decimal("1.2"),
                                        long_run_id=None)

    def reading(self, checkpoint, balance, seconds, *, sessions=0):
        return {"stage": "usage_checkpoint", "checkpoint": checkpoint, "measurement_source": SOURCE,
                "balance_cu": balance, "cu_per_hour": 0, "active_sessions": sessions,
                "captured_at": (self.now + timedelta(seconds=seconds)).isoformat()}

    def cpu_rows(self, *, released=True, protocol_ok=False, after_sessions=0):
        rows = [{"stage": "cpu_gate", "ok": True, "quota_header": True}, self.reading("before", 200, 0)]
        if released:
            rows.extend([{"stage": "delete_readback", "ok": True, "http_status": 404},
                         self.reading("after", 199.8, 10, sessions=after_sessions),
                         {"stage": "comfy_usage_delta", "ok": True, "observed_cu": 0.2}])
        return rows + [{"stage": "comfy_cloud_result", "protocol_verified": protocol_ok,
                        "original_runtime_released": released, "metering_complete": released},
                       {"stage": "live_final", "cpu_attempted": True, "ok": protocol_ok,
                        "cpu_cleanup": "released" if released else "unconfirmed"}]

    def gpu_rows(self, card, *, before=199.7, after=199.4, start=20, check_ok=False, released=True):
        run_id = self.a100 if card == "A100" else self.l4
        rows = [{"stage": "gpu_inventory_start", "gpu": card, "run_id": str(run_id)}, self.reading("before", before, start)]
        if released:
            rows.extend([{"stage": "delete_readback", "ok": True, "http_status": 404},
                         self.reading("after", after, start + 5),
                         {"stage": "gpu_usage_delta", "gpu": card, "ok": True}])
        return rows + [{"stage": "gpu_inventory_final", "gpu": card, "ok": check_ok, "released": released},
                       {"stage": "gpu_live_final", "ok": check_ok, "evidence_writable": True}]

    def exercise(self, cpu, cards, selected, *, cpu_exit=1, long_exit=0):
        probe = self.probe
        access = qa.check_expiry.Access("synthetic-client", "synthetic-secret", "synthetic-refresh", "synthetic-token", 1e12)
        http = Mock()
        evidence = io.StringIO()
        tracked = {}
        launched = []

        def record(run_id, rows):
            tracked[qa.receipt_path(self.folder, run_id)] = ("\n".join(json.dumps(row) for row in rows) + "\n").encode()

        def run_cpu(configured, args, audit):
            self.assertIs(audit, evidence)
            self.assertEqual(configured.authorize(http, "synthetic-client", "synthetic-secret"), "synthetic-token")
            record(args.run_id, cpu)
            return cpu_exit

        def run_gpu(configured, args, session):
            self.assertIs(configured, probe)
            self.assertIs(session["access"], access)
            self.assertEqual(session["quota_project"], "synthetic-project")
            self.assertEqual(args.remaining_approved_cu, self.settings.remaining_approved_cu)
            self.assertIsNone(args.second_run_id)
            launched.append((args.gpu, session["cpu_before"].balance, session["cpu_after"].balance))
            rows, result = cards[args.gpu]
            record(args.run_id, rows)
            return result

        def open_audit(path, mode):
            self.assertEqual(mode, "rb")
            return io.BytesIO(tracked[path])

        def run_long(argv, *, borrowed_access, prior_usage):
            self.assertIs(run_live.run, run_cpu)
            self.assertIs(borrowed_access, access)
            self.assertEqual(argv[0:3], ["--in-flight", "--run-id", str(self.settings.long_run_id)])
            self.assertEqual(argv[-2:], ["--remaining-approved-cu", "1.2"])
            initial, latest = prior_usage
            launched.append(("long", initial.balance, latest.balance))
            return long_exit

        authorize = probe.authorize
        original_run = run_live.run
        with (patch.object(Path, "open", autospec=True, side_effect=open_audit),
              patch.object(qa.check_expiry, "authorize_offline", return_value=access) as once,
              patch.object(qa.check_proxy_expiry, "main", side_effect=run_long),
              patch.object(qa, "run_gpu_followup", side_effect=run_gpu)):
            result = qa.run_followup(probe, self.args, evidence, self.settings, selected, run_cpu)
        once.assert_called_once_with(probe, http, "synthetic-client", "synthetic-secret")
        self.assertIs(probe.authorize, authorize)
        self.assertIs(run_live.run, original_run)
        self.assertEqual((access.token, access.refresh_token, access.client_secret), ("", "", ""))
        self.assertNotIn("synthetic-secret", str(probe.emit.call_args_list))
        return result, launched

    def test_cpu_protocol_failure_can_continue_to_only_pending_l4(self):
        result, calls = self.exercise(self.cpu_rows(), {"L4": (self.gpu_rows("L4", check_ok=True), 0)},
                                      (("L4", self.l4),))
        self.assertEqual(result, 1)
        self.assertEqual(calls, [("L4", Decimal(200), Decimal("199.8"))])
        self.probe.emit.assert_any_call("comfy_followup_final", ok=False, cpu_exit_code=1,
                                         cpu_safe_release_verified=True,
                                         gpu_results=[{"gpu": "L4", "exit_code": 0, "receipt_confirmed": True}])

    def test_second_card_follows_safe_business_failure_with_shared_initial_balance(self):
        result, calls = self.exercise(self.cpu_rows(protocol_ok=True), {
            "A100": (self.gpu_rows("A100"), 1),
            "L4": (self.gpu_rows("L4", before=199.3, after=199.1, start=35, check_ok=True), 0),
        }, (("A100", self.a100), ("L4", self.l4)), cpu_exit=0)
        self.assertEqual(result, 1)
        self.assertEqual(calls, [("A100", Decimal(200), Decimal("199.8")), ("L4", Decimal(200), Decimal("199.4"))])

    def test_a100_ineligible_without_allocation_allows_l4(self):
        unavailable = [{"stage": "gpu_inventory_start", "gpu": "A100", "run_id": str(self.a100)},
            self.reading("before", 199.7, 20), {"stage": "gpu_inventory_unavailable", "gpu": "A100",
            "code": "GPU_SPEC_NOT_ELIGIBLE", "allocation_attempted": False},
            {"stage": "gpu_live_final", "ok": False, "evidence_writable": True}]
        result, calls = self.exercise(self.cpu_rows(protocol_ok=True), {
            "A100": (unavailable, 1),
            "L4": (self.gpu_rows("L4", before=199.6, after=199.5, start=25, check_ok=True), 0),
        }, (("A100", self.a100), ("L4", self.l4)), cpu_exit=0)
        self.assertEqual(result, 1)
        self.assertEqual(calls[-1], ("L4", Decimal(200), Decimal("199.7")))

    def test_a100_direct_rejection_with_exact_absence_and_idle_after_allows_l4(self):
        absent = [{"stage": "gpu_inventory_start", "gpu": "A100", "run_id": str(self.a100)},
                  self.reading("before", 199.7, 20),
                  {"stage": "gpu_create_rejected_readback", "gpu": "A100", "ok": True,
                   "http_status": 404, "create_http_status": 429},
                  self.reading("after", 199.7, 25),
                  {"stage": "gpu_create_final_readback", "gpu": "A100", "ok": True, "http_status": 404},
                  {"stage": "gpu_usage_delta", "gpu": "A100", "ok": True},
                  {"stage": "gpu_inventory_final", "gpu": "A100", "released": False, "allocation_absent": True},
                  {"stage": "gpu_live_final", "ok": False, "evidence_writable": True}]
        _, calls = self.exercise(self.cpu_rows(protocol_ok=True), {
            "A100": (absent, 1), "L4": (self.gpu_rows("L4", before=199.6, after=199.5, start=30), 0),
        }, (("A100", self.a100), ("L4", self.l4)), cpu_exit=0)
        self.assertEqual(calls[-1], ("L4", Decimal(200), Decimal("199.7")))

    def test_reuses_memory_grant_for_long_after_selected_short_work(self):
        self.settings.long_run_id = uuid4()
        result, calls = self.exercise(self.cpu_rows(), {"L4": (self.gpu_rows("L4", check_ok=True), 0)},
                                      (("L4", self.l4),))
        self.assertEqual(result, 1)
        self.assertEqual(calls, [("L4", Decimal(200), Decimal("199.8")),
                                 ("long", Decimal(200), Decimal("199.4"))])
        self.assertEqual(self.probe.emit.call_args.kwargs["inflight_exit_code"], 0)

    def test_optional_long_blocks_on_uncertain_cpu_and_accepts_no_gpu(self):
        self.settings.long_run_id = uuid4()
        self.assertEqual(self.exercise(self.cpu_rows(released=False), {}, ()), (1, []))
        self.assertEqual(self.exercise(self.cpu_rows(protocol_ok=True), {}, (), cpu_exit=0),
                         (0, [("long", Decimal(200), Decimal("199.8"))]))

    def test_uncertain_cpu_release_or_nonempty_ui_blocks_any_gpu(self):
        for cpu in (self.cpu_rows(released=False), self.cpu_rows(after_sessions=1)):
            with self.subTest(cpu=cpu):
                self.assertEqual(self.exercise(cpu, {}, (("A100", self.a100),)), (1, []))

    def test_unconfirmed_a100_release_blocks_l4(self):
        result, calls = self.exercise(self.cpu_rows(protocol_ok=True), {"A100": (self.gpu_rows("A100", released=False), 1)},
                                      (("A100", self.a100), ("L4", self.l4)), cpu_exit=0)
        self.assertEqual(result, 1)
        self.assertEqual([card for card, _, _ in calls], ["A100"])

    def test_total_budget_exhausted_after_a100_blocks_l4(self):
        result, calls = self.exercise(self.cpu_rows(protocol_ok=True), {"A100": (self.gpu_rows("A100", after=198.8), 1)},
                                      (("A100", self.a100), ("L4", self.l4)), cpu_exit=0)
        self.assertEqual(result, 1)
        self.assertEqual([card for card, _, _ in calls], ["A100"])
        self.assertEqual(self.probe.emit.call_args.kwargs["code"], "NO_APPROVED_CU_REMAINING")

    def test_operator_interruption_never_starts_gpu(self):
        self.assertEqual(self.exercise(self.cpu_rows(), {}, (("A100", self.a100),), cpu_exit=130), (130, []))

    def test_combined_exit_succeeds_when_requested_phases_are_verified(self):
        result, calls = self.exercise(self.cpu_rows(protocol_ok=True), {"L4": (self.gpu_rows("L4", check_ok=True), 0)},
                                      (("L4", self.l4),), cpu_exit=0)
        self.assertEqual(result, 0)
        self.assertEqual([card for card, _, _ in calls], ["L4"])

    def test_cli_passes_only_cpu_subbudget_to_existing_comfy_entry(self):
        original_run = run_live.run
        with patch.object(qa.check_comfy_cloud, "main", return_value=7) as cpu:
            result = qa.main(["--gpu", "L4", "--gpu-run-id", str(self.l4), "--remaining-approved-cu", "1.2",
                              "--cpu-approved-cu", "0.5", "--max-seconds", "300"])
        self.assertEqual(result, 7)
        cpu.assert_called_once_with(["--max-seconds", "300", "--remaining-approved-cu", "0.5"])
        self.assertIs(run_live.run, original_run)

    def test_cli_does_not_default_to_a_budget_or_to_both_cards(self):
        with redirect_stderr(io.StringIO()), patch.object(qa.check_comfy_cloud, "main") as cpu:
            with self.assertRaises(SystemExit):
                qa.main([])
        cpu.assert_not_called()

    def test_cli_accepts_explicit_or_default_no_gpu_with_optional_long(self):
        for gpu in ([], ["--gpu", "none"]):
            with patch.object(qa.check_comfy_cloud, "main", return_value=0) as cpu:
                result = qa.main([*gpu, "--long-run-id", str(uuid4()), "--remaining-approved-cu", "1.2",
                                  "--cpu-approved-cu", "0.5"])
            self.assertEqual(result, 0)
            cpu.assert_called_once_with(["--remaining-approved-cu", "0.5"])


if __name__ == "__main__":
    unittest.main()
