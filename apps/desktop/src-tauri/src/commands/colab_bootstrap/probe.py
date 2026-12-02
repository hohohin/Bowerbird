import os
from pathlib import Path
import subprocess
import tempfile

probe = subprocess.run(
    ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader,nounits"],
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    timeout=10, check=False,
)
gpu = probe.stdout.decode("ascii", errors="replace") if probe.returncode == 0 and len(probe.stdout) <= 1024 else ""
report = Path(__file__).with_suffix(".json")
with tempfile.NamedTemporaryFile(dir=report.parent, delete=False) as handle:
    pending = Path(handle.name)
    try:
        handle.write(json.dumps({**config, "value": gpu}).encode("utf-8"))
        handle.close()
        os.replace(pending, report)
    finally:
        pending.unlink(missing_ok=True)

