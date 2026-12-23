"""Trusted single-user appliance side of checkout.py. Run only via operator SSH."""
import base64
import hashlib
import http.client
import json
from pathlib import Path
import re
import secrets
import shlex
import sys
import time


def post(port, path, token, payload):
    binary = isinstance(payload, bytes)
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=75)
    try:
        conn.request("POST", path, payload if binary else json.dumps(payload), {
            "Authorization": "Bearer " + token,
            "Content-Type": "application/octet-stream" if binary else "application/json",
            "Accept": "application/json, text/event-stream",
        })
        res = conn.getresponse()
        body = res.read(32 << 20)
        if not 200 <= res.status < 300:
            raise RuntimeError(f"{path}: HTTP {res.status}")
        return json.loads(body)
    finally:
        conn.close()


def tool(token, name, **arguments):
    response = post(4082, "/mcp/sandbox", token, {
        "jsonrpc": "2.0", "method": "tools/call", "id": 1,
        "params": {"name": name, "arguments": arguments},
    })
    result = response.get("result", {})
    if result.get("isError") or "structuredContent" not in result:
        code = result.get("structuredContent", {}).get("error", response.get("error", {}).get("code"))
        raise RuntimeError(f"{name} failed: {code}")
    return result["structuredContent"]


def run(job, bundle):
    home = Path.home() / ".agent-plane-appliance"
    operator = (home / "operator.token").read_text().strip()
    dispatcher = (home / "broker-dispatcher.token").read_text().strip()
    repo = job["repository"]
    resolved = post(4040, "/v1/projects/resolve", operator, {"repository": repo})
    project = resolved["project"]
    if project["source"] != "declared" or repo not in project["repositories"]:
        raise ValueError("Declare the repository in the appliance catalog first")
    sid = secrets.token_hex(16)
    print("Scratch session:", sid, file=sys.stderr, flush=True)
    try:
        receipt = post(4040, f"/v1/sessions/{sid}/scratch_snapshot", operator, bundle)
        if receipt["session_id"] != sid or not re.fullmatch(r"refs/scratch/[a-f0-9]+", receipt["ref"]):
            raise ValueError("Invalid scratch receipt")
        token = post(4060, "/v1/mcp/tokens", dispatcher, {
            "session_id": sid, "compartment": project["compartment"], "toolkit": "sandbox",
            "ttl_seconds": 300,
            "allowed_tools": ["create_sandbox", "wait_sandbox", "read_sandbox_artifact", "cancel_sandbox"],
            "sandbox_grant": {"project": project["name"], "repository": repo,
                              "template": resolved["template"], "max_concurrent": 1,
                              "max_cpus": 1, "max_memory_mib": 2048, "network": {"mode": "none"}},
        })["token"]
        base = job["base"]
        if not re.fullmatch("[0-9a-f]{40}", base):
            raise ValueError("Invalid baseline")
        patch = f"ap-{sid}.patch"
        command = f"""set -eu
test "$(git rev-parse HEAD)" = {base}
sh -ec {shlex.quote(job['command'])}
git add -A -- . ':!.agent-plane-identity' ':!.sandbox-token'
git diff --cached --binary --no-renames --no-ext-diff --no-textconv {base} > {patch}
"""
        result = tool(token, "create_sandbox", runtime="exedev", ref=receipt["ref"],
                      resources={"cpus": 1, "memory_mib": 2048}, skip_setup=True,
                      command=command, artifacts=[patch, *job["artifacts"]])
        sandbox = result["sandbox_id"]
        print("Sandbox:", sandbox, file=sys.stderr, flush=True)
        deadline = time.monotonic() + 220
        try:
            while result["status"] in ("starting", "running"):
                if time.monotonic() > deadline:
                    raise TimeoutError("Sandbox deadline exceeded")
                result = tool(token, "wait_sandbox", sandbox_ids=[sandbox],
                              timeout_seconds=10)["sandboxes"][0]
        finally:
            if result["status"] in ("starting", "running"):
                tool(token, "cancel_sandbox", sandbox_id=sandbox)
        if result["status"] != "finished" or result["exit_code"] != 0:
            raise RuntimeError(f"Sandbox {result['status']}, exit {result['exit_code']}")
        files = {}
        for path in [patch, *job["artifacts"]]:
            item = tool(token, "read_sandbox_artifact", sandbox_id=sandbox, path=path)
            data = (base64.b64decode(item["content"], validate=True) if item["encoding"] == "base64"
                    else item["content"].encode())
            if item["path"] != path or hashlib.sha256(data).hexdigest() != item["sha256"]:
                raise ValueError("Artifact digest mismatch")
            files[path] = base64.b64encode(data).decode()
        return {"session": sid, "sandbox": sandbox, "patch": files.pop(patch), "files": files}
    finally:
        post(4060, f"/v1/sessions/{sid}/revoke", dispatcher, {})


if __name__ == "__main__":
    request = json.loads(sys.stdin.buffer.readline())
    print(json.dumps(run(request, sys.stdin.buffer.read())))
