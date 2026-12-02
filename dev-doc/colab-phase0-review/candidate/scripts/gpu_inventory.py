"""Prepare one budgeted Colab GPU inventory and read only its guest hardware."""

import argparse
import ast
from datetime import datetime, timezone
from decimal import Decimal
import json
from pathlib import Path
import re
import time
import uuid

import check_proxy_expiry as metering


STAGE = "gpu_inventory"
GPU_WINDOW_SECONDS = 120
ACTIVE_READING_SECONDS = 75
DEFINITE_CREATE_REJECTIONS = (400, 403, 404, 412, 422, 429)
SHAPES = {"standard": "SHAPE_STANDARD", "highmem": "SHAPE_HIGHMEM"}
GUEST_CODE = """
import shutil
import subprocess

gpu_rows = subprocess.check_output(
    ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
    text=True, timeout=5, stderr=subprocess.DEVNULL,
).splitlines()
gpu_row, = gpu_rows
gpu_name, gpu_mib = gpu_row.rsplit(",", 1)
with open("/proc/meminfo", encoding="ascii") as memory:
    ram = {row.split(":", 1)[0]: int(row.split()[1]) * 1024
           for row in memory if row.startswith(("MemTotal:", "MemAvailable:"))}
_bb_gpu_inventory = {
    "gpu_model": gpu_name.strip(),
    "gpu_memory_mib": int(gpu_mib),
    "ram_total_bytes": ram["MemTotal"],
    "ram_available_bytes": ram["MemAvailable"],
    "disk_available_bytes": shutil.disk_usage("/content").free,
}
"""


def positive_cu(value):
    if not re.fullmatch(r"[0-9]{1,6}(?:\.[0-9]{1,4})?", value):
        raise argparse.ArgumentTypeError("Use a positive CU amount with up to four decimal places.")
    units = Decimal(value)
    if units <= 0:
        raise argparse.ArgumentTypeError("The confirmed CU amount must be positive.")
    return units


def add_arguments(parser, uuid4):
    parser.add_argument("--gpu", required=True, choices=("A100", "L4", "both"))
    parser.add_argument("--shape", choices=tuple(SHAPES), help="Pin a shape; otherwise prefer standard.")
    parser.add_argument("--second-run-id", type=uuid4, help="Distinct UUID4 for L4 in a two-GPU series.")
    parser.add_argument("--remaining-approved-cu", type=positive_cu, required=True)
    parser.add_argument("--usage-dir", type=Path, required=True,
                        help="Directory with operator readings from the official Colab Resources panel.")


def require_inputs(probe, args):
    if args.remaining_approved_cu > Decimal(100):
        raise probe.ProbeError("gpu_budget", "ABOVE_EXPERIMENT_CEILING")
    if ((args.gpu == "both") != (args.second_run_id is not None)
            or args.run_id == args.second_run_id):
        raise probe.ProbeError(STAGE, "INVALID_SERIAL_RUN_IDS")
    if not args.usage_dir.is_dir():
        raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE")


def with_audit(probe, args, action):
    path = args.usage_dir / f"live-{args.run_id.hex}.ndjson"
    console_emit = probe.emit
    try:
        evidence = path.open("x", encoding="utf-8", newline="\n")
    except OSError:
        console_emit("gpu_live_setup", ok=False, code="EVIDENCE_FILE_UNAVAILABLE")
        return 2

    failed = False

    def record(stage, **fields):
        nonlocal failed
        try:
            evidence.write(json.dumps({"stage": stage, **fields}) + "\n")
            evidence.flush()
        except OSError:
            failed = True
        try:
            console_emit(stage, **fields)
        except OSError:
            failed = True

    def require_audit():
        if failed:
            raise probe.ProbeError("gpu_live_setup", "EVIDENCE_OR_CONSOLE_UNAVAILABLE")

    result = 1
    with evidence:
        probe.emit = record
        try:
            probe.emit("gpu_live_start", gpu=args.gpu)
            result = action(require_audit)
        except Exception:
            probe.emit("gpu_live_error", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
        finally:
            probe.emit("gpu_live_final", ok=result == 0 and not failed, evidence_writable=not failed)
            probe.emit = console_emit
    return 1 if result == 0 and failed else result

def requested_spec(accelerator, shape):
    return {"variant": "VARIANT_GPU", "accelerator": accelerator, "shape": SHAPES[shape]}

def check_available(probe, colab, accelerator, shape):
    response = colab.call("gpu_specs", "GET", "/v1beta/runtimespecs")
    specs = probe.json_object(response, "gpu_specs").get("runtimeSpecs")
    if not isinstance(specs, list):
        raise probe.ProbeError("gpu_specs", "INVALID_RUNTIME_SPECS")
    eligible_shapes = [
        candidate for candidate in SHAPES
        if any(isinstance(item, dict) and item.get("eligible") is True
               and item.get("key") == requested_spec(accelerator, candidate) for item in specs)
    ]
    selected = shape or (eligible_shapes[0] if eligible_shapes else None)
    if selected not in eligible_shapes:
        probe.emit("gpu_specs", ok=False, gpu=accelerator, requested_shape=shape, eligible_shapes=eligible_shapes)
        raise probe.ProbeError("gpu_specs", "GPU_SPEC_NOT_ELIGIBLE")
    probe.emit("gpu_specs", ok=True, gpu=accelerator, selected_shape=selected,
               automatically_selected=shape is None)

    response = colab.call("gpu_runtime_limit", "GET", "/v1beta/runtimes")
    result = probe.json_object(response, "gpu_runtime_limit")
    runtimes = result.get("runtimes", [])
    if not isinstance(runtimes, list) or runtimes or result.get("nextPageToken"):
        raise probe.ProbeError("gpu_runtime_limit", "ACCOUNT_RUNTIME_STATE_NOT_EMPTY")
    probe.emit("gpu_runtime_limit", ok=True, account_runtimes=0)
    return requested_spec(accelerator, selected)

def read_inventory(probe, colab, runtime, deadline, accelerator):
    connection = probe.Connection.from_runtime(runtime)
    response = probe.runtime_request(colab.http, connection, STAGE, "POST", "/api/kernels", deadline,
                                     expected=(201,), json={"name": "python3"})
    try:
        kernel = str(uuid.UUID(probe.json_object(response, STAGE).get("id")))
    except (TypeError, ValueError, AttributeError):
        raise probe.ProbeError(STAGE, "INVALID_KERNEL_ID") from None

    session_id = uuid.uuid4().hex
    message_id = uuid.uuid4().hex
    message = {
        "header": {"msg_id": message_id, "session": session_id, "username": "probe",
                   "date": datetime.now(timezone.utc).isoformat(), "msg_type": "execute_request",
                   "version": "5.3"},
        "parent_header": {}, "metadata": {}, "channel": "shell", "buffers": [],
        "content": {"code": GUEST_CODE, "silent": True, "store_history": False,
                    "user_expressions": {"inventory": "_bb_gpu_inventory"},
                    "allow_stdin": False, "stop_on_error": True},
    }
    path = f"/api/kernels/{kernel}/channels?session_id={session_id}"
    with probe.websocket(connection, path, STAGE, deadline) as ws:
        ws.send(json.dumps(message))
        while (remaining := deadline - time.monotonic()) > 0:
            ws.settimeout(min(8, remaining))
            try:
                reply = json.loads(ws.recv())
                if (reply["parent_header"].get("msg_id") == message_id
                        and reply["header"].get("msg_type") == "execute_reply"):
                    return inventory_evidence(probe, reply["content"], accelerator)
            except (KeyError, TypeError, ValueError, AttributeError):
                raise probe.ProbeError(STAGE, "INVALID_KERNEL_REPLY") from None
    raise probe.ProbeError(STAGE, "TIME_LIMIT")


def inventory_evidence(probe, content, accelerator):
    try:
        expression = content["user_expressions"]["inventory"]
        text = expression["data"]["text/plain"]
        if content["status"] != "ok" or expression["status"] != "ok" or len(text) > 1024:
            raise ValueError
        data = ast.literal_eval(text)
        model = data["gpu_model"]
        keys = ("gpu_memory_mib", "ram_total_bytes", "ram_available_bytes", "disk_available_bytes")
        sizes = {key: data[key] for key in keys}
        if (not re.fullmatch(r"(?:NVIDIA )?" + re.escape(accelerator) + r"(?:[ -][A-Za-z0-9 ._-]{1,48})?",
                             model, re.ASCII)
                or any(type(value) is not int or not 0 <= value <= 2**60 for value in sizes.values())
                or sizes["gpu_memory_mib"] == 0 or sizes["ram_total_bytes"] == 0
                or sizes["ram_available_bytes"] > sizes["ram_total_bytes"]):
            raise ValueError
    except (KeyError, TypeError, ValueError, SyntaxError):
        raise probe.ProbeError(STAGE, "UNEXPECTED_GUEST_INVENTORY") from None
    return {"gpu_model": model, **sizes, "region": "unavailable"}


def idle_sample(probe, path, checkpoint, deadline):
    usage = metering.meter_checkpoint(probe, path, checkpoint, 0, deadline)
    if usage.rate != 0:
        raise probe.ProbeError("usage_budget", "OFFICIAL_IDLE_RATE_NONZERO")
    return usage


def run_one(probe, colab, run_id, spec, usage_path, initial, before, limit, require_audit):
    accelerator = spec["accelerator"]
    released = False
    last_active = None

    def mark_released():
        nonlocal released
        released = True

    def inspect_guest(account, _name, runtime, deadline):
        nonlocal last_active
        if require_audit is not None:
            require_audit()
        active_deadline = min(deadline, time.monotonic() + ACTIVE_READING_SECONDS)
        active = metering.meter_checkpoint(probe, usage_path, "active", 1, active_deadline)
        if active.rate <= 0:
            raise probe.ProbeError("usage_budget", "OFFICIAL_ACTIVE_RATE_NONPOSITIVE")
        if active.balance > before.balance:
            raise probe.ProbeError("usage_budget", "ACCOUNT_BALANCE_INCREASED")
        last_active = active
        metering.check_budget(probe, initial, active, limit, deadline)
        if require_audit is not None:
            require_audit()
        evidence = read_inventory(probe, account, runtime, deadline, accelerator)
        probe.emit(STAGE, ok=True, requested_gpu=accelerator, **evidence)

    failure = None
    try:
        if require_audit is not None:
            require_audit()
        probe.run_runtime(colab, run_id, GPU_WINDOW_SECONDS, spec, inspect_guest,
                          on_released=mark_released)
    except probe.ProbeError as error:
        failure = error
    rejected_status = getattr(failure, "terminal_create_status", None)
    rejected_http = (failure is not None and failure.stage == "create"
                     and failure.http_status in DEFINITE_CREATE_REJECTIONS
                     and getattr(failure, "create_after_ambiguous_response", None) is False)
    if not released and (rejected_http or rejected_status in ("FAILED_PRECONDITION", "RESOURCE_EXHAUSTED")):
        deadline = time.monotonic() + probe.DELETE_SECONDS
        name = f"runtimes/bb-colab-phase0-{run_id.hex}"
        absent = colab.runtime(name, "gpu_create_rejected_readback", deadline,
                               missing_ok=True, retry_transport=True) is None
        if absent:
            reason = ({"create_http_status": failure.http_status} if rejected_http
                      else {"create_lro_status": rejected_status})
            probe.emit("gpu_create_rejected_readback", gpu=accelerator, ok=True, http_status=404, **reason)
            after = idle_sample(probe, usage_path, "after", time.monotonic() + metering.METER_TIMEOUT)
            deadline = time.monotonic() + probe.DELETE_SECONDS
            if colab.runtime(name, "gpu_create_final_readback", deadline, missing_ok=True, retry_transport=True) is not None:
                raise probe.ProbeError("gpu_create_final_readback", "REJECTED_RUNTIME_STILL_PRESENT", 200)
            probe.emit("gpu_create_final_readback", gpu=accelerator, ok=True, http_status=404)
            consumed = initial.balance - after.balance
            within = 0 <= consumed <= limit and after.captured_at > before.captured_at and after.balance <= before.balance
            probe.emit("gpu_usage_delta", ok=within, gpu=accelerator,
                       observed_total_cu=float(consumed), this_gpu_observed_cu=float(before.balance - after.balance))
            if not within:
                raise probe.ProbeError("usage_delta", "OFFICIAL_USAGE_OUTSIDE_LIMIT")
            probe.emit("gpu_inventory_final", ok=False, gpu=accelerator, released=False, allocation_absent=True,
                       code=failure.code)
            return after, False
    if not released:
        failure = failure or probe.ProbeError("cleanup", "RELEASE_UNCONFIRMED")
        probe.emit("gpu_inventory_final", ok=False, gpu=accelerator, released=False, code=failure.code)
        raise failure

    try:
        after = idle_sample(probe, usage_path, "after", time.monotonic() + metering.METER_TIMEOUT)
        consumed = initial.balance - after.balance
        if after.balance > (last_active or before).balance:
            raise probe.ProbeError("usage_delta", "ACCOUNT_BALANCE_INCREASED")
        within = consumed <= limit
        probe.emit("gpu_usage_delta", ok=within, gpu=accelerator,
                   observed_total_cu=float(consumed), this_gpu_observed_cu=float(before.balance - after.balance))
        if not within:
            raise probe.ProbeError("usage_delta", "APPROVED_CU_LIMIT")
    except probe.ProbeError as error:
        if failure is None:
            failure = error
        else:
            probe.report_error(error)
    if failure is not None:
        probe.emit("gpu_inventory_final", ok=False, gpu=accelerator, released=True, code=failure.code)
        raise failure
    probe.emit("gpu_inventory_final", ok=True, gpu=accelerator, released=True)
    return after, True


def run_inventory(probe, colab, args, require_audit=None, *, initial=None, previous=None):
    follows_cpu = initial is not None
    if follows_cpu != (previous is not None):
        raise probe.ProbeError("usage_budget", "INCOMPLETE_PRIOR_BASELINE")
    cards = (("A100", args.run_id), ("L4", args.second_run_id)) if args.gpu == "both" else ((args.gpu, args.run_id),)
    released_count = 0
    unavailable = []
    for accelerator, run_id in cards:
        path = args.usage_dir / f"usage-{run_id.hex}.json"
        probe.emit("gpu_inventory_start", gpu=accelerator, run_id=str(run_id), first_reading_seconds=ACTIVE_READING_SECONDS,
                   work_window_seconds=GPU_WINDOW_SECONDS, release_readback_seconds=probe.DELETE_SECONDS)
        before = idle_sample(probe, path, "before", time.monotonic() + metering.METER_TIMEOUT)
        if previous is not None and (before.captured_at < previous.captured_at or before.balance > previous.balance
                                     or (follows_cpu and before.captured_at == previous.captured_at)):
            raise probe.ProbeError("usage_budget", "BASELINE_CONFLICTS_WITH_PREVIOUS_GPU")
        if initial is None:
            initial = before
        if before.balance <= 0 or initial.balance - before.balance >= args.remaining_approved_cu:
            raise probe.ProbeError("usage_budget", "NO_APPROVED_CU_REMAINING")
        try:
            spec = check_available(probe, colab, accelerator, args.shape)
        except probe.ProbeError as error:
            if error.stage != "gpu_specs" or error.code != "GPU_SPEC_NOT_ELIGIBLE":
                raise
            unavailable.append(accelerator)
            previous = before
            probe.emit("gpu_inventory_unavailable", ok=False, gpu=accelerator, code=error.code,
                       allocation_attempted=False)
            continue
        previous, allocated = run_one(probe, colab, run_id, spec, path, initial, before,
                                      args.remaining_approved_cu, require_audit)
        if allocated:
            released_count += 1
        else:
            unavailable.append(accelerator)
    probe.emit("gpu_inventory_series", ok=not unavailable, released_gpus=released_count,
               unavailable_gpus=unavailable, observed_cu=float(initial.balance - previous.balance),
               **({"observed_cu_includes_cpu": True} if follows_cpu else {}))
    return not unavailable
