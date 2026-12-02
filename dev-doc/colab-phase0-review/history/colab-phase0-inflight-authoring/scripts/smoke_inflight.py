import hashlib
from pathlib import Path
from queue import Queue
from threading import Thread
import time
from uuid import uuid4

import check_inflight
import run_live


path = Path(r"REDACTED_LOCAL_PATH")
probe = run_live.load_probe(path, hashlib.sha256(path.read_bytes()).hexdigest())
socket_calls = '''from tornado.netutil import bind_sockets
from tornado.httpserver import HTTPServer
sockets = bind_sockets(0, address="127.0.0.1")
service = Application([(r"/(?:object_info|prompt|history)", Fixture)])
HTTPServer(service).add_sockets(sockets)
publish(IOLoop.current(), sockets[0].getsockname()[1])'''
source = check_inflight.FIXTURE_SOURCE.replace(
    'Application([(r"/(?:object_info|prompt|history)", Fixture)]).listen(8188, address="127.0.0.1", max_body_size=4096)',
    socket_calls,
)
assert source != check_inflight.FIXTURE_SOURCE
listen = Queue(maxsize=1)
def run_fixture():
    try:
        exec(compile(source, "local-loopback-fixture", "exec"), {"publish": lambda loop, port: listen.put((loop, port))})
    except Exception as error:
        listen.put(error)

fixture = Thread(target=run_fixture, daemon=True)
fixture.start()
ready = listen.get(timeout=5)
if isinstance(ready, Exception):
    raise ready
loop, port = ready
try:
    base = f"http://127.0.0.1:{port}"
    prompt = str(uuid4())
    expiry_mono, expiry_unix = time.monotonic() + 9.4, time.time() + 9.4
    with probe.requests.Session() as before:
        before.trust_env = False
        first = check_inflight.start_job(probe, before, base, prompt, expiry_mono, expiry_unix)
    time.sleep(max(0, expiry_mono + 0.6 - time.monotonic()))
    with probe.requests.Session() as after:
        after.trust_env = False
        result = check_inflight.resume_job(probe, after, base, prompt, first, expiry_unix, expiry_mono + 55)
    assert result == check_inflight.Crossing(resumed=True, completed=True), result
finally:
    loop.add_callback(loop.stop)
    fixture.join(timeout=5)
