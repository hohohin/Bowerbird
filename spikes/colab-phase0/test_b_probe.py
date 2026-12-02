"""Offline checks for the standalone Colab bridge diagnostics."""

import hashlib
from types import SimpleNamespace
import unittest
from unittest.mock import Mock

from check_b_forward import WebSocketStream, finish_ssh_close
from check_bridge import verify_inner_fixture
from run_live import load_probe


class BridgeProbeTests(unittest.TestCase):
    def test_load_probe_only_after_matching_review_digest(self):
        source = b"REVIEW_FIXTURE = True\n"
        path = Mock()
        path.read_bytes.return_value = source
        self.assertTrue(load_probe(path, hashlib.sha256(source).hexdigest()).REVIEW_FIXTURE)
        with self.assertRaisesRegex(ValueError, "unapproved probe"):
            load_probe(path, "0" * 64)

    def test_synthetic_fixture_changes_are_scoped_to_the_bridge_check(self):
        source = "loop = None\nloop.start()\n"
        original = Mock()
        probe = SimpleNamespace(FIXTURE_SOURCE=source, execute_fixture=original)
        with self.assertRaisesRegex(ValueError, "simulated failure"):
            with verify_inner_fixture(probe):
                self.assertIn("verify_fixture_loopback", probe.FIXTURE_SOURCE)
                self.assertIsNot(probe.execute_fixture, original)
                raise ValueError("simulated failure")
        self.assertEqual(probe.FIXTURE_SOURCE, source)
        self.assertIs(probe.execute_fixture, original)

    def test_ssh_stream_closes_raw_socket_when_peer_already_closed(self):
        client = Mock()
        raw_socket = client.sock
        client.close.side_effect = OSError("local close failure")
        stream = WebSocketStream(client, SimpleNamespace(), float("inf"))

        self.assertEqual(finish_ssh_close(None, stream), "WEBSOCKET_CLOSE_FAILED")
        self.assertTrue(stream._closed)
        raw_socket.shutdown.assert_called_once()
        raw_socket.close.assert_called_once()

    def test_ssh_shutdown_wakes_and_joins_transport_thread(self):
        client = Mock()
        stream = WebSocketStream(client, SimpleNamespace(), float("inf"))
        transport = Mock()
        transport.is_alive.side_effect = [True, False]

        self.assertIsNone(finish_ssh_close(transport, stream))
        transport.close.assert_called_once()
        transport.join.assert_called_once_with(1)
        client.close.assert_called_once_with(timeout=0)
        self.assertTrue(stream._closed)

    def test_ssh_shutdown_reports_thread_that_did_not_exit(self):
        stream = WebSocketStream(Mock(), SimpleNamespace(), float("inf"))
        transport = Mock()
        transport.is_alive.return_value = True

        self.assertEqual(finish_ssh_close(transport, stream), "SSH_THREAD_STILL_RUNNING")
        transport.close.assert_called_once()
        transport.join.assert_called_once_with(1)
