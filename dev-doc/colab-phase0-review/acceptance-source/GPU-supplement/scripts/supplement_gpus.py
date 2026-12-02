"""Run one approved L4 inventory, optionally after a settled A100 attempt."""

import argparse
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
import importlib.util
from pathlib import Path
import re
import sys
import time
from types import SimpleNamespace
from uuid import UUID


DIAGNOSIS = Path(__file__).resolve().parents[1] / "colab-phase0-a100-diagnosis"
sys.path.insert(0, str(DIAGNOSIS))
from local_browser import authorize_at_local_start
from read_a100_operations import load_stable
from sample_a100 import A100ResponseAudit


MAX_BUDGET = Decimal("0.8")


def load_gpu(directory, approved_hash):
    file = directory / "gpu_inventory.py"
    source = file.read_bytes()
    if sha256(source).hexdigest() != approved_hash:
        raise ValueError("unapproved GPU inventory")
    sys.path.insert(0, str(directory))
    spec = importlib.util.spec_from_file_location("gpu_inventory", file)
    gpu = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = gpu
    exec(compile(source, str(file), "exec"), gpu.__dict__)
    return gpu


def verify_settlement(probe, initial, before, after, limit):
    consumed = initial.balance - after.balance
    if (after.sessions != 0 or after.rate != 0 or after.captured_at <= before.captured_at
            or after.balance > before.balance or not 0 <= consumed <= limit):
        raise probe.ProbeError("gpu_supplement_settlement", "IDLE_SETTLEMENT_NOT_CONFIRMED")
    return consumed


def terminal_rejection_after(probe, meter, colab, runtime, path, before):
    def absent(stage):
        observed = colab.runtime(runtime, stage, time.monotonic() + probe.DELETE_SECONDS,
                                 missing_ok=True, retry_transport=True)
        if observed is not None:
            raise probe.ProbeError(stage, "REJECTED_RUNTIME_STILL_PRESENT", 200)
        probe.emit(stage, ok=True, http_status=404)

    absent("gpu_supplement_rejected_readback")
    after = meter.meter_checkpoint(probe, path, "after", 0, time.monotonic() + meter.METER_TIMEOUT,
                                  newer_than=max(before.captured_at, datetime.now(timezone.utc)))
    absent("gpu_supplement_final_readback")
    return after


def run_card(probe, gpu, colab, http, args, card, run_id, initial, previous):
    result = None
    settings = SimpleNamespace(gpu=card, run_id=run_id, second_run_id=None,
                               remaining_approved_cu=args.remaining_approved_cu, usage_dir=args.usage_dir)

    def action(require_audit):
        nonlocal result
        path = args.usage_dir / f"usage-{run_id.hex}.json"
        meter = gpu.metering
        try:
            gpu.require_inputs(probe, settings)
            require_audit()
            before = meter.meter_checkpoint(probe, path, "before", 0, time.monotonic() + meter.METER_TIMEOUT,
                                           newer_than=previous.captured_at if previous is not None else None)
            baseline = initial if initial is not None else before
            if (before.rate != 0 or before.balance <= 0 or
                    not 0 <= baseline.balance - before.balance < args.remaining_approved_cu or
                    (previous is not None and (before.balance > previous.balance or before.captured_at <= previous.captured_at))):
                raise probe.ProbeError("gpu_supplement_before", "OFFICIAL_IDLE_BUDGET_UNAVAILABLE")
            spec = gpu.check_available(probe, colab, card, "standard")
            probe.emit("gpu_supplement_card", gpu=card, same_oauth_access=True, shape="standard",
                       work_window_seconds=gpu.GPU_WINDOW_SECONDS, first_reading_seconds=gpu.ACTIVE_READING_SECONDS)

            def record_reason(_stage, **fields):
                probe.emit("gpu_supplement_error_info", gpu=card, **fields)

            capture = A100ResponseAudit(run_id, colab.headers["Authorization"], record_reason)
            hooks = http.hooks["response"]
            hook = capture.capture
            hooks.append(hook)
            try:
                try:
                    after, allocated = gpu.run_one(probe, colab, run_id, spec, path, baseline, before,
                                                   args.remaining_approved_cu, require_audit)
                except probe.ProbeError as error:
                    if error.stage != "create_operation" or not capture.failed_lro:
                        raise
                    after = terminal_rejection_after(probe, meter, colab,
                                                     f"runtimes/{capture.runtime_id}", path, before)
                    allocated = False
            finally:
                hooks.remove(hook)
            consumed = verify_settlement(probe, baseline, before, after, args.remaining_approved_cu)
            probe.emit("gpu_supplement_card_final", gpu=card, settled=True, allocated=allocated,
                       observed_cumulative_cu=float(consumed))
            require_audit()
            result = baseline, after, allocated
            return 0
        except probe.ProbeError as error:
            probe.report_error(error)
            probe.emit("gpu_supplement_card_final", gpu=card, settled=False)
            return 1
        except (KeyboardInterrupt, EOFError):
            probe.emit("gpu_supplement_card_final", gpu=card, settled=False, code="OPERATOR_INTERRUPTED")
            return 130

    return gpu.with_audit(probe, settings, action), result


def run_series(probe, gpu, colab, http, args):
    initial = previous = None
    cards = [("L4", args.l4_run_id)]
    if args.a100_run_id is not None:
        cards.insert(0, ("A100", args.a100_run_id))
    results = []
    for card, run_id in cards:
        status, result = run_card(probe, gpu, colab, http, args, card, run_id, initial, previous)
        if status != 0 or result is None:
            probe.emit("gpu_supplement_final", ok=False, closed_cards=results, stopped_at=card)
            return status or 1
        initial, previous, allocated = result
        results.append({"gpu": card, "allocated": allocated})
    probe.emit("gpu_supplement_final", ok=allocated, closed_cards=results,
               observed_cumulative_cu=float(initial.balance - previous.balance))
    return 0 if allocated else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stable-dir", type=Path, required=True)
    parser.add_argument("--probe-sha256", required=True)
    parser.add_argument("--gpu-inventory-sha256", required=True)
    parser.add_argument("--quota-project", required=True)
    parser.add_argument("--oauth-desktop-json", type=Path, required=True)
    parser.add_argument("--a100-run-id", type=UUID, help="Optional new A100 UUID4. Omit for L4 only.")
    parser.add_argument("--l4-run-id", type=UUID, required=True, help="New L4 UUID4")
    parser.add_argument("--usage-dir", type=Path, required=True)
    parser.add_argument("--remaining-approved-cu", required=True)
    parser.add_argument("--browser-start-port", type=int, default=18768)
    parser.add_argument("--approve-gpu-supplement", action="store_true", required=True)
    args = parser.parse_args(argv)
    run_ids = [value for value in (args.a100_run_id, args.l4_run_id) if value is not None]
    if len(set(run_ids)) != len(run_ids) or any(value.version != 4 for value in run_ids):
        parser.error("the requested cards need distinct new UUID4 values")
    if not all(re.fullmatch(r"[0-9a-fA-F]{64}", value) for value in (args.probe_sha256, args.gpu_inventory_sha256)):
        parser.error("invalid reviewed digest")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project):
        parser.error("invalid quota project format")
    if not 1024 <= args.browser_start_port <= 65535:
        parser.error("browser entry port must be between 1024 and 65535")
    if not sys.stdin.isatty():
        print('{"stage":"local_setup","code":"INTERACTIVE_CONSOLE_REQUIRED"}', file=sys.stderr)
        return 2
    try:
        runner, probe = load_stable(args.stable_dir.resolve(), args.probe_sha256.lower())
        gpu = load_gpu(args.stable_dir.resolve(), args.gpu_inventory_sha256.lower())
        import websocket
        if probe.requests.__version__ != "2.32.5" or websocket.__version__ != "1.9.2":
            raise ValueError
        websocket.enableTrace(False)
        args.remaining_approved_cu = gpu.positive_cu(args.remaining_approved_cu)
        if args.remaining_approved_cu > MAX_BUDGET:
            parser.error("remaining approved amount cannot exceed 0.8 CU")
        if not args.usage_dir.is_dir() or any((args.usage_dir / f"live-{value.hex}.ndjson").exists() for value in run_ids):
            parser.error("an existing evidence directory and new receipt paths are required")
    except Exception:
        print('{"stage":"local_setup","code":"REVIEWED_PROBE_OR_DEPENDENCY_UNAVAILABLE"}', file=sys.stderr)
        return 2

    try:
        client_id, secret = runner.desktop_credentials(probe, args)
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            try:
                token = authorize_at_local_start(probe, http, client_id, secret, args.browser_start_port)
            finally:
                del secret
            colab = probe.Colab(http, token, args.quota_project)
            response = colab.call("gpu_supplement_paid", "GET", "/v1beta/subscription")
            if probe.json_object(response, "gpu_supplement_paid").get("tier") not in (
                    "SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
                raise probe.ProbeError("gpu_supplement_paid", "PAID_TIER_NOT_CONFIRMED", response.status_code)
            return run_series(probe, gpu, colab, http, args)
    except probe.ProbeError as error:
        probe.report_error(error)
        return 1
    except (KeyboardInterrupt, EOFError):
        probe.emit("operator", ok=False, code="OPERATOR_INTERRUPTED")
        return 130
    except Exception:
        probe.emit("gpu_supplement_final", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
        return 1


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main())
