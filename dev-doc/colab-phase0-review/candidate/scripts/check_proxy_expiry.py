"""One authorized CPU instance and one OAuth session to observe both real expiry boundaries."""

import argparse
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal, InvalidOperation
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
from types import SimpleNamespace
import uuid

import check_b_forward
import check_expiry
import check_inflight
import run_live


METER_TIMEOUT = 150
CLEANUP_RESERVE = 60
SILENT_CALLBACK_WINDOW = 120
SOURCE = "google_colab_resources"


@dataclass(frozen=True)
class Usage:
    balance: Decimal
    rate: Decimal
    sessions: int
    captured_at: datetime


def parse_usage(payload, checkpoint):
    row = payload.get(checkpoint) if isinstance(payload, dict) else None
    if row is None:
        return None
    if not isinstance(row, dict) or row.get("source") != SOURCE:
        raise ValueError
    balance, rate, sessions = row.get("balance_cu"), row.get("cu_per_hour"), row.get("active_sessions")
    if type(balance) not in (int, float, Decimal) or type(rate) not in (int, float, Decimal):
        raise ValueError
    if type(sessions) is not int or sessions < 0:
        raise ValueError
    balance, rate = Decimal(str(balance)), Decimal(str(rate))
    if not balance.is_finite() or not rate.is_finite() or not 0 <= balance <= 10**9 or not 0 <= rate <= 10**9:
        raise ValueError
    stamp = row.get("captured_at")
    if not isinstance(stamp, str):
        raise ValueError
    captured = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    if captured.utcoffset() is None:
        raise ValueError
    return Usage(balance, rate, sessions, captured.astimezone(timezone.utc))


def meter_checkpoint(probe, path, checkpoint, active_count, deadline, *, allow_absent=False, newer_than=None):
    opened = datetime.now(timezone.utc)
    probe.emit("usage_checkpoint_wait", checkpoint=checkpoint, expected_sessions=active_count,
               checkpoint_opened_at=opened.isoformat())
    while True:
        try:
            with path.open("rb") as file:
                raw = file.read(8193)
        except FileNotFoundError:
            raw = None
        except OSError:
            raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE") from None
        try:
            if raw is not None and len(raw) > 8192:
                raise ValueError
            payload = json.loads(raw, parse_float=Decimal) if raw is not None else {}
        except json.JSONDecodeError:
            # The operator may be in the middle of replacing the JSON.
            payload = {}
        except (ValueError, InvalidOperation):
            raise probe.ProbeError("usage_checkpoint", "INVALID_OFFICIAL_READING") from None
        try:
            row = parse_usage(payload, checkpoint)
        except (ValueError, InvalidOperation):
            raise probe.ProbeError("usage_checkpoint", "INVALID_OFFICIAL_READING") from None
        if row is not None:
            age = (datetime.now(timezone.utc) - row.captured_at).total_seconds()
            if age < -5:
                raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_IN_FUTURE")
            if age > (300 if checkpoint == "before" else METER_TIMEOUT) or (
                checkpoint != "before" and (opened - row.captured_at).total_seconds() > 5
            ) or (newer_than is not None and row.captured_at <= newer_than):
                row = None
        if row and (row.sessions > 1 or (checkpoint == "before" and row.sessions != 0)):
            raise probe.ProbeError("usage_checkpoint", "OTHER_SESSIONS_ACTIVE")
        if row and (row.sessions == active_count or (allow_absent and row.sessions == 0)):
            probe.emit("usage_checkpoint", checkpoint=checkpoint, measurement_source=SOURCE,
                       balance_cu=float(row.balance), cu_per_hour=float(row.rate), active_sessions=row.sessions,
                       captured_at=row.captured_at.isoformat())
            return row
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE")
        time.sleep(min(1, remaining))


def check_budget(probe, before, current, remaining_cu, deadline):
    used = before.balance - current.balance
    if used < 0:
        raise probe.ProbeError("usage_budget", "ACCOUNT_BALANCE_INCREASED")
    future = max(0, round(deadline - time.monotonic())) + CLEANUP_RESERVE
    estimated = current.rate * Decimal(future) / Decimal(3600)
    within = used + estimated <= remaining_cu and estimated <= current.balance
    probe.emit("usage_budget", ok=within, observed_cu_delta=float(used), estimated_remaining_cu=float(estimated))
    if not within:
        raise probe.ProbeError("usage_budget", "APPROVED_CU_LIMIT")


def remaining_proxy_seconds(connection):
    return (connection.expiry - datetime.now(timezone.utc)).total_seconds()


def artifact_hash(probe, http, connection, path, deadline, *, stage="proxy_same_artifact"):
    response = probe.runtime_request(http, connection, stage, "GET", path, deadline, retry_transport=True)
    if probe.json_object(response, stage) != {"status": 200, "fixture": True}:
        raise probe.ProbeError(stage, "FIXTURE_MISMATCH")
    return hashlib.sha256(response.content).digest()


def refresh_control(probe, colab, session, deadline, purpose):
    access = session["access"]
    access.refresh(probe, colab.http, deadline, stage=purpose)
    project = colab.headers.get("X-Goog-User-Project")
    stage = "oauth_access_new_after" if purpose == "oauth_refresh" else f"{purpose}_readback"
    status = check_expiry.subscription(probe, colab.http, project, access.token, stage, deadline=deadline)
    colab.headers["Authorization"] = f"Bearer {access.token}"
    session["control_access"] = (access.token, access.deadline)
    probe.emit(stage, ok=True, http_status=status)


def reacquire_silent_control(probe, colab, name, session, deadline, required_validity):
    access = session["access"]
    stage = "oauth_silent_same_runtime"
    next_access = check_expiry.authorize_offline(
        probe, colab.http, access.client_id, access.client_secret, reuse_google_consent=True,
        deadline=deadline, authorize=session["authorize_native"], login_hint=session.get("login_hint"),
    )
    try:
        if next_access.token == access.token or next_access.deadline <= required_validity:
            raise probe.ProbeError(stage, "OAUTH_CLEANUP_RESERVE_UNAVAILABLE")
        candidate = probe.Colab(colab.http, next_access.token, colab.headers.get("X-Goog-User-Project"))
        current = candidate.runtime(name, stage, deadline, missing_ok=True, retry_transport=True)
        if current is None or current.get("name") != name:
            raise probe.ProbeError(stage, "ORIGINAL_RUNTIME_NOT_ACCESSIBLE", 404 if current is None else 200)
        access.token, access.deadline, access.refresh_token = next_access.token, next_access.deadline, next_access.refresh_token
        colab.headers["Authorization"] = f"Bearer {access.token}"
        session["control_access"] = (access.token, access.deadline)
        probe.emit(stage, ok=True, same_original_runtime=True, http_status=200)
    finally:
        next_access.clear()


def verify_original_oauth_before(probe, colab, session, deadline):
    original, expires = session["initial_access"]
    stage = "oauth_access_old_before"
    try:
        project = colab.headers.get("X-Goog-User-Project")
        status = check_expiry.subscription(probe, colab.http, project, original, stage, expected=(200, 401, 403),
                                           deadline=min(deadline, expires))
        verified = status == 200 and time.monotonic() < expires
        probe.emit(stage, ok=verified, http_status=status)
    except probe.ProbeError as error:
        probe.report_error(error)
        verified = False
    session["oauth_old_before_verified"] = verified


def access_expiry(probe, colab, session, deadline):
    original_token, expire_at = session["initial_access"]
    if time.monotonic() < expire_at + 5:
        raise probe.ProbeError("oauth_access_expiry", "ACTUAL_ACCESS_EXPIRY_NOT_CROSSED")
    project = colab.headers.get("X-Goog-User-Project")
    try:
        old = check_expiry.subscription(probe, colab.http, project, original_token, "oauth_access_old_after",
                                        expected=(200, 401, 403), deadline=deadline)
        probe.emit("oauth_access_old_after", ok=old == 401, http_status=old, crossed_declared_expiry=True)
    except probe.ProbeError as error:
        old = None
        probe.report_error(error)
    refresh_control(probe, colab, session, deadline, "oauth_refresh")
    previously_accepted = bool(session.get("oauth_old_before_verified"))
    verified = previously_accepted and old == 401
    probe.emit("oauth_access_expiry", ok=verified, crossed_declared_expiry=True,
               old_access_accepted_before_expiry=previously_accepted, old_access_rejected=old == 401)
    return verified


def record_oauth_expiry(probe, colab, session, deadline):
    session["oauth_checked"] = True
    try:
        verified = access_expiry(probe, colab, session, deadline)
    except probe.ProbeError as error:
        probe.report_error(error)
        verified = False
    session["oauth_verified"] = verified
    return verified


def read_crossed_artifact(probe, http, connection, path, original_hash, deadline, stage):
    try:
        same = artifact_hash(probe, http, connection, path, deadline, stage=stage) == original_hash
        probe.emit(stage, ok=same, same_original_artifact=same)
        return same
    except probe.ProbeError as error:
        probe.emit(stage, ok=False, code=error.code, http_status=error.http_status)
        return False


def observe_expiry(probe, colab, name, runtime, deadline, session, meter_path, before, settings, paramiko):
    in_flight = settings.in_flight
    proxy_only = bool(session.get("reuse_google_consent"))
    must_reauthorize = proxy_only and not session["access"].refresh_token
    initial = probe.Connection.from_runtime(runtime)
    now = time.monotonic()
    proxy_expires = now + remaining_proxy_seconds(initial)
    access_expires = session["initial_access"][1]
    final_checkpoint = (proxy_expires if proxy_only else max(proxy_expires, access_expires)) + 5
    required_window = max(final_checkpoint + 55, proxy_expires + 90 if in_flight else 0)
    if not now < min(proxy_expires, access_expires) or required_window >= deadline:
        raise probe.ProbeError("expiry_schedule", "ACTUAL_EXPIRY_EXCEEDS_APPROVED_WALL_LIMIT")
    probe.emit("expiry_schedule", proxy_seconds=round(proxy_expires - now),
               oauth_seconds=round(access_expires - now),
               workload="single_inflight_synthetic_cpu" if in_flight else "idle_after_short_synthetic_b")

    # The original B proof finishes before the idle observation. It never runs as a keep-alive.
    active_deadline = now + METER_TIMEOUT
    probe.emit("official_usage_sample_needed", checkpoint="active")
    active = meter_checkpoint(probe, meter_path, "active", 1, active_deadline)
    check_budget(probe, before, active, settings.remaining_approved_cu, deadline)
    session["active_metered"] = True
    if in_flight:
        check_inflight.paid_profile(probe, colab, deadline)
    else:
        short_deadline = min(deadline, time.monotonic() + 75)
        check_b_forward.check_forward(probe, colab, name, runtime, short_deadline, paramiko)
        detached_path = f"/files/content/{name.removeprefix('runtimes/')}-fixture.py.status.json"
        first_digest = artifact_hash(probe, colab.http, initial, detached_path, short_deadline)
        probe.emit("proxy_artifact_baseline", ok=True)

    renew_at = proxy_expires - 60 if proxy_only else min(proxy_expires - 60, access_expires - 30)
    control_renew_at = renew_at - 30
    control_deadline = renew_at
    if must_reauthorize:
        control_deadline = min(renew_at, access_expires - probe.DELETE_SECONDS - 16)
        control_renew_at = control_deadline - SILENT_CALLBACK_WINDOW - 8
    mid_at = now + (renew_at - now) / 2
    if mid_at <= time.monotonic() or (must_reauthorize and mid_at + METER_TIMEOUT >= control_renew_at):
        raise probe.ProbeError("expiry_schedule", "ACTUAL_EXPIRY_WINDOW_TOO_SHORT")
    check_expiry.await_deadline(mid_at)
    middle = meter_checkpoint(probe, meter_path, "mid", 1, min(control_renew_at, mid_at + METER_TIMEOUT),
                              allow_absent=True)
    if middle.sessions == 0:
        live = colab.runtime(name, "proxy_runtime_mid", deadline, missing_ok=True, retry_transport=True)
        if live is None:
            probe.emit("proxy_runtime_mid", ok=False, state="runtime_absent", http_status=404)
            raise probe.ProbeError("proxy_runtime_mid", "ORIGINAL_RUNTIME_ABSENT")
        raise probe.ProbeError("usage_checkpoint", "OFFICIAL_SESSION_COUNT_CONFLICT")
    check_budget(probe, before, middle, settings.remaining_approved_cu, deadline)
    session["mid_metered"] = True

    # Reserve usable cleanup credentials before deliberately crossing the original access token's expiry.
    check_expiry.await_deadline(control_renew_at)
    if must_reauthorize:
        now = time.monotonic()
        if now >= control_deadline or now + probe.DELETE_SECONDS + 16 >= access_expires:
            raise probe.ProbeError("oauth_silent_before_expiry", "OAUTH_CLEANUP_RESERVE_UNAVAILABLE")
        reacquire_silent_control(probe, colab, name, session, control_deadline, deadline + probe.DELETE_SECONDS)
    else:
        refresh_control(probe, colab, session, renew_at, "oauth_refresh_before_expiry")
    control_token, control_deadline = session["control_access"]
    if control_token == session["initial_access"][0] or control_deadline <= deadline + probe.DELETE_SECONDS:
        raise probe.ProbeError("oauth_refresh_before_expiry", "OAUTH_CLEANUP_RESERVE_UNAVAILABLE")
    probe.emit("oauth_cleanup_reserve", ok=True, valid_through_cleanup_window=True)
    if not proxy_only:
        verify_original_oauth_before(probe, colab, session, renew_at)

    check_expiry.await_deadline(renew_at)
    pre = colab.runtime(name, "proxy_renew_before_expiry", deadline, missing_ok=True, retry_transport=True)
    renewed_before_boundary = remaining_proxy_seconds(initial) > 0
    candidate = None
    if pre is None:
        probe.emit("proxy_runtime_before_expiry", ok=False, state="runtime_absent", http_status=404)
    else:
        if pre.get("name") != name:
            raise probe.ProbeError("proxy_renew_before_expiry", "WRONG_RUNTIME")
        candidate = probe.Connection.from_runtime(pre)
        probe.emit("proxy_renew_before_expiry", ok=True, credential_changed=candidate.token != initial.token,
                   expiry_extended=candidate.expiry > initial.expiry,
                   crossed_original_expiry=not renewed_before_boundary)

    candidate_valid = candidate is not None and candidate.expiry > initial.expiry and candidate.token != initial.token
    task = check_inflight.Crossing()
    if in_flight:
        if not (renewed_before_boundary and candidate_valid):
            raise probe.ProbeError("inflight_setup", "NO_EARLY_RENEWED_PROXY_CREDENTIAL")
        try:
            task = check_inflight.prove_crossing(probe, colab, name, initial, candidate, proxy_expires, deadline,
                                                 paramiko)
        except probe.ProbeError as error:
            probe.report_error(error)

    check_expiry.await_deadline(final_checkpoint)
    crossed = remaining_proxy_seconds(initial) <= 0
    if in_flight:
        candidate_read = task.resumed
        session["in_flight_verified"] = task.completed
    else:
        candidate_read = candidate is not None and read_crossed_artifact(
            probe, colab.http, candidate, detached_path, first_digest, deadline, "proxy_pre_expiry_candidate_read",
        )
    proactive_verified = crossed and renewed_before_boundary and candidate_valid and candidate_read
    proof = {"same_original_job": candidate_read, "same_original_runtime": candidate_read} if in_flight else {
        "same_original_artifact": candidate_read,
    }
    probe.emit("proxy_proactive_refresh", ok=proactive_verified, crossed_original_expiry=crossed,
               renewed_before_boundary=renewed_before_boundary and candidate_valid, **proof)
    old_rejected = False
    try:
        old = probe.runtime_request(colab.http, initial, "proxy_old_after_expiry", "GET", "/api/status", deadline,
                                    expected=(200, 401, 403, 404), retry_transport=True)
        old_rejected = old.status_code == 404
        probe.emit("proxy_old_after_expiry", ok=old_rejected, http_status=old.status_code)
    except probe.ProbeError as error:
        probe.report_error(error)
    oauth_verified = False if proxy_only else record_oauth_expiry(probe, colab, session, deadline)
    control_token, control_deadline = session["control_access"]
    control_valid = control_token != session["initial_access"][0] and control_deadline > time.monotonic()
    if not proactive_verified and not in_flight and not control_valid:
        probe.emit("proxy_recovery_after_expiry", ok=False, code="VALID_REFRESHED_OAUTH_REQUIRED")
    if not proactive_verified and not in_flight and control_valid:
        try:
            current = colab.runtime(name, "proxy_recovery_after_expiry", deadline, missing_ok=True, retry_transport=True)
            if current is None:
                probe.emit("proxy_runtime_after_expiry", ok=False, state="runtime_absent", http_status=404)
            elif current.get("name") != name:
                raise probe.ProbeError("proxy_recovery_after_expiry", "WRONG_RUNTIME")
            else:
                renewed = probe.Connection.from_runtime(current)
                probe.emit("proxy_recovery_after_expiry", ok=True,
                           crossed_original_expiry=crossed, expiry_extended=renewed.expiry > initial.expiry,
                           credential_changed=renewed.token != initial.token)
                read_crossed_artifact(probe, colab.http, renewed, detached_path, first_digest, deadline,
                                      "proxy_artifact_read_after_recovery")
        except probe.ProbeError as error:
            probe.report_error(error)
    session["proxy_verified"] = proactive_verified
    passed = (proxy_only or oauth_verified) and proactive_verified and old_rejected and (not in_flight or task.completed)
    probe.emit("expiry_result", ok=passed, oauth_expiry_verified=oauth_verified,
               proxy_expiry_verified=proactive_verified, old_proxy_404=old_rejected,
               idle_gap_observed=not in_flight, in_flight_verified=task.completed,
               **({"oauth_expiry_check": "not_repeated"} if proxy_only else {}))
    if not passed:
        raise probe.ProbeError("expiry_result", "EXPIRY_EVIDENCE_INCOMPLETE")


def main(argv=None, *, borrowed_access=None, prior_usage=None):
    options = argparse.ArgumentParser(add_help=False)
    options.add_argument("--remaining-approved-cu",
                         help="Remaining experiment budget, after accounting for earlier runs (maximum 100).")
    options.add_argument("--wall-limit-seconds", type=int, default=4200,
                         help="Maximum time to the start of CPU release (default 4200 seconds).")
    options.add_argument("--usage-file", type=Path,
                         help="Operator readings JSON (default usage-<run UUID without dashes>.json in --evidence-dir).")
    options.add_argument("--in-flight", action="store_true",
                         help="Submit one bounded synthetic CPU job near proxy expiry and verify its polling resumes.")
    gpu_choice = options.add_mutually_exclusive_group()
    gpu_choice.add_argument("--gpu-run-ids", nargs=2, type=uuid.UUID, metavar=("A100_UUID", "L4_UUID"),
                            help="After --in-flight releases safely, inventory both GPUs.")
    gpu_choice.add_argument("--l4-run-id", type=uuid.UUID, help="After --in-flight releases safely, inventory only L4.")
    options.add_argument("--cpu-approved-cu", help="CPU-only limit for the combined CPU and GPU series.")
    options.add_argument("--reuse-google-consent", action="store_true",
                         help="Attempt system-browser prompt=none and focus on proxy expiry without repeating OAuth expiry proof.")
    options.add_argument("--verify-released-run-id", type=uuid.UUID,
                         help="Before any allocation, require this previously owned runtime ID to return 404.")
    settings, shared = options.parse_known_args(argv)
    if "--help" in shared or "-h" in shared:
        options.print_help()
        print("Official observations from Google Colab Resources go into usage-<run UUID without dashes>.json.")
        print('Expected checkpoints: before, active, mid, after. Example row: '
              '{"before":{"source":"google_colab_resources","captured_at":"2026-11-30T03:00:00Z",'
              '"balance_cu":200,"cu_per_hour":0,"active_sessions":0}}')
        return run_live.main(["--help"])
    try:
        amount = Decimal(settings.remaining_approved_cu)
    except (InvalidOperation, TypeError):
        amount = Decimal(0)
    if not amount.is_finite() or not 0 < amount <= 100:
        options.error("--remaining-approved-cu must be numeric and between 0 and 100")
    settings.remaining_approved_cu = amount
    gpu_ids = settings.gpu_run_ids or ([settings.l4_run_id] if settings.l4_run_id is not None else [])
    if gpu_ids:
        if prior_usage is not None or not settings.in_flight or any(run_id.version != 4 for run_id in gpu_ids):
            options.error("the GPU follow-up needs --in-flight and fresh UUID4 values")
        try:
            cpu_limit = Decimal(settings.cpu_approved_cu)
        except (InvalidOperation, TypeError):
            cpu_limit = Decimal(0)
        if not cpu_limit.is_finite() or not 0 < cpu_limit < amount:
            options.error("--cpu-approved-cu must be positive and below the shared --remaining-approved-cu")
        settings.remaining_approved_cu = cpu_limit
    elif settings.cpu_approved_cu is not None:
        options.error("--cpu-approved-cu requires a GPU follow-up")
    if settings.reuse_google_consent and (not settings.in_flight or borrowed_access is not None):
        options.error("--reuse-google-consent requires a new --in-flight run")
    if not 3600 <= settings.wall_limit_seconds <= 4500:
        options.error("--wall-limit-seconds must be between 3600 and 4500")
    if settings.verify_released_run_id is not None and settings.verify_released_run_id.version != 4:
        options.error("--verify-released-run-id must be a UUID4 value")

    base_run = run_live.run
    session = {"reuse_google_consent": settings.reuse_google_consent}

    def run_with_expiry(probe, args, evidence):
        try:
            import paramiko
        except ImportError:
            probe.emit("local_setup", ok=False, code="PARAMIKO_REQUIRED")
            return 2
        if paramiko.__version__ != "5.1.0":
            probe.emit("local_setup", ok=False, code="QA_DEPENDENCY_VERSION_MISMATCH")
            return 2
        path = settings.usage_file or args.evidence_dir / f"usage-{args.run_id.hex}.json"
        gpu_args = None
        if settings.verify_released_run_id in (args.run_id, *gpu_ids):
            probe.emit("colab_serial_setup", ok=False, code="PRIOR_AND_NEW_RUN_IDS_OVERLAP")
            return 2
        if gpu_ids:
            gpu_paths = [args.evidence_dir / f"usage-{run_id.hex}.json" for run_id in gpu_ids]
            if len({args.run_id, *gpu_ids}) != len(gpu_ids) + 1 or any(path.resolve() == item.resolve() for item in gpu_paths):
                probe.emit("colab_serial_setup", ok=False, code="SERIAL_IDS_OR_USAGE_PATHS_OVERLAP")
                return 2
            if any((args.evidence_dir / f"live-{run_id.hex}.ndjson").exists() for run_id in gpu_ids):
                probe.emit("colab_serial_setup", ok=False, code="SERIAL_RECEIPT_ALREADY_EXISTS")
                return 2
            gpu_args = SimpleNamespace(gpu="both" if len(gpu_ids) == 2 else "L4", run_id=gpu_ids[0],
                                       second_run_id=gpu_ids[1] if len(gpu_ids) == 2 else None, shape=None,
                                       usage_dir=args.evidence_dir, remaining_approved_cu=amount)
        base_authorize, base_run_cpu, base_cleanup = probe.authorize, probe.run_cpu, probe.cleanup

        def authorize(http, client_id, client_secret):
            # authorize_offline wraps the original PKCE implementation, preserving its callback checks.
            probe.authorize = base_authorize
            try:
                if settings.reuse_google_consent:
                    hint = os.environ.get("COLAB_DESKTOP_LOGIN_HINT", "")
                    if hint and not re.fullmatch(r"[A-Za-z0-9@._+\-]{1,254}", hint):
                        raise probe.ProbeError("operator_input", "DESKTOP_OAUTH_LOGIN_HINT_INVALID")
                    session.update(authorize_native=base_authorize, login_hint=hint)
                    probe.emit("oauth_silent_attempt", ok=True, interactive_fallback=False)
                    session["access"] = check_expiry.authorize_offline(probe, http, client_id, client_secret,
                                                                      reuse_google_consent=True, login_hint=hint,
                                                                      deadline=time.monotonic() + 30)
                else:
                    session["access"] = check_expiry.authorize_offline(probe, http, client_id, client_secret)
            finally:
                probe.authorize = authorize
            access = session["access"]
            session["initial_access"] = (access.token, access.deadline)
            session["control_access"] = session["initial_access"]
            return session["access"].token

        def acquire(http):
            borrowed_access.refresh(probe, http, time.monotonic() + 30, stage="oauth_refresh_followup")
            session["access"] = borrowed_access
            session["initial_access"] = (borrowed_access.token, borrowed_access.deadline)
            session["control_access"] = session["initial_access"]
            return borrowed_access.token

        def cleanup(colab, name):
            if (session["access"].refresh_token
                    and session["control_access"][1] < time.monotonic() + probe.DELETE_SECONDS + 8):
                try:
                    refresh_control(probe, colab, session, time.monotonic() + 24, "oauth_refresh_cleanup")
                except probe.ProbeError as error:
                    probe.report_error(error)
            released = base_cleanup(colab, name)
            session["released"] = released
            return released

        def run_cpu(colab, run_id, _short_seconds, _bridge):
            ceiling = time.monotonic() + settings.wall_limit_seconds
            before = None
            initial = None
            cpu_possible = False
            failure = None
            control_preflight_failed = False
            def bridge(colab, name, runtime, deadline):
                observe_expiry(probe, colab, name, runtime, deadline, session, path, initial,
                               settings, paramiko)
            try:
                before_deadline = time.monotonic() + METER_TIMEOUT
                if prior_usage is None:
                    before = meter_checkpoint(probe, path, "before", 0, before_deadline)
                else:
                    before = meter_checkpoint(probe, path, "before", 0, before_deadline,
                                              newer_than=prior_usage[1].captured_at)
                if time.monotonic() >= before_deadline:
                    raise probe.ProbeError("usage_checkpoint", "OFFICIAL_READING_UNAVAILABLE")
                if before.balance <= 0:
                    raise probe.ProbeError("usage_budget", "NO_OFFICIAL_AVAILABLE_CU")
                if before.rate != 0:
                    raise probe.ProbeError("usage_budget", "OFFICIAL_BASELINE_RATE_NONZERO")
                initial = before
                if prior_usage is not None:
                    initial, previous = prior_usage
                    if before.captured_at <= previous.captured_at or before.balance > previous.balance:
                        raise probe.ProbeError("usage_budget", "BASELINE_CONFLICTS_WITH_PREVIOUS_PHASE")
                    if initial.balance - before.balance >= settings.remaining_approved_cu:
                        raise probe.ProbeError("usage_budget", "APPROVED_CU_LIMIT")
                preflight_deadline = time.monotonic() + 40
                control_preflight_failed = True
                if settings.reuse_google_consent and not session["access"].refresh_token:
                    if session["access"].deadline <= time.monotonic() + SILENT_CALLBACK_WINDOW + METER_TIMEOUT + CLEANUP_RESERVE:
                        raise probe.ProbeError("oauth_silent_preflight", "OAUTH_CLEANUP_RESERVE_UNAVAILABLE")
                    probe.emit("oauth_silent_preflight", ok=True, refresh_token_available=False)
                else:
                    refresh_control(probe, colab, session, preflight_deadline, "oauth_refresh_preflight")
                if prior_usage is not None or gpu_args is not None or settings.reuse_google_consent:
                    stage = "inflight_handoff_empty_runtimes"
                    response = colab.call(stage, "GET", "/v1beta/runtimes", deadline=preflight_deadline,
                                          retry_transport=True)
                    listing = probe.json_object(response, stage)
                    if listing.get("runtimes", []) != [] or listing.get("nextPageToken"):
                        raise probe.ProbeError(stage, "ACCOUNT_RUNTIME_STATE_NOT_EMPTY")
                    probe.emit(stage, ok=True, http_status=200, account_runtimes=0)
                if settings.verify_released_run_id is not None:
                    prior_name = f"runtimes/bb-colab-phase0-{settings.verify_released_run_id.hex}"
                    prior = colab.runtime(prior_name, "prior_cpu_cleanup_readback", preflight_deadline,
                                          missing_ok=True, retry_transport=True)
                    if prior is not None:
                        raise probe.ProbeError("prior_cpu_cleanup_readback", "PREVIOUS_RUNTIME_STILL_PRESENT", 200)
                    probe.emit("prior_cpu_cleanup_readback", ok=True, http_status=404)
                control_preflight_failed = False
                cpu_possible = True
                base_run_cpu(colab, run_id, settings.wall_limit_seconds, bridge)
            except probe.ProbeError as error:
                failure = error
                if error.stage == "preflight":
                    cpu_possible = False
                probe.report_error(error)
                if not cpu_possible and error.stage != "preflight":
                    probe.emit("preflight", ok=False, code="CPU_CREATE_NOT_STARTED")
            except Exception:
                failure = probe.ProbeError("combined_expiry_runtime", "LOCAL_OR_PROTOCOL_ERROR")
                probe.report_error(failure)
            if session.get("released"):
                try:
                    after = meter_checkpoint(probe, path, "after", 0, time.monotonic() + METER_TIMEOUT)
                    delta = before.balance - after.balance
                    cumulative = initial.balance - after.balance
                    budget = {"cumulative_observed_cu": float(cumulative)} if prior_usage is not None else {}
                    if after.captured_at <= before.captured_at:
                        raise probe.ProbeError("usage_delta", "OFFICIAL_AFTER_NOT_NEWER_THAN_BASELINE")
                    if delta < 0:
                        raise probe.ProbeError("usage_delta", "ACCOUNT_BALANCE_INCREASED")
                    if cumulative > settings.remaining_approved_cu:
                        probe.emit("usage_delta", ok=False, consumed_cu=float(delta), **budget)
                        raise probe.ProbeError("usage_delta", "APPROVED_CU_LIMIT")
                    probe.emit("usage_delta", ok=True, consumed_cu=float(delta), **budget)
                    session["after_metered"] = True
                    if gpu_args is not None:
                        session.update(cpu_before=before, cpu_after=after,
                                       quota_project=colab.headers.get("X-Goog-User-Project"))
                except probe.ProbeError as error:
                    probe.report_error(error)
                    failure = failure or error
            session["cpu_budget_blocked"] = failure is not None and failure.stage in (
                "usage_budget", "usage_checkpoint", "usage_delta",
            )
            safe_without_cpu = not cpu_possible or session.get("released")
            if (safe_without_cpu and not settings.reuse_google_consent and not control_preflight_failed
                    and not session.get("oauth_checked")
                    and (prior_usage is None or cpu_possible)):
                oauth_at = session["initial_access"][1] + 5
                if oauth_at + 25 < ceiling:
                    probe.emit("oauth_readonly_fallback", ok=True, cpu_released_or_not_started=True,
                               wait_seconds=max(0, round(oauth_at - time.monotonic())))
                    if "oauth_old_before_verified" not in session and time.monotonic() < oauth_at - 5:
                        verify_original_oauth_before(probe, colab, session, ceiling)
                    check_expiry.await_deadline(oauth_at)
                    record_oauth_expiry(probe, colab, session, ceiling)
            metering_complete = bool(session.get("active_metered") and session.get("mid_metered")
                                     and session.get("after_metered"))
            provider_cleanup = ("released" if session.get("released") else
                                "unconfirmed" if cpu_possible else "not_started")
            probe.emit("combined_expiry_summary", ui_metering_complete=metering_complete,
                       provider_cleanup=provider_cleanup, oauth_expiry_verified=bool(session.get("oauth_verified")),
                       provider_create_possible=cpu_possible,
                       proxy_expiry_verified=bool(session.get("proxy_verified")),
                       in_flight_verified=bool(session.get("in_flight_verified")),
                       **({"oauth_expiry_check": "not_repeated"} if settings.reuse_google_consent else {}))
            if failure or not metering_complete:
                raise probe.ProbeError("combined_expiry_summary", "EXPERIMENT_INCOMPLETE")

        probe.authorize, probe.cleanup, probe.run_cpu = authorize, cleanup, run_cpu
        try:
            if borrowed_access is None:
                cpu_result = base_run(probe, args, evidence)
            else:
                cpu_result = base_run(probe, args, evidence, acquire_access=acquire)
        finally:
            probe.authorize, probe.cleanup, probe.run_cpu = base_authorize, base_cleanup, base_run_cpu
        if gpu_args is None:
            return cpu_result
        after = session.get("cpu_after")
        ready = (cpu_result in (0, 1) and args.evidence_writable and session.get("released")
                 and not session.get("cpu_budget_blocked")
                 and after is not None and after.sessions == 0 and after.rate == 0
                 and 0 <= session["cpu_before"].balance - after.balance < amount and after.balance > 0)
        gpu_result = run_gpu_followup(probe, gpu_args, session) if ready else 1
        probe.emit("colab_serial_final", ok=cpu_result == 0 and gpu_result == 0, cpu_ok=cpu_result == 0,
                   gpu_phase_started=bool(ready), gpu_ok=gpu_result == 0)
        return cpu_result or gpu_result

    run_live.run = run_with_expiry
    try:
        return run_live.main(shared)
    finally:
        if session.get("access") is not None and borrowed_access is None:
            session["access"].clear()
        session.clear()
        run_live.run = base_run


def run_gpu_followup(probe, args, session):
    import gpu_inventory

    def action(require_audit):
        try:
            gpu_inventory.require_inputs(probe, args)
            require_audit()
            access = session["access"]
            cards = 2 if args.gpu == "both" else 1
            needed = cards * (2 * METER_TIMEOUT + gpu_inventory.GPU_WINDOW_SECONDS + probe.DELETE_SECONDS + CLEANUP_RESERVE)
            with probe.requests.Session() as http:
                http.auth = lambda prepared: prepared
                if access.deadline - time.monotonic() < needed and access.refresh_token:
                    access.refresh(probe, http)
                if access.deadline - time.monotonic() < needed:
                    raise probe.ProbeError("gpu_handoff", "FRESH_OAUTH_WINDOW_TOO_SHORT")
                colab = probe.Colab(http, access.token, session["quota_project"])
                response = colab.call("gpu_handoff", "GET", "/v1beta/subscription")
                probe.json_object(response, "gpu_handoff")
                field = ({"same_oauth_grant": True} if not session.get("reuse_google_consent")
                         else {"used_validated_control_access": True})
                probe.emit("gpu_handoff", ok=True, cpu_released=True, http_status=response.status_code, **field)
                completed = gpu_inventory.run_inventory(probe, colab, args, require_audit,
                                                        initial=session["cpu_before"], previous=session["cpu_after"])
                return 0 if completed else 1
        except probe.ProbeError as error:
            probe.report_error(error)
            return 1
        except (KeyboardInterrupt, EOFError):
            probe.emit("gpu_handoff_interrupted", ok=False, code="OPERATOR_INTERRUPTED")
            return 130

    return gpu_inventory.with_audit(probe, args, action)


if __name__ == "__main__":
    sys.exit(main())
