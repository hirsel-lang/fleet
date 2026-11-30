#!/usr/bin/env python3
"""Exercise the native launcher with a local Boat API fixture."""
import argparse
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
import os
import re
from pathlib import Path
import shutil
import signal
import socket
import ssl
import subprocess
import tempfile
import threading

TOKEN = "fixture-only-credential"
REDACTED = "fixture-only-viewer-url"
OWNER = "fixture-only-owner-credential"
DIGEST = "d" * 64
BORROWED_DIGEST = "b" * 64
OWNED = "bx_23456789"
BORROWED = "bx_98765432"
OPERATION = "bdop_" + "a" * 32
SOURCE = Path(__file__).resolve().parent


class Boat(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send_json(self, status, value):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def authorized(self):
        assert self.headers.get("Authorization") == f"Bearer {TOKEN}"
        self.server.requests.append((self.command, self.path))

    def do_GET(self):
        self.authorized()
        if self.path == "/api/v1/me":
            self.send_json(200, {"user": {"id": "fixture-account"}})
        elif self.path == "/api/v1/limits?org=personal":
            self.send_json(200, {
                "canStart": True, "maxActiveSandboxes": 8, "activeSandboxes": 0,
                "starts": {"unlimited": True},
                "machineTypes": [{"type": "default", "available": True}],
                "overagePrices": {"vmHourDollars": 0.036},
            })
        elif self.path in {f"/api/v1/sandboxes/{OWNED}", f"/api/v1/sandboxes/{BORROWED}"}:
            sandbox = self.path.rsplit("/", 1)[-1]
            state = "running"
            if sandbox == OWNED and not self.server.readiness_seen:
                self.server.readiness_seen = True
                state = "provisioning"
            self.send_json(200, {"sandbox": {"id": sandbox, "state": state, "desktopUrl": REDACTED}})
        elif self.path == f"/api/v1/deletion-operations/{OPERATION}":
            self.send_operation(200, self.server.deletion_status)
        else:
            self.send_json(403, {"error": "api_key_sandbox_forbidden", "details": REDACTED})

    def do_PUT(self):
        self.authorized()
        sandbox = self.path.split("/")[4]
        assert sandbox in (OWNED, BORROWED) and self.path.endswith("/files")
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.server.readiness_seen
        assert re.fullmatch(r"/tmp/fleet-[a-f0-9-]{36}\.py", payload["path"])
        assert payload["content"] == (SOURCE.parent / "guest/desktop.py").read_text()
        self.server.uploaded[sandbox] = payload["path"]
        self.send_json(200, {"ok": True})

    def do_POST(self):
        if self.path == "/ocean/boat-owner":
            assert self.headers.get("Authorization") == f"Bearer {OWNER}"
            assert self.headers.get("Origin") == f"https://localhost:{self.server.server_port}"
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            action, digest = next(iter(payload.items()))
            assert digest in (DIGEST, BORROWED_DIGEST)
            slot = self.server.slots[digest]
            if action == "Pair":
                assert (self.server.state / f"guest-{slot}.digest").read_text() == digest
                self.server.paired.add(digest)
            else:
                assert action == "Retire"
                self.server.paired.discard(digest)
            self.send_json(200, {"paired": digest in self.server.paired})
            return
        self.authorized()
        if self.path.endswith("/commands"):
            sandbox = self.path.split("/")[4]
            body = self.rfile.read(int(self.headers["Content-Length"]))
            assert TOKEN.encode() not in body and OWNER.encode() not in body
            command = json.loads(body)["command"]
            assert f"exec python3 {self.server.uploaded[sandbox]} " in command
            assert command.endswith("--display " + (":0" if sandbox == OWNED else ":7"))
            digest = DIGEST if sandbox == OWNED else BORROWED_DIGEST
            self.send_json(200, {"exitCode": 0, "stdout": digest + "\n"})
            return
        assert self.path == "/api/v1/sandboxes?org=personal"
        body = self.rfile.read(int(self.headers["Content-Length"]))
        key = self.headers["Idempotency-Key"].encode()
        journal = (self.server.state / "captain-v1.journal").read_bytes()
        assert body in journal and key in journal
        assert TOKEN.encode() not in journal
        options = json.loads(body)
        assert options["type"] == "default" and options["noEnv"] is True
        assert options["ttlSeconds"] == 600 and "from" not in options
        assert options["labels"]["fleet.slot"] == "0"
        if self.server.refuse_create:
            self.send_json(403, {"error": "api_key_action_forbidden", "details": REDACTED})
        elif self.server.create is None:
            self.server.create = (body, key)
            self.close_connection = True
            self.connection.shutdown(socket.SHUT_RDWR)
            self.server.create_seen.set()
        else:
            assert (body, key) == self.server.create
            self.send_json(202, {"sandbox": {"id": OWNED}})

    def send_operation(self, status, phase):
        self.send_json(status, {"operation": {
            "id": OPERATION, "kind": "sandbox", "targetId": OWNED, "status": phase,
        }})

    def do_DELETE(self):
        self.authorized()
        assert self.path == f"/api/v1/sandboxes/{OWNED}"
        assert self.headers["X-Ascii-Confirm-Delete"] == OWNED
        assert not self.server.paired
        self.send_operation(202, "pending")


def run(hirsel, root):
    package = root / "launcher"
    state = root / "state"
    package.mkdir()
    state.mkdir()
    token = root / "fixture-token"
    token.touch(mode=0o600)
    token.write_text(TOKEN)
    ca = root / "ca.pem"
    ca_key = root / "ca-key.pem"
    csr = root / "localhost.csr"
    cert = root / "cert.pem"
    private_key = root / "key.pem"
    signing = root / "tls.ext"
    signing.write_text("subjectAltName=DNS:localhost\nbasicConstraints=critical,CA:FALSE\n"
                       "keyUsage=critical,digitalSignature,keyEncipherment\n"
                       "extendedKeyUsage=serverAuth\n")
    subprocess.run(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                    "-days", "1", "-subj", "/CN=Captain Fixture CA",
                    "-addext", "basicConstraints=critical,CA:TRUE",
                    "-addext", "keyUsage=critical,keyCertSign",
                    "-keyout", ca_key, "-out", ca], check=True, capture_output=True)
    subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost",
                    "-keyout", private_key, "-out", csr], check=True, capture_output=True)
    subprocess.run(["openssl", "x509", "-req", "-days", "1", "-in", csr, "-CA", ca,
                    "-CAkey", ca_key, "-CAcreateserial", "-extfile", signing, "-out", cert],
                   check=True, capture_output=True)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.set_alpn_protocols(["http/1.1"])
    tls.load_cert_chain(cert, private_key)
    with HTTPServer(("127.0.0.1", 0), Boat) as server:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.state = state
        server.requests = []
        server.create = None
        server.readiness_seen = False
        server.refuse_create = False
        server.deletion_status = "blocked"
        server.paired = set()
        server.uploaded = {}
        server.create_seen = threading.Event()
        server.slots = {DIGEST: 0, BORROWED_DIGEST: 1}
        port = server.server_port
        (state / "harbour-origin").write_text(f"https://localhost:{port}")
        (state / "owner-0.device").write_text(OWNER)
        (state / "owner-1.device").write_text(OWNER)
        for name in ("main.hirsel", "boat.hirsel", "journal.hirsel", "guest.hirsel"):
            shutil.copyfile(SOURCE / name, package / name)
        manifest = (SOURCE / "hirsel.hcfg").read_text()
        manifest = manifest.replace('("main.hirsel", "main")',
                                    '("main.hirsel", "main"), ("fixture.hirsel", "main")')
        (package / "hirsel.hcfg").write_text(manifest)
        (package / "fixture.hirsel").write_text(f"""
pub fn loopback(argv: Args, boat: Secret, dir: Dir, assets: Dir, n: Net, c: Clock, r: Random,
    tasks: Tasks, out: Stdout) -> Result[(), Error] waits {{
    launch_at(argv, boat, dir, assets, n, c, r, tasks, out, "https://localhost:{port}")
}}
""")
        executable = root / "captain"
        # The native resolver is supplied by the Hirsel launcher.
        command = [hirsel, "run", package, "--entry", "hirsel.ai/fleet/captain@1/main/loopback",
                   "--dir", state, "--dir", SOURCE.parent / "guest",
                   "--grant", f"Net=Resolve localhost;Connect 127.0.0.1/32 {port}-{port};Tls localhost {port}-{port} System",
                   "--grant", "Clock", "--grant", "Random", "--grant", "Tasks",
                   "--grant", "Stdout", "--grant", f"Secret:boat=file:{token} to localhost",
                   "-o", executable, "--"]
        env = dict(os.environ, SSL_CERT_FILE=str(ca))
        env.pop("SSL_CERT_DIR", None)

        def launch(*args, ok=True):
            result = subprocess.run([*command, *args], env=env, capture_output=True, text=True)
            output = result.stdout + result.stderr
            assert TOKEN not in output and OWNER not in output and REDACTED not in output, "launcher disclosed fixture data"
            assert (result.returncode == 0) == ok, (args, output)
            return output

        thread = threading.Thread(target=server.serve_forever)
        thread.start()
        try:
            launch("attach", "bx_é234567", "--display", ":0", ok=False)
            launch("attach", BORROWED, "--display", ":0;reboot", ok=False)
            assert not server.requests, "malformed attachment reached the network"
            refused = launch("attach", "bx_aaaaaaaa", "--display", ":0", ok=False)
            assert "Http(403)" in refused, refused
            assert f"owned {OWNED}" in launch("armada", "--ships", "1")
            assert f"borrowed {BORROWED}" in launch("attach", BORROWED, "--display", ":7")
            assert server.paired == {DIGEST, BORROWED_DIGEST}
            first = launch("down", ok=False)
            assert "DeleteBlocked" in first and "deleted 0" in first
            server.deletion_status = "completed"
            assert "deleted 1" in launch("down")
            deletes = [path for method, path in server.requests if method == "DELETE"]
            assert deletes == [f"/api/v1/sandboxes/{OWNED}"], deletes
            posts = [path for method, path in server.requests if method == "POST"
                     and path == "/api/v1/sandboxes?org=personal"]
            assert len(posts) == 2, posts

            (state / "captain-v1.journal").unlink()
            for digest in state.glob("guest-*.digest"):
                digest.unlink()
            server.slots = {DIGEST: 1, BORROWED_DIGEST: 0}
            server.create = None
            server.create_seen.clear()
            assert f"borrowed {BORROWED}" in launch("attach", BORROWED, "--display", ":7")
            assert server.paired == {BORROWED_DIGEST}
            (state / "owner-2.device").write_text(OWNER)
            with subprocess.Popen([*command, "armada", "--ships", "2"], env=env,
                                  stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as interrupted:
                assert server.create_seen.wait(20), "fixture did not accept the first create"
                children = subprocess.check_output(["ps", "-o", "pid=", "--ppid", str(interrupted.pid)],
                                                   text=True).split()
                guests = [pid for pid in children if Path(f"/proc/{pid}/exe").resolve() == executable]
                assert len(guests) == 1, guests
                name = subprocess.check_output(["ps", "-o", "comm=", "-p", guests[0]], text=True).strip()
                assert name == executable.name, name
                guest = os.pidfd_open(int(guests[0]))
                try:
                    signal.pidfd_send_signal(guest, signal.SIGKILL)
                finally:
                    os.close(guest)
            restarted = launch("down")
            assert f"deleted {OWNED}" in restarted and "intended 2 created 1 deleted 1" in restarted
            assert "borrowed 1 unresolved creates 0 owned remaining 0" in restarted
            assert f"detached {BORROWED}" in restarted and not server.paired
            assert [path for method, path in server.requests if method == "DELETE"] == [
                f"/api/v1/sandboxes/{OWNED}", f"/api/v1/sandboxes/{OWNED}",
            ]

            (state / "captain-v1.journal").unlink()
            server.refuse_create = True
            refused = launch("armada", "--ships", "1", ok=False)
            assert "Http(403)" in refused and "unresolved creates 0" in refused, refused
            launch("down")
        finally:
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--hirsel", required=True, type=Path)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="captain-lifecycle-") as scratch:
        run(args.hirsel.resolve(), Path(scratch))
    print("captain lifecycle passed with loopback TLS")


if __name__ == "__main__":
    main()
