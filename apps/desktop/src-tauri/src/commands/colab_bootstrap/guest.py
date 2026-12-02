# Fixed operating-system and streaming operations for the native bootstrap plan.
import getpass
import hashlib
from importlib import metadata
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import socket
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import contextmanager
from urllib.parse import urljoin, urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

CHUNK = 4 * 1024 * 1024
ARCHIVE_LIMIT = 40 * 1024 * 1024
DEPENDENCY_LIMIT = 160 * 1024 * 1024
PACKAGES = {
    "comfyui-frontend-package": "1.58.5", "comfy-aimdo": "0.6.0", "comfy-kitchen": "0.2.41",
    "torchsde": "0.2.6", "trampoline": "0.1.2", "av": "17.0.0",
    "simpleeval": "1.0.3", "blake3": "1.0.8",
}
REUSE = (
    "torch>=2.8", "torchvision", "numpy>=1.25", "einops", "transformers>=4.50.3", "tokenizers>=0.13.3",
    "sentencepiece", "safetensors>=0.4.2", "aiohttp>=3.11.8", "yarl>=1.18", "PyYAML", "Pillow>=10.1",
    "scipy", "tqdm", "psutil", "filelock", "requests",
)
FALLBACKS = {"einops": "0.8.2", "sentencepiece": "0.2.3", "safetensors": "0.8.0"}


class Failure(Exception):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise Failure("model_source_unavailable")


def allowed_model_url(url):
    if not isinstance(url, str) or "#" in url or any(ord(char) <= 32 or ord(char) == 127 for char in url):
        return False
    try:
        parsed = urlsplit(url)
        host = (parsed.hostname or "").lower()
        if (parsed.scheme != "https" or not host or host.endswith(".")
                or parsed.port is not None or parsed.username is not None
                or parsed.password is not None or parsed.netloc.lower() != host):
            return False
    except ValueError:
        return False
    return host == "huggingface.co" or host.endswith((".huggingface.co", ".hf.co"))


class ModelRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        hops = getattr(req, "model_redirect_hops", 0)
        if code not in (301, 302, 303, 307, 308) or hops >= 5:
            raise Failure("model_source_unavailable")
        if "#" in newurl:
            raise Failure("invalid_model_source")
        try:
            target = urljoin(req.full_url, newurl)
        except ValueError:
            raise Failure("invalid_model_source") from None
        if not allowed_model_url(target):
            raise Failure("invalid_model_source")
        redirect = Request(target, method="GET")
        redirect.model_redirect_hops = hops + 1
        return redirect

    def http_error_302(self, req, fp, code, msg, headers):
        try:
            location = headers.get("Location")
            if not location:
                raise Failure("model_source_unavailable")
            redirect = self.redirect_request(req, fp, code, msg, headers, location)
        finally:
            fp.close()
        return self.parent.open(redirect, timeout=req.timeout)

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def model_opener():
    return build_opener(ProxyHandler({}), ModelRedirect())


@contextmanager
def pending(path):
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=f".{path.name}.", suffix=".part", delete=False) as handle:
        staging = Path(handle.name)
        try:
            yield handle, staging
        finally:
            handle.close()
            staging.unlink(missing_ok=True)


def atomic_json(path, value):
    with pending(path) as (handle, staging):
        handle.write(json.dumps(value, separators=(",", ":")).encode("utf-8"))
        handle.flush()
        os.fsync(handle.fileno())
        handle.close()
        os.replace(staging, path)


def safe_path(root, path, directory=False):
    if root.resolve(strict=True) != root or not root.is_dir():
        raise Failure("unsafe_model_cache_path")
    parts = path.relative_to(root).parts
    current = root
    for index, part in enumerate(parts):
        if part in ("", ".", ".."):
            raise Failure("unsafe_model_cache_path")
        current /= part
        try:
            mode = current.lstat().st_mode
        except FileNotFoundError:
            continue
        expected = stat.S_ISDIR if directory or index < len(parts) - 1 else stat.S_ISREG
        if not expected(mode):
            raise Failure("unsafe_model_cache_path")
    return path


def read_regular(path, flags):
    return os.open(path, flags | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))


def verified(path, item, check):
    try:
        with open(path, "rb", opener=read_regular) as handle:
            info = os.fstat(handle.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_size != item["size"]:
                return False
            digest = hashlib.sha256()
            count = 0
            while True:
                check()
                block = handle.read(CHUNK)
                if not block:
                    break
                count += len(block)
                if count > item["size"]:
                    return False
                digest.update(block)
    except FileNotFoundError:
        return False
    return count == item["size"] and digest.hexdigest() == item["sha256"]


def fetch(reply, handle, size, check, update, exact=True):
    if getattr(reply, "status", 200) != 200:
        raise Failure("model_source_unavailable")
    declared = reply.headers.get("Content-Length")
    if declared is not None and (not declared.isdecimal() or int(declared) > size
                                 or (exact and int(declared) != size)):
        raise Failure("model_size_mismatch")
    count = 0
    digest = hashlib.sha256()
    while True:
        check()
        block = reply.read1(min(256 * 1024, size - count + 1))
        check()
        if not block:
            break
        count += len(block)
        if count > size:
            raise Failure("model_size_mismatch")
        handle.write(block)
        digest.update(block)
        update(count)
    if exact and count != size:
        raise Failure("model_size_mismatch")
    return count, digest.hexdigest()


class Progress:
    def __init__(self, config, mirror):
        self.config = config
        self.mirror = mirror
        self.value = 0
        self.updated = 0

    def write(self, phase, received=0, code=None):
        status = {"phase": phase, "mode": self.config["mode"], "completedBytes": self.value + received,
                  "verifiedBytes": self.value, "totalBytes": self.config["total"], "code": code, "release": None}
        try:
            atomic_json(Path(self.config["status_path"]), status)
            atomic_json(self.mirror, {**self.config["binding"], "value": status})
        except OSError:
            raise Failure("bootstrap_progress_unavailable") from None
        self.updated = time.monotonic()

    def received(self, count):
        if time.monotonic() - self.updated >= 0.25:
            self.write("downloading", count)


def prepare_models(root, items, workspace, urls, progress, check, open_source, available, reserve):
    placements = []
    missing = []
    for item in items:
        check()
        filename = PurePosixPath(item["relative_path"]).name
        cached = safe_path(root, root / ".model-store" / item["sha256"] / filename)
        placements.append((cached, item))
        if verified(cached, item, check):
            progress.value += item["size"]
        else:
            missing.append((cached, item))
    remaining = sum(item["size"] for _, item in missing)

    def require_free():
        if available() < remaining + reserve:
            raise Failure("insufficient_guest_disk")

    require_free()
    for cached, item in missing:
        check()
        url = urls.get(item["relative_path"])
        if url is None:
            raise Failure("model_source_unavailable")
        cached.parent.mkdir(parents=True, exist_ok=True)
        safe_path(root, cached)
        progress.write("downloading")
        with pending(cached) as (handle, staging):
            with open_source(url) as reply:
                fetch(reply, handle, item["size"], check, progress.received)
            handle.flush()
            os.fsync(handle.fileno())
            handle.close()
            progress.write("verifying", item["size"])
            if not verified(staging, item, check):
                raise Failure("model_sha_mismatch")
            check()
            safe_path(root, cached)
            os.replace(staging, cached)
        progress.value += item["size"]
        remaining -= item["size"]
        require_free()
    for cached, item in placements:
        check()
        path = safe_path(root, workspace / item["relative_path"])
        path.parent.mkdir(parents=True, exist_ok=True)
        # Projection uses an ordinary hard link on /content. Each mode has its own workspace.
        os.link(cached, path, follow_symlinks=False)
    return remaining


def install(folder, config, opener, check, run):
    from packaging.requirements import Requirement
    from packaging.tags import sys_tags
    from packaging.utils import canonicalize_name, parse_wheel_filename

    packages = dict(PACKAGES)
    for text in REUSE:
        requirement = Requirement(text)
        name = requirement.name.lower()
        try:
            if requirement.specifier.contains(metadata.version(name), prereleases=True):
                continue
        except metadata.PackageNotFoundError:
            pass
        if name not in FALLBACKS:
            raise Failure("unsupported_comfy_build")
        packages[name] = FALLBACKS[name]

    def official(url, host, handle, size, exact=False):
        parsed = urlsplit(url)
        if parsed.scheme != "https" or parsed.netloc != host or parsed.query or parsed.fragment:
            raise Failure("unsupported_comfy_build")
        with opener.open(url, timeout=8) as reply:
            return fetch(reply, handle, size, check, lambda _: None, exact=exact)

    rev = config["revision"]
    archive = folder / "source.tar.gz"
    with archive.open("xb") as handle:
        used, digest = official(f"https://codeload.github.com/Comfy-Org/ComfyUI/tar.gz/{rev}",
                                "codeload.github.com", handle, ARCHIVE_LIMIT)
    if digest != config["archive_sha256"]:
        raise Failure("unsupported_comfy_build")
    expanded = 0
    source_name = f"ComfyUI-{rev}"
    with tarfile.open(archive, "r:gz") as entries:
        for index, member in enumerate(entries):
            check()
            path = PurePosixPath(member.name)
            expanded += member.size
            if (index >= 10000 or expanded > 200 * 1024 * 1024 or not path.parts or path.parts[0] != source_name
                    or ".." in path.parts or not (member.isdir() or member.isfile())):
                raise Failure("unsupported_comfy_build")
            entries.extract(member, folder, filter="data")
    archive.unlink()

    tags = {tag: index for index, tag in enumerate(sys_tags())}
    wheels = []
    for name, version in packages.items():
        data = BytesIO()
        used += official(f"https://pypi.org/pypi/{name}/{version}/json", "pypi.org", data, 512 * 1024)[0]
        payload = json.loads(data.getvalue())
        if canonicalize_name(payload["info"]["name"]) != name or payload["info"]["version"] != version:
            raise Failure("unsupported_comfy_build")
        candidates = []
        for entry in payload["urls"]:
            filename, size, digest = entry["filename"], entry["size"], entry["digests"]["sha256"]
            if (entry["yanked"] or entry["packagetype"] != "bdist_wheel"
                    or not re.fullmatch(r"[A-Za-z0-9_.+-]+\.whl", filename)
                    or not type(size) is int or not 0 < size <= DEPENDENCY_LIMIT - used
                    or not re.fullmatch(r"[a-f0-9]{64}", digest)):
                continue
            project, resolved, _, supported = parse_wheel_filename(filename)
            ranks = [tags[tag] for tag in supported if tag in tags]
            if project == name and str(resolved) == version and ranks:
                candidates.append((min(ranks), filename, size, digest, entry["url"]))
        if not candidates:
            raise Failure("unsupported_comfy_build")
        _, filename, size, expected, url = min(candidates)
        path = folder / filename
        with path.open("xb") as handle:
            count, digest = official(url, "files.pythonhosted.org", handle, size, exact=True)
        if digest != expected:
            raise Failure("unsupported_comfy_build")
        used += count
        wheels.append(path)
    vendor = folder / "vendor"
    run([sys.executable, "-s", "-B", "-m", "pip", "--isolated", "--disable-pip-version-check", "install",
         "--no-index", "--no-deps", "--no-cache-dir", "--target", str(vendor), *map(str, wheels)], 120)
    for wheel in wheels:
        wheel.unlink()
    main = folder / source_name / "main.py"
    frontend = vendor / "comfyui_frontend_package" / "static"
    if not main.is_file() or not (frontend / "index.html").is_file():
        raise Failure("unsupported_comfy_build")
    return main, vendor, frontend


def bootstrap(config, source):
    source = Path(source)
    progress = Progress(config, source.with_name(source.name.removesuffix(".bootstrap.py") + ".status.json"))
    cancel = source.with_name(source.name.removesuffix(".bootstrap.py") + ".cancel")
    deadline = time.monotonic() + config["budget"]
    server = None
    owned_folder = None

    def check():
        if cancel.exists():
            raise Failure("bootstrap_cancelled")
        if time.monotonic() >= deadline:
            raise Failure("guest_deadline")

    def stop(process):
        if process is not None and process.poll() is None:
            process.kill()
            process.wait(timeout=5)

    try:
        check()
        progress.write("checking")
        urls = json.loads(getpass.getpass("bb-model-sources")) if config["source_input"] else {}
        check()
        content = Path("/content")
        root = safe_path(content, content / ".bb-colab", directory=True)
        root.mkdir(mode=0o700, exist_ok=True)
        folder = safe_path(root, root / config["binding"]["nonce"], directory=True)
        folder.mkdir(mode=0o700)
        owned_folder = folder
        workspace = folder / "workspace"
        with socket.socket() as guard:
            try:
                guard.bind(("127.0.0.1", 8188))
            except OSError:
                raise Failure("guest_port_in_use") from None
        opener = build_opener(ProxyHandler({}), NoRedirect())
        models = model_opener()

        def open_source(url):
            if not allowed_model_url(url):
                raise Failure("invalid_model_source")
            try:
                return models.open(Request(url, headers={}), timeout=30)
            except (OSError, ValueError):
                raise Failure("model_source_unavailable") from None

        def available():
            fs = os.statvfs(content)
            return fs.f_bavail * fs.f_frsize

        prepare_models(root, config["items"], workspace, urls, progress, check, open_source, available, config["reserve"])
        del urls
        check()
        progress.write("installing")
        env = {key: os.environ[key] for key in ("PATH", "LANG", "LD_LIBRARY_PATH", "CUDA_VISIBLE_DEVICES") if key in os.environ}
        env.update(PYTHONNOUSERSITE="1", HF_HUB_OFFLINE="1", TRANSFORMERS_OFFLINE="1",
                   HF_HUB_DISABLE_TELEMETRY="1", BB_COLAB_RUNTIME=config["binding"]["runtime"],
                   BB_COLAB_NONCE=config["binding"]["nonce"])

        def run(args, seconds):
            with subprocess.Popen(args, env=env, cwd=folder, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
                until = time.monotonic() + seconds
                try:
                    while process.poll() is None:
                        check()
                        if time.monotonic() >= until:
                            raise Failure("unsupported_comfy_build")
                        time.sleep(0.2)
                    if process.returncode:
                        raise Failure("unsupported_comfy_build")
                finally:
                    stop(process)

        run([sys.executable, "-s", "-B", "-c",
             "import torch, torchvision; assert torch.cuda.device_count() == 1; torch.zeros(1, device='cuda')"], 30)
        main, vendor, frontend = install(folder, config, opener, check, run)
        if available() < config["reserve"]:
            raise Failure("insufficient_guest_disk")
        check()
        progress.write("starting")
        env["PYTHONPATH"] = str(vendor)
        command = [sys.executable, "-s", "-B", "-u", str(main), *config["launch_args"], "--base-directory",
                   str(workspace), "--front-end-root", str(frontend), "--disable-all-custom-nodes",
                   "--disable-assets", "--offline"]
        with (folder / "server.log").open("xb") as log:
            server = subprocess.Popen(command, cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                      stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        atomic_json(folder / "process.json", {**config["binding"], "pid": server.pid})
        startup = time.monotonic() + 90
        while server.poll() is None and time.monotonic() < startup:
            check()
            try:
                with (folder / "server.log").open("rb") as log:
                    log.seek(max(0, os.fstat(log.fileno()).st_size - 65536))
                    listening = b"http://127.0.0.1:8188" in log.read(65536)
                if listening:
                    with opener.open("http://127.0.0.1:8188/system_stats", timeout=1) as response:
                        status = json.loads(response.read(32769))
                    if status["system"]["comfyui_version"] == config["version"] and server.poll() is None:
                        check()
                        progress.write("ready")
                        return
            except (OSError, ValueError, KeyError):
                pass
            time.sleep(0.25)
        raise Failure("comfy_start_failed")
    except Exception as error:
        stop(server)
        if owned_folder is not None:
            shutil.rmtree(owned_folder)
        code = str(error) if isinstance(error, Failure) else "bootstrap_io_error"
        progress.write("cancelled" if code == "bootstrap_cancelled" else "failed", code=code)


if __name__ == "__main__":
    bootstrap(config, __file__)

