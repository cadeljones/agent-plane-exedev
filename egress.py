"""Per-command HTTPS CONNECT relay. The workload namespace has only loopback."""
import base64
import ctypes
import ipaddress
import json
import os
import re
import selectors
import socket
import threading


def hostname(name):
    return (0 < len(name) <= 253 and not name.split(".")[-1].isdigit()
            and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                    for label in name.split(".")))


class Policy:
    def __init__(self, policy):
        keys = {"allow_hosts", "allow_patterns", "allow_private", "deny_cidrs"}
        if set(policy) != keys | {"mode"} or policy["mode"] not in ("public", "allowlist", "none"):
            raise ValueError()
        for key in keys:
            if not isinstance(policy[key], list) or not all(isinstance(v, str) for v in policy[key]):
                raise ValueError()
        self.mode = policy["mode"]
        self.hosts = set(policy["allow_hosts"])
        patterns = policy["allow_patterns"]
        if (policy["allow_private"] or (self.mode != "allowlist" and (self.hosts or patterns))
                or not all(hostname(h) for h in self.hosts)
                or not all(p.startswith("*.") and "." in p[2:] and hostname(p[2:]) for p in patterns)):
            raise ValueError()
        self.suffixes = tuple(p[1:] for p in patterns)
        self.denied = [ipaddress.ip_network(c, strict=False) for c in policy["deny_cidrs"]]

    def allows(self, host):
        return hostname(host) and (self.mode == "public" or host in self.hosts or host.endswith(self.suffixes))

    def address(self, host):
        if not self.allows(host):
            raise ValueError()
        # Resolve only after checking the name. Connect to the checked numeric
        # IPv4 address, never resolve a second time or follow a private answer.
        for *_, addr in socket.getaddrinfo(host + ".", 443, socket.AF_INET, socket.SOCK_STREAM):
            ip = ipaddress.ip_address(addr[0])
            if (ip.is_global and not ip.is_multicast and not ip.is_reserved
                    and ip not in ipaddress.ip_network("192.0.0.0/24")
                    and not any(ip in block for block in self.denied)):
                return addr
        raise ValueError()


def relay(client, policy, slots):
    with client:
        try:
            client.settimeout(10)
            data = bytearray()
            while b"\r\n\r\n" not in data:
                part = client.recv(4096)
                if not part or len(data) + len(part) > 16384:
                    return
                data.extend(part)
            header, extra = data.split(b"\r\n\r\n", 1)
            match = re.fullmatch(rb"CONNECT ([a-zA-Z0-9.-]+):443 HTTP/1\.[01]", header.split(b"\r\n", 1)[0])
            if not match or extra:
                raise ValueError()
            address = policy.address(match[1].decode("ascii").lower())
            with socket.socket() as remote, selectors.DefaultSelector() as sel:
                remote.settimeout(10)
                remote.connect(address)
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                sel.register(client, selectors.EVENT_READ, remote)
                sel.register(remote, selectors.EVENT_READ, client)
                while events := sel.select(60):
                    for key, _ in events:
                        part = key.fileobj.recv(65536)
                        if not part:
                            return
                        key.data.sendall(part)
        except ValueError:
            client.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
        except OSError:
            pass
        finally:
            slots.release()


def launch(policy):
    # Bind inside the isolated namespace, then return to the VM namespace
    # before dropping privileges for all DNS, policy and connection handling.
    libc = ctypes.CDLL(None, use_errno=True)
    with open("/proc/self/ns/net", "rb") as host, open("/run/netns/ap", "rb") as guest:
        if libc.setns(guest.fileno(), 0):
            raise OSError()
        listener = socket.socket()
        listener.bind(("127.0.0.1", 0))
        listener.listen(32)
        if libc.setns(host.fileno(), 0):
            raise OSError()
    port = listener.getsockname()[1]
    if os.fork() == 0:
        os.setgroups([])
        os.setgid(65534)
        os.setuid(65533)
        for fd in range(3):
            os.dup2(os.open(os.devnull, os.O_RDWR), fd)
        slots = threading.BoundedSemaphore(32)
        while True:
            slots.acquire()
            client, _ = listener.accept()
            threading.Thread(target=relay, args=(client, policy, slots), daemon=True).start()
    listener.close()
    proxy = f"http://127.0.0.1:{port}"
    os.execv("/usr/sbin/ip", ["ip", "netns", "exec", "ap", "runuser", "-u", "nobody", "--",
                              "env", "HTTPS_PROXY=" + proxy, "https_proxy=" + proxy,
                              "python3", "-I", "/opt/ap-helper.py"])


if __name__ == "__main__":
    import sys
    policy = Policy(json.loads(base64.b64decode(sys.argv[2], validate=True)))
    if sys.argv[1] == "run":
        launch(policy)
