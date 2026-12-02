"""Distinguish the two bridge capabilities on one disposable public-REST CPU runtime."""

from contextlib import contextmanager
import sys
import time
from urllib.parse import urlencode, urlsplit, urlunsplit

import run_live


# Runs only inside the already isolated synthetic fixture on the new CPU instance.
# A status file passes only the known marker and HTTP status back to the approved probe.
FIXTURE_CHECK = r"""
async def verify_fixture_loopback():
    import json
    from pathlib import Path
    from tornado.httpclient import AsyncHTTPClient

    status = None
    fixture = False
    try:
        response = await AsyncHTTPClient().fetch(
            "http://127.0.0.1:8188/object_info", raise_error=False,
            follow_redirects=False, request_timeout=2,
        )
        status = response.code
        fixture = status == 200 and json.loads(response.body) == {"fixture": True}
    except Exception:
        pass
    report = Path(__file__ + ".status.json")
    temporary = report.with_suffix(".tmp")
    temporary.write_text(json.dumps({"status": status, "fixture": fixture}), encoding="utf-8")
    temporary.replace(report)

loop.add_callback(verify_fixture_loopback)
"""


def status_value(value):
    return value if type(value) is int and 100 <= value <= 599 else None


@contextmanager
def verify_inner_fixture(probe):
    original_source = probe.FIXTURE_SOURCE
    original_execute = probe.execute_fixture
    marker = "\nloop.start()\n"
    if original_source.count(marker) != 1:
        raise probe.ProbeError("bridge_setup", "FIXTURE_SOURCE_UNEXPECTED")

    def execute(http, connection, file_path, deadline):
        original_execute(http, connection, file_path, deadline)
        for _ in range(4):
            response = probe.runtime_request(
                http, connection, "a_loopback", "GET", f"/files{file_path}.status.json", deadline,
                expected=(200, 404),
            )
            if response.status_code == 200:
                result = probe.json_object(response, "a_loopback")
                status = status_value(result.get("status"))
                ok = status == 200 and result.get("fixture") is True
                probe.emit("a_loopback", ok=ok, http_status=status)
                if not ok:
                    raise probe.ProbeError("a_loopback", "FIXTURE_MARKER_ABSENT", status)
                return
            time.sleep(0.25)
        raise probe.ProbeError("a_loopback", "FIXTURE_PROOF_UNAVAILABLE")

    probe.FIXTURE_SOURCE = original_source.replace(marker, "\n" + FIXTURE_CHECK + marker, 1)
    probe.execute_fixture = execute
    try:
        yield
    finally:
        probe.FIXTURE_SOURCE = original_source
        probe.execute_fixture = original_execute


def probe_extension(probe, http, connection, deadline):
    stage = "server_proxy_extension_route"
    try:
        response = probe.runtime_request(
            http, connection, stage, "GET", "/server-proxy/servers-info", deadline,
        )
        payload = probe.json_object(response, stage)
        discovered = isinstance(payload.get("server_processes"), list)
        probe.emit(stage, ok=discovered, http_status=response.status_code,
                   serving_extension="observed" if discovered else "unknown")
    except probe.ProbeError as error:
        probe.emit(stage, ok=False, http_status=error.http_status, serving_extension="unknown")


def ssh_capability(probe, colab, name, deadline):
    stage = "b_ssh_capability"
    try:
        profile = colab.call(stage, "GET", "/v1beta/subscription", deadline=deadline)
        tier = probe.json_object(profile, stage).get("tier")
        if tier not in ("SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
            probe.emit(stage, ok=False, code="PAID_TIER_NOT_CONFIRMED")
            return
        renewed = colab.runtime(name, stage, deadline)
        if renewed.get("name") != name:
            raise probe.ProbeError(stage, "WRONG_RUNTIME")
        connection = probe.Connection.from_runtime(renewed)
        control = probe.runtime_request(colab.http, connection, "b_auth_control", "GET", "/api/status", deadline)
        probe.json_object(control, "b_auth_control")
        probe.emit("b_auth_control", ok=True, http_status=control.status_code)
        import websocket
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

        public_key = Ed25519PrivateKey.generate().public_key().public_bytes(Encoding.OpenSSH, PublicFormat.OpenSSH)
        host = urlsplit(connection.url)
        endpoint = urlunsplit(("https", host.netloc, "/colab/ssh", "", ""))
        proxy = probe.websocket_proxy(endpoint)
        ca_bundle = colab.http.merge_environment_settings(endpoint, {}, None, None, None)["verify"]
        sslopt = {"ca_certs": ca_bundle} if isinstance(ca_bundle, str) else {}
        timeout = min(6, deadline - time.monotonic())
        if timeout <= 0:
            raise probe.ProbeError(stage, "TIME_LIMIT")
        query = urlencode({"colab-runtime-proxy-token": connection.token})
        ws_url = urlunsplit(("wss", host.netloc, "/colab/ssh", query, ""))
        client = websocket.create_connection(
            ws_url, header={"X-Colab-Ssh-Pubkey": public_key.decode("ascii")},
            timeout=timeout, redirect_limit=0, sslopt=sslopt, **proxy,
        )
        try:
            status = status_value(client.getstatus())
            probe.emit(stage, ok=status == 101, http_status=status, forward_verified=False)
        finally:
            client.close(timeout=0)
    except ImportError:
        probe.emit(stage, ok=False, code="CRYPTOGRAPHY_UNAVAILABLE")
    except probe.ProbeError as error:
        probe.emit(stage, ok=False, http_status=status_value(error.http_status))
    except Exception as error:
        probe.emit(stage, ok=False, http_status=status_value(getattr(error, "status_code", None)))


def check_bridge(probe, original_a, colab, name, runtime, deadline):
    connection = probe.Connection.from_runtime(runtime)
    control = probe.runtime_request(colab.http, connection, "a_auth_control", "GET", "/api/status", deadline)
    probe.json_object(control, "a_auth_control")
    probe.emit("a_auth_control", ok=True, http_status=control.status_code)
    probe_extension(probe, colab.http, connection, deadline)
    try:
        with verify_inner_fixture(probe):
            original_a(colab, name, runtime, deadline)
    except probe.ProbeError as error:
        probe.report_error(error)
        ssh_capability(probe, colab, name, deadline)
        raise probe.ProbeError("bridge", "A_NOT_VERIFIED") from None
    probe.emit("bridge", ok=True, a_verified=True)


def main(argv=None):
    load = run_live.load_probe

    def configured_probe(path, approved_hash):
        probe = load(path, approved_hash)
        original_a = probe.probe_a
        probe.probe_a = lambda colab, name, runtime, deadline: check_bridge(
            probe, original_a, colab, name, runtime, deadline,
        )
        return probe

    run_live.load_probe = configured_probe
    try:
        return run_live.main(argv)
    finally:
        run_live.load_probe = load


if __name__ == "__main__":
    sys.exit(main())
