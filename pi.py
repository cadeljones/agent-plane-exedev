"""Guest-side Pi RPC and loopback-only model/tool transport."""
import base64
import gzip
import http.server
import json
import os
from pathlib import Path
import subprocess
import sys
import threading
import time


def publish(name, data):
    tmp = Path(name + ".tmp")
    tmp.write_bytes(data)
    tmp.replace(name)


if len(sys.argv) > 1:
    if Path("input.tmp").exists():
        Path("input.tmp").replace("input")
    pos = int(Path("position").read_text()) if Path("position").exists() else 0
    chunk = b""
    if Path("output").exists():
        with open("output", "rb") as f:
            f.seek(pos)
            chunk = f.read(32000)
            Path("position").write_text(str(f.tell()))
    print(json.dumps(dict(out=base64.b64encode(chunk).decode(),
                          **{k: Path(k).exists() for k in ("request", "failed", "ready", "saved")})))
    sys.exit()


def publish_chunks(name, data):
    if len(data) > 4 * 1024 * 1024:
        raise ValueError("Session data exceeds transport limit")
    packed = base64.b64encode(gzip.compress(data))
    chunks = [packed[i:i+60000] for i in range(0, len(packed), 60000)]
    for i, chunk in enumerate(chunks):
        publish(f"{name}.{i}", chunk)
    publish(name, str(len(chunks)).encode())


class Bridge(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        size = int(self.headers["Content-Length"])
        if not 0 <= size <= 1024*1024 or self.path not in ("/v1/tools", "/v1/chat/completions", "/v1/messages"):
            return self.send_error(400)
        payload = json.dumps(dict(path=self.path, body=self.rfile.read(size).decode()), ensure_ascii=False).encode()
        publish_chunks("request", payload)
        for _ in range(13200 if self.path == "/v1/tools" else 3000):
            if Path("answer").exists():
                break
            time.sleep(.05)
        else:
            return self.send_error(504)
        response = json.loads(gzip.decompress(Path("answer").read_bytes()))
        Path("request").unlink()
        Path("answer").unlink()
        body = response["body"].encode()
        self.send_response(response["status"])
        self.send_header("Content-Type", response.get("type", "application/json"))
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def serve():
    config = json.loads(Path("config.json").read_text())
    server = http.server.HTTPServer(("127.0.0.1", 18267), Bridge)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    pi = subprocess.Popen(["/usr/local/bin/pi", "--mode", "rpc", "--no-extensions",
                           "--no-builtin-tools", "--no-skills", "--no-prompt-templates",
                           "-e", "./extension.mjs", "--provider", "agent-plane",
                           "--model", config["model_id"], "--session", "./pi.jsonl"],
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    pi.stdin.write(b'{"type":"get_state","id":"ap-ready"}\n')
    pi.stdin.flush()

    def inputs():
        while pi.poll() is None:
            if Path("input").exists():
                pi.stdin.write(Path("input").read_bytes())
                pi.stdin.flush()
                Path("input").unlink()
            time.sleep(.05)

    threading.Thread(target=inputs, daemon=True).start()
    with open("output", "wb", buffering=0) as f:
        for line in pi.stdout:
            msg = json.loads(line)
            if msg.get("id") == "ap-ready" and msg.get("success"):
                Path("ready").touch()
                continue
            if msg.get("type") == "agent_end" and Path("pi.jsonl").exists():
                publish_chunks("saved", Path("pi.jsonl").read_bytes())
            f.write(line)


try:
    serve()
finally:
    Path("failed").touch()
