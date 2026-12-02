"""Recover only the owned Colab CPU runtime from the interrupted Phase 0 expiry run."""

import argparse
import getpass
import hashlib
import json
import re
import sys
import time
import uuid
import warnings

import check_expiry
import run_live


TARGET_ID = uuid.UUID("8637620e-a5a0-4a41-876f-5945458c6371")
TARGET_NAME = f"runtimes/bb-colab-phase0-{TARGET_ID.hex}"
ORIGINAL_RECEIPT = run_live.QA_DIR / f"live-{TARGET_ID.hex}.ndjson"
ORIGINAL_SHA256 = "[原件摘要留存本机]"
REVIEWED_PROBE = run_live.QA_DIR.parent / "colab-phase0-authoring" / "probe.py"
PROBE_SHA256 = "01819d21ff9d50cd45989d95cd1cfa294fe8b4422f1b8d03c34eb59708593cc5"


def verify_receipt(probe):
    stage = "recovery_original_receipt"
    try:
        with ORIGINAL_RECEIPT.open("rb") as source:
            raw = source.read(65537)
        if len(raw) > 65536 or hashlib.sha256(raw).hexdigest() != ORIGINAL_SHA256:
            raise ValueError
        rows = [json.loads(line) for line in raw.splitlines()]
        created = next(i for i, row in enumerate(rows)
                       if row.get("stage") == "create_operation" and row.get("ok") is True)
        read = next(i for i, row in enumerate(rows)
                    if row.get("stage") == "read_runtime" and row.get("ok") is True and row.get("cpu") is True)
        if created >= read or rows[-1] != {
            "stage": "live_final", "ok": False, "cpu_attempted": True, "cpu_cleanup": "unconfirmed",
        }:
            raise ValueError
    except (OSError, ValueError, TypeError, StopIteration, IndexError, AttributeError):
        raise probe.ProbeError(stage, "ORIGINAL_OWNERSHIP_EVIDENCE_MISMATCH") from None
    probe.emit(stage, ok=True, create_operation_proven=True, same_cpu_read_proven=True)


def release_target(probe, colab, require_audit):
    stage = "recovery_target"
    target = colab.runtime(TARGET_NAME, stage, time.monotonic() + 12, missing_ok=True)
    if target is None:
        probe.emit(stage, ok=True, http_status=404, already_absent=True)
        return "already_absent"
    spec = target.get("runtimeSpec")
    if (target.get("name") != TARGET_NAME or not isinstance(spec, dict)
            or any(spec.get(key) != value for key, value in probe.CPU.items())):
        raise probe.ProbeError(stage, "TARGET_NAME_OR_CPU_SPEC_MISMATCH")
    probe.emit(stage, ok=True, http_status=200, owned_cpu_match=True)
    require_audit()
    if not probe.cleanup(colab, TARGET_NAME):
        raise probe.ProbeError("recovery_cleanup", "RELEASE_UNCONFIRMED")
    return "released"


def authorize_for_recovery(probe, http, client_id, secret, verify_refresh):
    if not verify_refresh:
        return probe.authorize(http, client_id, secret), None

    # Preserve the fresh access token for cleanup even if the optional offline grant is absent.
    original = probe.request
    captured = None

    def capture(session, stage, method, url, **kwargs):
        nonlocal captured
        response = original(session, stage, method, url, **kwargs)
        if stage == "oauth_exchange" and method == "POST" and url == probe.TOKEN:
            captured = check_expiry.token_field(probe, probe.json_object(response, stage),
                                               "access_token", stage)
        return response

    probe.request = capture
    try:
        access = check_expiry.authorize_offline(probe, http, client_id, secret)
        return access.token, access
    except probe.ProbeError as error:
        if captured is None or error.stage != "oauth_exchange":
            raise
        probe.emit("recovery_optional_refresh", ok=False, code=error.code)
        return captured, None
    finally:
        probe.request = original


def run(probe, args, evidence):
    console_emit = probe.emit
    audit_failed = False
    access = None
    cleanup_result = "unconfirmed"
    refresh_verified = False
    result = 1

    def record(stage, **fields):
        nonlocal audit_failed
        try:
            evidence.write(json.dumps({"stage": stage, **fields}) + "\n")
            evidence.flush()
        except OSError:
            audit_failed = True
        try:
            console_emit(stage, **fields)
        except OSError:
            audit_failed = True

    def require_audit():
        if audit_failed:
            raise probe.ProbeError("recovery_audit", "EVIDENCE_OR_CONSOLE_UNAVAILABLE")

    probe.emit = record
    try:
        verify_receipt(probe)
        require_audit()
        if not sys.stdin.isatty():
            raise probe.ProbeError("operator_input", "INTERACTIVE_CONSOLE_REQUIRED")
        client_id = input("Google Desktop OAuth client ID: ").strip()
        with warnings.catch_warnings():
            warnings.simplefilter("error", getpass.GetPassWarning)
            secret = getpass.getpass("Google Desktop OAuth client secret: ").strip()
        if not client_id or not secret:
            raise probe.ProbeError("operator_input", "DESKTOP_CLIENT_REQUIRED")
        probe.emit("recovery_start", ok=True, scope="one_preexisting_owned_cpu")
        require_audit()
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            try:
                token, access = authorize_for_recovery(probe, http, client_id, secret, args.refresh_after)
            finally:
                del secret
            colab = probe.Colab(http, token, args.quota_project)
            cleanup_result = release_target(probe, colab, require_audit)
            probe.emit("recovery_release", ok=True, cleanup=cleanup_result, http_status=404)
            if access is not None:
                try:
                    check_expiry.verify_access(probe, access, http, args.quota_project, False, 0)
                    refresh_verified = True
                except probe.ProbeError as error:
                    probe.report_error(error)
        result = 0
    except probe.ProbeError as error:
        probe.report_error(error)
    except (KeyboardInterrupt, EOFError):
        probe.emit("recovery_interrupted", ok=False, code="OPERATOR_INTERRUPTED")
        result = 130
    except Exception:
        probe.emit("recovery_error", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
    finally:
        if access is not None:
            access.clear()
        try:
            probe.emit("recovery_final", ok=result == 0 and not audit_failed,
                       provider_cleanup=cleanup_result, created_runtime=False,
                       refresh_requested=args.refresh_after, refresh_verified=refresh_verified)
        finally:
            probe.emit = console_emit
    return 1 if audit_failed and result == 0 else result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--quota-project", required=True)
    parser.add_argument("--run-id", required=True, type=uuid.UUID, help="Fresh UUID4 for this recovery receipt.")
    parser.add_argument("--refresh-after", action="store_true", help="Try an immediate read-only OAuth refresh after release.")
    args = parser.parse_args(argv)
    if args.run_id.version != 4 or args.run_id == TARGET_ID:
        parser.error("--run-id must be a fresh UUID4 distinct from the interrupted run")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project):
        parser.error("--quota-project must be a Google Cloud project ID")
    local_packages = run_live.QA_DIR / "site-packages"
    if local_packages.is_dir():
        sys.path.insert(0, str(local_packages))
    try:
        probe = run_live.load_probe(REVIEWED_PROBE, PROBE_SHA256)
    except Exception:
        print('{"stage":"recovery_setup","ok":false,"code":"PROBE_LOAD_OR_DIGEST_FAILED"}', file=sys.stderr)
        return 2
    try:
        with (run_live.QA_DIR / f"recovery-{args.run_id.hex}.ndjson").open("x", encoding="utf-8", newline="\n") as receipt:
            return run(probe, args, receipt)
    except OSError:
        probe.emit("recovery_setup", ok=False, code="EVIDENCE_FILE_UNAVAILABLE")
        return 2


if __name__ == "__main__":
    sys.exit(main())
