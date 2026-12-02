"""Offline tests of the exact guest filesystem and streaming operations."""
from contextlib import contextmanager
from io import BytesIO
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from urllib.request import Request

import guest

RESERVE = 10_000_000_000


def asset(data, name="fixture.safetensors"):
    return {"relative_path": f"models/diffusion_models/{name}",
            "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


class ModelSourceTests(unittest.TestCase):
    def test_model_url_allowlist(self):
        for url in (
            "https://huggingface.co/Comfy-Org/model/resolve/pin/file",
            "https://Hub.HuggingFace.CO/file",
            "https://us.aws.cdn.hf.co/file",
            "https://cdn-lfs-us-1.hf.co/file",
            "https://cas-bridge.xethub.hf.co/file?X-Amz-Signature=fixture",
        ):
            with self.subTest(url=url):
                self.assertTrue(guest.allowed_model_url(url))
        for url in (
            None, "//huggingface.co/file", "http://huggingface.co/file",
            "https://huggingface.co:443/file", "https://huggingface.co:8443/file",
            "https://huggingface.co:/file", "https://huggingface.co:bad/file",
            "https://@huggingface.co/file", "https://user:password@huggingface.co/file",
            "https://huggingface.co/#fragment", "https://huggingface.co/#",
            "https://huggingface.co./file", "https://cdn.hf.co./file",
            "https://huggingface.co.evil.com/file", "https://cdn.hf.co.evil.com/file",
            "https://not-huggingface.co/file", "https://not-hf.co/file", "https://hf.co/file",
            "https://127.0.0.1/file", "https://[::1]/file", "https://localhost/file",
            "https://modelscope.cn/models/file", "https://hugg\ningface.co/file",
        ):
            with self.subTest(url=url):
                self.assertFalse(guest.allowed_model_url(url))

    def test_redirect_allows_only_known_statuses_and_drops_all_headers(self):
        redirect = guest.ModelRedirect()
        request = Request("https://huggingface.co/folder/file", headers={
            "Authorization": "fixture", "Cookie": "fixture", "X-Other": "fixture",
        })
        request.add_unredirected_header("Proxy-Authorization", "fixture")
        for code in (301, 302, 303, 307, 308):
            with self.subTest(code=code):
                next_request = redirect.redirect_request(
                    request, None, code, "", {}, "//cas-bridge.xethub.hf.co/file?sig=fixture")
                self.assertEqual(next_request.full_url, "https://cas-bridge.xethub.hf.co/file?sig=fixture")
                self.assertEqual(next_request.get_method(), "GET")
                self.assertEqual(next_request.header_items(), [])
        with self.assertRaisesRegex(guest.Failure, "model_source_unavailable"):
            redirect.redirect_request(request, None, 304, "", {}, "/file")

    def test_redirect_rejects_invalid_targets_and_limits_total_hops(self):
        redirect = guest.ModelRedirect()
        request = Request("https://huggingface.co/folder/file")
        for target in (
            "https://huggingface.co.evil.com/file", "http://huggingface.co/file",
            "file:///tmp/file", "//127.0.0.1/file", "/file#fragment", "/file#", "//[::1",
        ):
            with self.subTest(target=target):
                with self.assertRaisesRegex(guest.Failure, "invalid_model_source"):
                    redirect.redirect_request(request, None, 302, "", {}, target)
        for hop in range(5):
            request = redirect.redirect_request(request, None, 302, "", {}, f"file-{hop}")
            self.assertEqual(request.full_url, f"https://huggingface.co/folder/file-{hop}")
        with self.assertRaisesRegex(guest.Failure, "model_source_unavailable"):
            redirect.redirect_request(request, None, 302, "", {}, "https://us.aws.cdn.hf.co/final")


class GuestTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve()
        self.mirror = self.root / "mirror.json"
        self.status = self.root / "bb_bootstrap_status.json"
        self.calls = []

    def prepare(self, contents, item, spaces, *, mode="image", case="run", check=lambda: None):
        progress = guest.Progress({
            "binding": {"runtime": "runtimes/local-fixture", "nonce": "fixture"},
            "mode": mode, "total": item["size"], "status_path": str(self.status),
        }, self.mirror)
        disk = iter(spaces)

        @contextmanager
        def open_source(url):
            self.calls.append(url)
            reply = BytesIO(contents)
            reply.headers = {}
            yield reply

        guest.prepare_models(self.root, [item], self.root / case,
                             {item["relative_path"]: "synthetic-secret"}, progress,
                             check, open_source, lambda: next(disk), RESERVE)
        progress.write("ready")

    def test_disk_boundaries_and_only_verified_objects_are_credited(self):
        item = asset(b"good")
        with self.assertRaisesRegex(guest.Failure, "insufficient_guest_disk"):
            self.prepare(b"good", item, [RESERVE + 3])
        self.assertEqual(self.calls, [])
        with self.assertRaisesRegex(guest.Failure, "insufficient_guest_disk"):
            self.prepare(b"good", item, [RESERVE + 4, RESERVE - 1])
        self.calls.clear()
        self.prepare(b"", item, [RESERVE], case="fresh-projection")
        self.assertEqual(self.calls, [])
        cached = self.root / ".model-store" / item["sha256"] / "fixture.safetensors"
        cached.write_bytes(b"junk")
        with self.assertRaisesRegex(guest.Failure, "insufficient_guest_disk"):
            self.prepare(b"good", item, [RESERVE])

    def test_same_filename_different_hashes_are_isolated(self):
        first, second = asset(b"image"), asset(b"video")
        self.prepare(b"image", first, [RESERVE + 5, RESERVE], case="image")
        self.prepare(b"video", second, [RESERVE + 5, RESERVE], mode="frames", case="video")
        for name, item in [("image", first), ("video", second)]:
            projected = self.root / name / item["relative_path"]
            cached = self.root / ".model-store" / item["sha256"] / "fixture.safetensors"
            self.assertEqual(projected.read_bytes(), name.encode())
            self.assertEqual(cached.read_bytes(), name.encode())

    def test_corruption_truncation_overrun_and_cancel_clean_pending_files(self):
        for contents, code in [(b"junk", "model_sha_mismatch"), (b"x", "model_size_mismatch"),
                               (b"too-long", "model_size_mismatch")]:
            with self.assertRaisesRegex(guest.Failure, code):
                self.prepare(contents, asset(b"good"), [RESERVE + 4])
            self.assertEqual(list(self.root.rglob("*.part")), [])
            self.assertEqual(list(self.root.rglob("*.safetensors")), [])

        def cancel_after_source_open():
            if len(self.calls) > 3:
                raise guest.Failure("bootstrap_cancelled")

        with self.assertRaisesRegex(guest.Failure, "bootstrap_cancelled"):
            self.prepare(b"good", asset(b"good"), [RESERVE + 4], check=cancel_after_source_open)
        self.assertEqual(list(self.root.rglob("*.part")), [])

    def test_rejects_traversal(self):
        with self.assertRaisesRegex(guest.Failure, "unsafe_model_cache_path"):
            guest.safe_path(self.root, self.root / ".." / "escape")

    def test_rejects_symlink(self):
        target = self.root / "outside"
        target.mkdir()
        try:
            (self.root / ".model-store").symlink_to(target, target_is_directory=True)
        except (OSError, NotImplementedError):
            self.skipTest("creating symlinks is unavailable")
        with self.assertRaisesRegex(guest.Failure, "unsafe_model_cache_path"):
            self.prepare(b"good", asset(b"good"), [RESERVE + 4])

    def test_atomic_progress_has_only_public_status(self):
        self.prepare(b"good", asset(b"good"), [RESERVE + 4, RESERVE])
        payload = json.loads(self.status.read_bytes())
        self.assertEqual(payload, {
            "phase": "ready", "mode": "image", "completedBytes": 4, "verifiedBytes": 4,
            "totalBytes": 4, "code": None, "release": None,
        })
        self.assertEqual(json.loads(self.mirror.read_bytes())["value"], payload)
        self.assertNotIn("synthetic-secret", self.mirror.read_text())
        self.assertEqual(list(self.root.rglob("*.part")), [])


if __name__ == "__main__":
    unittest.main()

