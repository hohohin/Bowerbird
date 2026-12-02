import contextlib
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

import check_p0_gpus as qa


def response(payload=None, status=200):
    return SimpleNamespace(status_code=status, json=lambda: payload)


class MemoryReceipt(io.StringIO):
    def __exit__(self, *_):
        return False


class P0Tests(unittest.TestCase):
    def setUp(self):
        self.probe, self.live, self.oauth, self.meter, self.inventory = qa.reviewed_modules()
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))

    def test_complete_json_has_no_terminal_prompts_and_wrong_project_is_rejected(self):
        client = "1234-synthetic.apps.googleusercontent.com"
[REDACTED: potential credential]
        with patch("builtins.input") as terminal:
            result = qa.desktop_client(self.probe, Mock(return_value=raw), Path("never-opened"), "qa-project",
                                       self.live.CLIENT_ID, self.live.CLIENT_SECRET)
            self.assertEqual(result, (client, "synthetic-value"))
            with self.assertRaisesRegex(self.probe.ProbeError, "DESKTOP_OAUTH_PROJECT_MISMATCH"):
                qa.desktop_client(self.probe, Mock(return_value=raw), Path("never-opened"), "another-project",
                                  self.live.CLIENT_ID, self.live.CLIENT_SECRET)
        terminal.assert_not_called()

    def test_only_explicit_goahead_and_explicit_provider_interaction_allow_one_browser_fallback(self):
        args = SimpleNamespace(interactive_offline=False, allow_interactive_fallback=True)
        browser = Mock()
        browser.authorize_offline.side_effect = [self.probe.ProbeError("oauth_callback", "interaction_required"), "approved"]
        with patch("builtins.input") as terminal:
            self.assertEqual(qa.authorize(self.probe, browser, Mock(), "dummy-id", "dummy-secret", args,
                                          "dummy@example.test"), "approved")
        terminal.assert_not_called()
        first, next_call = browser.authorize_offline.call_args_list
        self.assertTrue(first.kwargs["reuse_google_consent"])
        self.assertEqual(first.kwargs["login_hint"], "dummy@example.test")
        self.assertEqual(next_call.kwargs, {})
        self.assertNotIn("dummy", self.output.getvalue())

    def test_admin_policy_or_user_denial_does_not_open_second_browser(self):
        args = SimpleNamespace(interactive_offline=False, allow_interactive_fallback=True)
        for code in ("admin_policy_enforced", "access_denied", "CALLBACK_TIMEOUT"):
            browser = Mock()
            browser.authorize_offline.side_effect = self.probe.ProbeError("oauth_callback", code)
            with self.assertRaises(self.probe.ProbeError):
                qa.authorize(self.probe, browser, Mock(), "dummy-id", "dummy-secret", args, "dummy@example.test")
            browser.authorize_offline.assert_called_once()

    def test_free_account_stops_without_requesting_a_runtime(self):
        http = Mock()
        http.request.return_value = response({"tier": "SUBSCRIPTION_TIER_FREE"})
        with self.assertRaisesRegex(self.probe.ProbeError, "PAID_TIER_NOT_CONFIRMED"):
            qa.run_cards(self.probe, self.meter, self.inventory, http, SimpleNamespace(token="dummy-bearer"),
                         SimpleNamespace(quota_project="qa-project"))
        http.request.assert_called_once()
        self.assertEqual(http.request.call_args.args, ("GET", self.probe.COLAB + "/v1beta/subscription"))

    def execute_p0(self, *, ambiguous=False):
        folder = Path("synthetic-evidence")
        receipts = {}

        def open_receipt(path, mode, **_):
            if mode == "x":
                if path in receipts:
                    raise FileExistsError
                receipts[path] = MemoryReceipt()
                return receipts[path]
            if mode == "rb" and path in receipts:
                return io.BytesIO(receipts[path].getvalue().encode())
            raise FileNotFoundError
        a100, l4 = uuid4(), uuid4()
        args = SimpleNamespace(a100_run_id=a100, l4_run_id=l4, quota_project="qa-project",
                               evidence_dir=folder, remaining_approved_cu=Decimal(2))
        name_l4 = f"runtimes/bb-colab-phase0-{l4.hex}"
        a100_spec = self.inventory.requested_spec("A100", "standard")
        l4_spec = self.inventory.requested_spec("L4", "standard")
        responses = [response({"tier": "SUBSCRIPTION_TIER_PRO"}), response({}),
                     response({"runtimeSpecs": [{"key": a100_spec, "eligible": True}]}), response({}), response(status=404)]
        if ambiguous:
            responses.extend([response(status=503), response(status=429), response(status=404)])
        else:
            responses.extend([
                response({"name": "operations/a100", "done": True, "error": {"code": 9}}),
                response(status=404), response(status=404), response(status=404), response({}),
                response({"runtimeSpecs": [{"key": l4_spec, "eligible": True}]}), response({}), response(status=404),
                response({"name": "operations/l4", "done": True, "response": {"name": name_l4}}),
                response({"name": name_l4, "runtimeSpec": l4_spec}), response({}), response(status=404),
            ])
        http = Mock()
        http.request.side_effect = responses
        start = datetime.now(timezone.utc) - timedelta(seconds=30)
        samples = iter((Decimal("200"), Decimal("199.9"), Decimal("199.9"), Decimal("199.8"), Decimal("199.7")))
        steps = []

        def measure(probe, path, checkpoint, sessions, deadline):
            steps.append(checkpoint)
            assessed = self.meter.Usage(next(samples), Decimal(sessions), sessions, start + timedelta(seconds=len(steps)))
            probe.emit("usage_checkpoint", checkpoint=checkpoint, measurement_source=self.meter.SOURCE,
                       balance_cu=float(assessed.balance), cu_per_hour=float(assessed.rate), active_sessions=sessions,
                       captured_at=assessed.captured_at.isoformat())
            return assessed

        access = SimpleNamespace(token="dummy-bearer", deadline=1e12)
        with (patch.object(self.meter, "meter_checkpoint", side_effect=measure),
              patch.object(Path, "open", autospec=True, side_effect=open_receipt),
              patch.object(Path, "is_dir", return_value=True),
              patch.object(self.inventory, "read_inventory", return_value={"gpu_model": "L4", "gpu_memory_mib": 23034})):
            if ambiguous:
                with self.assertRaisesRegex(self.probe.ProbeError, "GPU_TERMINAL_OR_METERING_UNCONFIRMED"):
                    qa.run_cards(self.probe, self.meter, self.inventory, http, access, args)
            else:
                self.assertEqual(qa.run_cards(self.probe, self.meter, self.inventory, http, access, args), 1)
        posts = [call.kwargs["params"]["requestId"] for call in http.request.call_args_list if call.args[0] == "POST"]
        self.assertEqual(posts, [str(a100), str(a100)] if ambiguous else [str(a100), str(l4)])
        self.assertEqual(qa.receipt_path(folder, l4) in receipts, not ambiguous)
        self.assertNotIn("dummy-bearer", self.output.getvalue())
        if not ambiguous:
            self.assertIn('"terminal": "no_allocation"', self.output.getvalue())
            self.assertIn('"terminal": "released"', self.output.getvalue())
            self.assertEqual(steps, ["before", "after", "before", "active", "after"])

    def test_definite_a100_terminal_and_metering_allow_independent_l4(self):
        self.execute_p0()

    def test_lost_create_then_rejection_never_starts_l4(self):
        self.execute_p0(ambiguous=True)


if __name__ == "__main__":
    unittest.main()
