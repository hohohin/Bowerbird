from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import supplement_gpus as supplement


class ProbeError(Exception):
    def __init__(self, stage, code, http_status=None):
        self.stage, self.code, self.http_status = stage, code, http_status


def sample(stamp, balance, rate=0, sessions=0):
    return SimpleNamespace(captured_at=stamp, balance=Decimal(balance), rate=rate, sessions=sessions)


class SupplementTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime.now(timezone.utc)
        self.before = sample(self.now, "20")
        self.after = sample(self.now + timedelta(seconds=1), "19.95")
        self.l4_after = sample(self.now + timedelta(seconds=3), "19.55")
        self.args = SimpleNamespace(a100_run_id=uuid4(), l4_run_id=uuid4(), usage_dir=Path("."),
                                    remaining_approved_cu=Decimal("0.8"))
        self.probe = SimpleNamespace(ProbeError=ProbeError, DELETE_SECONDS=24, emit=Mock(), report_error=Mock())
        self.http = SimpleNamespace(hooks={"response": []})
[REDACTED: potential credential]
        self.gpu = SimpleNamespace(GPU_WINDOW_SECONDS=120, ACTIVE_READING_SECONDS=75,
                                  require_inputs=Mock(), check_available=Mock(return_value={"accelerator": "A100"}),
                                  run_one=Mock(return_value=(self.after, False)),
                                  metering=SimpleNamespace(METER_TIMEOUT=150, meter_checkpoint=Mock(return_value=self.before)),
                                  with_audit=lambda _probe, _settings, action: action(Mock()))

    def test_same_transport_and_cumulative_baseline_handed_off_after_closed_a100(self):
        with patch.object(supplement, "run_card", side_effect=[(0, (self.before, self.after, False)),
                                                             (0, (self.before, self.l4_after, True))]) as run:
            self.assertEqual(supplement.run_series(self.probe, self.gpu, self.colab, self.http, self.args), 0)
        run.assert_any_call(self.probe, self.gpu, self.colab, self.http, self.args, "A100", self.args.a100_run_id, None, None)
        run.assert_any_call(self.probe, self.gpu, self.colab, self.http, self.args, "L4", self.args.l4_run_id,
                            self.before, self.after)
        self.assertEqual(self.probe.emit.call_args.kwargs["observed_cumulative_cu"], 0.45)

    def test_stops_after_unclosed_a100_or_runs_only_l4_when_no_a100_requested(self):
        with patch.object(supplement, "run_card", return_value=(1, None)) as run:
            self.assertEqual(supplement.run_series(self.probe, self.gpu, self.colab, self.http, self.args), 1)
        self.assertEqual(run.call_count, 1)
        self.assertEqual(run.call_args.args[5], "A100")
        self.args.a100_run_id = None
        with patch.object(supplement, "run_card", return_value=(0, (self.before, self.l4_after, True))) as run:
            self.assertEqual(supplement.run_series(self.probe, self.gpu, self.colab, self.http, self.args), 0)
        self.assertEqual(run.call_count, 1)
        self.assertEqual(run.call_args.args[5], "L4")

    def test_stale_before_and_exhausted_cumulative_budget_do_not_allocate(self):
        for new_before in (self.after, sample(self.now + timedelta(seconds=2), "19.20")):
            with self.subTest(new_before=new_before):
                self.gpu.metering.meter_checkpoint.return_value = new_before
                status, result = supplement.run_card(self.probe, self.gpu, self.colab, self.http, self.args,
                                                     "L4", self.args.l4_run_id, self.before, self.after)
                self.assertEqual((status, result), (1, None))
        self.gpu.run_one.assert_not_called()

    def test_terminal_grpc9_requires_bound_response_and_two_404_around_official_idle(self):
        self.gpu.metering.meter_checkpoint.side_effect = [self.before, self.after]
        self.gpu.run_one.side_effect = ProbeError("create_operation", "GRPC_9")
        mock_capture = SimpleNamespace(runtime_id=f"bb-colab-phase0-{self.args.a100_run_id.hex}",
                                       failed_lro=True, capture=Mock())
        with patch.object(supplement, "A100ResponseAudit", return_value=mock_capture):
            status, result = supplement.run_card(self.probe, self.gpu, self.colab, self.http, self.args,
                                                 "A100", self.args.a100_run_id, None, None)
        self.assertEqual((status, result), (0, (self.before, self.after, False)))
        self.assertEqual(self.http.hooks["response"], [])
        self.assertEqual([call.args[1] for call in self.colab.runtime.call_args_list],
                         ["gpu_supplement_rejected_readback", "gpu_supplement_final_readback"])
        self.assertEqual(self.gpu.metering.meter_checkpoint.call_args.args[2:4], ("after", 0))
        mock_capture.failed_lro = False
        self.colab.runtime.reset_mock()
        self.gpu.metering.meter_checkpoint.side_effect = [self.before]
        with patch.object(supplement, "A100ResponseAudit", return_value=mock_capture):
            self.assertEqual(supplement.run_card(self.probe, self.gpu, self.colab, self.http, self.args,
                                                "A100", self.args.a100_run_id, None, None), (1, None))
        self.colab.runtime.assert_not_called()

    def test_final_settlement_rejects_excess_spend_live_session_and_wrong_timeline(self):
        for final in (sample(self.now + timedelta(seconds=2), "19.19"), self.before,
                      sample(self.now + timedelta(seconds=2), "19.99", sessions=1)):
            with self.subTest(final=final), self.assertRaises(ProbeError):
                supplement.verify_settlement(self.probe, self.before, self.before, final, Decimal("0.8"))

    def test_entry_authorizes_once_for_both_cards(self):
        argv = ["--stable-dir", ".", "--probe-sha256", "a" * 64, "--gpu-inventory-sha256", "b" * 64,
                "--quota-project", "synthetic-qa-project", "--oauth-desktop-json", "fixture-unused.json",
                "--usage-dir", ".", "--a100-run-id", str(self.args.a100_run_id), "--l4-run-id",
                str(self.args.l4_run_id), "--remaining-approved-cu", "0.8", "--approve-gpu-supplement"]
        runner = SimpleNamespace(desktop_credentials=Mock(return_value=("synthetic-id", "synthetic-secret")))
        session = Mock()
        session.__enter__ = Mock(return_value=self.http)
        session.__exit__ = Mock(return_value=None)
        self.probe.requests = SimpleNamespace(Session=Mock(return_value=session), __version__="2.32.5")
        self.probe.Colab = Mock(return_value=self.colab)
        self.colab.call = Mock()
        self.probe.json_object = Mock(return_value={"tier": "SUBSCRIPTION_TIER_PRO"})
        self.gpu.positive_cu = Decimal
        websocket = SimpleNamespace(__version__="1.9.2", enableTrace=Mock())
        with (patch.dict(supplement.sys.modules, {"websocket": websocket}),
              patch.object(supplement.sys.stdin, "isatty", return_value=True),
              patch.object(supplement, "load_stable", return_value=(runner, self.probe)),
              patch.object(supplement, "load_gpu", return_value=self.gpu),
              patch.object(supplement, "authorize_at_local_start", return_value="synthetic-access") as auth,
              patch.object(supplement, "run_series", return_value=0) as run):
            self.assertEqual(supplement.main(argv), 0)
        auth.assert_called_once_with(self.probe, self.http, "synthetic-id", "synthetic-secret", 18768)
        self.probe.Colab.assert_called_once_with(self.http, "synthetic-access", "synthetic-qa-project")
        run.assert_called_once()


if __name__ == "__main__":
    unittest.main()
