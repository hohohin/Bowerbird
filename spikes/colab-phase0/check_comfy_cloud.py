"""One operator-started, no-weights ComfyUI protocol check through Colab channel B."""

import argparse
import base64
from contextlib import suppress
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
import struct
import sys
import time
import uuid
import zlib

import check_b_forward as bridge
from check_proxy_expiry import METER_TIMEOUT, check_budget, meter_checkpoint
from comfy_cpu_guest import ARTIFACT_LIMIT, COMMIT, FAILURE_CODES, REUSE_NAMES, VERSION
import gpu_inventory
import run_live


WIDTH, HEIGHT = 64, 32
PIXEL = bytes((0, 255, 255))
MAX_PNG = 16384
GUEST = Path(__file__).with_name("comfy_cpu_guest.py")
INPUT_NAME = "phase0-input.png"
INPUT_FOLDER = "phase0-smoke"


def synthetic_png():
    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))

    header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 2, 0, 0, 0)
    image = zlib.compress((b"\x00" + PIXEL * WIDTH) * HEIGHT)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", image) + chunk(b"IEND", b"")


def verified_png(payload):
    """Validate the complete, uniformly cyan PNG without an extra local dependency."""
    if not payload.startswith(b"\x89PNG\r\n\x1a\n") or len(payload) > MAX_PNG:
        return False
    offset, header, data = 8, None, bytearray()
    while offset + 12 <= len(payload):
        length, kind = struct.unpack_from(">I4s", payload, offset)
        last = offset + 8 + length
        if last + 4 > len(payload):
            return False
        value = payload[offset + 8:last]
        if zlib.crc32(kind + value) != struct.unpack_from(">I", payload, last)[0]:
            return False
        offset = last + 4
        if kind == b"IHDR":
            if header is not None or not payload[12:16] == kind or value != struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 2, 0, 0, 0):
                return False
            header = value
        elif kind == b"IDAT":
            data.extend(value)
        elif kind == b"IEND":
            if value or offset != len(payload) or not header or not data:
                return False
            break
    else:
        return False
    stride = WIDTH * 3 + 1
    try:
        decoder = zlib.decompressobj()
        pixels = decoder.decompress(data, stride * HEIGHT + 1)
    except zlib.error:
        return False
    if not decoder.eof or decoder.unused_data or len(pixels) != stride * HEIGHT:
        return False
    expected = PIXEL * WIDTH
    for row in range(HEIGHT):
        filtered = pixels[row * stride:(row + 1) * stride]
        kind = filtered[0]
        if kind > 4:
            return False
        for i, value in enumerate(filtered[1:]):
            left = expected[i - 3] if i >= 3 else 0
            above = expected[i] if row else 0
            diagonal = left if row else 0
            estimate = left + above - diagonal
            paeth = min((left, above, diagonal), key=lambda pixel: abs(estimate - pixel))
            predictor = (0, left, above, (left + above) // 2, paeth)[kind]
            if (value + predictor) % 256 != expected[i]:
                return False
    return True


def launch_guest(probe, colab, connection, path, deadline):
    stage = "comfy_guest_start"
    response = probe.runtime_request(colab.http, connection, stage, "POST", "/api/kernels", deadline,
                                     expected=(201,), json={"name": "python3"})
    try:
        kernel = str(uuid.UUID(probe.json_object(response, stage).get("id")))
    except (TypeError, ValueError, AttributeError):
        raise probe.ProbeError(stage, "INVALID_KERNEL_ID") from None
    duration = min(360, int(deadline - time.monotonic()) - 2)
    if duration < 30:
        raise probe.ProbeError(stage, "GUEST_WALL_LIMIT")
    session, message_id = uuid.uuid4().hex, uuid.uuid4().hex
    command = ("import subprocess, sys\n"
               f"_bb_proc = subprocess.Popen([sys.executable, '-B', {path!r}, {str(duration)!r}], "
               "stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)")
    message = {
        "header": {"msg_id": message_id, "session": session, "username": "probe", "version": "5.3",
                   "date": datetime.now(timezone.utc).isoformat(), "msg_type": "execute_request"},
        "parent_header": {}, "metadata": {}, "channel": "shell", "buffers": [],
        "content": {"code": command, "silent": True, "store_history": False, "user_expressions": {},
                    "allow_stdin": False, "stop_on_error": True},
    }
    with probe.websocket(connection, f"/api/kernels/{kernel}/channels?session_id={session}", stage, deadline) as client:
        client.send(json.dumps(message))
        while time.monotonic() < deadline:
            client.settimeout(bridge.timeout_left(probe, stage, deadline))
            reply = json.loads(client.recv())
            if (reply.get("parent_header", {}).get("msg_id") == message_id
                    and reply.get("header", {}).get("msg_type") == "execute_reply"):
                if reply.get("content", {}).get("status") != "ok":
                    raise probe.ProbeError(stage, "KERNEL_EXECUTION_FAILED")
                probe.emit(stage, ok=True)
                return
    raise probe.ProbeError(stage, "TIME_LIMIT")


def wait_for_guest(probe, colab, connection, path, deadline):
    last_phase = None
    stage = "comfy_guest_ready"
    while time.monotonic() < deadline:
        response = probe.runtime_request(colab.http, connection, stage, "GET", f"/files{path[:-3]}.status.json", deadline,
                                         expected=(200, 404), retry_transport=True)
        if response.status_code == 200:
            payload = probe.json_object(response, stage)
            phase = payload.get("phase")
            if phase == "failed":
                code = payload.get("code")
                dependency = payload.get("dependency")
                if code == "PREINSTALLED_REQUIREMENT_MISSING" and isinstance(dependency, str) and dependency in REUSE_NAMES:
                    probe.emit("comfy_guest_dependency", ok=False, dependency=dependency)
                raise probe.ProbeError(stage, code if isinstance(code, str) and code in FAILURE_CODES else "GUEST_FAILED")
            if phase not in ("preflight", "downloading", "starting", "ready"):
                raise probe.ProbeError(stage, "INVALID_GUEST_STATUS")
            if phase == "ready":
                amount, digest = payload.get("download_bytes"), payload.get("source_sha256")
                if (type(amount) is not int or not 0 < amount <= ARTIFACT_LIMIT
                        or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)):
                    raise probe.ProbeError(stage, "INVALID_GUEST_STATUS")
                probe.emit(stage, ok=True, source_commit=COMMIT, downloaded_bytes=amount, source_sha256=digest)
                return
            if phase != last_phase:
                probe.emit("comfy_guest_phase", guest_phase=phase)
                last_phase = phase
        time.sleep(min(2, bridge.timeout_left(probe, stage, deadline)))
    raise probe.ProbeError(stage, "TIME_LIMIT")


def read_host_keys(probe, colab, connection, path, deadline, paramiko):
    stage = "comfy_b_host_key_source"
    reply = probe.runtime_request(colab.http, connection, stage, "GET", f"/files{path}.host-public.json", deadline)
    entries = probe.json_object(reply, stage).get("keys")
    keys = set()
    for pair in entries[:3] if isinstance(entries, list) else []:
        if (not isinstance(pair, list) or len(pair) != 2 or pair[0] not in bridge.HOST_KEY_TYPES
                or not isinstance(pair[1], str) or not re.fullmatch(r"[A-Za-z0-9+/=]{1,3072}", pair[1])):
            continue
        try:
            data = base64.b64decode(pair[1], validate=True)
            key = paramiko.PKey.from_type_string(pair[0], data)
            if key.get_name() == pair[0] and key.asbytes() == data:
                keys.add((pair[0], data))
        except (ValueError, paramiko.SSHException):
            continue
    if not keys:
        raise probe.ProbeError(stage, "NO_DEFAULT_HOST_PUBLIC_KEY")
    probe.emit(stage, ok=True, http_status=reply.status_code)
    return keys


def view_png(probe, http, base, stage, deadline, *, filename, subfolder, category):
    params = {"filename": filename, "subfolder": subfolder, "type": category}
    with probe.request(http, stage, "GET", f"{base}/view", deadline=deadline, stream=True,
                       params=params, retry_transport=True) as reply:
        payload = reply.raw.read(MAX_PNG + 1)
        if reply.headers.get("Content-Type", "").split(";", 1)[0] != "image/png" or len(payload) > MAX_PNG:
            raise probe.ProbeError(stage, "COMFY_PNG_MISMATCH")
    return payload


def prove_comfy(probe, port, deadline):
    import websocket

    stage = "comfy_native_protocol"
    base = f"http://127.0.0.1:{port}"
    client, prompt_id = uuid.uuid4().hex, None
    workflow = {
        "1": {"class_type": "EmptyImage", "inputs": {"width": WIDTH, "height": HEIGHT, "batch_size": 1, "color": 65535}},
        "2": {"class_type": "SaveImage", "inputs": {"filename_prefix": "phase0-no-weights", "images": ["1", 0]}},
    }
    with probe.requests.Session() as http:
        http.trust_env = False

        def json_call(label, method, path, *, until=deadline, **kwargs):
            response = probe.request(http, label, method, base + path, deadline=until,
                                     retry_transport=method == "GET", **kwargs)
            return probe.json_object(response, label)

        status = json_call(stage, "GET", "/system_stats")
        if (status.get("system", {}).get("comfyui_version") != VERSION or not status.get("devices")
                or any(device.get("type") != "cpu" for device in status["devices"])):
            raise probe.ProbeError(stage, "UNEXPECTED_COMFY_VERSION_OR_DEVICE")
        probe.emit("comfy_native_identified", ok=True, version=VERSION, cpu=True)
        stage_info = "comfy_native_object_info"
        empty = json_call(stage_info, "GET", "/object_info/EmptyImage").get("EmptyImage", {})
        save = json_call(stage_info, "GET", "/object_info/SaveImage").get("SaveImage", {})
        empty_inputs = empty.get("input", {}).get("required", {})
        save_inputs = save.get("input", {}).get("required", {})
        if (empty.get("output") != ["IMAGE"] or save.get("output_node") is not True
                or any(empty_inputs.get(key, [None])[0] != "INT" for key in ("width", "height", "batch_size", "color"))
                or save_inputs.get("images", [None])[0] != "IMAGE"
                or save_inputs.get("filename_prefix", [None])[0] != "STRING"):
            raise probe.ProbeError(stage_info, "COMFY_NODE_SCHEMA_MISMATCH")
        probe.emit(stage_info, ok=True, http_status=200, empty_image=True, save_image=True)

        stage_upload = "comfy_native_upload_once"
        fixture = synthetic_png()
        uploaded = json_call(stage_upload, "POST", "/upload/image", files={"image": (INPUT_NAME, fixture, "image/png")},
                             data={"type": "input", "subfolder": INPUT_FOLDER, "overwrite": "false"})
        if (uploaded.get("name"), uploaded.get("subfolder"), uploaded.get("type")) != (INPUT_NAME, INPUT_FOLDER, "input"):
            raise probe.ProbeError(stage_upload, "COMFY_UPLOAD_PATH_MISMATCH")
        probe.emit(stage_upload, ok=True, http_status=200, image_type="input")
        input_read = "comfy_native_input_readback"
        if view_png(probe, http, base, input_read, deadline, filename=INPUT_NAME,
                    subfolder=INPUT_FOLDER, category="input") != fixture:
            raise probe.ProbeError(input_read, "COMFY_UPLOADED_BYTES_MISMATCH")
        probe.emit(input_read, ok=True, http_status=200, equal_bytes=True, bytes=len(fixture))

        ws = None
        try:
            ws = websocket.create_connection(f"ws://127.0.0.1:{port}/ws?clientId={client}", redirect_limit=0,
                                             http_no_proxy=["127.0.0.1"],
                                             timeout=bridge.timeout_left(probe, stage, deadline))
            if ws.getstatus() != 101:
                raise probe.ProbeError(stage, "COMFY_WS_UPGRADE_FAILED")
            hello = json.loads(ws.recv())
            if hello.get("type") != "status" or hello.get("data", {}).get("sid") != client:
                raise probe.ProbeError(stage, "COMFY_WS_CLIENT_MISMATCH")
            probe.emit("comfy_native_ws", ok=True, http_status=101)
            submission = json_call("comfy_submit_once", "POST", "/prompt", json={"client_id": client, "prompt": workflow})
            prompt_id = str(uuid.UUID(submission["prompt_id"]))
            if submission.get("node_errors"):
                raise probe.ProbeError(stage, "COMFY_WORKFLOW_REJECTED")
            probe.emit("comfy_submit_once", ok=True, http_status=200, prompt_id=prompt_id)
            events, finished = set(), set()
            while time.monotonic() < deadline:
                ws.settimeout(bridge.timeout_left(probe, stage, deadline))
                frame = ws.recv()
                if isinstance(frame, bytes):
                    continue
                event = json.loads(frame)
                kind, data = event.get("type"), event.get("data", {})
                if data.get("prompt_id") != prompt_id:
                    continue
                events.add(kind)
                if kind in ("execution_error", "execution_interrupted"):
                    raise probe.ProbeError(stage, "COMFY_EXECUTION_FAILED")
                if kind == "progress_state":
                    finished.update(node for node, values in data.get("nodes", {}).items()
                                    if values.get("state") == "finished" and 0 < values.get("value", 0) == values.get("max"))
                if kind == "execution_success":
                    break
            if finished != set(workflow) or not {"execution_start", "executing", "executed", "execution_success"} <= events:
                raise probe.ProbeError(stage, "COMFY_WS_PROGRESS_UNCONFIRMED")
            probe.emit("comfy_native_events", ok=True, nodes_finished=2, execution_success=True, prompt_id=prompt_id)
        except (websocket.WebSocketException, OSError, ValueError, TypeError, KeyError, AttributeError):
            raise probe.ProbeError(stage, "COMFY_WS_OR_REPLY_FAILED") from None
        finally:
            if ws is not None:
                with suppress(OSError, websocket.WebSocketException):
                    ws.close(timeout=0)

        history_deadline = min(deadline, time.monotonic() + 8)
        while time.monotonic() < history_deadline:
            history = json_call("comfy_native_history", "GET", f"/history/{prompt_id}", until=history_deadline)
            if prompt_id in history:
                break
            time.sleep(0.2)
        else:
            raise probe.ProbeError(stage, "COMFY_HISTORY_UNAVAILABLE")
        try:
            row = history[prompt_id]
            image, = row["outputs"]["2"]["images"]
            filename = image.get("filename")
            if (row["status"].get("status_str") != "success" or row["status"].get("completed") is not True
                    or image.get("type") != "output" or image.get("subfolder") != "" or not isinstance(filename, str)
                    or not re.fullmatch(r"phase0-no-weights_[0-9]{5}_\.png", filename)):
                raise ValueError
        except (TypeError, ValueError, KeyError, AttributeError):
            raise probe.ProbeError(stage, "COMFY_HISTORY_MISMATCH") from None
        probe.emit("comfy_native_history", ok=True, http_status=200, prompt_id=prompt_id)
        payload = view_png(probe, http, base, "comfy_native_view", deadline, filename=filename, subfolder="", category="output")
        if not verified_png(payload):
            raise probe.ProbeError(stage, "COMFY_PNG_MISMATCH")
        probe.emit("comfy_native_view", ok=True, http_status=200, width=WIDTH, height=HEIGHT,
                   bytes=len(payload), png_sha256=sha256(payload).hexdigest(), pixels_verified=True)


def require_paid(probe, colab, deadline):
    status = colab.call("comfy_paid_profile", "GET", "/v1beta/subscription", deadline=deadline)
    if probe.json_object(status, "comfy_paid_profile").get("tier") not in ("SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
        raise probe.ProbeError("comfy_paid_profile", "PAID_TIER_NOT_CONFIRMED")
    probe.emit("comfy_paid_profile", ok=True, http_status=status.status_code)
    stage = "comfy_account_empty"
    listing = colab.call(stage, "GET", "/v1beta/runtimes", deadline=deadline)
    account = probe.json_object(listing, stage)
    if account.get("runtimes", []) != [] or account.get("nextPageToken"):
        raise probe.ProbeError(stage, "ACCOUNT_RUNTIME_STATE_NOT_EMPTY")
    probe.emit(stage, ok=True, http_status=listing.status_code)


def run_comfy(probe, colab, name, runtime, deadline, paramiko, source):
    if not re.fullmatch(r"runtimes/bb-colab-phase0-[a-f0-9]{32}", name):
        raise probe.ProbeError("comfy_guest_start", "UNEXPECTED_RUNTIME_ID")
    connection = probe.Connection.from_runtime(runtime)
    path = f"/content/{name.removeprefix('runtimes/')}-comfy.py"
    probe.runtime_request(colab.http, connection, "comfy_guest_upload", "PUT", f"/api/contents{path}", deadline,
                          expected=(200, 201), json={"type": "file", "format": "text", "content": source})
    readback = probe.runtime_request(colab.http, connection, "comfy_guest_readback", "GET", f"/files{path}", deadline)
    if readback.content != source.encode():
        raise probe.ProbeError("comfy_guest_readback", "FIXTURE_MISMATCH")
    probe.emit("comfy_guest_readback", ok=True, payload_sha256=sha256(source.encode()).hexdigest(),
               download_limit_bytes=ARTIFACT_LIMIT)
    launch_guest(probe, colab, connection, path, deadline)
    wait_for_guest(probe, colab, connection, path, deadline - 35)
    keys = read_host_keys(probe, colab, connection, path, deadline, paramiko)
    with bridge.connect_ssh(probe, colab.http, connection, keys, deadline, paramiko) as transport:
        with bridge.loopback_forward(probe, transport, deadline, paramiko) as port:
            prove_comfy(probe, port, deadline)


def main(argv=None):
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--remaining-approved-cu", type=gpu_inventory.positive_cu)
    parser.add_argument("--max-seconds", type=int, default=300, help="CPU allocation-to-release-start limit (240 to 360 seconds).")
    settings, shared = parser.parse_known_args(argv)
    if "-h" in shared or "--help" in shared:
        parser.print_help()
        return run_live.main(["--help"])
    if settings.remaining_approved_cu is None or settings.remaining_approved_cu > 100 or not 240 <= settings.max_seconds <= 360:
        parser.error("set a positive remaining CU budget (max 100) and a 240–360 second maximum")
    original_run = run_live.run

    def configured_run(probe, args, evidence):
        try:
            import paramiko
            if paramiko.__version__ != "5.1.0":
                raise ValueError
            source = bridge.HOST_KEY_REPORT + "\n" + GUEST.read_text(encoding="utf-8")
            compile(source, "comfy-cpu-guest", "exec")
        except (ImportError, OSError, ValueError, SyntaxError):
            probe.emit("comfy_cloud_setup", ok=False, code="LOCAL_GUEST_OR_DEPENDENCY_UNAVAILABLE")
            return 2
        base_run_cpu = probe.run_cpu

        def run_cpu(colab, run_id, _seconds, _callback):
            path = args.evidence_dir / f"usage-{run_id.hex}.json"
            try:
                before = gpu_inventory.idle_sample(probe, path, "before", time.monotonic() + METER_TIMEOUT)
                evidence.flush()
                if before.balance <= 0:
                    raise probe.ProbeError("usage_budget", "NO_OFFICIAL_AVAILABLE_CU")
                require_paid(probe, colab, time.monotonic() + 10)
            except (probe.ProbeError, OSError) as error:
                probe.emit("preflight", ok=False, code="CPU_CREATE_NOT_STARTED")
                if isinstance(error, probe.ProbeError):
                    raise
                raise probe.ProbeError("comfy_cloud_setup", "EVIDENCE_FILE_UNAVAILABLE") from None

            released, failure = False, None

            def mark_released():
                nonlocal released
                released = True

            def phase(account, name, runtime, deadline):
                active = meter_checkpoint(probe, path, "active", 1, min(deadline - 75, time.monotonic() + 75))
                check_budget(probe, before, active, settings.remaining_approved_cu, deadline)
                run_comfy(probe, account, name, runtime, deadline, paramiko, source)

            try:
                probe.run_runtime(colab, run_id, settings.max_seconds, probe.CPU, phase, on_released=mark_released)
            except probe.ProbeError as error:
                failure = error
            except Exception:
                failure = probe.ProbeError("comfy_cloud_result", "LOCAL_OR_PROTOCOL_ERROR")
            metered = False
            if released:
                try:
                    after = gpu_inventory.idle_sample(probe, path, "after", time.monotonic() + METER_TIMEOUT)
                    consumed = before.balance - after.balance
                    if not 0 <= consumed <= settings.remaining_approved_cu:
                        raise probe.ProbeError("usage_delta", "OFFICIAL_USAGE_OUTSIDE_LIMIT")
                    metered = True
                    probe.emit("comfy_usage_delta", ok=True, observed_cu=float(consumed))
                except probe.ProbeError as error:
                    probe.report_error(error)
            probe.emit("comfy_cloud_result", ok=released and metered and failure is None,
                       original_runtime_released=released, metering_complete=metered, protocol_verified=failure is None)
            if failure:
                raise failure
            if not released or not metered:
                raise probe.ProbeError("comfy_cloud_result", "EXPERIMENT_INCOMPLETE")

        probe.run_cpu = run_cpu
        try:
            return original_run(probe, args, evidence)
        finally:
            probe.run_cpu = base_run_cpu

    run_live.run = configured_run
    try:
        return run_live.main(shared)
    finally:
        run_live.run = original_run


if __name__ == "__main__":
    sys.exit(main())
