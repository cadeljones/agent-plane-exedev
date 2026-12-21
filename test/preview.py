"""Verify local login and fetch /check.txt through the native preview gateway."""
from http.client import HTTPConnection
import re
import subprocess
import sys

preview = sys.argv[1]
assert re.fullmatch("[a-f0-9]{32}", preview)
host = preview + ".localhost:4084"
headers = {"Host": host, "Origin": "http://" + host,
           "Content-Type": "application/x-www-form-urlencoded"}


def call(path, status, body=None):
    conn = HTTPConnection("127.0.0.1", 4084, timeout=15)
    conn.request("POST" if body else "GET", path, body, headers)
    response = conn.getresponse()
    assert response.status == status, response.status
    cookie = response.getheader("Set-Cookie")
    if cookie:
        headers["Cookie"] = cookie.split(";")[0]
    return response.read().decode()


challenge = re.search("ap preview login " + preview + r" ([a-zA-Z0-9_-]+)", call("/check.txt", 401))[1]
proof = subprocess.check_output(["ap", "preview", "login", preview, challenge]).strip()
call("/.agent-plane/login", 303, b"proof=" + proof)
assert call("/check.txt", 200).strip() == "preview-ok"
print("PASS unauthenticated rejection, operator login and HTTP over mTLS preview tunnel")
