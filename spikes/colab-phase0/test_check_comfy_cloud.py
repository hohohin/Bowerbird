from contextlib import nullcontext
from datetime import datetime, timezone
from decimal import Decimal
from hashlib import sha256
import io
import json
from pathlib import Path
import struct
import sys
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4
import zlib

import websocket

import check_comfy_cloud as cloud
import comfy_cpu_guest as guest
import run_live
from check_proxy_expiry import Usage


def response(payload, status=200):
    return SimpleNamespace(status_code=status, json=lambda: payload)


def png(rgb=cloud.PIXEL):
    def chunk(kind, value):
        return struct.pack(">I", len(value)) + kind + value + struct.pack(">I", zlib.crc32(kind + value))

    data = (b"\x00" + rgb * cloud.WIDTH) * cloud.HEIGHT
    header = struct.pack(">IIBBBBB", cloud.WIDTH, cloud.HEIGHT, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(data)) + chunk(b"IEND", b"")


class CloudComfyTests(unittest.TestCase):
    def setUp(self):
        path = Path(__file__).with_name("probe.py")
        self.probe = run_live.load_probe(path, sha256(path.read_bytes()).hexdigest())
        self.probe.emit = Mock()

    def test_png_requires_every_expected_pixel_and_valid_crc(self):
        artifact = png()
        self.assertTrue(cloud.verified_png(artifact))
        self.assertFalse(cloud.verified_png(png(b"\0\xff\x00")))
        self.assertFalse(cloud.verified_png(artifact[:-1]))
        self.assertFalse(cloud.verified_png(artifact + b"extra"))

    def test_download_declared_limit_and_host_allowlist_precede_read(self):
        downloader = guest.BudgetedDownload(time.monotonic() + 2)
        stream = Mock(headers={"Content-Length": "11"})
        downloader.open = Mock(return_value=nullcontext(stream))
        with self.assertRaisesRegex(guest.GuestFailure, "OFFICIAL_DOWNLOAD_DENIED"):
            downloader.copy("https://pypi.org@untrusted.example/pkg", "pypi.org", io.BytesIO(), 10)
        downloader.open.assert_not_called()
        with self.assertRaisesRegex(guest.GuestFailure, "GUEST_DOWNLOAD_LIMIT"):
            downloader.copy("https://pypi.org/pkg", "pypi.org", io.BytesIO(), 10)
        stream.read.assert_not_called()

    def test_download_bounds_bytes_from_undeclared_body(self):
        downloader = guest.BudgetedDownload(time.monotonic() + 2)
        stream = io.BytesIO(b"x" * 99)
        stream.headers = {}
        downloader.open = Mock(return_value=nullcontext(stream))
        output = io.BytesIO()
        with patch.object(guest, "ARTIFACT_LIMIT", 8), self.assertRaisesRegex(guest.GuestFailure, "GUEST_DOWNLOAD_LIMIT"):
            downloader.copy("https://pypi.org/pkg", "pypi.org", output, 10)
        self.assertEqual((downloader.used, stream.tell(), output.getvalue()), (8, 8, b"x" * 8))

    def test_guest_requires_preinstalled_torch_and_uses_pure_cpu_kitchen_wheel(self):
        with patch.object(guest.metadata, "version", side_effect=guest.metadata.PackageNotFoundError):
            with self.assertRaises(guest.GuestFailure) as error:
                guest.require_preinstalled()
        self.assertEqual(error.exception.args, ("PREINSTALLED_REQUIREMENT_MISSING",
                                               "torch" if guest.Requirement else "packaging"))
        version = guest.PACKAGES["comfy-kitchen"]
        wheel = {"packagetype": "bdist_wheel", "yanked": False, "digests": {"sha256": "a" * 64},
                 "size": 10, "url": "https://files.pythonhosted.org/package"}
        pure, gpu = (f"comfy_kitchen-{version}-{tag}.whl" for tag in ("py3-none-any", "cp312-abi3-manylinux_2_27_x86_64"))
        def supply(_url, _host, output, _limit):
            output.write(json.dumps({"info": {"name": "comfy-kitchen", "version": version},
                                     "urls": [{**wheel, "filename": gpu}, {**wheel, "filename": pure}]}).encode())
        downloader = Mock()
        downloader.copy.side_effect = supply
        tags = {"binary": 0, "pure": 1}
        def parse(filename):
            return "comfy-kitchen", version, None, {"pure" if filename == pure else "binary"}
        with (patch.object(guest, "canonicalize_name", create=True, side_effect=lambda name: name),
              patch.object(guest, "parse_wheel_filename", create=True, side_effect=parse)):
            self.assertEqual(guest.wheel_for(downloader, "comfy-kitchen", version, tags)[0], pure)
        self.assertFalse({"torch", "torchvision"} & guest.PACKAGES.keys())

    def test_allowed_small_missing_wheels_are_frozen(self):
        def missing(name):
            raise guest.metadata.PackageNotFoundError(name)

        expected = {"einops": "0.8.2", "sentencepiece": "0.2.3", "safetensors": "0.8.0"}
        with (patch.object(guest, "REUSE", tuple(expected)), patch.object(guest.metadata, "version", side_effect=missing),
              patch.object(guest, "Requirement", side_effect=lambda name: SimpleNamespace(name=name))):
            self.assertEqual(guest.require_preinstalled(), expected)

    def test_one_native_submit_events_history_and_exact_view_query(self):
        self.protocol_check(failed_submit=False)

    def test_no_replay_after_uncertain_native_submit(self):
        self.protocol_check(failed_submit=True)

    def test_no_replay_or_prompt_after_uncertain_upload(self):
        self.protocol_check(failed_submit=False, failed_upload=True)

    def protocol_check(self, *, failed_submit, failed_upload=False):
        probe = self.probe
        prompt = str(uuid4())
        ws = Mock()
        ws.getstatus.return_value = 101
        artifact = png()
        expected = {"filename": "phase0-no-weights_00001_.png", "type": "output", "subfolder": ""}
        input_path = {"filename": cloud.INPUT_NAME, "type": "input", "subfolder": cloud.INPUT_FOLDER}
        replies = [
            {"type": "execution_start", "data": {"prompt_id": prompt}},
            {"type": "executing", "data": {"prompt_id": prompt, "node": "1"}},
            {"type": "progress_state", "data": {"prompt_id": prompt, "nodes": {
                node: {"state": "finished", "value": 1, "max": 1} for node in ("1", "2")}}},
            {"type": "executed", "data": {"prompt_id": prompt}},
            {"type": "execution_success", "data": {"prompt_id": prompt}},
        ]

        def connect(url, **kwargs):
            self.assertEqual(kwargs["redirect_limit"], 0)
            client = url.split("clientId=")[1]
            ws.recv.side_effect = [json.dumps(item) for item in [
                {"type": "status", "data": {"sid": client}}, *replies,
            ]]
            return ws

        def wire(_http, stage, method, url, **options):
            self.assertTrue(url.startswith("http://127.0.0.1:1536/"))
            if url.endswith("/system_stats"):
                return response({"system": {"comfyui_version": "0.45.0"}, "devices": [{"type": "cpu"}]})
            if url.endswith("/object_info/EmptyImage"):
                return response({"EmptyImage": {"output": ["IMAGE"], "input": {"required": {
                    key: ["INT"] for key in ("width", "height", "batch_size", "color")}}}})
            if url.endswith("/object_info/SaveImage"):
                return response({"SaveImage": {"output_node": True, "input": {"required": {
                    "images": ["IMAGE"], "filename_prefix": ["STRING"]}}}})
            if url.endswith("/upload/image"):
                self.assertEqual(method, "POST")
                self.assertFalse(options["retry_transport"])
                self.assertEqual(options["files"]["image"], (cloud.INPUT_NAME, cloud.synthetic_png(), "image/png"))
                self.assertEqual(options["data"], {"type": "input", "subfolder": cloud.INPUT_FOLDER, "overwrite": "false"})
                if failed_upload:
                    raise probe.ProbeError(stage, "HTTP_CONNECTION_ERROR")
                return response({"name": cloud.INPUT_NAME, "type": "input", "subfolder": cloud.INPUT_FOLDER})
            if url.endswith("/prompt"):
                self.assertEqual(method, "POST")
                self.assertFalse(options["retry_transport"])
                self.assertEqual([node["class_type"] for node in options["json"]["prompt"].values()], ["EmptyImage", "SaveImage"])
                if failed_submit:
                    raise probe.ProbeError(stage, "HTTP_CONNECTION_ERROR")
                return response({"prompt_id": prompt})
            if url.endswith(f"/history/{prompt}"):
                return response({prompt: {"status": {"completed": True, "status_str": "success"},
                                           "outputs": {"2": {"images": [{**expected, "asset": {"kind": "png"}}]}}}})
            self.assertTrue(url.endswith("/view"))
            is_input = options["params"].get("type") == "input"
            self.assertEqual(options["params"], input_path if is_input else expected)
            pixels = cloud.synthetic_png() if is_input else artifact
            return nullcontext(SimpleNamespace(raw=io.BytesIO(pixels), headers={"Content-Type": "image/png"}))

        with (patch.object(websocket, "create_connection", side_effect=connect),
              patch.object(probe.requests, "Session", return_value=nullcontext(Mock())),
              patch.object(probe, "request", side_effect=wire) as request):
            if failed_submit or failed_upload:
                with self.assertRaisesRegex(probe.ProbeError, "HTTP_CONNECTION_ERROR"):
                    cloud.prove_comfy(probe, 1536, time.monotonic() + 8)
            else:
                cloud.prove_comfy(probe, 1536, time.monotonic() + 8)
        posts = [call.args[3] for call in request.call_args_list if call.args[2] == "POST"]
        self.assertEqual([url.split("1536", 1)[1] for url in posts],
                         ["/upload/image"] if failed_upload else ["/upload/image", "/prompt"])
        if failed_upload:
            ws.close.assert_not_called()
        else:
            ws.close.assert_called_once_with(timeout=0)

    def test_guest_failure_still_reads_after_release_without_hiding_protocol_failure(self):
        probe = self.probe
        moment = datetime.now(timezone.utc)
        before = Usage(Decimal(200), Decimal(0), 0, moment)
        active = Usage(Decimal(200), Decimal(1), 1, moment)
        after = Usage(Decimal("199.9"), Decimal(0), 0, moment)
        run_id = uuid4()
        settings = SimpleNamespace(run_id=run_id, evidence_dir=Path("."))

        def original_entry(configured, args, evidence):
            with self.assertRaisesRegex(probe.ProbeError, "GUEST_DOWNLOAD_LIMIT"):
                configured.run_cpu(Mock(), run_id, 90, None)
            return 1

        def own_runtime(colab, seen_id, seconds, spec, action, *, on_released):
            self.assertEqual((seen_id, seconds, spec), (run_id, 300, probe.CPU))
            try:
                action(colab, f"runtimes/bb-colab-phase0-{run_id.hex}", {}, time.monotonic() + seconds)
            finally:
                on_released()

        with (
            patch.object(run_live, "run", side_effect=original_entry),
            patch.object(run_live, "main", side_effect=lambda _: run_live.run(probe, settings, io.StringIO())),
            patch.object(probe, "run_runtime", side_effect=own_runtime),
            patch.object(cloud.gpu_inventory, "idle_sample", side_effect=[before, after]) as idle,
            patch.object(cloud, "meter_checkpoint", return_value=active),
            patch.object(cloud, "require_paid"),
            patch.object(cloud, "run_comfy", side_effect=probe.ProbeError("comfy_guest_ready", "GUEST_DOWNLOAD_LIMIT")),
            patch.dict(sys.modules, {"paramiko": SimpleNamespace(__version__="5.1.0")}),
        ):
            self.assertEqual(cloud.main(["--remaining-approved-cu", "1"]), 1)
        self.assertEqual([call.args[2] for call in idle.call_args_list], ["before", "after"])
        probe.emit.assert_any_call("comfy_cloud_result", ok=False, original_runtime_released=True,
                                   metering_complete=True, protocol_verified=False)


if __name__ == "__main__":
    unittest.main()
