"""Runs inside a disposable exe.dev guest only. Input is encoded data, never shell syntax."""
import json
import base64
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
    workload = "deadline_ms" in args
    duration = args["timeout_ms"] / 1000
    if workload:
        duration = min(duration, args["deadline_ms"] / 1000 - time.time())
        if duration <= 0:
            raise ValueError()
        # Unwind through cleanup on disconnect. selectors swallows InterruptedError.
        def interrupted(signum, frame):
            raise SystemExit(2)
        signal.signal(signal.SIGHUP, interrupted)
        signal.signal(signal.SIGTERM, interrupted)
    deadline = time.monotonic() + duration
    proc = subprocess.Popen(args["command"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, start_new_session=True)
    streams = {"stdout": bytearray(), "stderr": bytearray()}
    limit = args["max_output_bytes"]
    heartbeat = time.monotonic() + 15
    timed_out = truncated = False
    with selectors.DefaultSelector() as selector:
        selector.register(proc.stdout, selectors.EVENT_READ, "stdout")
        selector.register(proc.stderr, selectors.EVENT_READ, "stderr")
        try:
            while selector.get_map() or proc.poll() is None:
                now = time.monotonic()
                if now >= deadline:
                    raise subprocess.TimeoutExpired(proc.args, 0)
                # Keep the streaming SSH fetch alive even for silent jobs.
                if now >= heartbeat:
                    print("", flush=True)
                    heartbeat = now + 15
                wait = min(deadline, heartbeat) - now
                if not selector.get_map():
                    try:
                        proc.wait(timeout=wait)
                    except subprocess.TimeoutExpired:
                        continue
                    break
                ready = selector.select(wait)
                for key, _ in ready:
                    block = os.read(key.fd, 16384)
                    if not block:
                        selector.unregister(key.fileobj)
                        continue
                    stream = streams[key.data]
                    available = limit - len(stream) if workload else limit
                    truncated |= len(block) > available
                    stream.extend(block[:available])
                    if args.get("progress") and available:
                        chunk = base64.b64encode(block[:available]).decode("ascii")
                        print(json.dumps([key.data, chunk]), flush=True)
                    if not workload:
                        limit = max(0, limit - len(block))
        except subprocess.TimeoutExpired:
            timed_out = True
        finally:
            try:
                if workload and proc.poll() is None:
                    # Give sudo a chance to forward termination across the
                    # UID boundary before killing the local process group.
                    os.killpg(proc.pid, signal.SIGTERM)
                    try:
                        proc.wait(timeout=0.5)
                    except subprocess.TimeoutExpired:
                        pass
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.wait()
    output = {}
    for name, data in streams.items():
        text = data.decode("utf8", "replace")
        if workload:
            encoded = text.encode()
            truncated |= len(encoded) > limit
            text = encoded[:limit].decode("utf8", "ignore")
        output[name] = text
    return dict(exit_code=None if timed_out else proc.returncode, timed_out=timed_out,
                truncated=truncated, **output)


def run(args):
    root = os.open("/workspace/repo", os.O_DIRECTORY | os.O_NOFOLLOW)
    os.fchdir(root)
    os.environ["HOME"] = "/workspace/home"
    os.environ["PATH"] = "/usr/local/bin:/usr/bin:/bin"
    if args["operation"] == "exec_bounded":
        with open("/opt/ap-git.json") as identity:
            os.environ.update(json.load(identity))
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
            count = file.write(args["content"].encode())
            return {"bytes_written": count, "bytes": count, "written": True}
        if args.get("encoding") == "base64":
            offset = args["offset"]
            file.seek(offset)
            data = file.read(512 * 1024)
            return {"content": base64.b64encode(data).decode("ascii"), "encoding": "base64",
                    "bytes": len(data), "size": info.st_size, "eof": offset + len(data) >= info.st_size}
        content = file.read(524289)
        if len(content) > 524288:
            raise ValueError()
        return {"content": content.decode("utf8"), "bytes": len(content)}


try:
    print(json.dumps(run(json.load(sys.stdin)), ensure_ascii=False))
except (OSError, ValueError, subprocess.SubprocessError):
    sys.exit(2)
