"""Run short ComfyUI, optional GPU inventories and optional expiry proof under one OAuth grant."""

import argparse
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import json
import sys
from types import SimpleNamespace
import uuid

import check_comfy_cloud
import check_expiry
import check_proxy_expiry
from check_proxy_expiry import METER_TIMEOUT, parse_usage, run_gpu_followup
from gpu_inventory import positive_cu
import run_live


AUDIT_LIMIT = 65536
STAGE = "comfy_followup_handoff"


def receipt_path(folder, run_id):
    return folder / f"live-{run_id.hex}.ndjson"


def read_receipt(probe, folder, run_id):
    try:
        with receipt_path(folder, run_id).open("rb") as audit:
            payload = audit.read(AUDIT_LIMIT + 1)
        if not 0 < len(payload) <= AUDIT_LIMIT or not payload.endswith(b"\n"):
            raise ValueError
        rows = [json.loads(line, parse_float=Decimal) for line in payload.splitlines()]
        if not all(isinstance(row, dict) and isinstance(row.get("stage"), str) for row in rows):
            raise ValueError
        return rows
    except (OSError, ValueError, InvalidOperation):
        raise probe.ProbeError(STAGE, "SERIAL_RECEIPT_UNAVAILABLE") from None


def one(rows, stage, **fields):
    found = [row for row in rows if row["stage"] == stage and all(row.get(key) == value for key, value in fields.items())]
    if len(found) != 1:
        raise ValueError
    return found[0]


def idle_receipt(rows, checkpoint):
    row = one(rows, "usage_checkpoint", checkpoint=checkpoint)
    usage = parse_usage({checkpoint: {**row, "source": row.get("measurement_source")}}, checkpoint)
    if usage.sessions != 0 or usage.rate != 0:
        raise ValueError
    return row, usage


def verify_after(rows, before_row, before, release):
    after_row, after = idle_receipt(rows, "after")
    age = (datetime.now(timezone.utc) - after.captured_at).total_seconds()
    if (not rows.index(before_row) < rows.index(release) < rows.index(after_row)
            or after.captured_at <= before.captured_at or not -5 <= age <= METER_TIMEOUT
            or after.balance > before.balance):
        raise ValueError
    return after


def cpu_receipt(probe, rows, cpu_limit):
    try:
        if (rows[-1].get("stage") != "live_final" or rows[-1].get("cpu_cleanup") != "released"
                or rows[-1].get("cpu_attempted") is not True):
            raise ValueError
        release = one(rows, "delete_readback", ok=True, http_status=404)
        result = one(rows, "comfy_cloud_result", original_runtime_released=True, metering_complete=True)
        delta = one(rows, "comfy_usage_delta", ok=True)
        before_row, before = idle_receipt(rows, "before")
        after = verify_after(rows, before_row, before, release)
        after_row = one(rows, "usage_checkpoint", checkpoint="after")
        if not rows.index(after_row) < rows.index(delta) < rows.index(result) or before.balance - after.balance > cpu_limit:
            raise ValueError
        quota = one(rows, "cpu_gate", ok=True).get("quota_header")
        if type(quota) is not bool:
            raise ValueError
        return before, after, quota
    except (ValueError, InvalidOperation):
        raise probe.ProbeError(STAGE, "CPU_RELEASE_OR_METERING_UNCONFIRMED") from None


def gpu_receipt(probe, rows, card, run_id, previous):
    try:
        if rows[-1].get("stage") != "gpu_live_final" or rows[-1].get("evidence_writable") is not True:
            raise ValueError
        one(rows, "gpu_inventory_start", gpu=card, run_id=str(run_id))
        before_row, before = idle_receipt(rows, "before")
        if before.captured_at <= previous.captured_at or before.balance > previous.balance:
            raise ValueError
        if any(row["stage"] == "gpu_inventory_unavailable" for row in rows):
            one(rows, "gpu_inventory_unavailable", gpu=card, code="GPU_SPEC_NOT_ELIGIBLE", allocation_attempted=False)
            if any(row["stage"] in ("create_operation", "delete_readback", "gpu_inventory_final") for row in rows):
                raise ValueError
            return before
        if any(row["stage"] == "gpu_create_rejected_readback" for row in rows):
            absence = one(rows, "gpu_create_rejected_readback", gpu=card, ok=True, http_status=404)
            if any(row["stage"] in ("create_operation", "delete_readback") for row in rows):
                raise ValueError
            after_row = one(rows, "usage_checkpoint", checkpoint="after")
            final_absence = one(rows, "gpu_create_final_readback", gpu=card, ok=True, http_status=404)
            if rows.index(final_absence) <= rows.index(after_row):
                raise ValueError
            one(rows, "gpu_inventory_final", gpu=card, allocation_absent=True)
            one(rows, "gpu_usage_delta", gpu=card, ok=True)
            return verify_after(rows, before_row, before, absence)
        release = one(rows, "delete_readback", ok=True, http_status=404)
        one(rows, "gpu_inventory_final", gpu=card, released=True)
        one(rows, "gpu_usage_delta", gpu=card, ok=True)
        return verify_after(rows, before_row, before, release)
    except (ValueError, InvalidOperation):
        raise probe.ProbeError(STAGE, "GPU_RELEASE_OR_METERING_UNCONFIRMED") from None


def still_within_budget(probe, initial, latest, limit):
    if latest.balance <= 0 or not 0 <= initial.balance - latest.balance < limit:
        raise probe.ProbeError(STAGE, "NO_APPROVED_CU_REMAINING")


def run_followup(probe, args, evidence, settings, selected, run_cpu):
    next_ids = [run_id for _, run_id in selected]
    if settings.long_run_id is not None:
        next_ids.append(settings.long_run_id)
    if args.run_id in next_ids or len(set(next_ids)) != len(next_ids) or any(
            receipt_path(args.evidence_dir, run_id).exists() for run_id in next_ids):
        probe.emit(STAGE, ok=False, code="SERIAL_IDS_OR_RECEIPTS_CONFLICT")
        return 2
    session = {}
    original_authorize = probe.authorize

    def authorize(http, client_id, client_secret):
        probe.authorize = original_authorize
        try:
            session["access"] = check_expiry.authorize_offline(probe, http, client_id, client_secret)
        finally:
            probe.authorize = authorize
        return session["access"].token

    cpu_exit, cancelled, results = 2, False, []
    long_exit = None
    confirmed, reason = False, None
    try:
        probe.authorize = authorize
        try:
            cpu_exit = run_cpu(probe, args, evidence)
        finally:
            probe.authorize = original_authorize
        if cpu_exit not in (0, 1) or "access" not in session:
            cancelled = cpu_exit == 130
            reason = "CPU_PHASE_INTERRUPTED_OR_UNAVAILABLE"
        else:
            evidence.flush()
            rows = read_receipt(probe, args.evidence_dir, args.run_id)
            initial, latest, with_quota = cpu_receipt(probe, rows, settings.cpu_approved_cu)
            confirmed = True
            session["cpu_before"] = initial
            session["quota_project"] = args.quota_project if with_quota else None
            for card, run_id in selected:
                still_within_budget(probe, initial, latest, settings.remaining_approved_cu)
                session["cpu_after"] = latest
                gpu_args = SimpleNamespace(gpu=card, run_id=run_id, second_run_id=None, shape=None,
                                           usage_dir=args.evidence_dir, remaining_approved_cu=settings.remaining_approved_cu)
                outcome = run_gpu_followup(probe, gpu_args, session)
                results.append({"gpu": card, "exit_code": outcome, "receipt_confirmed": False})
                if outcome == 130:
                    cancelled = True
                    reason = "GPU_PHASE_INTERRUPTED"
                    break
                if outcome not in (0, 1):
                    reason = "GPU_PHASE_UNAVAILABLE"
                    break
                rows = read_receipt(probe, args.evidence_dir, run_id)
                latest = gpu_receipt(probe, rows, card, run_id, latest)
                results[-1]["receipt_confirmed"] = True
            if settings.long_run_id is not None and reason is None:
                still_within_budget(probe, initial, latest, settings.remaining_approved_cu)
                configured_run = run_live.run
                run_live.run = run_cpu
                try:
                    long_exit = check_proxy_expiry.main([
                        "--in-flight", "--run-id", str(settings.long_run_id),
                        "--probe-file", str(args.probe_file), "--probe-sha256", args.probe_sha256,
                        "--evidence-dir", str(args.evidence_dir), "--quota-project", args.quota_project,
                        "--remaining-approved-cu", format(settings.remaining_approved_cu, "f"),
                    ], borrowed_access=session["access"], prior_usage=(initial, latest))
                finally:
                    run_live.run = configured_run
                cancelled = long_exit == 130
    except probe.ProbeError as error:
        probe.report_error(error)
        reason = error.code
    except OSError:
        reason = "SERIAL_RECEIPT_UNAVAILABLE"
    finally:
        if "access" in session:
            session["access"].clear()
        session.clear()
    passed = (cpu_exit == 0 and confirmed and reason is None and len(results) == len(selected)
              and (settings.long_run_id is None or long_exit == 0)
              and all(result["exit_code"] == 0 and result["receipt_confirmed"] for result in results))
    long_summary = {"inflight_exit_code": long_exit} if settings.long_run_id is not None else {}
    probe.emit("comfy_followup_final", ok=passed, cpu_exit_code=cpu_exit, cpu_safe_release_verified=confirmed,
               gpu_results=results, **long_summary, **({"code": reason} if reason else {}))
    return 130 if cancelled else (0 if passed else (2 if cpu_exit == 2 else 1))


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=False, description=__doc__)
    parser.add_argument("--gpu", choices=("none", "A100", "L4", "both"), default="none",
                        help="Choose only the remaining GPU inventories (default: none).")
    parser.add_argument("--gpu-run-id", type=uuid.UUID, help="New UUID4 for the selected card or for A100 when using both.")
    parser.add_argument("--gpu-second-run-id", type=uuid.UUID, help="New UUID4 for L4 when using both.")
    parser.add_argument("--long-run-id", type=uuid.UUID, help="New UUID4 to add the in-flight expiry CPU check last.")
    parser.add_argument("--remaining-approved-cu", type=positive_cu, help="Total remaining approved CU for this run.")
    parser.add_argument("--cpu-approved-cu", type=positive_cu, help="CPU sub-budget, below the shared total.")
    settings, shared = parser.parse_known_args(argv)
    if "-h" in shared or "--help" in shared:
        parser.print_help()
        return check_comfy_cloud.main(["--help"])
    if ((settings.gpu == "none") != (settings.gpu_run_id is None)
            or (settings.gpu_run_id is not None and settings.gpu_run_id.version != 4)
            or (settings.gpu == "both") != (settings.gpu_second_run_id is not None)
            or (settings.gpu_second_run_id is not None and settings.gpu_second_run_id.version != 4)):
        parser.error("select the pending GPU and supply one new UUID4 per selected card")
    if settings.long_run_id is not None and settings.long_run_id.version != 4:
        parser.error("--long-run-id must be a new UUID4")
    if (settings.remaining_approved_cu is None or settings.cpu_approved_cu is None
            or not 0 < settings.cpu_approved_cu < settings.remaining_approved_cu <= 100):
        parser.error("supply both explicit budgets with 0 < CPU < total <= 100 CU")
    selected = ()
    if settings.gpu == "both":
        selected = (("A100", settings.gpu_run_id), ("L4", settings.gpu_second_run_id))
    elif settings.gpu != "none":
        selected = ((settings.gpu, settings.gpu_run_id),)
    original_run = run_live.run
    run_live.run = lambda probe, args, evidence: run_followup(probe, args, evidence, settings, selected, original_run)
    try:
        return check_comfy_cloud.main([*shared, "--remaining-approved-cu", format(settings.cpu_approved_cu, "f")])
    finally:
        run_live.run = original_run


if __name__ == "__main__":
    sys.exit(main())
