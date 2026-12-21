"""Run the native Agent Plane container guest on a dedicated exe.dev VM.

The SSH channel carries framed pane and Unix socket traffic. No controller
credentials, public listener or routable container network are required.
"""
import asyncio
import base64
import json
import os
import pty
import termios
import tty
from pathlib import Path
import sys
import time

ROOT = Path("/run/ap-host")
writers = {}


def send(channel, data=b""):
    print(json.dumps([channel, base64.b64encode(data).decode("ascii")]), flush=True)


async def copy(channel, reader):
    while block := await reader.read(32768):
        send(channel, block)
    send(channel)


async def accept(kind, reader, writer):
    if len(writers) >= 16:
        writer.close()
        return
    channel = kind + "-" + os.urandom(8).hex()
    writers[channel] = writer
    try:
        if kind == "control":
            if await reader.readexactly(1) == b"\x01":
                send("ready")
                await reader.read()
        else:
            await asyncio.wait_for(copy(channel, reader), 300)
    finally:
        writers.pop(channel, None)
        writer.close()


async def input_loop(proc, master):
    index = 0
    while True:
        file = ROOT / str(index)
        if not file.exists():
            await asyncio.sleep(.02)
            continue
        channel, text, close = json.loads(file.read_bytes())
        file.unlink()
        index += 1
        if channel == "stop":
            return
        if channel == "pane" and master is not None:
            block = base64.b64decode(text) or b"\x04"
            while block:
                count = await asyncio.to_thread(os.write, master, block)
                block = block[count:]
            continue
        target = proc.stdin if channel == "pane" else writers.get(channel)
        if target and not target.is_closing():
            if text:
                target.write(base64.b64decode(text))
                await target.drain()
            if close or not text:
                target.close()


async def main():
    os.umask(0o077)
    spec = json.loads(Path("launch.json").read_bytes())
    Path("launch.json").unlink()
    uid = 65532 if spec["harness"] == "claude" else 1000
    for name in ("config", "sockets"):
        path = ROOT / name
        path.mkdir()
        path.chmod(0o755)
    for name, text in spec["files"].items():
        path = ROOT / "config" / name
        if not path.is_relative_to(ROOT / "config") or ".." in path.parts:
            raise ValueError()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        path.chmod(0o444)
        for directory in path.parents:
            if directory == ROOT / "config":
                break
            directory.chmod(0o755)
    servers = []
    for kind in spec["sockets"]:
        path = ROOT / "sockets" / (kind + ".sock")
        servers.append(await asyncio.start_unix_server(
            lambda r, w, k=kind: accept(k, r, w), path=path))
        os.chown(path, uid, uid)
        path.chmod(0o600)
    argv = ["docker", "run", "--rm", "--name", "ap-native", "-i", "--pull=never",
            "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--log-driver=none", "--no-healthcheck", "--user", f"{uid}:{uid}",
            "--cpus=1", "--memory=1536m", "--memory-swap=1536m", "--pids-limit=128",
            "--tmpfs", f"/tmp:rw,nosuid,nodev,noexec,uid={uid},gid={uid},mode=0700,size=128m",
            "-v", "/opt/boot-ap:/boot-ap:ro", "-v", f"{ROOT}/config:/config:ro",
            "-v", f"{ROOT}/sockets:/run/agent-plane:ro", "-v", "/var/lib/ap-data:/data:rw"]
    master, slave = None, asyncio.subprocess.PIPE
    if spec["interface"] == "tui":
        argv.append("-t")
        master, slave = pty.openpty()
        tty.setraw(slave)
        termios.tcsetwinsize(slave, (36, 120))
    argv.extend(["--entrypoint", "/boot-ap/ap-harness-guest", spec["image"],
                 "container", spec["harness"], spec["interface"], str(spec["expires"])])
    proc = await asyncio.create_subprocess_exec(*argv, stdin=slave,
                                                stdout=asyncio.subprocess.PIPE)
    if master is not None:
        os.close(slave)
    output = asyncio.create_task(copy("pane", proc.stdout))
    tasks = [asyncio.create_task(proc.wait()), asyncio.create_task(input_loop(proc, master))]
    try:
        await asyncio.wait(tasks, timeout=max(0, spec["expires"] - time.time()),
                           return_when=asyncio.FIRST_COMPLETED)
    finally:
        if proc.returncode is None:
            stop = await asyncio.create_subprocess_exec("docker", "stop", "-t", "3", "ap-native",
                                                        stdout=asyncio.subprocess.DEVNULL)
            await stop.wait()
        await output
        send("exit", str(await proc.wait()).encode())


if __name__ == "__main__":
    asyncio.run(main())
