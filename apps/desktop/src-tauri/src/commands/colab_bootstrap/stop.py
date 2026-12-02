import os
from pathlib import Path
import select
import signal
import stat

record = Path("/content/.bb-colab") / config["nonce"] / "process.json"
if record.exists():
    if record.resolve(strict=True) != record:
        raise ValueError("process_path")
    def process_file(path, flags):
        return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)

    with open(record, "rb", opener=process_file) as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 4096:
            raise ValueError("process_record")
        value = json.loads(handle.read(4097))
    if any(value[key] != expected for key, expected in config.items()):
        raise ValueError("process_binding")
    pid = value["pid"]
    if type(pid) is not int or pid <= 1:
        raise ValueError("process_id")
    try:
        fd = os.pidfd_open(pid)
    except ProcessLookupError:
        fd = None
    if fd is not None:
        try:
            with open(f"/proc/{pid}/environ", "rb") as stream:
                env = stream.read(32768).split(b"\0")
            required = [f"BB_COLAB_NONCE={config['nonce']}", f"BB_COLAB_RUNTIME={config['runtime']}"]
            if not all(item.encode() in env for item in required):
                raise ValueError("process_binding")
            poll = select.poll()
            poll.register(fd, select.POLLIN)
            signal.pidfd_send_signal(fd, signal.SIGTERM)
            if not poll.poll(2000):
                signal.pidfd_send_signal(fd, signal.SIGKILL)
                if not poll.poll(2000):
                    raise ValueError("process_stop")
        except (FileNotFoundError, ProcessLookupError):
            pass
        finally:
            os.close(fd)
    record.unlink(missing_ok=True)

