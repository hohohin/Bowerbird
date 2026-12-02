"""Offline acceptance for the Phase 0 GPU inventory."""

import contextlib
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import io
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
import uuid

import gpu_inventory
import probe
from test_probe import NAME, RUN_ID, response, runtime


L4 = {"variant": "VARIANT_GPU", "accelerator": "L4", "shape": "SHAPE_STANDARD"}
A100 = {**L4, "accelerator": "A100"}
SECOND_ID = uuid.UUID("ba4d3888-9bc9-4f50-920a-72c13156df4d")
SECOND_NAME = f"runtimes/bb-colab-phase0-{SECOND_ID.hex}"
HARDWARE = {"gpu_model": "NVIDIA L4", "gpu_memory_mib": 23034,
            "ram_total_bytes": 16_000_000_000, "ram_available_bytes": 15_000_000_000,
            "disk_available_bytes": 60_000_000_000}
ORIGIN = datetime(2026, 11, 30, tzinfo=timezone.utc)


def readings(balance, rate=0, sessions=0, seconds=0):
    return gpu_inventory.metering.Usage(Decimal(balance), Decimal(rate), sessions, ORIGIN + timedelta(seconds=seconds))


def arguments(**overrides):
    defaults = {"gpu": "L4", "shape": "standard", "run_id": RUN_ID, "second_run_id": None,
                "remaining_approved_cu": Decimal(2), "usage_dir": Path(".")}
    return SimpleNamespace(**{**defaults, **overrides})


def kernel_content(fields):
    return {"status": "ok", "user_expressions": {
        "inventory": {"status": "ok", "data": {"text/plain": repr(fields)}},
    }}


def allocation_replies(spec, name, *, assigned=None):
    created = {**runtime(name=name), "runtimeSpec": spec}
    return [
        response({"runtimeSpecs": [{"key": spec, "eligible": True}]}), response({}),
        response(status=404), response({"done": True, "response": created}),
        response({**created, "runtimeSpec": assigned or spec}), response({}), response(status=404),
    ]


class MemoryEvidence(io.StringIO):
    def __exit__(self, *_exc):
        return False


class GpuInventoryTests(unittest.TestCase):
    def setUp(self):
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))

    @patch("builtins.input")
    @patch.object(probe.sys.stdin, "isatty", return_value=True)
    def test_main_budget_above_total_ceiling_rejected_before_oauth(self, _tty, operator_input):
        evidence = MemoryEvidence()
        with (patch.object(Path, "open", autospec=True, return_value=evidence),
              patch.dict(probe.sys.modules, {"websocket": Mock()})):
            outcome = probe.main([
                "gpu-inventory", "--omit-quota-project", "--gpu", "A100", "--run-id", str(RUN_ID),
                "--remaining-approved-cu", "101", "--usage-dir", ".",
            ])
        records = [json.loads(line) for line in evidence.getvalue().splitlines()]
        self.assertEqual(outcome, 1)
        operator_input.assert_not_called()
        self.assertEqual(next(row["code"] for row in records if row["stage"] == "gpu_budget"),
                         "ABOVE_EXPERIMENT_CEILING")
        self.assertEqual(records[-1]["stage"], "gpu_live_final")
        self.assertFalse(records[-1]["ok"])

    def test_audit_flushes_stage_only_and_refuses_existing_receipt(self):
        settings = arguments()
        evidence = MemoryEvidence()
        with patch.object(evidence, "flush", wraps=evidence.flush) as flush:
            def action(require_audit):
                print("Unstructured console text remains on the console.")
                require_audit()
                probe.emit("usage_checkpoint_wait", checkpoint="active")
                written = [json.loads(line) for line in evidence.getvalue().splitlines()]
                self.assertEqual(written[-1], {"stage": "usage_checkpoint_wait", "checkpoint": "active"})
                self.assertEqual(flush.call_count, 2)
                return 0

            with patch.object(Path, "open", autospec=True,
                              side_effect=[evidence, FileExistsError]) as open_ledger:
                self.assertEqual(gpu_inventory.with_audit(probe, settings, action), 0)
                receipt = evidence.getvalue()
                self.assertNotIn("Unstructured", receipt)
                duplicate = Mock()
                self.assertEqual(gpu_inventory.with_audit(probe, settings, duplicate), 2)
                duplicate.assert_not_called()
                self.assertEqual(evidence.getvalue(), receipt)
                ledger = settings.usage_dir / f"live-{RUN_ID.hex}.ndjson"
                self.assertEqual([call.args for call in open_ledger.call_args_list],
                                 [(ledger, "x"), (ledger, "x")])
    def test_both_requires_two_distinct_ids(self):
        for settings in (arguments(gpu="both"), arguments(gpu="both", second_run_id=RUN_ID),
                         arguments(gpu="L4", second_run_id=SECOND_ID)):
            with self.assertRaises(probe.ProbeError) as raised:
                gpu_inventory.require_inputs(probe, settings)
            self.assertEqual(raised.exception.code, "INVALID_SERIAL_RUN_IDS")

    def test_preflight_rejects_wrong_shape_and_other_sessions(self):
        for replies, expected in (
            ([response({"runtimeSpecs": [{"key": {**L4, "shape": "SHAPE_HIGHMEM"}, "eligible": True}]})],
             "GPU_SPEC_NOT_ELIGIBLE"),
            ([response({"runtimeSpecs": [{"key": L4, "eligible": True}]}),
              response({"runtimes": [{"name": "runtimes/another-user-runtime"}]})],
             "ACCOUNT_RUNTIME_STATE_NOT_EMPTY"),
            ([response({"runtimeSpecs": [{"key": L4, "eligible": True}]}),
              response({"nextPageToken": "token"})],
             "ACCOUNT_RUNTIME_STATE_NOT_EMPTY"),
        ):
            with self.subTest(expected=expected):
                http = Mock()
                http.request.side_effect = replies
                with self.assertRaises(probe.ProbeError) as raised:
                    gpu_inventory.check_available(probe, probe.Colab(http, "qa-token", None), "L4", "standard")
                self.assertEqual(raised.exception.code, expected)
                self.assertTrue(all(call.args[0] == "GET" for call in http.request.call_args_list))
        self.assertNotIn("another-user-runtime", self.output.getvalue())

    def test_unpinned_shape_selects_eligible_highmem_and_records_choice(self):
        highmem = {**A100, "shape": "SHAPE_HIGHMEM"}
        http = Mock()
        http.request.side_effect = [
            response({"runtimeSpecs": [{"key": A100, "eligible": False}, {"key": highmem, "eligible": True}]}),
            response({}),
        ]
        spec = gpu_inventory.check_available(probe, probe.Colab(http, "qa-token", None), "A100", None)
        self.assertEqual(spec, highmem)
        self.assertIn('"selected_shape": "highmem"', self.output.getvalue())

    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    def test_explicitly_ineligible_a100_allows_l4_and_reports_incomplete(self, _inventory):
        http = Mock()
        http.request.side_effect = [
            response({"runtimeSpecs": [{"key": A100, "eligible": False}]}),
            *allocation_replies(L4, SECOND_NAME),
        ]
        samples = [
            readings("200"), readings("200", seconds=10), readings("199.9", 5, 1, 20),
            readings("199.8", seconds=30),
        ]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples):
            passed = gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                                   arguments(gpu="both", second_run_id=SECOND_ID))
        calls = [call for call in http.request.call_args_list if call.args[0] == "POST"]
        self.assertEqual(len(calls), 1)
        self.assertEqual(calls[0].kwargs["json"], {"runtimeSpec": L4})
        self.assertEqual(calls[0].kwargs["params"]["requestId"], str(SECOND_ID))
        self.assertFalse(passed)
        report = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertIn({"stage": "gpu_inventory_unavailable", "ok": False, "gpu": "A100",
                       "code": "GPU_SPEC_NOT_ELIGIBLE", "allocation_attempted": False}, report)
        self.assertIn({"stage": "gpu_inventory_series", "ok": False, "released_gpus": 1,
                       "unavailable_gpus": ["A100"], "observed_cu": 0.2}, report)
    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    def test_one_gpu_is_metered_then_released_by_original_id(self, read_inventory):
        http = Mock()
        http.request.side_effect = allocation_replies(L4, NAME)
        samples = [readings("200"), readings("199.9", 6, 1, 10), readings("199.7", seconds=20)]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples) as meter:
            gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None), arguments())
        self.assertEqual([call.args[2:4] for call in meter.call_args_list],
                         [("before", 0), ("active", 1), ("after", 0)])
        requests = http.request.call_args_list
        self.assertEqual([call.args[0] for call in requests], ["GET", "GET", "GET", "POST", "GET", "DELETE", "GET"])
        self.assertEqual(requests[3].kwargs["json"], {"runtimeSpec": L4})
        self.assertEqual(requests[3].kwargs["params"], {"requestId": str(RUN_ID), "runtimeId": NAME.split("/")[1]})
        self.assertEqual(requests[5].args, ("DELETE", probe.COLAB + "/v1beta/" + NAME))
        read_inventory.assert_called_once()
        evidence = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertIn({"stage": "gpu_inventory_final", "ok": True, "gpu": "L4", "released": True}, evidence)
        self.assertIn({"stage": "gpu_inventory_series", "ok": True, "released_gpus": 1, "unavailable_gpus": [], "observed_cu": 0.3}, evidence)

    @patch.object(gpu_inventory, "read_inventory")
    def test_wrong_runtime_spec_never_executes_and_releases_owned_allocation(self, read_inventory):
        http = Mock()
        http.request.side_effect = allocation_replies(L4, NAME, assigned=A100)
        samples = [readings("200"), readings("199.7", seconds=20)]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples) as meter:
            with self.assertRaises(probe.ProbeError) as raised:
                gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None), arguments())
        self.assertEqual(raised.exception.code, "UNEXPECTED_RUNTIME_SPEC")
        read_inventory.assert_not_called()
        self.assertEqual([call.args[2] for call in meter.call_args_list], ["before", "after"])
        self.assertEqual(http.request.call_args_list[-2].args, ("DELETE", probe.COLAB + "/v1beta/" + NAME))
        self.assertIn("delete_readback", self.output.getvalue())

    @patch.object(gpu_inventory, "read_inventory")
    def test_invalid_active_sample_still_releases_and_prevents_second_gpu(self, read_inventory):
        cases = (
            (readings("200", 0, 1, 10), "OFFICIAL_ACTIVE_RATE_NONPOSITIVE"),
            (readings("199.9", 50_000, 1, 10), "APPROVED_CU_LIMIT"),
            (probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE"), "OFFICIAL_READING_UNAVAILABLE"),
            (probe.ProbeError("usage_checkpoint", "OTHER_SESSIONS_ACTIVE"), "OTHER_SESSIONS_ACTIVE"),
        )
        for reading, expected in cases:
            with self.subTest(expected=expected):
                http = Mock()
                http.request.side_effect = allocation_replies(A100, NAME)
                samples = [readings("200"), reading, readings("199.7", seconds=20)]
                with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples) as meter:
                    with self.assertRaises(probe.ProbeError) as raised:
                        gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                                    arguments(gpu="both", second_run_id=SECOND_ID))
                self.assertEqual(raised.exception.code, expected)
                self.assertEqual([call.args[2] for call in meter.call_args_list], ["before", "active", "after"])
                self.assertEqual(http.request.call_args_list[-2].args, ("DELETE", probe.COLAB + "/v1beta/" + NAME))
                read_inventory.assert_not_called()

    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    def test_two_gpus_use_serial_release_and_one_running_budget(self, _inventory):
        http = Mock()
        http.request.side_effect = allocation_replies(A100, NAME) + allocation_replies(L4, SECOND_NAME)
        samples = [
            readings("200"), readings("199.9", 5, 1, 10), readings("199.8", seconds=20),
            readings("199.7", seconds=21), readings("199.6", 5, 1, 30), readings("199.5", seconds=40),
        ]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples) as meter:
            gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                        arguments(gpu="both", second_run_id=SECOND_ID))
        requests = http.request.call_args_list
        self.assertEqual([index for index, call in enumerate(requests) if call.args[0] == "DELETE"], [5, 12])
        self.assertEqual([index for index, call in enumerate(requests) if call.args[0] == "POST"], [3, 10])
        self.assertEqual([call.args[1].stem for call in meter.call_args_list],
                         [f"usage-{RUN_ID.hex}"] * 3 + [f"usage-{SECOND_ID.hex}"] * 3)
        records = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertIn({"stage": "gpu_inventory_series", "ok": True, "released_gpus": 2, "unavailable_gpus": [], "observed_cu": 0.5}, records)

    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    def test_direct_create_rejection_can_continue_only_after_exact_and_official_absence(self, _inventory):
        http = Mock()
        http.request.side_effect = [
            response({"runtimeSpecs": [{"key": A100, "eligible": True}]}), response({}), response(status=404),
            response({"error": {"status": "RESOURCE_EXHAUSTED"}}, status=429), response(status=404),
            response(status=404), response(status=404), *allocation_replies(L4, SECOND_NAME),
        ]
        samples = [readings("200"), readings("200", seconds=10), readings("200", seconds=15),
                   readings("199.9", 5, 1, 20), readings("199.8", seconds=30)]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples):
            self.assertFalse(gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                                         arguments(gpu="both", second_run_id=SECOND_ID)))
        requests = http.request.call_args_list
        self.assertEqual([call.args for call in requests if call.args[0] == "DELETE"],
                         [("DELETE", probe.COLAB + "/v1beta/" + SECOND_NAME)])
        records = [json.loads(line) for line in self.output.getvalue().splitlines()]
        self.assertIn({"stage": "gpu_create_rejected_readback", "ok": True, "gpu": "A100", "http_status": 404,
                       "create_http_status": 429}, records)
        self.assertTrue(any(row["stage"] == "gpu_inventory_final" and row.get("allocation_absent") for row in records))

    def test_ambiguous_create_followed_by_4xx_never_allows_next_gpu(self):
        http = Mock()
        http.request.side_effect = [
            response({"runtimeSpecs": [{"key": A100, "eligible": True}]}), response({}), response(status=404),
            response(status=503), response({"error": {"status": "RESOURCE_EXHAUSTED"}}, status=429), response(status=404),
        ]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", return_value=readings("200")):
            with self.assertRaises(probe.ProbeError) as rejected:
                gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                            arguments(gpu="both", second_run_id=SECOND_ID))
        self.assertTrue(rejected.exception.create_after_ambiguous_response)
        self.assertEqual([call.args[0] for call in http.request.call_args_list], ["GET", "GET", "GET", "POST", "POST", "GET"])
        self.assertNotIn("gpu_create_rejected_readback", self.output.getvalue())

    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    @patch.object(probe.time, "sleep")
    def test_named_terminal_create_rejection_uses_two_absence_reads_and_allows_l4(self, _sleep, _hardware):
        http = Mock()
        operation = {"name": "operations/synthetic-a100"}
        http.request.side_effect = [
            response({"runtimeSpecs": [{"key": A100, "eligible": True}]}), response({}), response(status=404),
            response(operation), response({**operation, "done": True, "error": {"code": 9, "message": "private-marker"}}),
            response(status=404), response(status=404), response(status=404), *allocation_replies(L4, SECOND_NAME),
        ]
        samples = [readings("200"), readings("200", seconds=10), readings("200", seconds=15),
                   readings("199.9", 5, 1, 20), readings("199.8", seconds=30)]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples):
            self.assertFalse(gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                                         arguments(gpu="both", second_run_id=SECOND_ID)))
        requests = http.request.call_args_list
        self.assertEqual(requests[4].args, ("GET", probe.COLAB + "/v1/operations/synthetic-a100"))
        self.assertEqual([call.args for call in requests[5:8]], [("GET", probe.COLAB + "/v1beta/" + NAME)] * 3)
        self.assertEqual([call.args for call in requests if call.args[0] == "DELETE"],
                         [("DELETE", probe.COLAB + "/v1beta/" + SECOND_NAME)])
        audit = self.output.getvalue()
        self.assertIn('"create_lro_status": "FAILED_PRECONDITION"', audit)
        self.assertNotIn("private-marker", audit)

    @patch.object(probe.time, "sleep")
    def test_wrong_operation_and_inconsistent_done_status_never_prove_rejection(self, _sleep):
        for returned in ({"name": "operations/unrelated", "done": True, "error": {"code": 8}},
                         {"name": "operations/expected", "done": True,
                          "error": {"code": 8, "status": "FAILED_PRECONDITION"}}):
            with self.subTest(returned=returned):
                http = Mock()
                http.request.return_value = response(returned)
                with self.assertRaises(probe.ProbeError) as error:
                    probe.Colab(http, "qa-token", None).finish_create({"name": "operations/expected"}, NAME, 1e12)
                self.assertIsNone(getattr(error.exception, "terminal_create_status", None))

    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    def test_serial_cli_authorizes_once_and_logs_final_matrix(self, _inventory):
        http = Mock()
        http.request.side_effect = allocation_replies(A100, NAME) + allocation_replies(L4, SECOND_NAME)
        samples = [
            readings("200"), readings("199.9", 5, 1, 10), readings("199.8", seconds=20),
            readings("199.7", seconds=21), readings("199.6", 5, 1, 30), readings("199.5", seconds=40),
        ]
        evidence = MemoryEvidence()
        with (patch.object(Path, "open", autospec=True, return_value=evidence),
              patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples),
              patch.dict(probe.sys.modules, {"websocket": Mock()}),
              patch.object(probe.sys.stdin, "isatty", return_value=True),
              patch("builtins.input", return_value="synthetic-client-id"),
              patch.object(probe.getpass, "getpass", return_value="synthetic-client-secret"),
              patch.object(probe.requests, "Session", return_value=contextlib.nullcontext(http)),
              patch.object(probe, "authorize", return_value="synthetic-access-token") as authorize):
            outcome = probe.main([
                "gpu-inventory", "--omit-quota-project", "--gpu", "both", "--run-id", str(RUN_ID),
                "--second-run-id", str(SECOND_ID), "--remaining-approved-cu", "2", "--usage-dir", ".",
            ])
        self.assertEqual(outcome, 0)
        authorize.assert_called_once_with(http, "synthetic-client-id", "synthetic-client-secret")
        self.assertEqual(sum(call.args[0] == "POST" for call in http.request.call_args_list), 2)
        self.assertTrue(all(call.kwargs["headers"]["Authorization"] == "Bearer synthetic-access-token"
                            for call in http.request.call_args_list))
        contents = evidence.getvalue()
        self.assertNotIn("synthetic-", contents)
        records = [json.loads(line) for line in contents.splitlines()]
        self.assertEqual(records[-1], {"stage": "gpu_live_final", "ok": True, "evidence_writable": True})
    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    @patch.object(probe, "cleanup", return_value=False)
    def test_unconfirmed_cleanup_never_starts_second_gpu(self, cleanup, _inventory):
        http = Mock()
        http.request.side_effect = allocation_replies(A100, NAME)
        samples = [readings("200"), readings("199.9", 5, 1, 10)]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples) as meter:
            with self.assertRaises(probe.ProbeError) as raised:
                gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                            arguments(gpu="both", second_run_id=SECOND_ID))
        self.assertEqual(raised.exception.code, "RELEASE_UNCONFIRMED")
        cleanup.assert_called_once()
        self.assertEqual([call.args[2] for call in meter.call_args_list], ["before", "active"])
        self.assertNotIn("gpu_inventory_series", self.output.getvalue())

    @patch.object(gpu_inventory, "read_inventory", return_value={**HARDWARE, "region": "unavailable"})
    def test_delayed_first_charge_counts_before_second_allocation(self, _inventory):
        http = Mock()
        http.request.side_effect = allocation_replies(A100, NAME)
        samples = [readings("200"), readings("199.9", 5, 1, 10), readings("199", seconds=20),
                   readings("198", seconds=25)]
        with patch.object(gpu_inventory.metering, "meter_checkpoint", side_effect=samples):
            with self.assertRaises(probe.ProbeError) as raised:
                gpu_inventory.run_inventory(probe, probe.Colab(http, "qa-token", None),
                                            arguments(gpu="both", second_run_id=SECOND_ID))
        self.assertEqual(raised.exception.code, "NO_APPROVED_CU_REMAINING")
        self.assertEqual(sum(call.args[0] == "POST" for call in http.request.call_args_list), 1)
    def test_guest_model_matching_and_region_provenance(self):
        self.assertEqual(gpu_inventory.inventory_evidence(probe, kernel_content({
            **HARDWARE, "region": "asia-east1", "arbitrary_field": "secret",
        }), "L4"), {**HARDWARE, "region": "unavailable"})
        model = "NVIDIA A100-SXM4-40GB"
        self.assertEqual(gpu_inventory.inventory_evidence(
            probe, kernel_content({**HARDWARE, "gpu_model": model}), "A100",
        )["gpu_model"], model)
        for overrides in (
            {"gpu_model": "NVIDIA L40"}, {"gpu_model": "NVIDIA L4\r\ncredential"},
            {"gpu_memory_mib": True}, {"gpu_memory_mib": 0},
            {"ram_available_bytes": HARDWARE["ram_total_bytes"] + 1},
        ):
            with self.subTest(overrides=overrides), self.assertRaises(probe.ProbeError):
                gpu_inventory.inventory_evidence(probe, kernel_content({**HARDWARE, **overrides}), "L4")

    @patch.object(probe, "websocket")
    @patch.object(probe, "runtime_request", return_value=response({"id": str(RUN_ID)}, 201))
    def test_sends_only_fixed_guest_commands_over_the_owned_jupyter_connection(self, kernel, socket):
        client = socket.return_value.__enter__.return_value

        def reply():
            message = json.loads(client.send.call_args.args[0])
            return json.dumps({"parent_header": {"msg_id": message["header"]["msg_id"]},
                               "header": {"msg_type": "execute_reply"},
                               "content": kernel_content(HARDWARE)})

        client.recv.side_effect = reply
        account = Mock()
        result = gpu_inventory.read_inventory(probe, account, runtime(), probe.time.monotonic() + 90, "L4")
        self.assertEqual(result, {**HARDWARE, "region": "unavailable"})
        request = json.loads(client.send.call_args.args[0])
        self.assertEqual(request["content"]["code"], gpu_inventory.GUEST_CODE)
        self.assertEqual(kernel.call_args.args[3:5], ("POST", "/api/kernels"))
        self.assertIn("/api/kernels/", socket.call_args.args[1])
        self.assertNotIn("metadata.google", request["content"]["code"])
        self.assertEqual(request["content"]["allow_stdin"], False)

    def test_bounded_fixed_guest_probe_collects_only_expected_fields(self):
        with (patch("subprocess.check_output", return_value="NVIDIA L4, 23034\n") as command,
              patch("builtins.open", return_value=io.StringIO(
                  "MemTotal: 1024 kB\nMemFree: 25 kB\nMemAvailable: 100 kB\n",
              )),
              patch("shutil.disk_usage", return_value=SimpleNamespace(free=2048)) as disk):
            result = {}
            exec(compile(gpu_inventory.GUEST_CODE, "guest_inventory.py", "exec"), result)
        command.assert_called_once()
        self.assertEqual(command.call_args.args[0][0], "nvidia-smi")
        disk.assert_called_once_with("/content")
        self.assertEqual(result["_bb_gpu_inventory"], {
            "gpu_model": "NVIDIA L4", "gpu_memory_mib": 23034,
            "ram_total_bytes": 1024 * 1024, "ram_available_bytes": 100 * 1024, "disk_available_bytes": 2048,
        })


if __name__ == "__main__":
    unittest.main()
