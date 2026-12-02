"""One bounded, operator-started Colab Phase 0 diagnostic. No credentials on disk."""

import argparse
import base64
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import datetime, timezone
import getpass
import hashlib
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import re
import secrets
import sys
import time
from urllib.parse import parse_qs, unquote, urlencode, urlsplit, urlunsplit
import uuid
import warnings
import webbrowser

import requests
from requests.utils import get_environ_proxies, select_proxy
from urllib3.exceptions import MaxRetryError, NewConnectionError, ReadTimeoutError


COLAB = "https://colaboratory.googleapis.com"
CONSENT = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN = "https://oauth2.googleapis.com/token"
SCOPE = "https://www.googleapis.com/auth/colaboratory"
PROXY_TOKEN = "X-Colab-Runtime-Proxy-Token"
CPU = {"variant": "VARIANT_CPU", "accelerator": "NONE", "shape": "SHAPE_STANDARD"}
OWNERSHIP_SECONDS = 12
DELETE_SECONDS = 24
UNCONFIRMED_READBACK_SECONDS = 8
FIXTURE = b"bowerbird-colab-phase0-fixture"
TIERS = ("FREE", "PRO", "PRO_PLUS")
GOOGLE_ERRORS = (
    "ALREADY_EXISTS", "DEADLINE_EXCEEDED", "FAILED_PRECONDITION", "INTERNAL", "NOT_FOUND",
    "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "UNAUTHENTICATED", "UNAVAILABLE",
    "USER_PROJECT_DENIED", "SERVICE_DISABLED", "SERVICE_USAGE_DENIED", "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
    "TOO_MANY_ACTIVE_RUNTIMES", "DENYLISTED", "QUOTA_EXCEEDED_USAGE_TIME",
    "access_denied", "invalid_grant", "invalid_client", "invalid_scope",
)
OAUTH_CALLBACK_ERRORS = frozenset({
    "access_denied", "account_selection_required", "admin_policy_enforced", "consent_required",
    "interaction_required", "login_required", "org_internal", "unauthorized_client", "unsupported_response_type",
})
CREATE_TERMINAL_STATUSES = {8: "RESOURCE_EXHAUSTED", 9: "FAILED_PRECONDITION"}
OPERATION_NAME = re.compile(r"operations/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*")
OAUTH_PRE_SEND_ERRORS = frozenset({"HTTP_CONNECT_TIMEOUT", "HTTP_CONNECT_FAILED"})
RETRYABLE_READ_ERRORS = OAUTH_PRE_SEND_ERRORS | {
    "HTTP_READ_TIMEOUT", "HTTP_TIMEOUT", "HTTP_CONNECTION_ERROR", "HTTP_INCOMPLETE_RESPONSE",
}
HTTP_TRANSPORT_ERRORS = RETRYABLE_READ_ERRORS | {"HTTP_TLS_ERROR", "HTTP_PROXY_ERROR", "HTTP_TRANSPORT"}


class ProbeError(Exception):
    def __init__(self, stage, code, http_status=None):
        self.stage = stage
        self.code = code
        self.http_status = http_status


def emit(stage, **evidence):
    print(json.dumps({"stage": stage, **evidence}), flush=True)


def report_error(error):
    emit(error.stage, ok=False, code=error.code, http_status=error.http_status)


def pkce(verifier):
    return base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode().rstrip("=")


def parse_callback(target, expected_state):
    url = urlsplit(target)
    fields = parse_qs(url.query, keep_blank_values=True)
    state = fields.get("state", [])
    if url.path != "/oauth/callback" or len(state) != 1 or not secrets.compare_digest(
        state[0].encode(), expected_state.encode()
    ):
        return None
    codes = fields.get("code", [])
    if len(codes) == 1 and codes[0] and "error" not in fields:
        return codes[0], None
    errors = fields.get("error", [])
    return None, errors[0] if not codes and len(errors) == 1 and errors[0] in OAUTH_CALLBACK_ERRORS else "CALLBACK_INVALID"


def authorize(http, client_id, client_secret, *, deadline=None):
    verifier = secrets.token_urlsafe(48)
    state = secrets.token_urlsafe(32)
    result = None

    class Callback(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(3)
            super().setup()

        def log_message(self, *_args):
            pass

        def do_GET(self):
            nonlocal result
            result = parse_callback(self.path, state)
            self.send_response(200 if result else 400)
            self.send_header("Content-Type", "text/plain; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.end_headers()
            self.wfile.write(b"You can close this tab." if result else b"Unrecognized callback.")

    with HTTPServer(("127.0.0.1", 0), Callback) as server:
        if deadline is not None and time.monotonic() >= deadline:
            raise ProbeError("oauth_callback", "CALLBACK_TIMEOUT")
        redirect = f"http://127.0.0.1:{server.server_port}/oauth/callback"
        parameters = {
            "client_id": client_id, "redirect_uri": redirect, "response_type": "code",
            "scope": SCOPE, "state": state, "code_challenge": pkce(verifier),
            "code_challenge_method": "S256", "access_type": "online", "prompt": "select_account",
        }
        if not webbrowser.open(f"{CONSENT}?{urlencode(parameters)}"):
            raise ProbeError("oauth_callback", "BROWSER_OPEN_FAILED")
        emit("oauth_callback_waiting")
        callback_deadline = time.monotonic() + 120
        if deadline is not None:
            callback_deadline = min(callback_deadline, deadline)
        while result is None and time.monotonic() < callback_deadline:
            server.timeout = min(1, max(0, callback_deadline - time.monotonic()))
            server.handle_request()

    if result is None:
        raise ProbeError("oauth_callback", "CALLBACK_TIMEOUT")
    code, error = result
    if error:
        raise ProbeError("oauth_callback", error)
    response = request(http, "oauth_exchange", "POST", TOKEN, deadline=deadline, data={
        "client_id": client_id, "client_secret": client_secret, "code": code,
        "code_verifier": verifier, "redirect_uri": redirect, "grant_type": "authorization_code",
    })
    token = json_object(response, "oauth_exchange").get("access_token")
    if not isinstance(token, str) or not token:
        raise ProbeError("oauth_exchange", "ACCESS_TOKEN_MISSING")
    emit("oauth_exchange", ok=True, http_status=response.status_code)
    return token


def google_error(payload):
    error = payload.get("error") if isinstance(payload, dict) else None
    if isinstance(error, str):
        return error if error in GOOGLE_ERRORS else "REMOTE_ERROR"
    if isinstance(error, dict):
        details = error.get("details", [])
        for detail in details if isinstance(details, list) else []:
            reason = detail.get("reason") if isinstance(detail, dict) else None
            if reason in GOOGLE_ERRORS:
                return reason
        if error.get("status") in GOOGLE_ERRORS:
            return error["status"]
        if type(error.get("code")) is int and 0 <= error["code"] <= 16:
            return f"GRPC_{error['code']}"
    return "REMOTE_ERROR"


def json_object(response, stage):
    try:
        result = response.json()
    except ValueError:
        raise ProbeError(stage, "INVALID_JSON", response.status_code) from None
    if not isinstance(result, dict):
        raise ProbeError(stage, "EXPECTED_OBJECT", response.status_code)
    return result


def transport_error_code(error):
    errors = requests.exceptions
    for kind, code in (
        (errors.ConnectTimeout, "HTTP_CONNECT_TIMEOUT"), (errors.ReadTimeout, "HTTP_READ_TIMEOUT"),
        (errors.Timeout, "HTTP_TIMEOUT"), (errors.SSLError, "HTTP_TLS_ERROR"),
        (errors.ProxyError, "HTTP_PROXY_ERROR"), (errors.ChunkedEncodingError, "HTTP_INCOMPLETE_RESPONSE"),
    ):
        if isinstance(error, kind):
            return code
    if isinstance(error, errors.ConnectionError):
        reason = error.args[0] if error.args else None
        if isinstance(reason, MaxRetryError):
            reason = reason.reason
        if isinstance(reason, NewConnectionError):
            return "HTTP_CONNECT_FAILED"
        if isinstance(reason, ReadTimeoutError):
            return "HTTP_READ_TIMEOUT"
        return "HTTP_CONNECTION_ERROR"
    return "HTTP_TRANSPORT"


def request(http, stage, method, url, *, deadline=None, expected=(200,), retry_transport=False, **kwargs):
    retry_codes = ()
    if retry_transport and method == "GET":
        retry_codes = RETRYABLE_READ_ERRORS
    elif (retry_transport and method == "POST" and url == TOKEN
          and kwargs.get("data", {}).get("grant_type") == "refresh_token"):
        retry_codes = OAUTH_PRE_SEND_ERRORS
    for attempt in range(2):
        timeout = 8 if deadline is None else min(8, deadline - time.monotonic())
        if timeout <= 0:
            raise ProbeError(stage, "TIME_LIMIT")
        try:
            response = http.request(method, url, timeout=timeout, allow_redirects=False, **kwargs)
            break
        except requests.RequestException as error:
            code = transport_error_code(error)
            if attempt or code not in retry_codes or (deadline is not None and deadline - time.monotonic() <= 2):
                raise ProbeError(stage, code) from None
            emit("transport_retry", request_stage=stage, code=code, attempt=2)
            # Clear pooled sockets while retaining the caller's TLS, proxy, and credential policy.
            http.close()
            time.sleep(1)
    if response.status_code not in expected:
        try:
            detail = google_error(response.json())
        except ValueError:
            detail = "UNEXPECTED_HTTP"
        raise ProbeError(stage, detail, response.status_code)
    return response


class Colab:
    def __init__(self, http, token, quota_project):
        self.http = http
        self.headers = {"Authorization": f"Bearer {token}"}
        if quota_project:
            self.headers["X-Goog-User-Project"] = quota_project

    def call(self, stage, method, path, *, deadline=None, expected=(200,), **kwargs):
        return request(self.http, stage, method, COLAB + path, deadline=deadline,
                       headers=self.headers, expected=expected, **kwargs)

    def runtime(self, name, stage, deadline, *, missing_ok=False, retry_transport=False):
        response = self.call(stage, "GET", f"/v1beta/{name}", deadline=deadline,
                             expected=(200, 404) if missing_ok else (200,), retry_transport=retry_transport)
        if response.status_code == 404:
            return None
        return json_object(response, stage)

    def inspect(self, selection):
        paths = {"subscription": "subscription", "specs": "runtimespecs", "runtimes": "runtimes"}
        passed = True
        for stage in paths if selection == "all" else [selection]:
            try:
                response = self.call(stage, "GET", f"/v1beta/{paths[stage]}")
                emit(stage, ok=True, http_status=response.status_code,
                     **inspect_result(stage, json_object(response, stage)))
            except ProbeError as error:
                report_error(error)
                passed = False
        return passed

    def create(self, name, request_id, deadline, *, runtime_spec=CPU):
        params = {"runtimeId": name.removeprefix("runtimes/"), "requestId": str(request_id)}
        for attempt in range(2):
            try:
                response = self.call("create", "POST", "/v1beta/runtimes", params=params,
                                     json={"runtimeSpec": runtime_spec}, deadline=deadline)
                return json_object(response, "create")
            except ProbeError as error:
                ambiguous = error.code in HTTP_TRANSPORT_ERRORS or error.http_status in (500, 502, 503, 504)
                if attempt or not ambiguous:
                    error.create_after_ambiguous_response = bool(attempt)
                    raise
        raise AssertionError("Both create attempts exhausted")

    def finish_create(self, operation, name, deadline):
        operation_name = operation.get("name")
        named = isinstance(operation_name, str) and OPERATION_NAME.fullmatch(operation_name) is not None
        while True:
            if operation.get("done") is True:
                if "error" in operation:
                    error = ProbeError("create_operation", google_error(operation))
                    detail = operation["error"]
                    if named and operation.get("name") == operation_name and isinstance(detail, dict):
                        code, status = detail.get("code"), detail.get("status")
                        if type(code) is int and code in CREATE_TERMINAL_STATUSES:
                            canonical = CREATE_TERMINAL_STATUSES[code]
                            if status is None or status == canonical:
                                error.terminal_create_status = canonical
                        elif code is None and status in CREATE_TERMINAL_STATUSES.values():
                            error.terminal_create_status = status
                    raise error
                response = operation.get("response")
                if not isinstance(response, dict) or response.get("name") != name:
                    raise ProbeError("create_operation", "RUNTIME_OWNERSHIP_UNCONFIRMED")
                return
            if not named:
                raise ProbeError("create_operation", "INVALID_OPERATION_NAME")
            if time.monotonic() + 1 >= deadline:
                raise ProbeError("create_operation", "TIME_LIMIT")
            time.sleep(1)
            response = self.call("create_operation", "GET", f"/v1/{operation_name}", deadline=deadline)
            operation = json_object(response, "create_operation")
            if operation.get("name") not in (None, operation_name):
                raise ProbeError("create_operation", "WRONG_OPERATION")


def inspect_result(stage, payload):
    if stage == "subscription":
        tier = payload.get("tier")
        return {f"tier_{name.lower()}": tier == f"SUBSCRIPTION_TIER_{name}" for name in TIERS}
    if stage == "specs":
        specs = payload.get("runtimeSpecs", [])
        return {f"{accelerator.lower()}_eligible": any(
            item.get("eligible") is True and item.get("key", {}).get("accelerator") == accelerator
            for item in specs
        ) for accelerator in ("NONE", "A100", "L4", "G4")}
    return {"has_runtime": bool(payload.get("runtimes")), "more_pages": bool(payload.get("nextPageToken"))}


def run_cpu(colab, run_id, seconds, bridge):
    return run_runtime(colab, run_id, seconds, CPU, bridge)


def run_runtime(colab, run_id, seconds, runtime_spec, action, *, on_released=None):
    name = f"runtimes/bb-colab-phase0-{run_id.hex}"
    start = time.monotonic()
    deadline = start + seconds
    if colab.runtime(name, "preflight", deadline, missing_ok=True) is not None:
        raise ProbeError("preflight", "RUNTIME_ALREADY_EXISTS")

    operation = None
    owned = False
    rejected = False
    try:
        operation = colab.create(name, run_id, deadline, runtime_spec=runtime_spec)
        colab.finish_create(operation, name, deadline)
        owned = True
        emit("create_operation", ok=True, elapsed_seconds=round(time.monotonic() - start, 2))
        runtime = colab.runtime(name, "read_runtime", deadline)
        if runtime.get("name") != name:
            raise ProbeError("read_runtime", "WRONG_RUNTIME")
        if any(runtime.get("runtimeSpec", {}).get(key) != value for key, value in runtime_spec.items()):
            raise ProbeError("read_runtime", "UNEXPECTED_RUNTIME_SPEC")
        kind = {"cpu": True} if runtime_spec == CPU else {"gpu": runtime_spec["accelerator"]}
        emit("read_runtime", ok=True, **kind)
        action(colab, name, runtime, deadline)
    except ProbeError as error:
        rejected = getattr(error, "terminal_create_status", None) is not None
        raise
    finally:
        # If polling was interrupted, the original operation can still prove ownership.
        if not owned and not rejected and operation is not None:
            try:
                colab.finish_create(operation, name, time.monotonic() + OWNERSHIP_SECONDS)
                owned = True
            except ProbeError as error:
                report_error(error)
        released = cleanup(colab, name) if owned else False
        if released and on_released is not None:
            on_released()
        if not owned:
            try:
                candidate = colab.runtime(name, "unconfirmed_runtime_readback", time.monotonic() + UNCONFIRMED_READBACK_SECONDS,
                                          missing_ok=True)
                emit("unconfirmed_runtime_readback", candidate_visible=candidate is not None)
            except ProbeError as error:
                report_error(error)
            emit("cleanup", ok=False, code="CREATION_OR_OWNERSHIP_UNCONFIRMED")
    if not released:
        raise ProbeError("cleanup", "RELEASE_UNCONFIRMED")


def cleanup(colab, name):
    deadline = time.monotonic() + DELETE_SECONDS
    try:
        response = colab.call("delete", "DELETE", f"/v1beta/{name}", deadline=deadline,
                              params={"allowMissing": "true"}, expected=(200, 204))
        emit("delete", ok=True, http_status=response.status_code)
    except ProbeError as error:
        # A lost DELETE response can still have released the instance.
        report_error(error)
    try:
        while colab.runtime(name, "delete_readback", deadline, missing_ok=True, retry_transport=True) is not None:
            time.sleep(1)
        emit("delete_readback", ok=True, http_status=404)
        return True
    except ProbeError as error:
        report_error(error)
        emit("cleanup", ok=False, code="RELEASE_UNCONFIRMED")
        return False


@dataclass(frozen=True)
class Connection:
    url: str = field(repr=False)
    token: str = field(repr=False)
    expiry: datetime

    @classmethod
    def from_runtime(cls, runtime):
        try:
            info = runtime["connectionInfo"]
            parsed = urlsplit(info["url"])
            host = parsed.hostname or ""
            trusted = any(host == domain or host.endswith(f".{domain}") for domain in (
                "colab.dev", "colab.research.google.com", "colab.googleusercontent.com",
            ))
            token = info["token"]
            expiry = datetime.fromisoformat(info["expireTime"].replace("Z", "+00:00"))
            if (parsed.scheme != "https" or not trusted or parsed.port not in (None, 443)
                    or parsed.username is not None or parsed.password is not None or parsed.query
                    or parsed.fragment or not isinstance(token, str) or not token or expiry.tzinfo is None):
                raise ValueError
        except (KeyError, TypeError, ValueError, AttributeError):
            raise ProbeError("runtime_connection", "UNSUPPORTED_CONNECTION_INFO") from None
        return cls(info["url"].rstrip("/"), token, expiry)

    def headers(self):
        return {PROXY_TOKEN: self.token}


def websocket_proxy(url):
    proxy = select_proxy(url, get_environ_proxies(url))
    if not proxy:
        return {}
    try:
        parsed = urlsplit(proxy if "://" in proxy else f"http://{proxy}")
        if parsed.scheme != "http" or not parsed.hostname:
            raise ValueError
        options = {"http_proxy_host": parsed.hostname, "http_proxy_port": parsed.port or 80}
        if parsed.username:
            options["http_proxy_auth"] = (unquote(parsed.username), unquote(parsed.password or ""))
        return options
    except ValueError:
        raise ProbeError("websocket_proxy", "UNSUPPORTED_SYSTEM_PROXY") from None


@contextmanager
def websocket(connection, path, stage, deadline):
    import websocket as ws_client

    timeout = min(8, deadline - time.monotonic())
    if timeout <= 0:
        raise ProbeError(stage, "TIME_LIMIT")
    url = urlsplit(connection.url + path)
    https_url = url.geturl()
    options = websocket_proxy(https_url)
    with requests.Session() as settings:
        ca_bundle = settings.merge_environment_settings(https_url, {}, None, None, None)["verify"]
    sslopt = {"ca_certs": ca_bundle} if isinstance(ca_bundle, str) else {}
    client = None
    try:
        client = ws_client.create_connection(urlunsplit(url._replace(scheme="wss")),
                                             header=connection.headers(), timeout=timeout,
                                             redirect_limit=0, sslopt=sslopt, **options)
        yield client
    except (ws_client.WebSocketException, OSError, ValueError) as error:
        status = getattr(error, "status_code", None)
        if type(status) is not int or not 100 <= status <= 599:
            status = None
        raise ProbeError(stage, "WEBSOCKET_TRANSPORT", status) from None
    finally:
        if client is not None:
            client.close(timeout=0)


# Executed only in the CPU runtime explicitly created by this probe.
# Tornado is the same HTTP implementation used by Jupyter. The fixture exits on its own.
FIXTURE_SOURCE = r"""
from tornado.ioloop import IOLoop
from tornado.web import Application, RequestHandler
from tornado.websocket import WebSocketHandler

PAYLOAD = b"bowerbird-colab-phase0-fixture"
uploaded = False
prompt_id = None

class Fixture(RequestHandler):
    def get(self):
        if self.request.path == "/object_info":
            self.write({"fixture": True})
        elif prompt_id and self.get_argument("filename", "") == prompt_id:
            self.set_header("Content-Type", "application/octet-stream")
            self.write(PAYLOAD)
        else:
            self.set_status(404)

    def post(self):
        global uploaded, prompt_id
        if self.request.path == "/upload/image":
            inputs = self.request.files.get("image", [])
            if len(inputs) != 1 or inputs[0]["body"] != PAYLOAD:
                self.set_status(400)
                return
            uploaded = True
            self.write({"uploaded": True})
        elif not uploaded or prompt_id:
            self.set_status(409)
        else:
            import json
            from uuid import UUID
            prompt_id = str(UUID(json.loads(self.request.body)["prompt_id"]))
            self.write({"prompt_id": prompt_id})

class Echo(WebSocketHandler):
    def on_message(self, message):
        self.write_message(message)

Application([(r"/(?:object_info|upload/image|prompt|view)", Fixture), (r"/ws", Echo)]).listen(
    8188, address="127.0.0.1", max_body_size=4096
)
loop = IOLoop.current()
loop.call_later(100, loop.stop)
loop.start()
"""


def runtime_request(http, connection, stage, method, path, deadline, **kwargs):
    return request(http, stage, method, connection.url + path, deadline=deadline,
                   headers=connection.headers(), **kwargs)


def execute_fixture(http, connection, file_path, deadline):
    stage = "jupyter_kernel"
    response = runtime_request(http, connection, stage, "POST", "/api/kernels", deadline,
                               expected=(201,), json={"name": "python3"})
    kernel_id = json_object(response, stage).get("id")
    try:
        kernel = str(uuid.UUID(kernel_id))
    except (ValueError, TypeError, AttributeError):
        raise ProbeError(stage, "INVALID_KERNEL_ID") from None

    message_id = uuid.uuid4().hex
    code = (
        "import socket, subprocess, sys, time\n"
        f"fixture = subprocess.Popen([sys.executable, {file_path!r}], "
        "stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)\n"
        "for attempt in range(20):\n"
        "    if fixture.poll() is not None:\n"
        "        raise RuntimeError('Fixture startup failed')\n"
        "    try:\n"
        "        with socket.create_connection(('127.0.0.1', 8188), timeout=0.3):\n"
        "            break\n"
        "    except OSError:\n"
        "        time.sleep(0.2)\n"
        "else:\n"
        "    raise RuntimeError('Fixture port was not ready')\n"
    )
    session_id = uuid.uuid4().hex
    message = {
        "header": {"msg_id": message_id, "session": session_id, "username": "probe",
                   "date": datetime.now(timezone.utc).isoformat(), "msg_type": "execute_request",
                   "version": "5.3"},
        "parent_header": {}, "metadata": {}, "channel": "shell", "buffers": [],
        "content": {"code": code, "silent": True, "store_history": False,
                    "user_expressions": {}, "allow_stdin": False, "stop_on_error": True},
    }
    with websocket(connection, f"/api/kernels/{kernel}/channels?session_id={session_id}", stage, deadline) as ws:
        ws.send(json.dumps(message))
        while time.monotonic() < deadline:
            response = json.loads(ws.recv())
            if (response.get("parent_header", {}).get("msg_id") == message_id
                    and response.get("header", {}).get("msg_type") == "execute_reply"):
                if response.get("content", {}).get("status") != "ok":
                    raise ProbeError(stage, "KERNEL_EXECUTION_FAILED")
                emit(stage, ok=True)
                return
    raise ProbeError(stage, "TIME_LIMIT")


def ws_echo(connection, stage, deadline):
    with websocket(connection, "/proxy/8188/ws", stage, deadline) as ws:
        ws.send(FIXTURE.decode("ascii"))
        if ws.recv() != FIXTURE.decode("ascii"):
            raise ProbeError(stage, "FIXTURE_MISMATCH")
    emit(stage, ok=True, http_status=101)


def probe_a(colab, name, runtime, deadline):
    http = colab.http
    connection = Connection.from_runtime(runtime)
    response = runtime_request(http, connection, "jupyter_status", "GET", "/api/status", deadline)
    json_object(response, "jupyter_status")
    emit("jupyter_status", ok=True, http_status=response.status_code)

    path = f"content/{name.removeprefix('runtimes/')}-fixture.py"
    runtime_request(http, connection, "jupyter_put", "PUT", f"/api/contents/{path}", deadline,
                    expected=(200, 201), json={"type": "file", "format": "text", "content": FIXTURE_SOURCE})
    download = runtime_request(http, connection, "jupyter_get", "GET", f"/files/{path}", deadline)
    if download.content != FIXTURE_SOURCE.encode():
        raise ProbeError("jupyter_get", "FIXTURE_MISMATCH")
    emit("jupyter_file_roundtrip", ok=True, http_status=download.status_code)
    execute_fixture(http, connection, "/" + path, deadline)

    endpoint = "/proxy/8188"
    response = runtime_request(http, connection, "a_object_info", "GET", endpoint + "/object_info", deadline)
    if json_object(response, "a_object_info").get("fixture") is not True:
        raise ProbeError("a_object_info", "FIXTURE_MISMATCH")
    emit("a_object_info", ok=True, http_status=response.status_code)
    response = runtime_request(http, connection, "a_upload", "POST", endpoint + "/upload/image", deadline,
                               files={"image": ("fixture.bin", FIXTURE, "application/octet-stream")})
    if json_object(response, "a_upload").get("uploaded") is not True:
        raise ProbeError("a_upload", "FIXTURE_MISMATCH")
    emit("a_upload", ok=True, http_status=response.status_code)

    prompt_id = str(uuid.uuid4())
    response = runtime_request(http, connection, "a_submit_once", "POST", endpoint + "/prompt", deadline,
                               json={"prompt_id": prompt_id})
    if json_object(response, "a_submit_once").get("prompt_id") != prompt_id:
        raise ProbeError("a_submit_once", "FIXTURE_MISMATCH")
    emit("a_submit_once", ok=True, http_status=response.status_code)
    view = endpoint + "/view?" + urlencode({"filename": prompt_id})
    response = runtime_request(http, connection, "a_download", "GET", view, deadline)
    if response.content != FIXTURE:
        raise ProbeError("a_download", "FIXTURE_MISMATCH")
    emit("a_download", ok=True, http_status=response.status_code)

    # Test the two authenticated requests even if the fixture WS cannot connect.
    ws_failed = False
    try:
        ws_echo(connection, "a_websocket", deadline)
    except ProbeError as error:
        ws_failed = True
        report_error(error)
    renewed_runtime = colab.runtime(name, "refresh_connection", deadline)
    if renewed_runtime.get("name") != name:
        raise ProbeError("refresh_connection", "WRONG_RUNTIME")
    renewed = Connection.from_runtime(renewed_runtime)
    emit("refresh_connection", ok=True, token_changed=renewed.token != connection.token,
         expiry_extended=renewed.expiry > connection.expiry, crossed_old_expiry=False)
    response = runtime_request(http, renewed, "a_download_after_refresh", "GET", view, deadline)
    if response.content != FIXTURE:
        raise ProbeError("a_download_after_refresh", "FIXTURE_MISMATCH")
    emit("a_download_after_refresh", ok=True, http_status=response.status_code)
    ws_echo(renewed, "a_websocket_reconnect", deadline)
    if ws_failed:
        raise ProbeError("a_transport", "INITIAL_WEBSOCKET_FAILED")


def uuid4(value):
    try:
        result = uuid.UUID(value)
    except ValueError:
        raise argparse.ArgumentTypeError("Use a UUID version 4.") from None
    if result.version != 4:
        raise argparse.ArgumentTypeError("Use a UUID version 4.")
    return result


def main(argv=None):
    import gpu_inventory

    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode")
    for mode, help_text in (("inspect", "Read public API resources without creating a runtime."),
                            ("cpu-a", "Create one short-lived CPU runtime and test channel A."),
                            ("gpu-inventory", "Inventory and release authorized GPU runtimes in sequence.")):
        sub = modes.add_parser(mode, help=help_text)
        quota = sub.add_mutually_exclusive_group(required=True)
        quota.add_argument("--quota-project")
        quota.add_argument("--omit-quota-project", action="store_true")
        if mode == "inspect":
            sub.add_argument("--resource", choices=("all", "subscription", "specs", "runtimes"), default="all")
        else:
            sub.add_argument("--run-id", required=True, type=uuid4)
            if mode == "gpu-inventory":
                gpu_inventory.add_arguments(sub, uuid4)
            else:
                sub.add_argument("--seconds", type=int, choices=range(30, 121), default=90,
                                 metavar="30..120")
    args = parser.parse_args(argv)
    if not args.mode:
        parser.print_help()
        return 0
    if args.mode == "gpu-inventory":
        return gpu_inventory.with_audit(sys.modules[__name__], args,
                                        lambda require_audit: run_mode(args, gpu_inventory, require_audit))
    return run_mode(args, gpu_inventory)


def run_mode(args, gpu_inventory, require_audit=None):
    if not sys.stdin.isatty():
        emit("operator_input", ok=False, code="INTERACTIVE_CONSOLE_REQUIRED")
        return 2
    if args.mode in ("cpu-a", "gpu-inventory"):
        try:
            import websocket as ws_client
        except ImportError:
            emit("dependency", ok=False, code="WEBSOCKET_CLIENT_REQUIRED")
            return 2
        ws_client.enableTrace(False)

    try:
        if args.mode == "gpu-inventory":
            gpu_inventory.require_inputs(sys.modules[__name__], args)
            require_audit()
        client_id = input("Google Desktop OAuth client ID: ").strip()
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            client_secret = getpass.getpass("Google Desktop OAuth client secret: ").strip()
        if not client_id or not client_secret:
            raise ProbeError("operator_input", "DESKTOP_CLIENT_REQUIRED")
        with requests.Session() as http:
            # Preserve OS/env proxies while disabling implicit reads of unrelated .netrc credentials.
            http.auth = lambda prepared: prepared
            token = authorize(http, client_id, client_secret)
            del client_secret
            colab = Colab(http, token, args.quota_project)
            emit("quota_project", sent=bool(args.quota_project))
            if args.mode == "inspect":
                return 0 if colab.inspect(args.resource) else 1
            if args.mode == "gpu-inventory":
                passed = gpu_inventory.run_inventory(sys.modules[__name__], colab, args, require_audit)
                return 0 if passed else 1
            run_cpu(colab, args.run_id, args.seconds, probe_a)
            return 0
    except ProbeError as error:
        report_error(error)
        return 1
    except (KeyboardInterrupt, EOFError):
        emit("probe_interrupted", ok=False, code="OPERATOR_INTERRUPTED")
        return 130
    except (OSError, ValueError, TypeError, AttributeError, getpass.GetPassWarning):
        emit("probe_failed", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
        return 1


if __name__ == "__main__":
    sys.exit(main())
