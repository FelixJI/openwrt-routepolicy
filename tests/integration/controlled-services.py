#!/usr/bin/env python3
"""DNS and HTTP fixtures for an isolated OpenWrt lab, never the host network."""
import argparse
from contextlib import ExitStack
import errno
import json
import os
from pathlib import Path
from queue import SimpleQueue
import re
import socket
import struct
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, HTTPServer


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True,
                        help="existing private directory for test logs and blocked-* markers")
    parser.add_argument("--host-netns", required=True,
                        help="network namespace identity recorded by the launcher before unshare")
    args = parser.parse_args()
    directory = args.directory.resolve(strict=True)
    if not directory.is_dir() or args.directory.is_symlink():
        parser.error("a real existing directory is required")
    if not re.fullmatch(r"net:\[\d+\]", args.host_netns):
        parser.error("invalid host namespace identity")
    if os.readlink("/proc/self/ns/net") == args.host_netns:
        parser.error("refusing to listen in the host network namespace")
    links = json.loads(subprocess.check_output(["ip", "-j", "link"]))
    routes = json.loads(subprocess.check_output(["ip", "-j", "route", "show", "table", "all"]))
    if {link["ifname"] for link in links} != {"lo"} or any(
            route.get("dst") == "default" for route in routes):
        parser.error("the lab namespace must have only loopback and no default route")
    # Bind every listener before starting threads, so missing lab addresses fail visibly.
    with ExitStack() as listeners:
        servers = []
        for address, group in [("198.18.0.1", "default"), ("203.0.114.1", "policy")]:
            for kind in (socket.SOCK_DGRAM, socket.SOCK_STREAM):
                server = listeners.enter_context(socket.socket(socket.AF_INET, kind))
                server.bind((address, 25353))
                if kind == socket.SOCK_STREAM:
                    server.listen(8)
                servers.append((server, group))
        http = listeners.enter_context(open_http_server(directory, ("0.0.0.0", 18080)))
        serve(directory, servers, http)


def record(path, row):
    with path.open("a", encoding="utf-8") as stream:
        stream.write(json.dumps(row) + "\n")


def open_http_server(directory, address):
    class Handler(BaseHTTPRequestHandler):
        timeout = 4

        def do_GET(self):
            row = {"wall": time.time(), "peer": self.client_address,
                   "destination": self.connection.getsockname(), "path": self.path}
            record(directory / "business.jsonl", row)
            payload = (json.dumps(row) + "\n").encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    return HTTPServer(address, Handler)


def serve(directory, listeners, http):
    """Run the bound listeners for one fixture process."""
    lock = threading.Lock()

    def answer(data, group, peer, transport):
        if len(data) < 12 or struct.unpack("!H", data[4:6])[0] != 1:
            return None
        offset, labels = 12, []
        try:
            while data[offset]:
                length = data[offset]
                offset += 1
                if length > 63 or offset + length >= len(data):
                    return None
                labels.append(data[offset:offset + length].decode("ascii"))
                offset += length
            offset += 1
            qtype, qclass = struct.unpack("!HH", data[offset:offset + 4])
        except (IndexError, UnicodeError, struct.error):
            return None
        end = offset + 4
        name = ".".join(labels).lower()
        known = name.endswith(".lab19.test")
        address = "203.0.114.17" if group == "default" or name == "rules.lab19.test" else "203.0.115.18"
        count = int(known and qtype == 1 and qclass == 1)
        blocked = (directory / ("blocked-" + group)).exists()
        with lock:
            record(directory / "dns.jsonl", {"wall": time.time(), "server": group, "transport": transport,
                                            "peer": peer, "name": name, "qtype": qtype,
                                            "answer": address if count else None, "blocked": blocked})
        if blocked:
            return None
        response = data[:2] + struct.pack("!HHHHH", 0x8580 if known else 0x8183, 1, count, 0, 0) + data[12:end]
        if count:
            response += b"\xc0\x0c" + struct.pack("!HHIH", 1, 1, 1200, 4) + socket.inet_aton(address)
        return response

    def udp(server, group):
        while True:
            data, peer = server.recvfrom(4096)
            response = answer(data, group, peer, "udp")
            if response:
                try:
                    server.sendto(response, peer)
                except OSError as error:
                    if error.errno not in (errno.ECONNREFUSED, errno.EHOSTUNREACH, errno.ENETUNREACH):
                        raise

    def receive(client, length):
        data = b""
        while len(data) < length:
            chunk = client.recv(length - len(data))
            if not chunk:
                return None
            data += chunk
        return data

    def tcp(server, group):
        while True:
            client, peer = server.accept()
            with client:
                client.settimeout(4)
                try:
                    size = receive(client, 2)
                    if not size or not 12 <= struct.unpack("!H", size)[0] <= 4096:
                        continue
                    data = receive(client, struct.unpack("!H", size)[0])
                except OSError:
                    continue
                response = answer(data, group, peer, "tcp") if data else None
                if response:
                    try:
                        client.sendall(struct.pack("!H", len(response)) + response)
                    except OSError:
                        continue

    results = SimpleQueue()

    def watch(serve, *args):
        try:
            serve(*args)
        except Exception as error:
            results.put(error)
        else:
            results.put(None)

    workers = []
    for server, group in listeners:
        handler = udp if server.type == socket.SOCK_DGRAM else tcp
        workers.append(threading.Thread(target=watch, args=(handler, server, group), daemon=True))
    workers.append(threading.Thread(target=watch, args=(http.serve_forever,), daemon=True))
    for worker in workers:
        worker.start()
    print("Isolated DNS TCP/UDP and HTTP fixtures ready", flush=True)
    error = results.get()
    if error is not None:
        raise error


if __name__ == "__main__":
    main()
