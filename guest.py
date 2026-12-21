"""Runs inside a disposable exe.dev guest only. Input is encoded data, never shell syntax."""
import base64
import json
import os
import selectors
import signal
import stat
import subprocess
import sys
import time


def directory(parent, name):
    try:
        os.mkdir(name, 0o700, dir_fd=parent)
    except FileExistsError:
        pass
    return os.open(name, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)


def execute(args):
    proc = subprocess.Popen(args["command"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, start_new_session=True)
    streams = {"stdout": bytearray(), "stderr": bytearray()}
    limit = args["max_output_bytes"]
    deadline = time.monotonic() + args["timeout_ms"] / 1000
    timed_out = truncated = False
    with selectors.DefaultSelector() as selector:
        selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
        selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
        try:
            while selector.get_map():
                ready = selector.select(max(0, deadline - time.monotonic()))
                if not ready or time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(proc.args, 0)
                for key, _ in ready:
                    block = os.read(key.fd, 16384)
                    if not block:
                        selector.unregister(key.fileobj)
                        continue
                    truncated |= len(block) > limit
                    streams[key.data].extend(block[:limit])
                    limit = max(0, limit - len(block))
            proc.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            timed_out = True
        finally:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
    return dict(exit_code=None if timed_out else proc.returncode, timed_out=timed_out,
                truncated=truncated, **{k: v.decode("utf8", "replace") for k, v in streams.items()})


def run(args):
    root = directory(None, "workspace")
    os.fchdir(root)
    if args["operation"] == "exec_bounded":
        return execute(args)
    parts = args["path"].split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise ValueError()
    write = args["operation"] == "write_file"
    for part in parts[:-1]:
        root = directory(root, part) if write else os.open(part, os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=root)
    flags = os.O_WRONLY | os.O_CREAT if write else os.O_RDONLY
    fd = os.open(parts[-1], flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=root)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError()
    with os.fdopen(fd, "wb" if write else "rb") as file:
        if write:
            file.truncate(0)
            return {"bytes_written": file.write(args["content"].encode())}
        content = file.read(65537)
        if len(content) > 65536:
            raise ValueError()
        return {"content": content.decode("utf8")}


try:
    print(json.dumps(run(json.loads(base64.b64decode(sys.argv[1]))), ensure_ascii=False))
except (OSError, ValueError, subprocess.SubprocessError):
    sys.exit(2)
