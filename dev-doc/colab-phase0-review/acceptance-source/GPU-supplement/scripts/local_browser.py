"""Offer the native Google OAuth URL through a one-time local browser entry."""

from http.server import BaseHTTPRequestHandler, HTTPServer
import sys
from threading import Thread
from types import SimpleNamespace
from urllib.parse import urlsplit


def authorize_at_local_start(probe, http, client_id, secret, port):
    destination = None
    used = False

    class Start(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(3)
            super().setup()

        def log_message(self, *_args):
            pass

        def do_GET(self):
            nonlocal used
            if self.path != "/start" or self.headers.get("Host") != localhost:
                status = 404
            elif used:
                status = 410
            elif destination is None:
                status = 503
            else:
                status = 303
                used = True
            self.send_response(status)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header("Content-Length", "0")
            if status == 303:
                self.send_header("Location", destination)
            self.end_headers()

    try:
        server = HTTPServer(("127.0.0.1", port), Start)
    except OSError:
        raise probe.ProbeError("oauth_local_start", "LOOPBACK_LISTENER_UNAVAILABLE") from None
    with server:
        localhost = f"127.0.0.1:{server.server_port}"

        def offer(url):
            nonlocal destination
            parsed = urlsplit(url)
            if (parsed.scheme, parsed.netloc, parsed.path) != ("https", "accounts.google.com", "/o/oauth2/v2/auth"):
                raise probe.ProbeError("oauth_local_start", "UNEXPECTED_GOOGLE_AUTHORIZATION_ORIGIN")
            if parsed.fragment or destination is not None:
                raise probe.ProbeError("oauth_local_start", "INVALID_START_DESTINATION")
            destination = url
            print(f"Open http://{localhost}/start in your approved browser and select the original A100 QA account.",
                  file=sys.stderr, flush=True)
            probe.emit("oauth_local_start", ok=True)
            return True

        thread = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.1}, daemon=True)
        thread.start()
        original_browser = probe.webbrowser
        probe.webbrowser = SimpleNamespace(open=offer)
        try:
            return probe.authorize(http, client_id, secret)
        finally:
            probe.webbrowser = original_browser
            server.shutdown()
            thread.join()
