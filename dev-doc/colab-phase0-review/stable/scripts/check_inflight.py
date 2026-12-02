"""One fixed synthetic CPU job to check polling across a Colab proxy expiry."""

from dataclasses import dataclass
import hashlib
import math
import re
import time
import uuid

import check_b_forward
import check_expiry


BLOCKS = 16
BLOCK_BYTES = 1024 * 1024
UNIT_LIMIT = 131072
WORK_SECONDS = 18
WORK_WALL = 35
SEED = b"bowerbird-phase0-synthetic-block-v2"
FAILURE_REASONS = {"WORK_WALL_LIMIT", "WORK_UNIT_LIMIT", "WORKER_ERROR"}
PARTITION = ("units_before", "units_after", "units_spanning")


def expected_manifest(units):
    block_digests = [hashlib.sha256(hashlib.sha256(SEED + bytes((item,))).digest() * (BLOCK_BYTES // 32)).digest()
                     for item in range(min(units, BLOCKS))]
    whole, tail = divmod(units, BLOCKS)
    return hashlib.sha256(b"".join(block_digests) * whole + b"".join(block_digests[:tail])).hexdigest()


FIXTURE_SOURCE = r"""
import hashlib
import json
import math
from threading import Lock, Thread
import time
from uuid import UUID

from tornado.ioloop import IOLoop
from tornado.web import Application, RequestHandler

""" + f"BLOCKS, BLOCK_BYTES, UNIT_LIMIT = {BLOCKS}, {BLOCK_BYTES}, {UNIT_LIMIT}\n" + (
    f"WORK_SECONDS, WORK_WALL, SEED = {WORK_SECONDS}, {WORK_WALL}, {SEED!r}\n"
) + r"""
state = {}
requests_seen = 0
lock = Lock()


def work(boundary):
    started = time.monotonic()
    manifest = hashlib.sha256()
    counts = {"units_before": 0, "units_after": 0, "units_spanning": 0}
    with lock:
        state.update(phase="running", started_at=time.time())
    reason = "WORK_UNIT_LIMIT"
    try:
        for unit in range(UNIT_LIMIT):
            if time.monotonic() - started >= WORK_WALL:
                reason = "WORK_WALL_LIMIT"
                break
            wall_start = time.time()
            seed = hashlib.sha256(SEED + bytes((unit % BLOCKS,))).digest()
            manifest.update(hashlib.sha256(seed * (BLOCK_BYTES // len(seed))).digest())
            wall_finish = time.time()
            field = "units_before" if wall_finish < boundary else "units_after" if wall_start > boundary else "units_spanning"
            counts[field] += 1
            elapsed = time.monotonic() - started
            with lock:
                state.update(completed_units=unit + 1, **counts)
                if WORK_SECONDS <= elapsed < WORK_WALL and counts["units_before"] and counts["units_after"]:
                    state.update(phase="succeeded", finished_at=wall_finish, elapsed_seconds=elapsed,
                                 digest=manifest.hexdigest())
                    return
    except Exception:
        reason = "WORKER_ERROR"
    with lock:
        state.update(phase="failed", finished_at=time.time(), reason=reason)


class Fixture(RequestHandler):
    def get(self):
        if self.request.path == "/object_info":
            self.write({"fixture": True})
            return
        if self.request.path != "/history":
            self.set_status(405)
            return
        with lock:
            if not state or self.get_query_argument("prompt_id", "") != state["prompt_id"]:
                self.set_status(404)
                return
            status = {**state, "service_now": time.time(), "submit_requests": requests_seen}
        self.set_header("Cache-Control", "no-store")
        self.write(status)

    def post(self):
        global requests_seen
        if self.request.path != "/prompt":
            self.set_status(405)
            return
        with lock:
            requests_seen += 1
            if requests_seen != 1:
                self.set_status(409)
                return
            try:
                payload = json.loads(self.request.body)
                prompt_id = str(UUID(payload["prompt_id"]))
                boundary = payload["expiry_unix"]
                if type(boundary) not in (int, float) or not math.isfinite(boundary) or not 0 < boundary - time.time() <= 20:
                    raise ValueError
            except (ValueError, TypeError, KeyError, AttributeError):
                self.set_status(400)
                return
            state.update(prompt_id=prompt_id, phase="queued", completed_units=0, unit_limit=UNIT_LIMIT,
                         units_before=0, units_after=0, units_spanning=0, expiry_unix=boundary)
        Thread(target=work, args=(boundary,), daemon=True).start()
        self.write({"prompt_id": prompt_id})


Application([(r"/(?:object_info|prompt|history)", Fixture)]).listen(8188, address="127.0.0.1", max_body_size=4096)
loop = IOLoop.current()
loop.call_later(180, loop.stop)
loop.start()
"""


@dataclass(frozen=True)
class Crossing:
    resumed: bool = False
    completed: bool = False


def paid_profile(probe, colab, deadline):
    stage = "inflight_paid_tier"
    response = colab.call(stage, "GET", "/v1beta/subscription", deadline=deadline)
    if probe.json_object(response, stage).get("tier") not in ("SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
        raise probe.ProbeError(stage, "PAID_TIER_NOT_CONFIRMED")
    probe.emit(stage, ok=True, http_status=response.status_code)


def read_job(probe, http, base, prompt_id, deadline, stage):
    response = probe.request(http, stage, "GET", base + "/history", deadline=deadline,
                             params={"prompt_id": prompt_id}, retry_transport=stage == "inflight_poll_after")
    row = probe.json_object(response, stage)
    counts = [row.get(field) for field in PARTITION]
    if (row.get("prompt_id") != prompt_id or type(row.get("submit_requests")) is not int
            or row["submit_requests"] != 1 or row.get("unit_limit") != UNIT_LIMIT
            or any(type(count) is not int or not 0 <= count <= UNIT_LIMIT for count in counts)
            or type(row.get("completed_units")) is not int or row["completed_units"] != sum(counts)
            or not 0 <= row["completed_units"] <= UNIT_LIMIT
            or row.get("phase") not in ("queued", "running", "succeeded", "failed")):
        raise probe.ProbeError(stage, "SYNTHETIC_JOB_ID_OR_PROGRESS_MISMATCH")
    for field in ("service_now", "expiry_unix", "started_at", "finished_at"):
        required = (field in ("service_now", "expiry_unix") or field == "started_at" and row["phase"] != "queued"
                    or field == "finished_at" and row["phase"] in ("succeeded", "failed"))
        value = row.get(field)
        if required and (type(value) not in (int, float) or not math.isfinite(value) or value <= 0):
            raise probe.ProbeError(stage, "SYNTHETIC_JOB_TIMING_UNAVAILABLE")
    return row


def start_job(probe, http, base, prompt_id, expires_at, expiry_unix):
    check_expiry.await_deadline(expires_at - 9)
    if time.monotonic() >= expires_at - 4:
        raise probe.ProbeError("inflight_submit_once", "MISSED_BEFORE_EXPIRY_SUBMISSION_WINDOW")
    # A timeout or uncertain POST response cannot trigger another submission.
    response = probe.request(http, "inflight_submit_once", "POST", base + "/prompt", deadline=expires_at - 1,
                             json={"prompt_id": prompt_id, "expiry_unix": expiry_unix})
    if probe.json_object(response, "inflight_submit_once").get("prompt_id") != prompt_id:
        raise probe.ProbeError("inflight_submit_once", "SYNTHETIC_JOB_ID_OR_PROGRESS_MISMATCH")
    probe.emit("inflight_submit_once", ok=True, prompt_id=prompt_id, http_status=response.status_code)

    row = read_job(probe, http, base, prompt_id, expires_at, "inflight_poll_before")
    if row["phase"] == "queued":
        time.sleep(0.25)
        row = read_job(probe, http, base, prompt_id, expires_at, "inflight_poll_before")
    if (row["phase"] != "running" or row["expiry_unix"] != expiry_unix or row["started_at"] >= expiry_unix
            or row["service_now"] >= expiry_unix or time.monotonic() >= expires_at):
        raise probe.ProbeError("inflight_poll_before", "NO_RUNNING_OBSERVATION_BEFORE_EXPIRY")
    if abs(time.time() - row["service_now"]) > 2:
        raise probe.ProbeError("inflight_poll_before", "SYNTHETIC_JOB_CLOCK_SKEW")
    probe.emit("inflight_poll_before", ok=True, prompt_id=prompt_id, phase="running",
               completed_units=row["completed_units"], units_before=row["units_before"], submit_requests=1)
    return row


def resume_job(probe, http, base, prompt_id, first, expiry_unix, deadline):
    resumed = False
    row = None
    try:
        while time.monotonic() < deadline:
            current = read_job(probe, http, base, prompt_id, deadline, "inflight_poll_after")
            previous = row or first
            if (current["phase"] == "queued" or current["started_at"] != first["started_at"]
                    or current["expiry_unix"] != expiry_unix or current["service_now"] <= expiry_unix
                    or abs(time.time() - current["service_now"]) > 2
                    or any(current[field] < previous[field] for field in PARTITION)):
                raise probe.ProbeError("inflight_poll_after", "SYNTHETIC_JOB_ID_OR_PROGRESS_MISMATCH")
            row = current
            if not resumed:
                resumed = True
                probe.emit("inflight_poll_after", ok=True, prompt_id=prompt_id, phase=row["phase"],
                           completed_units=row["completed_units"], submit_requests=1, same_original_job=True)
            if row["phase"] != "running":
                break
            time.sleep(min(3, max(0, deadline - time.monotonic())))
        if row is None or row["phase"] != "succeeded":
            raise probe.ProbeError("inflight_result", "SYNTHETIC_JOB_DID_NOT_FINISH")
        started_offset = row["started_at"] - expiry_unix
        finished_offset = row["finished_at"] - expiry_unix
        digest = row.get("digest")
        elapsed = row.get("elapsed_seconds")
        digest_verified = isinstance(digest, str) and digest == expected_manifest(row["completed_units"])
        completed = (started_offset < 0 < finished_offset and row["finished_at"] <= row["service_now"]
                     and row["units_before"] > 0 and row["units_after"] > 0 and digest_verified
                     and type(elapsed) in (int, float) and WORK_SECONDS <= elapsed < WORK_WALL
                     and abs(finished_offset - started_offset - elapsed) <= 2)
        if not completed:
            code = "SYNTHETIC_BOUNDARY_WORK_UNCONFIRMED" if digest_verified else "SYNTHETIC_MANIFEST_MISMATCH"
            raise probe.ProbeError("inflight_result", code)
        probe.emit("inflight_result", ok=completed, prompt_id=prompt_id, submit_requests=1, same_original_job=True,
                   started_offset_seconds=round(started_offset, 3), finished_offset_seconds=round(finished_offset, 3),
                   completed_units=row["completed_units"], units_before=row["units_before"], units_after=row["units_after"],
                   units_spanning=row["units_spanning"], digest_verified=True, digest=digest, workload="synthetic_sha256")
        return Crossing(resumed, completed)
    except probe.ProbeError as error:
        probe.report_error(error)
        latest = row or first
        reason = latest.get("reason")
        probe.emit("inflight_completion_unconfirmed", ok=False, prompt_id=prompt_id,
                   completed_units=latest["completed_units"], guest_phase=latest.get("phase"),
                   units_before=latest["units_before"], units_after=latest["units_after"],
                   guest_reason=reason if isinstance(reason, str) and reason in FAILURE_REASONS else None,
                   code=error.code)
        return Crossing(resumed)


def prove_crossing(probe, colab, name, initial, candidate, expires_at, deadline, paramiko):
    # Wait until close to the boundary before starting the bounded fixture. Idle time never runs the worker.
    check_expiry.await_deadline(expires_at - 55)
    original_source = probe.FIXTURE_SOURCE
    try:
        probe.FIXTURE_SOURCE = FIXTURE_SOURCE
        keys = check_b_forward.prepare_fixture(probe, colab, name, initial, expires_at - 18, paramiko)
    finally:
        probe.FIXTURE_SOURCE = original_source

    check_expiry.await_deadline(expires_at - 20)
    expiry_unix = initial.expiry.timestamp()
    prompt_id = str(uuid.uuid4())
    with probe.requests.Session() as http:
        http.trust_env = False
        with check_b_forward.connect_ssh(probe, colab.http, initial, keys, expires_at, paramiko) as transport:
            with check_b_forward.loopback_forward(probe, transport, expires_at, paramiko) as port:
                first = start_job(probe, http, f"http://127.0.0.1:{port}", prompt_id, expires_at, expiry_unix)

        check_expiry.await_deadline(expires_at + 3)
        follow_deadline = min(expires_at + 55, deadline)
        with check_b_forward.connect_ssh(probe, colab.http, candidate, keys, follow_deadline, paramiko) as transport:
            with check_b_forward.loopback_forward(probe, transport, follow_deadline, paramiko) as port:
                return resume_job(probe, http, f"http://127.0.0.1:{port}", prompt_id, first,
                                  expiry_unix, follow_deadline)
