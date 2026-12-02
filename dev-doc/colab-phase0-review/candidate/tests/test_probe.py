import contextlib
import io
import json
import sys
from types import SimpleNamespace
import unittest
from unittest.mock import MagicMock, Mock, patch
import uuid

import requests

import probe


RUN_ID = uuid.UUID("c408e81e-cd2f-404d-950a-cb4736afb970")
NAME = f"runtimes/bb-colab-phase0-{RUN_ID.hex}"


def response(body=None, status=200, *, content=b""):
    reply = Mock(status_code=status, content=content)
    reply.json.return_value = body
    return reply


def runtime(name=NAME, *, url="https://host.prod.colab.dev/base", token="fake-proxy-token", minute="00"):
    return {
        "name": name, "runtimeSpec": dict(probe.CPU),
        "connectionInfo": {"url": url, "token": token, "expireTime": f"2026-01-01T01:{minute}:00Z"},
    }


class ProbeTests(unittest.TestCase):
    def setUp(self):
        self.output = io.StringIO()
        self.enterContext(contextlib.redirect_stdout(self.output))

    def test_pkce_known_vector_and_bound_state(self):
        self.assertEqual(probe.pkce("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
                         "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
        self.assertEqual(probe.parse_callback("/oauth/callback?state=bound&code=secret", "bound"),
                         ("secret", None))
        self.assertIsNone(probe.parse_callback("/oauth/callback?state=other&code=secret", "bound"))
        self.assertIsNone(probe.parse_callback("/oauth/callback?state=bound&state=bound&code=secret", "bound"))
        self.assertIsNone(probe.parse_callback("/favicon.ico?state=bound&code=secret", "bound"))
        self.assertEqual(probe.parse_callback("/oauth/callback?state=bound&error=access_denied", "bound"),
                         (None, "access_denied"))
        self.assertEqual(probe.parse_callback("/oauth/callback?state=bound&error=interaction_required", "bound"),
                         (None, "interaction_required"))
        self.assertEqual(probe.parse_callback("/oauth/callback?state=bound&error=private-marker", "bound"),
                         (None, "CALLBACK_INVALID"))
        self.assertIsNone(probe.parse_callback("/oauth/callback?state=wrong&error=login_required", "bound"))

    def test_bounded_oauth_callback_closes_listener_and_does_not_exchange_after_timeout(self):
        clock = [100.0]
        listener = MagicMock(server_port=1234)
        listener.__enter__.return_value = listener
        listener.handle_request.side_effect = lambda: clock.__setitem__(0, clock[0] + listener.timeout)
        http = Mock()
        with (patch.object(probe.time, "monotonic", side_effect=lambda: clock[0]),
              patch.object(probe, "HTTPServer", return_value=listener) as server,
              patch.object(probe.webbrowser, "open", return_value=True) as browser,
              self.assertRaises(probe.ProbeError) as timed_out):
            probe.authorize(http, "synthetic-client", "synthetic-secret", deadline=102.5)
        self.assertEqual(timed_out.exception.code, "CALLBACK_TIMEOUT")
        self.assertEqual(clock[0], 102.5)
        self.assertEqual(server.call_args.args[0], ("127.0.0.1", 0))
        listener.__exit__.assert_called_once()
        browser.assert_called_once()
        http.request.assert_not_called()

    def test_quota_project_only_on_the_rest_client(self):
        http = Mock()
        http.request.side_effect = [
            response({"tier": "SUBSCRIPTION_TIER_PRO"}),
            response({"runtimeSpecs": [{"key": {"accelerator": "L4"}, "eligible": True}]}),
            response({"runtimes": [runtime()]}),
        ]
        self.assertTrue(probe.Colab(http, "fake-access-token", "project-name").inspect("all"))
        self.assertEqual([call.args[1].rsplit("/", 1)[-1] for call in http.request.call_args_list],
                         ["subscription", "runtimespecs", "runtimes"])
        for call in http.request.call_args_list:
            self.assertEqual(call.kwargs["headers"]["X-Goog-User-Project"], "project-name")
        self.assertNotIn("fake-", self.output.getvalue())
        self.assertNotIn(NAME, self.output.getvalue())

        http = Mock()
        http.request.return_value = response({"runtimes": []})
        probe.Colab(http, "another-fake-token", None).inspect("runtimes")
        self.assertNotIn("X-Goog-User-Project", http.request.call_args.kwargs["headers"])

    def test_redirect_is_not_followed_and_http_error_is_redacted(self):
        http = Mock()
        http.request.return_value = response({"error": {
            "status": "PERMISSION_DENIED", "message": "Bearer a-secret",
[REDACTED: potential credential]
        }}, 403)
        with self.assertRaises(probe.ProbeError) as raised:
            probe.request(http, "subscription", "GET", probe.COLAB)
        self.assertFalse(http.request.call_args.kwargs["allow_redirects"])
        probe.report_error(raised.exception)
        self.assertIn("USER_PROJECT_DENIED", self.output.getvalue())
        self.assertNotIn("secret", self.output.getvalue())

    @patch.object(probe.time, "sleep")
    def test_create_retries_same_id_polls_and_releases_own_runtime_on_probe_failure(self, _sleep):
        http = Mock()
        http.request.side_effect = [
            response(status=404), requests.Timeout("secret URL"),
            response({"name": "operations/phase0", "done": False}),
            response({"name": "operations/phase0", "done": True, "response": runtime()}),
            response(runtime()), response({}), response(runtime()), response(status=404),
        ]
        bridge = Mock(side_effect=probe.ProbeError("a_object_info", "REMOTE_ERROR", 404))
        with self.assertRaises(probe.ProbeError) as raised:
            probe.run_cpu(probe.Colab(http, "access", None), RUN_ID, 90, bridge)
        self.assertEqual(raised.exception.stage, "a_object_info")
        first, replay = http.request.call_args_list[1:3]
        self.assertEqual(first.kwargs["params"], replay.kwargs["params"])
        self.assertEqual(first.kwargs["params"], {"requestId": str(RUN_ID), "runtimeId": NAME.split("/")[1]})
        self.assertEqual(first.kwargs["json"], {"runtimeSpec": probe.CPU})
        self.assertEqual(http.request.call_args_list[3].args, ("GET", probe.COLAB + "/v1/operations/phase0"))
        self.assertEqual(http.request.call_args_list[5].args, ("DELETE", probe.COLAB + "/v1beta/" + NAME))
        self.assertIn("delete_readback", self.output.getvalue())
        self.assertNotIn("secret URL", self.output.getvalue())

    @patch.object(probe.time, "sleep")
    def test_interrupted_create_polls_the_original_operation_before_cleanup(self, _sleep):
        http = Mock()
        http.request.side_effect = [
            response(status=404), response({"name": "operations/phase0"}), KeyboardInterrupt,
            response({"name": "operations/phase0", "done": True, "response": runtime()}),
            response({}), response(status=404),
        ]
        with self.assertRaises(KeyboardInterrupt):
            probe.run_cpu(probe.Colab(http, "access", None), RUN_ID, 90, Mock())
        methods = [call.args[0] for call in http.request.call_args_list]
        self.assertEqual(methods, ["GET", "POST", "GET", "GET", "DELETE", "GET"])

    def test_unknown_or_conflicting_runtime_is_never_deleted(self):
        for replies in (
            [response(runtime())],
            [response(status=404),
             response({"done": True, "response": runtime("runtimes/user-existing")}), response(runtime())],
            [response(status=404), requests.Timeout("unknown"), requests.Timeout("unknown"), response(runtime())],
        ):
            with self.subTest(reply_count=len(replies)):
                http = Mock()
                http.request.side_effect = replies
                with self.assertRaises(probe.ProbeError):
                    probe.run_cpu(probe.Colab(http, "access", None), RUN_ID, 90, Mock())
                self.assertNotIn("DELETE", [call.args[0] for call in http.request.call_args_list])

    def test_lost_delete_response_still_checks_release(self):
        colab = Mock()
        colab.call.side_effect = probe.ProbeError("delete", "HTTP_TRANSPORT")
        colab.runtime.return_value = None
        self.assertTrue(probe.cleanup(colab, NAME))
        colab.runtime.assert_called_once()

    def test_connection_trust_boundary_and_repr(self):
        value = probe.Connection.from_runtime(runtime())
        self.assertNotIn("fake-proxy-token", repr(value))
        self.assertNotIn("prod.colab.dev", repr(value))
        for url in ("https://colab.dev.evil.invalid", "https://evil.invalid/?host=colab.dev",
                    "http://prod.colab.dev", "https://password:REDACTED_EMAIL",
                    "https://prod.colab.dev/?private=1", "https://prod.colab.dev:8188"):
            with self.subTest(url=url), self.assertRaises(probe.ProbeError):
                probe.Connection.from_runtime(runtime(url=url))

    @patch.object(probe, "execute_fixture")
    def test_distinguishes_proxy_route_from_working_jupyter_control(self, setup):
        colab = Mock()
        colab.http.request.side_effect = [
            response({"kernels": 0}), response({}, 201), response(content=probe.FIXTURE_SOURCE.encode()),
            response({"error": {"message": "credential=secret"}}, 404),
        ]
        with self.assertRaises(probe.ProbeError) as raised:
            probe.probe_a(colab, NAME, runtime(), probe.time.monotonic() + 90)
        setup.assert_called_once()
        self.assertEqual(raised.exception.stage, "a_object_info")
        self.assertEqual(raised.exception.http_status, 404)
        self.assertIn("jupyter_file_roundtrip", self.output.getvalue())
        self.assertNotIn("a_submit_once", self.output.getvalue())

    @patch.object(probe, "execute_fixture")
    @patch.object(probe, "ws_echo")
    @patch.object(probe.uuid, "uuid4", return_value=RUN_ID)
    def test_a_roundtrip_refreshes_connection_and_never_replays_prompt(self, _run_id, echo, _setup):
        colab = Mock()
        colab.http.request.side_effect = [
            response({"kernels": 0}), response({}, 201), response(content=probe.FIXTURE_SOURCE.encode()),
            response({"fixture": True}), response({"uploaded": True}), response({"prompt_id": str(RUN_ID)}),
            response(content=probe.FIXTURE), response(content=probe.FIXTURE),
        ]
        colab.runtime.return_value = runtime(token="replacement-proxy-token", minute="01")
        probe.probe_a(colab, NAME, runtime(), probe.time.monotonic() + 90)
        calls = colab.http.request.call_args_list
        self.assertEqual(sum(call.args[1].endswith("/prompt") for call in calls), 1)
        self.assertEqual(calls[-2].args[1], calls[-1].args[1])
        self.assertEqual(calls[-2].kwargs["headers"][probe.PROXY_TOKEN], "fake-proxy-token")
        self.assertEqual(calls[-1].kwargs["headers"][probe.PROXY_TOKEN], "replacement-proxy-token")
        self.assertEqual([call.args[1] for call in echo.call_args_list], ["a_websocket", "a_websocket_reconnect"])
        self.assertIn('"crossed_old_expiry": false', self.output.getvalue())
        self.assertNotIn("proxy-token", self.output.getvalue())

    @patch.object(probe, "websocket_proxy", return_value={"http_proxy_host": "proxy.example", "http_proxy_port": 8080})
    def test_websocket_validates_response_and_passes_proxy_and_no_redirect_settings(self, _proxy):
        class WebSocketError(Exception):
            pass

        connection = probe.Connection.from_runtime(runtime())
        client = Mock()
        client.recv.side_effect = [probe.FIXTURE.decode(), "different"]
        library = SimpleNamespace(create_connection=Mock(return_value=client), WebSocketException=WebSocketError)
        with patch.dict(sys.modules, {"websocket": library}):
            probe.ws_echo(connection, "a_websocket", probe.time.monotonic() + 5)
            with self.assertRaises(probe.ProbeError) as raised:
                probe.ws_echo(connection, "a_websocket", probe.time.monotonic() + 5)
        self.assertEqual(raised.exception.code, "FIXTURE_MISMATCH")
        self.assertEqual(library.create_connection.call_args.args,
                         ("wss://host.prod.colab.dev/base/proxy/8188/ws",))
        self.assertEqual(library.create_connection.call_args.kwargs["redirect_limit"], 0)
        self.assertEqual(library.create_connection.call_args.kwargs["http_proxy_host"], "proxy.example")
        self.assertEqual(library.create_connection.call_args.kwargs["header"][probe.PROXY_TOKEN], connection.token)
        self.assertEqual(client.close.call_count, 2)
        self.assertNotIn(connection.token, self.output.getvalue())

    def test_remote_fixture_compiles_and_is_loopback_only(self):
        compile(probe.FIXTURE_SOURCE, "synthetic_fixture.py", "exec")
        self.assertIn('address="127.0.0.1"', probe.FIXTURE_SOURCE)
        self.assertNotIn("0.0.0.0", probe.FIXTURE_SOURCE)

    def test_evidence_is_json_and_unknown_tier_remains_unknown(self):
        details = probe.inspect_result("subscription", {"tier": "future"})
        probe.emit("subscription", **details)
        self.assertEqual(json.loads(self.output.getvalue()), {
            "stage": "subscription", "tier_free": False, "tier_pro": False, "tier_pro_plus": False,
        })


if __name__ == "__main__":
    unittest.main()
