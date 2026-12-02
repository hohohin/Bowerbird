"""Run one installed stock ComfyUI process and one synthetic loopback prompt."""

import asyncio
import hashlib
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
from uuid import UUID, uuid4

import aiohttp
from PIL import Image


PORTABLE = Path(r"REDACTED_LOCAL_PATH")
SOURCE = PORTABLE / "ComfyUI"
FRONTEND = PORTABLE / "python_embeded/Lib/site-packages/comfyui_frontend_package/static"
WIDTH, HEIGHT, COLOR = 64, 32, 0x00FFFF


def make_child_environment(runtime_temp):
    os_keys = ("SystemRoot", "WINDIR", "PATH", "PATHEXT", "COMSPEC", "SYSTEMDRIVE", "NUMBER_OF_PROCESSORS")
    safe = {key: os.environ[key] for key in os_keys if key in os.environ}
    safe.update(TEMP=str(runtime_temp), TMP=str(runtime_temp), HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                HF_HUB_DISABLE_TELEMETRY="1", CUDA_VISIBLE_DEVICES="-1", OMP_NUM_THREADS="1")
    return safe


async def fetch_json(http, method, target, **options):
    async with http.request(method, target, allow_redirects=False, **options) as response:
        assert response.status == 200, (method, response.status)
        return await response.json()


async def verify_protocol(port, folder, record):
    base = f"http://127.0.0.1:{port}"
    client_id = uuid4().hex
    workflow = {
        "1": {"class_type": "EmptyImage", "inputs": {"width": WIDTH, "height": HEIGHT, "batch_size": 1, "color": COLOR}},
        "2": {"class_type": "SaveImage", "inputs": {"filename_prefix": "phase0-no-weights", "images": ["1", 0]}},
    }
    async with aiohttp.ClientSession(trust_env=False, timeout=aiohttp.ClientTimeout(total=8)) as http:
        system = await fetch_json(http, "GET", f"{base}/system_stats")
        record["comfyui_version"] = system["system"]["comfyui_version"]
        assert record["comfyui_version"] == "0.45.0"
        assert system["devices"] and all(device["type"] == "cpu" for device in system["devices"])
        record["cpu_only"] = True
        for node in ("EmptyImage", "SaveImage"):
            assert node in await fetch_json(http, "GET", f"{base}/object_info/{node}")

        events, executed_nodes, finished_nodes = [], set(), set()
        async with http.ws_connect(f"ws://127.0.0.1:{port}/ws", params={"clientId": client_id}) as ws:
            async with asyncio.timeout(12):
                status = await ws.receive_json()
                assert status["type"] == "status" and status["data"]["sid"] == client_id
                record["websocket_upgrade"] = 101
                record["prompt_post_attempts"] = 1
                submission = await fetch_json(http, "POST", f"{base}/prompt", json={"client_id": client_id, "prompt": workflow})
                prompt_id = str(UUID(submission["prompt_id"]))
                assert not submission.get("node_errors")
                record["prompt_http_status"] = 200
                record["prompt_id"] = prompt_id
                while True:
                    frame = await ws.receive()
                    if frame.type != aiohttp.WSMsgType.TEXT:
                        assert frame.type is aiohttp.WSMsgType.BINARY, frame.type
                        continue
                    event = json.loads(frame.data)
                    event_type, data = event["type"], event["data"]
                    if data.get("prompt_id") != prompt_id:
                        continue
                    assert event_type not in ("execution_error", "execution_interrupted")
                    events.append(event_type)
                    if event_type == "executing" and data.get("node") in workflow:
                        executed_nodes.add(data["node"])
                    if event_type == "progress_state":
                        for node_id, node in data["nodes"].items():
                            if node_id in workflow and node["state"] == "finished" and 0 < node["value"] == node["max"]:
                                finished_nodes.add(node_id)
                    if event_type == "execution_success":
                        break
        assert {"execution_start", "progress_state", "executed", "execution_success"} <= set(events), events
        assert executed_nodes == finished_nodes == set(workflow), (executed_nodes, finished_nodes)
        record["ws_events"] = events
        record["ws_finished_nodes"] = sorted(finished_nodes)
        record["ws_legacy_progress_count"] = events.count("progress")

        async with asyncio.timeout(8):
            while True:
                history = await fetch_json(http, "GET", f"{base}/history/{prompt_id}")
                if prompt_id in history:
                    break
                await asyncio.sleep(0.15)
        result = history[prompt_id]
        assert result["status"]["completed"] and result["status"]["status_str"] == "success"
        image, = result["outputs"]["2"]["images"]
        filename = image["filename"]
        assert image["type"] == "output" and not image["subfolder"]
        assert filename == Path(filename).name and filename.startswith("phase0-no-weights_")
        record["history_http_status"] = 200
        view = {"filename": filename, "subfolder": image["subfolder"], "type": image["type"]}
        async with http.get(f"{base}/view", params=view, allow_redirects=False) as response:
            assert response.status == 200 and response.content_type == "image/png"
            png = await response.read()
        assert 32 < len(png) < 16_384 and png == (folder / "output" / filename).read_bytes()
        with Image.open(io.BytesIO(png)) as decoded:
            assert decoded.format == "PNG" and decoded.mode == "RGB" and decoded.size == (WIDTH, HEIGHT)
            assert decoded.getextrema() == ((0, 0), (255, 255), (255, 255))
        record.update(view_http_status=200, png_file=filename, png_bytes=len(png), png_size=[WIDTH, HEIGHT],
                      png_sha256=hashlib.sha256(png).hexdigest(), png_matches_disk=True, synthetic_pixels_verified=True)


def main():
    folder = Path(__file__).resolve().parent / f"run-{uuid4().hex}"
    folder.mkdir()
    runtime_temp = folder / "temp"
    runtime_temp.mkdir()
    assert not (SOURCE / "extra_model_paths.yaml").exists()
    assert (FRONTEND / "index.html").is_file()
    with socket.socket() as reserved:
        reserved.bind(("127.0.0.1", 0))
        port = reserved.getsockname()[1]
    cmd = [sys.executable, "-s", "-B", "-u", str(SOURCE / "main.py"), "--cpu", "--listen", "127.0.0.1", "--port", str(port),
           "--base-directory", str(folder), "--front-end-root", str(FRONTEND), "--disable-auto-launch",
           "--disable-all-custom-nodes", "--disable-assets", "--offline"]
    record = {"scope": "local-stock-comfyui-synthetic", "workflow": ["EmptyImage", "SaveImage"], "port": port}
    logfile = folder / "server.log"
    with logfile.open("wb") as log:
        process = subprocess.Popen(cmd, cwd=folder, env=make_child_environment(runtime_temp), stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=subprocess.STDOUT, creationflags=subprocess.CREATE_NO_WINDOW)
        try:
            marker = f"http://127.0.0.1:{port}".encode()
            until = time.monotonic() + 75
            while marker not in logfile.read_bytes():
                if process.poll() is not None or time.monotonic() >= until:
                    raise RuntimeError(f"ComfyUI startup unavailable. See {logfile}.")
                time.sleep(0.2)
            assert process.poll() is None
            asyncio.run(verify_protocol(port, folder, record))
        finally:
            if process.poll() is None:
                process.terminate()
            record["child_exit_code"] = process.wait(timeout=10)
            with socket.socket() as after:
                after.settimeout(1)
                record["listener_closed"] = after.connect_ex(("127.0.0.1", port)) != 0
            evidence = folder / "receipt.json"
            evidence.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
            print(evidence, flush=True)
    assert record["listener_closed"]


if __name__ == "__main__":
    main()
