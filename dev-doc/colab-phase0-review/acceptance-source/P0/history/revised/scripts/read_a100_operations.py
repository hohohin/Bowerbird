"""Read attributable failed Colab operations using the reviewed Desktop OAuth probe."""

import argparse
from collections import Counter
import importlib.util
import json
from math import log2
from pathlib import Path
import re
import sys
from uuid import UUID


OPERATION = re.compile(r"operations/[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*")
REASON = re.compile(r"[A-Z][A-Z0-9_]{1,61}[A-Z0-9]")
ERROR_INFO = "type.googleapis.com/google.rpc.ErrorInfo"


def load_stable(directory, approved_hash):
    spec = importlib.util.spec_from_file_location("colab_phase0_stable_run_live", directory / "run_live.py")
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    return runner, runner.load_probe(directory / "probe.py", approved_hash)


def error_info(error):
    details = error.get("details") if isinstance(error, dict) else None
    return [detail for detail in details if isinstance(detail, dict) and detail.get("@type") == ERROR_INFO] if isinstance(details, list) else []


def safe_reason(value):
    if not isinstance(value, str) or not REASON.fullmatch(value):
        return False
    for segment in value.split("_"):
        if re.fullmatch(r"[A-F0-9]{16,}", segment):
            return False
        if len(segment) >= 20:
            shares = [count / len(segment) for count in Counter(segment).values()]
            if -sum(share * log2(share) for share in shares) >= 4:
                return False
    return True


def failure_summary(error):
    details = error_info(error)
    reasons = {detail["reason"] for detail in details if safe_reason(detail.get("reason"))}
    code = error.get("code") if isinstance(error, dict) else None
    return {"error_info_present": bool(details), "reasons": sorted(reasons),
            "grpc_code": code if type(code) is int and 0 <= code <= 16 else None}


def belongs_to(operation, run_id):
    runtime = f"bb-colab-phase0-{run_id.hex}"
    identifiers = {
        "requestId": {str(run_id), run_id.hex}, "request_id": {str(run_id), run_id.hex},
        "runtimeId": {runtime, f"runtimes/{runtime}"}, "runtime_id": {runtime, f"runtimes/{runtime}"},
        "target": {f"runtimes/{runtime}"},
    }
    blocks = [operation.get("metadata")]
    blocks.extend(detail.get("metadata") for detail in error_info(operation.get("error")))
    matched = False
    for block in blocks:
        if not isinstance(block, dict):
            continue
        for field, allowed in identifiers.items():
            value = block.get(field)
            if not isinstance(value, str):
                continue
            if value in allowed:
                matched = True
            elif field != "target" or value.startswith("runtimes/bb-colab-phase0-"):
                return False
    return matched


def operation_evidence(operation):
    error = operation.get("error")
    if operation.get("done") is not True or not isinstance(error, dict) or "response" in operation:
        return {"failed_operation": False}
    if type(error.get("code")) is not int or error["code"] != 9:
        return {"failed_operation": True, "matches_prior_grpc9": False}
    return {"failed_operation": True, "matches_prior_grpc9": True, **failure_summary(error)}


def get_known(probe, colab, names, emit):
    found = False
    for target, name in enumerate(names, 1):
        try:
            response = colab.call("operation_get", "GET", f"/v1/{name}")
            operation = probe.json_object(response, "operation_get")
            matched = operation.get("name") == name
            result = operation_evidence(operation) if matched else {}
            emit("operation_target", target=target, http_status=response.status_code, matched=matched,
                 attribution="verified_operation_name" if matched else None, **result)
            found |= bool(result.get("reasons"))
        except probe.ProbeError as error:
            emit("operation_target", target=target, http_status=error.http_status, matched=False, code=error.code)
    return found


def list_matching(probe, colab, run_ids, emit):
    candidates = {run_id: {} for run_id in run_ids}
    page_token = None
    seen_tokens = set()
    scan_complete = False
    for page in range(1, 6):
        parameters = {"pageSize": 20}
        if page_token is not None:
            parameters["pageToken"] = page_token
        try:
            response = colab.call("operation_list", "GET", "/v1/operations", params=parameters)
            payload = probe.json_object(response, "operation_list")
            operations = payload.get("operations", [])
            if not isinstance(operations, list):
                raise probe.ProbeError("operation_list", "INVALID_OPERATION_LIST", response.status_code)
            emit("operation_list", page=page, http_status=response.status_code)
        except probe.ProbeError as error:
            code = "UNIMPLEMENTED" if error.code == "GRPC_12" or error.http_status == 501 else error.code
            emit("operation_list", page=page, http_status=error.http_status, code=code)
            break
        for operation in operations:
            if not isinstance(operation, dict):
                continue
            name = operation.get("name")
            if not isinstance(name, str) or not OPERATION.fullmatch(name):
                continue
            for run_id in run_ids:
                if belongs_to(operation, run_id):
                    candidates[run_id][name] = operation_evidence(operation)
        page_token = payload.get("nextPageToken")
        if page_token in (None, ""):
            scan_complete = True
            break
        if not isinstance(page_token, str) or page_token in seen_tokens:
            emit("operation_list", page=page, code="INVALID_OR_REPEATED_PAGE_TOKEN")
            break
        seen_tokens.add(page_token)

    found = False
    for target, matches in enumerate(candidates.values(), 1):
        if len(matches) != 1:
            emit("operation_target", target=target, matched=False, ambiguous=len(matches) > 1,
                 scan_complete=scan_complete)
            continue
        result = next(iter(matches.values()))
        emit("operation_target", target=target, matched=True, attribution="exact_structured_request_or_runtime",
             scan_complete=scan_complete, **result)
        found |= bool(result.get("reasons"))
    return found


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stable-dir", type=Path, required=True)
    parser.add_argument("--probe-sha256", required=True)
    parser.add_argument("--quota-project", required=True)
    parser.add_argument("--oauth-desktop-json", type=Path, required=True)
    parser.add_argument("--omit-quota-project", action="store_true")
    targets = parser.add_mutually_exclusive_group(required=True)
    targets.add_argument("--run-id", action="append", type=UUID, help="Original failed runtime's request UUID4")
    targets.add_argument("--operation-name", action="append", help="Original operation name from an independent receipt")
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[0-9a-fA-F]{64}", args.probe_sha256):
        parser.error("invalid reviewed probe digest")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project):
        parser.error("invalid quota project format")
    values = args.run_id or args.operation_name
    if len(values) > 2 or len(set(values)) != len(values):
        parser.error("supply one or two unique verified targets")
    if args.run_id and any(value.version != 4 for value in args.run_id):
        parser.error("request identifier must use UUID4")
    if args.operation_name and any(not OPERATION.fullmatch(value) for value in args.operation_name):
        parser.error("invalid operation resource name")

    def emit(stage, **fields):
        print(json.dumps({"stage": stage, **fields}), flush=True)

    if not sys.stdin.isatty():
        emit("local_setup", code="INTERACTIVE_CONSOLE_REQUIRED")
        return 2
    try:
        runner, probe = load_stable(args.stable_dir, args.probe_sha256.lower())
    except Exception:
        emit("local_setup", code="STABLE_PROBE_LOAD_OR_DIGEST_FAILED")
        return 2
    probe.emit = emit
    try:
        client_id, secret = runner.desktop_credentials(probe, args)
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            print("Choose the original A100 QA account in Google's account chooser.", file=sys.stderr)
            try:
                token = probe.authorize(http, client_id, secret)
            finally:
                del secret
            colab = probe.Colab(http, token, None if args.omit_quota_project else args.quota_project)
            found = (get_known(probe, colab, args.operation_name, emit) if args.operation_name
                     else list_matching(probe, colab, args.run_id, emit))
        return 0 if found else 1
    except probe.ProbeError as error:
        probe.report_error(error)
    except (EOFError, KeyboardInterrupt):
        emit("operator", code="OPERATOR_INTERRUPTED")
    except Exception:
        emit("local", code="OPERATION_DIAGNOSIS_FAILURE")
    return 1


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main())
