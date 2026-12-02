"""Offline tests of the exact guest filesystem and streaming operations."""
from contextlib import contextmanager
from io import BytesIO
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

import guest

RESERVE = 10_000_000_000


def asset(data, name="fixture.safetensors"):
    return {"relative_path": f"models/diffusion_models/{name}",
            "size": len(data), "sha256": hashlib.sha256(data).hexdigest()}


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

