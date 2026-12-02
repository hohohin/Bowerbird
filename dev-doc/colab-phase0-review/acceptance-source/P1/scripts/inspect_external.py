"""Compare Colab read-only requests made by one external test account."""

import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import sys
import tempfile


def load_stable(directory, approved_hash):
    spec = importlib.util.spec_from_file_location("colab_phase0_stable_run_live", directory / "run_live.py")
    runner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(runner)
    return runner, runner.load_probe(directory / "probe.py", approved_hash)


def inspect_profile(probe, runner, http, token, project, observations):
    emit = probe.emit

    def collect(stage, **fields):
        if stage not in runner.RESOURCES:
            return
        row = {"quota_header": project is not None, "http_status": fields["http_status"], "ok": fields["ok"]}
        if not row["ok"]:
            row["code"] = fields["code"]
        if stage == "subscription":
            if fields.get("tier_free") is True:
                row["tier_free"] = True
            elif fields.get("tier_pro") is True or fields.get("tier_pro_plus") is True:
                row["tier_free"] = False
            else:
                row["tier_free"] = None
                if row["ok"]:
                    row.update(ok=False, code="SUBSCRIPTION_TIER_UNAVAILABLE")
        observations.append(row)
        emit(stage, **row)

    probe.emit = collect
    try:
        runner.inspect_profile(probe, probe.Colab(http, token, project), project is not None)
    finally:
        probe.emit = emit


def run(probe, runner, args, emit):
    previous_emit = probe.emit
    probe.emit = emit
    observations = []
    oauth_ok = False
    try:
        client_id, client_secret = runner.desktop_credentials(probe, args)
        with probe.requests.Session() as http:
            http.auth = lambda prepared: prepared  # Retain the system proxy and disable implicit netrc credentials.
            try:
                token = probe.authorize(http, client_id, client_secret)
            finally:
                del client_secret
            oauth_ok = True
            for project in (args.quota_project, None):
                inspect_profile(probe, runner, http, token, project, observations)
    except probe.ProbeError as error:
        probe.report_error(error)
    except (EOFError, KeyboardInterrupt):
        emit("operator", ok=False, code="OPERATOR_INTERRUPTED")
    except Exception:
        emit("local", ok=False, code="INSPECT_LOCAL_FAILURE")
    finally:
        probe.emit = previous_emit

    known_tiers = {row["tier_free"] for row in observations if row.get("tier_free") is not None}
    tier_free = next(iter(known_tiers)) if len(known_tiers) == 1 else None
    attempts = len(observations)
    http_complete = attempts == 2 * len(runner.RESOURCES) and all(row["http_status"] is not None for row in observations)
    ok = oauth_ok and http_complete and tier_free is True
    emit("external_inspect_final", ok=ok, oauth_ok=oauth_ok, requests_recorded=attempts,
         http_complete=http_complete, tier_free=tier_free, tier_conflict=len(known_tiers) > 1)
    return 0 if ok else 1


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--stable-dir", type=Path, required=True, help="Reviewed spikes/colab-phase0 directory")
    parser.add_argument("--probe-sha256", required=True, help="Approved SHA-256 of the stable probe.py")
    parser.add_argument("--quota-project", required=True, help="QA Google Cloud project ID")
    parser.add_argument("--oauth-desktop-json", type=Path, required=True, help="Existing Google Desktop client JSON")
    parser.add_argument("--receipt", type=Path, required=True, help="New NDJSON file in an existing local directory")
    args = parser.parse_args(argv)
    if not re.fullmatch(r"[0-9a-fA-F]{64}", args.probe_sha256):
        parser.error("--probe-sha256 must be a SHA-256 digest")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.quota_project):
        parser.error("--quota-project must be a Google Cloud project ID")
    if args.receipt.suffix.lower() != ".ndjson":
        parser.error("--receipt must end in .ndjson")

    def setup_failure(code):
        print(json.dumps({"stage": "local_setup", "ok": False, "code": code}), file=sys.stderr)
        return 2

    if not sys.stdin.isatty():
        return setup_failure("INTERACTIVE_CONSOLE_REQUIRED")
    try:
        runner, probe = load_stable(args.stable_dir, args.probe_sha256.lower())
    except Exception:
        return setup_failure("STABLE_PROBE_LOAD_OR_DIGEST_FAILED")
    if probe.requests.__version__ != "2.32.5":
        return setup_failure("QA_DEPENDENCY_VERSION_MISMATCH")
    if os.path.lexists(args.receipt):
        return setup_failure("RECEIPT_EXISTS")

    temporary = None
    try:
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", newline="\n", prefix=".inspect-",
                                         dir=args.receipt.parent, delete=False) as evidence:
            temporary = Path(evidence.name)

            def emit(stage, **fields):
                line = json.dumps({"stage": stage, **fields}, ensure_ascii=True)
                evidence.write(line + "\n")
                print(line, flush=True)

            print("Choose the designated free external test account in Google's account chooser.", file=sys.stderr)
            status = run(probe, runner, args, emit)
        # Publish the complete receipt without replacing an earlier run.
        if os.name == "nt":
            temporary.rename(args.receipt)
        else:
            os.link(temporary, args.receipt)
        return status
    except OSError:
        return setup_failure("EVIDENCE_FILE_UNAVAILABLE")
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.dont_write_bytecode = True
    sys.exit(main())
