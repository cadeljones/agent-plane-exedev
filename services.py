#!/usr/bin/python3 -I
"""Unprivileged service supervisor and command-line client inside the workload namespace."""
import json
import os
from pathlib import Path
import re
import signal
import socket
import subprocess
import sys
import time

ROOT = Path("/workspace/repo")
STATE = Path("/workspace/.ap-services")
SOCKET = "/run/ap-services/control"
MAX = 65536
children = {}


def stop():
    for proc in children.values():
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass
    deadline = time.monotonic() + 2
    for proc in children.values():
        try:
            proc.wait(timeout=max(0, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.wait()
    children.clear()


def specs(declared):
    result = {}
    file = ROOT / ".agents/services.yaml"
    if file.is_file():
        import yaml
        with file.open() as f:
            data = f.read(MAX + 1)
        if len(data) > MAX:
            raise ValueError()
        result.update(yaml.safe_load(data)["services"])
    for item in declared:
        result.setdefault(item["name"], item)
    if len(result) > 16:
        raise ValueError()
    return result


def start(declared):
    stop()
    deadline = time.monotonic() + 30
    for name, spec in specs(declared).items():
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", name):
            raise ValueError()
        cwd = (ROOT / (spec.get("working_dir") or ".")).resolve()
        if not cwd.is_relative_to(ROOT) or not cwd.is_dir():
            raise ValueError()
        env = {"HOME": "/workspace/home", "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"}
        for key, val in spec.get("env", {}).items():
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,127}", key) or key.startswith(("LD_", "DYLD_")) or key in ("ENV", "BASH_ENV", "IFS"):
                raise ValueError()
            env[key] = str(val)
        path = STATE / (name + ".log")
        with path.open("wb") as log:
            proc = subprocess.Popen(["/bin/sh", "-c", spec["command"]], cwd=cwd, env=env,
                                    stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
        children[name] = proc
        end = min(deadline, time.monotonic() + float(spec.get("ready_timeout_seconds", 10)))
        while True:
            if proc.poll() is not None or time.monotonic() >= end:
                raise RuntimeError()
            matched = True
            if spec.get("until"):
                with path.open(errors="replace") as log:
                    matched = re.search(spec["until"], log.read(MAX)) is not None
            if matched and (not spec.get("ready_cmd") or subprocess.run(
                    ["/bin/sh", "-c", spec["ready_cmd"]], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=max(.1, end-time.monotonic())).returncode == 0):
                break
            time.sleep(.1)


def handle(action, declared):
    saved = STATE / "enabled.json"
    if action == "stop":
        saved.unlink(missing_ok=True)
        stop()
    elif action == "start":
        saved.unlink(missing_ok=True)
        try:
            start(declared)
            saved.write_text(json.dumps(declared))
        except Exception:
            stop()
            raise
    elif action != "status":
        raise ValueError()
    return [{"name": name, "pid": p.pid, "status": "running" if p.poll() is None else "exited"}
            for name, p in children.items()]


def serve():
    os.umask(0o077)
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(SOCKET)
        server.listen(8)
        while True:
            with server.accept()[0] as conn:
                conn.settimeout(35)
                try:
                    request = conn.makefile("rb").readline(MAX + 1)
                    if len(request) > MAX:
                        raise ValueError()
                    response = handle(*json.loads(request))
                    conn.sendall(json.dumps(response).encode() + b"\n")
                except Exception:
                    try:
                        conn.sendall(b"null\n")
                    except OSError:
                        pass


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else "status"
    if action == "serve":
        return serve()
    declared = []
    if action == "restore":
        path = STATE / "enabled.json"
        if not path.is_file():
            return
        action, declared = "start", json.loads(path.read_bytes()[:MAX])
    elif action == "start" and len(sys.argv) > 2:
        declared = json.loads(sys.argv[2])
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(36)
        client.connect(SOCKET)
        client.sendall(json.dumps([action, declared]).encode() + b"\n")
        result = json.loads(client.makefile("rb").readline(MAX))
        if result is None:
            sys.exit("Service request failed. Check /workspace/.ap-services/*.log and .agents/services.yaml")
        print(json.dumps(result))


if __name__ == "__main__":
    main()
