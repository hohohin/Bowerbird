"""Inventory A100 then L4 with one confirmed Colab account and one CU budget."""

import argparse
from datetime import datetime, timezone
from decimal import Decimal
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
from types import SimpleNamespace
from uuid import UUID


CANDIDATE = Path(__file__).resolve().parent.parent / "colab-phase0-reuse-authoring"
REVIEWED = {
    "probe.py": "d3639b4e25a9f00791aa8ca9682035a288bbfe9664dd07e69288d59e423805b1",
    "run_live.py": "63819b75953a8b84de5a97da7dc0f3cf96daedacc76cc50973b50df18945bb35",
    "check_expiry.py": "44ee209eb142933ae46983a94ef00c6cc514d2afd937e2604228af921d58e177",
    "check_proxy_expiry.py": "1d5dde822f1307e4237f9faf91060ad07bfc26cd3ca3df48215070bb768a91f2",
    "check_b_forward.py": "e92ff19c2a3e893aa78131e0597b4360f4769be4a3810503d29e4ffb2b19ea60",
    "check_bridge.py": "a0c37b3135a7a79e677098ba2e13b686a571808c0723f08311a290292507bbab",
    "check_inflight.py": "34f71bb22d9b50c6124d1664d684c53543be88ce435c7a16f00952b8098781e9",
    "gpu_inventory.py": "b7e418a3da184ad7ab35035b0cbd8bb6fbfcb7a24cc15acc9137b5b460f46d2f",
}
INTERACTION_REQUIRED = {"account_selection_required", "consent_required", "interaction_required", "login_required"}
STAGE = "p0_gpu_handoff"


def reviewed_modules():
    for name, digest in REVIEWED.items():
        if hashlib.sha256((CANDIDATE / name).read_bytes()).hexdigest() != digest:
            raise ValueError
    sys.path.insert(0, str(CANDIDATE))
    import check_expiry
    import check_proxy_expiry
    import gpu_inventory
    import run_live
    probe = run_live.load_probe(CANDIDATE / "probe.py", REVIEWED["probe.py"])
    return probe, run_live, check_expiry, check_proxy_expiry, gpu_inventory


def desktop_client(probe, read, path, project, valid_id, valid_secret):
    try:
        document = json.loads(read(path))
        if not isinstance(document, dict) or "web" in document or not isinstance(document.get("installed"), dict):
            raise ValueError
        installed = document["installed"]
        if installed.get("project_id") != project:
            raise probe.ProbeError("operator_input", "DESKTOP_OAUTH_PROJECT_MISMATCH")
        client_id, secret = installed.get("client_id"), installed.get("client_secret")
        if not (isinstance(client_id, str) and valid_id.fullmatch(client_id)
                and isinstance(secret, str) and valid_secret.fullmatch(secret)):
            raise ValueError
        return client_id, secret
    except (OSError, ValueError):
        raise probe.ProbeError("operator_input", "DESKTOP_CREDENTIALS_FILE_INVALID") from None


def authorize(probe, oauth, http, client_id, secret, args, hint):
    if not args.interactive_offline:
        if not re.fullmatch(r"[A-Za-z0-9@._+\-]{1,254}", hint):
            raise probe.ProbeError("operator_input", "CONFIRMED_GOOGLE_LOGIN_HINT_REQUIRED")
        try:
            return oauth.authorize_offline(probe, http, client_id, secret, reuse_google_consent=True,
                                          deadline=time.monotonic() + 30, login_hint=hint)
        except probe.ProbeError as error:
            if (not args.allow_interactive_fallback or error.stage != "oauth_callback"
                    or error.code not in INTERACTION_REQUIRED):
                raise
            probe.report_error(error)
    probe.emit("p0_offline_consent", ok=True, operator_acts_in_browser=True)
    return oauth.authorize_offline(probe, http, client_id, secret)


def receipt_path(directory, run_id):
    return directory / f"live-{run_id.hex}.ndjson"


def one(rows, stage, **fields):
    matches = [row for row in rows if row.get("stage") == stage and all(row.get(k) == v for k, v in fields.items())]
    if len(matches) != 1:
        raise ValueError
    return matches[0]


def receipt_usage(meter, rows, checkpoint):
    row = one(rows, "usage_checkpoint", checkpoint=checkpoint)
    report = meter.parse_usage({checkpoint: {**row, "source": row.get("measurement_source")}}, checkpoint)
    if report.sessions != 0 or report.rate != 0:
        raise ValueError
    return row, report


def verify_terminal(probe, meter, path, card, run_id, previous):
    """Require separate evidence for never allocated, safely released, or uncertain."""
    try:
        with path.open("rb") as handle:
            data = handle.read(65537)
        if not 0 < len(data) <= 65536 or not data.endswith(b"\n"):
            raise ValueError
        rows = [json.loads(line, parse_float=Decimal) for line in data.splitlines()]
        if rows[-1].get("stage") != "gpu_live_final" or rows[-1].get("evidence_writable") is not True:
            raise ValueError
        one(rows, "gpu_inventory_start", gpu=card, run_id=str(run_id))
        before_row, before = receipt_usage(meter, rows, "before")
        if previous and (before.captured_at <= previous.captured_at or before.balance > previous.balance):
            raise ValueError
        if any(row.get("stage") == "gpu_inventory_unavailable" for row in rows):
            one(rows, "gpu_inventory_unavailable", gpu=card, allocation_attempted=False, code="GPU_SPEC_NOT_ELIGIBLE")
            if any(row.get("stage") in ("create_operation", "delete_readback", "gpu_inventory_final") for row in rows):
                raise ValueError
            return before, before, "ineligible"

        after_row, after = receipt_usage(meter, rows, "after")
        age = (datetime.now(timezone.utc) - after.captured_at).total_seconds()
        if not after.captured_at > before.captured_at or not -5 <= age <= meter.METER_TIMEOUT or after.balance > before.balance:
            raise ValueError
        final = one(rows, "gpu_inventory_final", gpu=card)
        one(rows, "gpu_usage_delta", gpu=card, ok=True)
        if final.get("allocation_absent") is True:
            first = one(rows, "gpu_create_rejected_readback", gpu=card, ok=True, http_status=404)
            last = one(rows, "gpu_create_final_readback", gpu=card, ok=True, http_status=404)
            if not rows.index(before_row) < rows.index(first) < rows.index(after_row) < rows.index(last) < rows.index(final):
                raise ValueError
            return before, after, "no_allocation"

        release = one(rows, "delete_readback", ok=True, http_status=404)
        if not final.get("released") or not rows.index(before_row) < rows.index(release) < rows.index(after_row) < rows.index(final):
            raise ValueError
        if any(row.get("stage") == "usage_budget" and row.get("ok") is False for row in rows):
            raise ValueError
        if final.get("ok") is not True and final.get("code") != "UNEXPECTED_RUNTIME_SPEC":
            one(rows, "usage_budget", ok=True)
        return before, after, "released"
    except (OSError, ValueError, TypeError, AttributeError, KeyError):
        raise probe.ProbeError(STAGE, "GPU_TERMINAL_OR_METERING_UNCONFIRMED") from None


def run_cards(probe, meter, inventory, http, access, args):
    colab = probe.Colab(http, access.token, args.quota_project)
    response = colab.call("p0_paid_account", "GET", "/v1beta/subscription", retry_transport=True)
    if probe.json_object(response, "p0_paid_account").get("tier") not in (
            "SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"):
        raise probe.ProbeError("p0_paid_account", "PAID_TIER_NOT_CONFIRMED")
    probe.emit("p0_paid_account", ok=True, http_status=response.status_code)
    card_window = 2 * meter.METER_TIMEOUT + inventory.GPU_WINDOW_SECONDS + probe.DELETE_SECONDS + meter.CLEANUP_RESERVE
    initial = previous = None
    results = []
    for card, run_id in (("A100", args.a100_run_id), ("L4", args.l4_run_id)):
        if previous is not None and (previous.balance <= 0 or initial.balance - previous.balance >= args.remaining_approved_cu):
            raise probe.ProbeError(STAGE, "NO_APPROVED_CU_REMAINING")
        if access.deadline - time.monotonic() <= card_window:
            raise probe.ProbeError(STAGE, "OAUTH_CLEANUP_WINDOW_TOO_SHORT")
        listing = colab.call("p0_empty_account", "GET", "/v1beta/runtimes", retry_transport=True)
        payload = probe.json_object(listing, "p0_empty_account")
        if payload.get("runtimes", []) != [] or payload.get("nextPageToken"):
            raise probe.ProbeError("p0_empty_account", "ACCOUNT_RUNTIME_STATE_NOT_EMPTY")
        settings = SimpleNamespace(gpu=card, run_id=run_id, second_run_id=None, shape=None,
                                   usage_dir=args.evidence_dir, remaining_approved_cu=args.remaining_approved_cu)

        def action(require_audit):
            try:
                inventory.require_inputs(probe, settings)
                passed = inventory.run_inventory(probe, colab, settings, require_audit, initial=initial, previous=previous)
                return 0 if passed else 1
            except probe.ProbeError as error:
                probe.report_error(error)
                return 1
            except (KeyboardInterrupt, EOFError):
                return 130

        code = inventory.with_audit(probe, settings, action)
        if code not in (0, 1):
            return code
        before, previous, terminal = verify_terminal(probe, meter, receipt_path(args.evidence_dir, run_id),
                                                     card, run_id, previous)
        if initial is None:
            initial = before
        if not 0 <= initial.balance - previous.balance <= args.remaining_approved_cu:
            raise probe.ProbeError(STAGE, "OFFICIAL_USAGE_OUTSIDE_LIMIT")
        results.append({"gpu": card, "run_id": str(run_id), "inventory_verified": code == 0, "terminal": terminal})
        probe.emit("p0_gpu_terminal", ok=code == 0, **results[-1])
    passed = all(result["inventory_verified"] for result in results)
    probe.emit("p0_final", ok=passed, results=results, observed_cu=float(initial.balance - previous.balance))
    return 0 if passed else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--oauth-desktop-json", type=Path, required=True)
    parser.add_argument("--quota-project", required=True)
    parser.add_argument("--evidence-dir", type=Path, required=True)
    parser.add_argument("--a100-run-id", type=UUID, required=True)
    parser.add_argument("--l4-run-id", type=UUID, required=True)
    parser.add_argument("--remaining-approved-cu", required=True)
    auth = parser.add_mutually_exclusive_group()
    auth.add_argument("--interactive-offline", action="store_true", help="Open one direct offline consent attempt in Google.")
    auth.add_argument("--allow-interactive-fallback", action="store_true",
                      help="Permit one Google consent screen only if Google explicitly requires interaction.")
    args = parser.parse_args(argv)
    if (args.a100_run_id == args.l4_run_id or args.a100_run_id.version != 4 or args.l4_run_id.version != 4
            or not args.evidence_dir.is_dir() or not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project)):
        parser.error("set a test project, an existing evidence directory and two distinct UUID4s")
    try:
        probe, live, oauth, meter, inventory = reviewed_modules()
        import websocket
        if websocket.__version__ != "1.9.2" or probe.requests.__version__ != "2.32.5":
            raise ValueError
        args.remaining_approved_cu = inventory.positive_cu(args.remaining_approved_cu)
        if args.remaining_approved_cu > 100:
            raise ValueError
    except (ImportError, OSError, ValueError, argparse.ArgumentTypeError):
        print('{"stage":"p0_setup","ok":false,"code":"REVIEWED_DEPENDENCIES_OR_BUDGET_INVALID"}')
        return 2

    access = None
    try:
        if any(receipt_path(args.evidence_dir, run_id).exists() for run_id in (args.a100_run_id, args.l4_run_id)):
            raise probe.ProbeError("p0_setup", "RECEIPT_ALREADY_EXISTS")
        websocket.enableTrace(False)
        client_id, secret = desktop_client(probe, live.credential_text, args.oauth_desktop_json, args.quota_project,
                                           live.CLIENT_ID, live.CLIENT_SECRET)
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared
            try:
                access = authorize(probe, oauth, http, client_id, secret, args, os.environ.get("COLAB_DESKTOP_LOGIN_HINT", ""))
            finally:
                del secret
            return run_cards(probe, meter, inventory, http, access, args)
    except probe.ProbeError as error:
        probe.report_error(error)
        return 1
    except (KeyboardInterrupt, EOFError):
        probe.emit("p0_interrupted", ok=False, code="OPERATOR_INTERRUPTED")
        return 130
    except Exception:
        probe.emit("p0_error", ok=False, code="LOCAL_OR_PROTOCOL_ERROR")
        return 1
    finally:
        if access is not None:
            access.clear()


if __name__ == "__main__":
    sys.exit(main())
