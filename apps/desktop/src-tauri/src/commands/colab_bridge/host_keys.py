import base64
import json
import os
from pathlib import Path
import re
import stat
import tempfile

HOST_FILES = {
    "ssh_host_ed25519_key.pub": (b"ssh-ed25519",),
    "ssh_host_ecdsa_key.pub": (b"ecdsa-sha2-nistp256", b"ecdsa-sha2-nistp384", b"ecdsa-sha2-nistp521"),
    "ssh_host_rsa_key.pub": (b"ssh-rsa",),
}

keys = []
directory = Path("/etc/ssh")
if directory.resolve(strict=True) != directory:
    raise ValueError("host_key_directory")
fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW)
try:
    for name, algorithms in HOST_FILES.items():
        try:
            def public_file(path, flags):
                return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)

            with open(name, "rb", opener=public_file) as handle:
                details = os.fstat(handle.fileno())
                if not stat.S_ISREG(details.st_mode) or not 0 < details.st_size <= 4096:
                    raise ValueError("host_key_type")
                data = handle.read(4097)
            fields = data.split(None, 2)
            if len(data) != details.st_size or len(fields) < 2 or fields[0] not in algorithms:
                raise ValueError("host_key_shape")
            kind, blob = fields[:2]
            if not re.fullmatch(rb"[A-Za-z0-9+/=]{1,3072}", blob):
                raise ValueError("host_key_encoding")
            if base64.b64encode(base64.b64decode(blob, validate=True)) != blob:
                raise ValueError("host_key_encoding")
            keys.append([kind.decode("ascii"), blob.decode("ascii")])
        except FileNotFoundError:
            continue
finally:
    os.close(fd)

report = Path(__file__).with_suffix(".json")
with tempfile.NamedTemporaryFile(dir=report.parent, delete=False) as handle:
    staged = Path(handle.name)
    try:
        handle.write(json.dumps({**binding, "keys": keys}).encode("utf-8"))
        handle.close()
        os.replace(staged, report)
    finally:
        staged.unlink(missing_ok=True)

