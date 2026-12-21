"""Exercise the installed CLI, dispatcher, broker, provisioner and runtime."""
import json
import os
import re
import selectors
import subprocess
import sys
import time

if sys.argv[1:] != ["--live"]:
    sys.exit("Pass --live to spend compute and inference credits")

proc = subprocess.Popen(["ap", "new", "--github", "speedshop/agent-plane", "--harness", "pi",
                         "--interface", "rpc"], stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT, stdin=subprocess.PIPE)
prompt = "Use bash to run `pwd && test -f Cargo.toml && echo source-ok` and report the exact result."
proc.stdin.write((json.dumps(dict(type="prompt", message=prompt)) + "\n").encode())
proc.stdin.flush()
selector = selectors.DefaultSelector()
selector.register(proc.stdout, selectors.EVENT_READ)
end = time.monotonic() + 155
output = b""
try:
    while time.monotonic() < end and selector.select(end - time.monotonic()):
        chunk = os.read(proc.stdout.fileno(), 65536)
        if not chunk:
            break
        output += chunk
        turns = output.count(b'"type":"agent_end"')
        if turns == 1 and prompt:
            prompt = ""
            proc.stdin.write(b'{"type":"prompt","message":"What was the working directory in the previous result? Reply with just that path without using tools."}\n')
            proc.stdin.flush()
        if turns >= 2:
            break
    events = [json.loads(line) for line in output.splitlines() if line.startswith(b"{") and line.endswith(b"}")]
    tools = [e for e in events if e.get("type") == "tool_execution_end"]
    print("Tool output:", [str(e.get("result", {}).get("content"))[:240] for e in tools])
    assert any("/workspace/repo" in str(e) and "source-ok" in str(e) for e in tools)
    replies = [e["messages"][-1] for e in events if e["type"] == "agent_end"]
    assert len(replies) == 2 and all("/workspace/repo" in str(reply) for reply in replies)
    print("PASS native CLI, inference, on-demand workspace and two agent turns")
finally:
    proc.terminate()
    session = re.search(rb"Session: ([0-9a-f]{32})", output)
    if session:
        subprocess.run(["ap", "end", session[1].decode()], check=True)
    else:
        print(output[:250])
