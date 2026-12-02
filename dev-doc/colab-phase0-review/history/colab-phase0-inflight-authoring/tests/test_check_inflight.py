from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import check_inflight as qa
import run_live
from test_check_expiry import Clock, SOURCE


class InflightTests(unittest.TestCase):
    def setUp(self):
        self.probe = run_live.load_probe(SOURCE, hashlib.sha256(SOURCE.read_bytes()).hexdigest())
        self.probe.emit = Mock()
        self.clock = Clock()
        self.enterContext(patch.object(qa.time, "monotonic", self.clock.monotonic))
        self.enterContext(patch.object(qa.time, "sleep", self.clock.sleep))
        self.enterContext(patch.object(qa.time, "time", lambda: self.clock.now + 1000))

    def test_fixture_source_compiles_with_loopback_and_lifetime(self):
        compile(qa.FIXTURE_SOURCE, "inflight-fixture", "exec")
        self.assertIn('.listen(8188, address="127.0.0.1"', qa.FIXTURE_SOURCE)
        self.assertIn("loop.call_later(180, loop.stop)", qa.FIXTURE_SOURCE)
        self.assertEqual(qa.FIXTURE_SOURCE.count("\nloop.start()\n"), 1)

    def test_uncertain_post_is_never_retried(self):
        self.probe.request = Mock(side_effect=self.probe.ProbeError("inflight_submit_once", "HTTP_TRANSPORT"))
        with self.assertRaisesRegex(self.probe.ProbeError, "HTTP_TRANSPORT"):
            qa.start_job(self.probe, Mock(), "http://127.0.0.1:1234", "synthetic-job", 110, 1110)
        self.probe.request.assert_called_once()
        self.assertEqual(self.probe.request.call_args.args[2], "POST")

    def test_before_and_after_use_different_ssh_credentials_and_same_job(self):
        expiry = datetime.fromtimestamp(1200, timezone.utc)
        initial = SimpleNamespace(expiry=expiry)
        candidate = object()
        self.clock.now = 100
        ordered = []

        @contextmanager
        def connect(probe, http, connection, keys, deadline, paramiko):
            self.assertEqual(keys, {"same-host-key"})
            ordered.append(("connect", connection, self.clock.now))
            try:
                yield object()
            finally:
                ordered.append(("close", connection, self.clock.now))

        @contextmanager
        def forward(*_):
            yield 1234

        def start(probe, http, base, prompt_id, expires_at, expiry_unix):
            ordered.append(("POST", prompt_id, self.clock.now))
            return {"started_at": 1193}

        def resume(probe, http, base, prompt_id, first, expiry_unix, deadline):
            self.assertEqual(first["started_at"], 1193)
            ordered.append(("GET", prompt_id, self.clock.now))
            return qa.Crossing(True, True)

        original = self.probe.FIXTURE_SOURCE
        def prepare(probe, *_):
            self.assertEqual(probe.FIXTURE_SOURCE, qa.FIXTURE_SOURCE)
            return {"same-host-key"}

        with (
            patch.object(qa.check_b_forward, "prepare_fixture", side_effect=prepare),
            patch.object(qa.check_b_forward, "connect_ssh", side_effect=connect),
            patch.object(qa.check_b_forward, "loopback_forward", side_effect=forward),
            patch.object(qa, "start_job", side_effect=start),
            patch.object(qa, "resume_job", side_effect=resume),
        ):
            result = qa.prove_crossing(self.probe, Mock(), "runtimes/test-owned", initial, candidate, 200, 300, Mock())

        self.assertEqual(result, qa.Crossing(True, True))
        self.assertEqual(self.probe.FIXTURE_SOURCE, original)
        self.assertEqual([event[0] for event in ordered], ["connect", "POST", "close", "connect", "GET", "close"])
        self.assertIs(ordered[0][1], initial)
        self.assertIs(ordered[3][1], candidate)
        self.assertEqual(ordered[1][1], ordered[4][1])
        self.assertLess(ordered[1][2], 200)
        self.assertGreater(ordered[4][2], 200)

    def test_read_after_expiry_must_prove_finish_was_after_expiry(self):
        first = {"started_at": 1191.0, "completed_units": 8}
        row = {**first, "phase": "succeeded", "completed_units": 96, "total_units": 96,
               "finished_at": 1199.9, "service_now": 1201.0, "digest": "1" * 64}
        with patch.object(qa, "read_job", return_value=row):
            result = qa.resume_job(self.probe, Mock(), "http://127.0.0.1:1234", "synthetic-job", first, 1200, 300)
        self.assertEqual(result, qa.Crossing(resumed=True, completed=False))

    def test_different_progress_after_reconnect_is_rejected(self):
        first = {"started_at": 1191.0, "completed_units": 8}
        row = {"started_at": 1191.0, "phase": "running", "completed_units": 3, "service_now": 1201.0}
        with patch.object(qa, "read_job", return_value=row):
            result = qa.resume_job(self.probe, Mock(), "http://127.0.0.1:1234", "synthetic-job", first, 1200, 300)
        self.assertEqual(result, qa.Crossing(False, False))


if __name__ == "__main__":
    unittest.main()
