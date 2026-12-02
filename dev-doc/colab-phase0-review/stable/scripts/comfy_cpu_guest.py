"""Bounded guest bootstrap for the unmodified ComfyUI v0.45.0 CPU server."""

from hashlib import sha256
from importlib import metadata
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import signal
import socket
import subprocess
import sys
import tarfile
import time
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, build_opener

try:
    from packaging.requirements import Requirement
    from packaging.tags import sys_tags
    from packaging.utils import canonicalize_name, parse_wheel_filename
except ImportError:
    Requirement = None


VERSION = "0.45.0"
COMMIT = "989d93d0d968e704c589ce0146bb18c77f6b50cc"
SOURCE_URL = f"https://codeload.github.com/Comfy-Org/ComfyUI/tar.gz/{COMMIT}"
ARTIFACT_LIMIT = 160 * 1024 * 1024
SOURCE_LIMIT = 40 * 1024 * 1024
METADATA_LIMIT = 512 * 1024
EXPANDED_LIMIT = 200 * 1024 * 1024
GUEST_PORT = 8188
# Exact public wheels only. The VM's Torch/TorchVision pair is reused unchanged.
PACKAGES = {
    "comfyui-frontend-package": "1.58.5", "comfy-aimdo": "0.6.0", "comfy-kitchen": "0.2.41",
    "torchsde": "0.2.6", "trampoline": "0.1.2", "av": "17.0.0",
    "simpleeval": "1.0.3", "blake3": "1.0.8",
}
SMALL_FALLBACKS = {"einops": "0.8.2", "sentencepiece": "0.2.3", "safetensors": "0.8.0"}
REUSE = (
    "torch>=2.8", "torchvision", "numpy>=1.25", "einops", "transformers>=4.50.3", "tokenizers>=0.13.3",
    "sentencepiece", "safetensors>=0.4.2", "aiohttp>=3.11.8", "yarl>=1.18", "PyYAML", "Pillow>=10.1",
    "scipy", "tqdm", "psutil", "filelock", "requests",
)
REUSE_NAMES = frozenset({"packaging", *(item.split(">=", 1)[0].lower() for item in REUSE)})
FAILURE_CODES = frozenset({
    "GUEST_PLATFORM_UNSUPPORTED", "GUEST_WALL_LIMIT", "GUEST_PORT_IN_USE", "PREINSTALLED_REQUIREMENT_MISSING",
    "PREINSTALLED_TORCH_PAIR_FAILED", "OFFICIAL_DOWNLOAD_DENIED", "GUEST_DOWNLOAD_LIMIT", "SOURCE_ARCHIVE_REJECTED",
    "OFFICIAL_WHEEL_UNAVAILABLE", "OFFICIAL_WHEEL_INTEGRITY", "LOCAL_WHEEL_INSTALL_FAILED", "COMFY_START_FAILED",
    "GUEST_LOCAL_OR_NETWORK_ERROR",
})


class GuestFailure(Exception):
    pass


class RefuseRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise GuestFailure("OFFICIAL_DOWNLOAD_DENIED")


class BudgetedDownload:
    def __init__(self, deadline):
        self.deadline = deadline
        self.used = 0
        self.open = build_opener(ProxyHandler({}), RefuseRedirect()).open

    def copy(self, url, host, output, limit):
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.netloc != host or parsed.query or parsed.fragment:
            raise GuestFailure("OFFICIAL_DOWNLOAD_DENIED")
        digest, size = sha256(), 0
        with self.open(url, timeout=time_left(self.deadline, 8)) as reply:
            declared = reply.headers.get("Content-Length")
            if declared is not None and (not declared.isdecimal() or int(declared) > min(limit, ARTIFACT_LIMIT - self.used)):
                raise GuestFailure("GUEST_DOWNLOAD_LIMIT")
            while True:
                time_left(self.deadline, 8)
                remaining = min(limit - size, ARTIFACT_LIMIT - self.used)
                if remaining <= 0:
                    if declared is not None and int(declared) == size:
                        break
                    raise GuestFailure("GUEST_DOWNLOAD_LIMIT")
                block = reply.read(min(65536, remaining))
                if not block:
                    break
                self.used += len(block)
                size += len(block)
                output.write(block)
                digest.update(block)
        return size, digest.hexdigest()


def time_left(deadline, cap):
    remaining = min(cap, deadline - time.monotonic())
    if remaining <= 0:
        raise GuestFailure("GUEST_WALL_LIMIT")
    return remaining


def require_preinstalled():
    if Requirement is None:
        raise GuestFailure("PREINSTALLED_REQUIREMENT_MISSING", "packaging")
    missing = {}
    for text in REUSE:
        requirement = Requirement(text)
        name = requirement.name.lower()
        try:
            present = metadata.version(requirement.name)
        except metadata.PackageNotFoundError:
            present = None
        if present is not None and requirement.specifier.contains(present, prereleases=True):
            continue
        if name not in SMALL_FALLBACKS:
            raise GuestFailure("PREINSTALLED_REQUIREMENT_MISSING", name)
        missing[name] = SMALL_FALLBACKS[name]
    return missing


def wheel_for(downloader, name, version, tags):
    from io import BytesIO

    metadata_file = BytesIO()
    downloader.copy(f"https://pypi.org/pypi/{name}/{version}/json", "pypi.org", metadata_file, METADATA_LIMIT)
    payload = json.loads(metadata_file.getvalue())
    if canonicalize_name(payload["info"]["name"]) != name or payload["info"]["version"] != version:
        raise GuestFailure("OFFICIAL_WHEEL_UNAVAILABLE")
    candidates = []
    for row in payload["urls"]:
        filename = row["filename"]
        if row["yanked"] or row["packagetype"] != "bdist_wheel" or not re.fullmatch(r"[A-Za-z0-9_.+-]+\.whl", filename):
            continue
        package, resolved_version, _, wheel_tags = parse_wheel_filename(filename)
        if package != name or str(resolved_version) != version:
            continue
        # The upstream pure Python build supports eager Torch CPU and omits CUDA kernels.
        if name == "comfy-kitchen" and not filename.endswith("-py3-none-any.whl"):
            continue
        ranks = [tags[tag] for tag in wheel_tags if tag in tags]
        size, digest = row["size"], row["digests"]["sha256"]
        if ranks and type(size) is int and 0 < size <= ARTIFACT_LIMIT and re.fullmatch(r"[a-f0-9]{64}", digest):
            candidates.append((min(ranks), filename, row["url"], size, digest))
    if not candidates:
        raise GuestFailure("OFFICIAL_WHEEL_UNAVAILABLE")
    return min(candidates)[1:]


def unpack_source(archive, directory):
    root = f"ComfyUI-{COMMIT}"
    expanded = 0
    with tarfile.open(archive, "r:gz") as source:
        for index, member in enumerate(source):
            name = PurePosixPath(member.name)
            expanded += member.size
            if (index >= 10000 or expanded > EXPANDED_LIMIT or not name.parts or name.parts[0] != root
                    or ".." in name.parts or not (member.isdir() or member.isfile())):
                raise GuestFailure("SOURCE_ARCHIVE_REJECTED")
            source.extract(member, directory, filter="data")
    code = directory / root
    if not (code / "main.py").is_file() or (code / "extra_model_paths.yaml").exists():
        raise GuestFailure("SOURCE_ARCHIVE_REJECTED")
    return code


def bootstrap(folder, deadline, report):
    if sys.platform != "linux" or platform.machine() != "x86_64" or sys.version_info < (3, 12):
        raise GuestFailure("GUEST_PLATFORM_UNSUPPORTED")
    with socket.socket() as guard:
        try:
            guard.bind(("127.0.0.1", GUEST_PORT))
        except OSError:
            raise GuestFailure("GUEST_PORT_IN_USE") from None
    missing = require_preinstalled()
    env = {
        **{key: os.environ[key] for key in ("PATH", "LANG", "LD_LIBRARY_PATH") if key in os.environ},
        "CUDA_VISIBLE_DEVICES": "", "HF_HUB_OFFLINE": "1", "TRANSFORMERS_OFFLINE": "1",
        "HF_HUB_DISABLE_TELEMETRY": "1", "OMP_NUM_THREADS": "1",
    }
    with (folder / "server.log").open("wb") as log:
        def run(args, limit):
            return subprocess.run(args, env=env, cwd=folder, stdin=subprocess.DEVNULL, stdout=log,
                                  stderr=subprocess.STDOUT, timeout=time_left(deadline, limit)).returncode

        if run([sys.executable, "-s", "-B", "-c", "import torch, torchvision; torch.zeros(1, device='cpu')"], 20):
            raise GuestFailure("PREINSTALLED_TORCH_PAIR_FAILED")
        report("downloading")
        downloader = BudgetedDownload(deadline)
        tags = {tag: index for index, tag in enumerate(sys_tags())}
        plan = [wheel_for(downloader, name, version, tags) for name, version in {**PACKAGES, **missing}.items()]
        if SOURCE_LIMIT + downloader.used + sum(wheel[2] for wheel in plan) > ARTIFACT_LIMIT:
            raise GuestFailure("GUEST_DOWNLOAD_LIMIT")
        archive = folder / "comfyui.tar.gz"
        with archive.open("xb") as output:
            _, source_digest = downloader.copy(SOURCE_URL, "codeload.github.com", output, SOURCE_LIMIT)
        source = unpack_source(archive, folder)
        wheels = []
        for filename, url, size, digest in plan:
            wheel = folder / filename
            with wheel.open("xb") as output:
                if downloader.copy(url, "files.pythonhosted.org", output, size) != (size, digest):
                    raise GuestFailure("OFFICIAL_WHEEL_INTEGRITY")
            wheels.append(str(wheel))
        vendor = folder / "vendor"
        if run([sys.executable, "-s", "-B", "-m", "pip", "--isolated", "--disable-pip-version-check", "install",
                "--no-index", "--no-deps", "--no-cache-dir", "--target", str(vendor), *wheels], 75):
            raise GuestFailure("LOCAL_WHEEL_INSTALL_FAILED")
        frontend = vendor / "comfyui_frontend_package" / "static"
        if not (frontend / "index.html").is_file():
            raise GuestFailure("LOCAL_WHEEL_INSTALL_FAILED")
        env["PYTHONPATH"] = str(vendor)
        env["PYTHONNOUSERSITE"] = "1"
        report("starting", download_bytes=downloader.used)
        command = [sys.executable, "-s", "-B", "-u", str(source / "main.py"), "--cpu", "--listen", "127.0.0.1",
                   "--port", str(GUEST_PORT), "--base-directory", str(folder / "workspace"), "--front-end-root", str(frontend),
                   "--disable-auto-launch", "--disable-all-custom-nodes", "--disable-assets", "--offline"]
        with subprocess.Popen(command, env=env, cwd=folder, stdin=subprocess.DEVNULL, stdout=log,
                              stderr=subprocess.STDOUT) as server:
            try:
                opener = build_opener(ProxyHandler({}), RefuseRedirect())
                startup = time.monotonic() + time_left(deadline, 45)
                while server.poll() is None and time.monotonic() < startup:
                    try:
                        marker = f"http://127.0.0.1:{GUEST_PORT}".encode()
                        if marker in (folder / "server.log").read_bytes()[-65536:]:
                            with opener.open(f"http://127.0.0.1:{GUEST_PORT}/system_stats", timeout=1) as status:
                                body = json.loads(status.read(16385))
                            if body["system"]["comfyui_version"] == VERSION:
                                break
                    except (OSError, ValueError, KeyError):
                        pass
                    time.sleep(0.25)
                else:
                    raise GuestFailure("COMFY_START_FAILED")
                report("ready", download_bytes=downloader.used, source_sha256=source_digest)
                server.wait(timeout=time_left(deadline, 600))
                raise GuestFailure("COMFY_START_FAILED")
            finally:
                if server.poll() is None:
                    server.kill()
                    server.wait(timeout=5)


def main():
    lifetime = int(sys.argv[1])
    if not 30 <= lifetime <= 360:
        raise SystemExit(2)
    path = Path(__file__).resolve()
    folder = path.with_suffix(".work")
    state = path.with_suffix(".status.json")
    folder.mkdir(mode=0o700)

    def report(phase, **details):
        temp = state.with_suffix(".tmp")
        temp.write_text(json.dumps({"phase": phase, **details}), encoding="utf-8")
        temp.replace(state)

    def alarm(_signal, _frame):
        raise GuestFailure("GUEST_WALL_LIMIT")

    signal.signal(signal.SIGALRM, alarm)
    signal.alarm(lifetime)
    try:
        report("preflight")
        bootstrap(folder, time.monotonic() + lifetime, report)
    except subprocess.TimeoutExpired:
        report("failed", code="GUEST_WALL_LIMIT")
    except GuestFailure as error:
        details = {"dependency": error.args[1]} if len(error.args) == 2 and error.args[1] in REUSE_NAMES else {}
        report("failed", code=error.args[0], **details)
    except Exception:
        report("failed", code="GUEST_LOCAL_OR_NETWORK_ERROR")
    finally:
        signal.alarm(0)


if __name__ == "__main__":
    main()
