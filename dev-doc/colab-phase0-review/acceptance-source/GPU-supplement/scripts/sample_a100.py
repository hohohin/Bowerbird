"""Optional single Standard A100 diagnostic, after the previous QA runtimes are released."""

import argparse
from datetime import datetime, timezone
import importlib
from pathlib import Path
import re
import sys
import time
from urllib.parse import parse_qs, urlsplit
from uuid import UUID

from local_browser import authorize_at_local_start
from read_a100_operations import OPERATION, failure_summary, load_stable


class A100ResponseAudit:
    def __init__(self, run_id, authorization, emit):
        self.run_id = run_id
        self.runtime_id = f"bb-colab-phase0-{run_id.hex}"
        self.authorization = authorization
        self.emit = emit
        self.operation_name = None
        self.failed_lro = False
        self.recorded = set()

    def capture(self, response, **_kwargs):
        request = response.request
        url = urlsplit(request.url)
        if url.scheme != "https" or url.netloc != "colaboratory.googleapis.com" or (
                request.headers.get("Authorization") != self.authorization):
            return
        is_create = (request.method, url.path) == ("POST", "/v1beta/runtimes") and parse_qs(url.query) == {
            "runtimeId": [self.runtime_id], "requestId": [str(self.run_id)],
        }
        is_poll = (self.operation_name is not None and request.method == "GET" and not url.query
                   and url.path == f"/v1/{self.operation_name}")
        if not (is_create or is_poll):
            return
        try:
            packet = response.json()
        except ValueError:
            return
        if not isinstance(packet, dict):
            return
        name = packet.get("name")
        if is_create and response.status_code == 200 and isinstance(name, str) and OPERATION.fullmatch(name):
            self.operation_name = name
        error = packet.get("error")
        if not isinstance(error, dict) or "response" in packet:
            return
        if response.status_code == 200:
            if packet.get("done") is not True or (is_poll and name != self.operation_name):
                return
            stage = "operation"
            self.failed_lro = type(error.get("code")) is int and error["code"] == 9
        elif is_create and 400 <= response.status_code < 500:
            stage = "create_http"
        else:
            return
        details = failure_summary(error)
        marker = stage, response.status_code, details["grpc_code"], tuple(details["reasons"])
        if marker not in self.recorded:
            self.recorded.add(marker)
            self.emit("a100_error_info", source=stage, http_status=response.status_code, **details)


def confirm_failed_lro_absent(probe, meter, colab, name, path, before, limit):
    def assert_absent(stage):
        if colab.runtime(name, stage, time.monotonic() + probe.DELETE_SECONDS,
                         missing_ok=True, retry_transport=True) is not None:
            raise probe.ProbeError(stage, "REJECTED_RUNTIME_STILL_PRESENT", 200)
        probe.emit(stage, ok=True, http_status=404)

    assert_absent("a100_lro_absence_first")
    after = meter.meter_checkpoint(probe, path, "after", 0, time.monotonic() + meter.METER_TIMEOUT,
                                  newer_than=max(before.captured_at, datetime.now(timezone.utc)))
    assert_absent("a100_lro_absence_final")
    if after.rate != 0 or not 0 <= before.balance - after.balance <= limit:
        raise probe.ProbeError("a100_lro_absence_final", "OFFICIAL_USAGE_OUTSIDE_LIMIT")
    probe.emit("a100_lro_absence_confirmed", allocation_absent=True, idle_panel=True,
               observed_cu=float(before.balance - after.balance))


def run_sample(probe, runner, gpu, args, require_audit):
    try:
        gpu.require_inputs(probe, args)
        require_audit()
        client_id, secret = runner.desktop_credentials(probe, args)
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            try:
                token = authorize_at_local_start(probe, http, client_id, secret, args.browser_start_port)
            finally:
                del secret
            colab = probe.Colab(http, token, args.quota_project)
            capture = A100ResponseAudit(args.run_id, colab.headers["Authorization"], probe.emit)
            http.hooks["response"].append(capture.capture)
            subscription = colab.call("a100_paid_tier", "GET", "/v1beta/subscription")
            if probe.json_object(subscription, "a100_paid_tier").get("tier") not in (
                    "SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
                raise probe.ProbeError("a100_paid_tier", "PAID_TIER_NOT_CONFIRMED", subscription.status_code)
            probe.emit("a100_paid_tier", ok=True, http_status=subscription.status_code)
            meter = gpu.metering
            path = args.usage_dir / f"usage-{args.run_id.hex}.json"
            probe.emit("a100_sample_wait", work_window_seconds=gpu.GPU_WINDOW_SECONDS,
                       first_reading_seconds=gpu.ACTIVE_READING_SECONDS, release_readback_seconds=probe.DELETE_SECONDS)
            before = gpu.idle_sample(probe, path, "before", time.monotonic() + meter.METER_TIMEOUT)
            if before.balance <= 0:
                raise probe.ProbeError("usage_budget", "NO_OFFICIAL_AVAILABLE_CU")
            spec = gpu.check_available(probe, colab, "A100", "standard")
            try:
                _after, allocated = gpu.run_one(probe, colab, args.run_id, spec, path, before, before,
                                               args.remaining_approved_cu, require_audit)
                return 0 if allocated else 1
            except probe.ProbeError as error:
                if error.stage == "create_operation" and capture.failed_lro:
                    require_audit()
                    confirm_failed_lro_absent(probe, meter, colab, f"runtimes/{capture.runtime_id}", path, before,
                                              args.remaining_approved_cu)
                raise
    except probe.ProbeError as error:
        probe.report_error(error)
        return 1
    except (EOFError, KeyboardInterrupt):
        probe.emit("operator", ok=False, code="OPERATOR_INTERRUPTED")
        return 130


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stable-dir", type=Path, required=True)
    parser.add_argument("--probe-sha256", required=True)
    parser.add_argument("--quota-project", required=True)
    parser.add_argument("--oauth-desktop-json", type=Path, required=True)
    parser.add_argument("--run-id", type=UUID, required=True, help="New UUID4 for this single A100")
    parser.add_argument("--usage-dir", type=Path, required=True)
    parser.add_argument("--remaining-approved-cu", required=True)
    parser.add_argument("--browser-start-port", type=int, default=18768, help="Local browser entry port (default 18768)")
    parser.add_argument("--approve-one-a100", required=True, action="store_true",
                        help="Confirm this new A100 after reviewing the read-only result and previous releases")
    args = parser.parse_args(argv)
    if args.run_id.version != 4 or not re.fullmatch(r"[0-9a-fA-F]{64}", args.probe_sha256):
        parser.error("invalid new UUID4 or reviewed probe digest")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project):
        parser.error("invalid quota project format")
    if not 1024 <= args.browser_start_port <= 65535:
        parser.error("browser entry port must be between 1024 and 65535")
    if not sys.stdin.isatty():
        print('{"stage":"local_setup","code":"INTERACTIVE_CONSOLE_REQUIRED"}', file=sys.stderr)
        return 2
    try:
        runner, probe = load_stable(args.stable_dir, args.probe_sha256.lower())
        sys.path.insert(0, str(args.stable_dir.resolve()))
        gpu = importlib.import_module("gpu_inventory")
        import websocket
        if probe.requests.__version__ != "2.32.5" or websocket.__version__ != "1.9.2":
            raise ValueError
        websocket.enableTrace(False)
        args.remaining_approved_cu = gpu.positive_cu(args.remaining_approved_cu)
    except Exception:
        print('{"stage":"local_setup","code":"REVIEWED_PROBE_OR_DEPENDENCY_UNAVAILABLE"}', file=sys.stderr)
        return 2
    args.gpu, args.second_run_id = "A100", None
    return gpu.with_audit(probe, args, lambda require: run_sample(probe, runner, gpu, args, require))


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main())
