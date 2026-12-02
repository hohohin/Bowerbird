"""Verify SSH host identity and a loopback forward on one disposable Colab CPU runtime."""

import base64
from contextlib import contextmanager, suppress
import io
import logging
import queue
import re
import socket
import socketserver
import sys
import threading
import time
from urllib.parse import urlencode, urlsplit, urlunsplit
import uuid

import check_bridge
import run_live


LOOPBACK = "127.0.0.1"
FIXTURE_PORT = 8188
HOST_KEY_TYPES = ("ssh-ed25519", "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384",
                  "ecdsa-sha2-nistp521", "ssh-rsa")
HOST_SIGNATURE_TYPES = HOST_KEY_TYPES[:-1] + ("rsa-sha2-256", "rsa-sha2-512")

# A fixed, bounded read of default OpenSSH public host files on the just-created VM.
# Only canonical public tokens are returned through its authenticated Jupyter file service.
HOST_KEY_REPORT = r"""
def write_fixture_host_keys():
    import json
    import os
    from pathlib import Path
    import re
    import stat

    keys = []
    for suffix in ("ed25519", "ecdsa", "rsa"):
        path = Path("/etc/ssh") / f"ssh_host_{suffix}_key.pub"
        try:
            if path.resolve(strict=True) != path:
                continue
            def public_file(path, flags):
                return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)
            with open(path, "rb", opener=public_file) as public:
                details = os.fstat(public.fileno())
                if not stat.S_ISREG(details.st_mode) or not 0 < details.st_size <= 4096:
                    continue
                fields = public.read(4097).split(None, 2)
            if len(fields) < 2 or not re.fullmatch(rb"[A-Za-z0-9+/=]{1,3072}", fields[1]):
                continue
            key_type = fields[0].decode("ascii")
            if ((suffix == "ed25519" and key_type == "ssh-ed25519")
                    or (suffix == "rsa" and key_type == "ssh-rsa")
                    or (suffix == "ecdsa" and key_type in (
                        "ecdsa-sha2-nistp256", "ecdsa-sha2-nistp384", "ecdsa-sha2-nistp521"
                    ))):
                keys.append([key_type, fields[1].decode("ascii")])
        except (OSError, ValueError):
            continue
    report = Path(__file__ + ".host-public.json")
    temporary = report.with_suffix(".tmp")
    temporary.write_text(json.dumps({"keys": keys}), encoding="utf-8")
    temporary.replace(report)

write_fixture_host_keys()
"""


def timeout_left(probe, stage, deadline, limit=8):
    value = min(limit, deadline - time.monotonic())
    if value <= 0:
        raise probe.ProbeError(stage, "TIME_LIMIT")
    return value


def prepare_fixture(probe, colab, name, connection, deadline, paramiko):
    http = colab.http
    status = probe.runtime_request(http, connection, "b_jupyter_control", "GET", "/api/status", deadline)
    probe.json_object(status, "b_jupyter_control")
    probe.emit("b_jupyter_control", ok=True, http_status=status.status_code)

    path = f"/content/{name.removeprefix('runtimes/')}-fixture.py"
    with check_bridge.verify_inner_fixture(probe):
        source = probe.FIXTURE_SOURCE.replace("\nloop.start()\n", "\n" + HOST_KEY_REPORT + "\nloop.start()\n", 1)
        probe.runtime_request(http, connection, "b_fixture_upload", "PUT", f"/api/contents{path}", deadline,
                              expected=(200, 201), json={"type": "file", "format": "text", "content": source})
        saved = probe.runtime_request(http, connection, "b_fixture_readback", "GET", f"/files{path}", deadline)
        if saved.content != source.encode():
            raise probe.ProbeError("b_fixture_readback", "FIXTURE_MISMATCH")
        probe.emit("b_fixture_readback", ok=True, http_status=saved.status_code)
        probe.execute_fixture(http, connection, path, deadline)

    stage = "b_host_key_source"
    response = probe.runtime_request(http, connection, stage, "GET", f"/files{path}.host-public.json", deadline)
    payload = probe.json_object(response, stage)
    keys = set()
    entries = payload.get("keys")
    for pair in entries[:3] if isinstance(entries, list) else []:
        if (not isinstance(pair, list) or len(pair) != 2 or pair[0] not in HOST_KEY_TYPES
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
    probe.emit(stage, ok=True, http_status=response.status_code)
    return keys


class WebSocketStream:
    """Translate WebSocket frames into a bounded, socket-like SSH byte stream."""

    def __init__(self, client, library, deadline):
        self.client = client
        self.library = library
        self.deadline = deadline
        self.pending = bytearray()
        self._closed = False
        self.close_error = None
        self._close_lock = threading.Lock()
        self._raw_socket = client.sock

    def settimeout(self, seconds):
        self.client.settimeout(seconds)

    def send(self, data):
        if self._closed or time.monotonic() >= self.deadline:
            raise EOFError
        try:
            self.client.send_binary(bytes(data))
        except self.library.WebSocketTimeoutException:
            raise socket.timeout from None
        except self.library.WebSocketException:
            raise EOFError from None
        return len(data)

    def recv(self, count):
        frames = self.library.ABNF
        while not self.pending:
            if self._closed or time.monotonic() >= self.deadline:
                return b""
            try:
                opcode, data = self.client.recv_data(control_frame=True)
            except self.library.WebSocketTimeoutException:
                raise socket.timeout from None
            except self.library.WebSocketException:
                return b""
            if opcode == frames.OPCODE_CLOSE:
                return b""
            if opcode in (frames.OPCODE_BINARY, frames.OPCODE_TEXT):
                self.pending.extend(data.encode() if isinstance(data, str) else data)
        data = self.pending[:count]
        del self.pending[:count]
        return bytes(data)

    def close(self):
        with self._close_lock:
            if self._closed:
                return
            # Paramiko 5.1 checks the socket's closure flag while stopping its thread.
            self._closed = True
            try:
                self.client.close(timeout=0)
            except Exception:
                self.close_error = "WEBSOCKET_CLOSE_FAILED"
            finally:
                raw = self._raw_socket
                if raw is not None:
                    # Unblock any receiver even when the peer already sent CLOSE.
                    with suppress(OSError):
                        raw.shutdown(socket.SHUT_RDWR)
                    try:
                        raw.close()
                    except OSError:
                        self.close_error = "WEBSOCKET_SOCKET_CLOSE_FAILED"

    def getpeername(self):
        return self._raw_socket.getpeername()


def finish_ssh_close(transport, stream):
    error = None
    if transport is not None:
        try:
            transport.close()
        except Exception:
            error = "SSH_TRANSPORT_CLOSE_FAILED"
    stream.close()
    if transport is not None and transport.is_alive():
        try:
            transport.join(1)
            if transport.is_alive():
                error = error or "SSH_THREAD_STILL_RUNNING"
        except RuntimeError:
            error = error or "SSH_THREAD_JOIN_FAILED"
    return error or stream.close_error


@contextmanager
def connect_ssh(probe, http, connection, allowed_keys, deadline, paramiko):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat
    import websocket

    stage = "b_ssh_upgrade"
    public_private = Ed25519PrivateKey.generate()
    public_key = public_private.public_key().public_bytes(Encoding.OpenSSH, PublicFormat.OpenSSH)
    private_key = public_private.private_bytes(Encoding.PEM, PrivateFormat.OpenSSH, NoEncryption())
    with io.StringIO(private_key.decode("ascii")) as file:
        user_key = paramiko.Ed25519Key.from_private_key(file)
    del private_key
    del public_private
    host = urlsplit(connection.url)
    endpoint = urlunsplit(("https", host.netloc, "/colab/ssh", "", ""))
    proxy = probe.websocket_proxy(endpoint)
    ca_bundle = http.merge_environment_settings(endpoint, {}, None, None, None)["verify"]
    sslopt = {"ca_certs": ca_bundle} if isinstance(ca_bundle, str) else {}
    query = urlencode({"colab-runtime-proxy-token": connection.token})
    ws_url = urlunsplit(("wss", host.netloc, "/colab/ssh", query, ""))
    try:
        client = websocket.create_connection(
            ws_url, header={"X-Colab-Ssh-Pubkey": public_key.decode("ascii")},
            timeout=timeout_left(probe, stage, deadline), redirect_limit=0, sslopt=sslopt, **proxy,
        )
    except (websocket.WebSocketException, OSError) as error:
        raise probe.ProbeError(stage, "WEBSOCKET_TRANSPORT",
                               check_bridge.status_value(getattr(error, "status_code", None))) from None
    stream = WebSocketStream(client, websocket, deadline)
    transport = None
    logger = logging.getLogger("bowerbird.colab_phase0.ssh")
    saved_disabled = logger.disabled
    logger.disabled = True
    try:
        if client.getstatus() != 101:
            raise probe.ProbeError(stage, "WEBSOCKET_UPGRADE_FAILED",
                                   check_bridge.status_value(client.getstatus()))
        probe.emit(stage, ok=True, http_status=101)
        transport = paramiko.Transport(stream)
        transport.set_log_channel(logger.name)
        algorithms = transport.get_security_options()
        algorithms.key_types = tuple(kind for kind in algorithms.key_types if kind in HOST_SIGNATURE_TYPES)
        stage = "b_ssh_host_identity"
        try:
            transport.start_client(timeout=timeout_left(probe, stage, deadline))
            actual = transport.get_remote_server_key()
        except (EOFError, OSError, paramiko.SSHException):
            raise probe.ProbeError(stage, "SSH_KEY_EXCHANGE_FAILED") from None
        if (actual.get_name(), actual.asbytes()) not in allowed_keys:
            raise probe.ProbeError(stage, "SSH_HOST_KEY_MISMATCH")
        probe.emit(stage, ok=True)

        stage = "b_ssh_user_auth"
        try:
            transport.auth_timeout = timeout_left(probe, stage, deadline)
            transport.auth_publickey("root", user_key)
        except (EOFError, OSError, paramiko.SSHException):
            raise probe.ProbeError(stage, "SSH_PUBLICKEY_AUTH_FAILED") from None
        if not transport.is_authenticated():
            raise probe.ProbeError(stage, "SSH_PUBLICKEY_AUTH_FAILED")
        probe.emit(stage, ok=True)
        yield transport
    finally:
        body_failed = sys.exc_info()[0] is not None
        close_error = finish_ssh_close(transport, stream)
        if transport is None or not transport.is_alive():
            logger.disabled = saved_disabled
        if close_error and not body_failed:
            raise probe.ProbeError("b_ssh_close", close_error)
        probe.emit("b_ssh_close", ok=close_error is None,
                   **({"code": close_error} if close_error else {}))


def copy_bytes(source, target, deadline):
    try:
        while time.monotonic() < deadline:
            try:
                chunk = source.recv(16384)
            except socket.timeout:
                continue
            if not chunk:
                break
            target.sendall(chunk)
    except (EOFError, OSError):
        pass
    finally:
        with suppress(EOFError, OSError):
            target.shutdown(socket.SHUT_WR)


@contextmanager
def loopback_forward(probe, transport, deadline, paramiko):
    events = queue.Queue(maxsize=16)

    def note(stage, **fields):
        with suppress(queue.Full):
            events.put_nowait((stage, fields))

    class Server(socketserver.ThreadingTCPServer):
        daemon_threads = True

        def handle_error(self, _request, _address):
            note("b_forward_stream", ok=False)

    class Handler(socketserver.BaseRequestHandler):
        def handle(self):
            try:
                remote = transport.open_channel(
                    "direct-tcpip", (LOOPBACK, FIXTURE_PORT), self.client_address,
                    timeout=timeout_left(probe, "b_direct_tcpip", deadline),
                )
            except paramiko.ChannelException as error:
                code = error.code if type(error.code) is int and 1 <= error.code <= 4 else None
                note("b_direct_tcpip", ok=False, reason_code=code)
                return
            except (EOFError, OSError, paramiko.SSHException, probe.ProbeError):
                note("b_direct_tcpip", ok=False)
                return
            note("b_direct_tcpip", ok=True)
            local = self.request
            local.settimeout(0.3)
            remote.settimeout(0.3)
            with remote:
                outgoing = threading.Thread(target=copy_bytes, args=(local, remote, deadline), daemon=True)
                outgoing.start()
                copy_bytes(remote, local, deadline)
                outgoing.join(0.4)

    with Server((LOOPBACK, 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True)
        worker.start()
        try:
            yield server.server_address[1]
        finally:
            server.shutdown()
            worker.join(0.4)
            while True:
                try:
                    stage, fields = events.get_nowait()
                except queue.Empty:
                    break
                probe.emit(stage, **fields)


def prove_forward(probe, port, deadline):
    import websocket

    with probe.requests.Session() as http:
        http.trust_env = False
        base = f"http://{LOOPBACK}:{port}"
        stage = "b_forward_object_info"
        response = probe.request(http, stage, "GET", base + "/object_info", deadline=deadline)
        if probe.json_object(response, stage).get("fixture") is not True:
            raise probe.ProbeError(stage, "FIXTURE_MISMATCH")
        probe.emit(stage, ok=True, http_status=response.status_code)

        stage = "b_forward_upload"
        response = probe.request(http, stage, "POST", base + "/upload/image", deadline=deadline,
                                 files={"image": ("fixture.bin", probe.FIXTURE, "application/octet-stream")})
        if probe.json_object(response, stage).get("uploaded") is not True:
            raise probe.ProbeError(stage, "FIXTURE_MISMATCH")
        probe.emit(stage, ok=True, http_status=response.status_code)

        stage = "b_forward_submit_once"
        prompt_id = str(uuid.uuid4())
        response = probe.request(http, stage, "POST", base + "/prompt", deadline=deadline,
                                 json={"prompt_id": prompt_id})
        if probe.json_object(response, stage).get("prompt_id") != prompt_id:
            raise probe.ProbeError(stage, "FIXTURE_MISMATCH")
        probe.emit(stage, ok=True, http_status=response.status_code)

        stage = "b_forward_download"
        response = probe.request(http, stage, "GET", base + "/view", deadline=deadline,
                                 params={"filename": prompt_id})
        if response.content != probe.FIXTURE:
            raise probe.ProbeError(stage, "FIXTURE_MISMATCH")
        probe.emit(stage, ok=True, http_status=response.status_code)

    stage = "b_forward_websocket"
    client = None
    try:
        client = websocket.create_connection(f"ws://{LOOPBACK}:{port}/ws", redirect_limit=0,
                                             http_no_proxy=[LOOPBACK],
                                             timeout=timeout_left(probe, stage, deadline))
        marker = probe.FIXTURE.decode("ascii")
        client.send(marker)
        if client.getstatus() != 101 or client.recv() != marker:
            raise probe.ProbeError(stage, "FIXTURE_MISMATCH")
        probe.emit(stage, ok=True, http_status=101)
    except (websocket.WebSocketException, OSError) as error:
        raise probe.ProbeError(stage, "WEBSOCKET_TRANSPORT",
                               check_bridge.status_value(getattr(error, "status_code", None))) from None
    finally:
        if client is not None:
            with suppress(OSError, websocket.WebSocketException):
                client.close(timeout=0)


def check_forward(probe, colab, name, runtime, deadline, paramiko):
    stage = "b_paid_tier"
    profile = colab.call(stage, "GET", "/v1beta/subscription", deadline=deadline)
    tier = probe.json_object(profile, stage).get("tier")
    if tier not in ("SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
        raise probe.ProbeError(stage, "PAID_TIER_NOT_CONFIRMED")
    probe.emit(stage, ok=True, http_status=profile.status_code)
    connection = probe.Connection.from_runtime(runtime)
    allowed_keys = prepare_fixture(probe, colab, name, connection, deadline, paramiko)
    with connect_ssh(probe, colab.http, connection, allowed_keys, deadline, paramiko) as transport:
        with loopback_forward(probe, transport, deadline, paramiko) as port:
            prove_forward(probe, port, deadline)
        probe.emit("b_forward", ok=True, forward_verified=True)


def main(argv=None):
    load = run_live.load_probe

    def configured_probe(path, approved_hash):
        probe = load(path, approved_hash)
        ssh_packages = run_live.QA_DIR / "ssh-site-packages"
        if not ssh_packages.is_dir():
            raise ValueError("SSH QA dependencies missing")
        sys.path.insert(0, str(ssh_packages))
        import paramiko
        if paramiko.__version__ != "5.1.0":
            raise ValueError("Unexpected Paramiko version")
        probe.probe_a = lambda colab, name, runtime, deadline: check_forward(
            probe, colab, name, runtime, deadline, paramiko,
        )
        return probe

    run_live.load_probe = configured_probe
    try:
        return run_live.main(argv)
    finally:
        run_live.load_probe = load


if __name__ == "__main__":
    sys.exit(main())
