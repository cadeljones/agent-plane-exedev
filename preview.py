"""One private, full-duplex preview connection inside the workload netns."""
import os
import pathlib
import socket
import sys
import threading
import time


def upload(sock, directory):
    try:
        index = 0
        while True:
            path = directory / str(index)
            if not path.exists():
                time.sleep(.02)
                continue
            data = path.read_bytes()
            path.unlink()
            if not data:
                sock.shutdown(socket.SHUT_WR)
                return
            sock.sendall(data)
            index += 1
    except OSError:
        sock.shutdown(socket.SHUT_RDWR)


with socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=10) as conn:
    conn.settimeout(90)
    threading.Thread(target=upload, args=(conn, pathlib.Path(sys.argv[2])), daemon=True).start()
    while chunk := conn.recv(65536):
        sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
