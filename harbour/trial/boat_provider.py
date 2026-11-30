#!/usr/bin/env python3
"""Check the native Boat client on a loopback TLS server with disposable credentials."""

import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import secrets
import shutil
import ssl
import subprocess
import tempfile
import threading
import urllib.parse


CLIENT_ID = "fixture-client"
CLIENT_SECRET = "fixture +&=% secret"
CODE = "c o+d&e=%"
REDIRECT = "http://localhost:8080/auth/boat/callback"
ACCESS = "fixture_access"
REFRESH = "fixture +&=% refresh"
ROTATED = "fixture +&=% rotated"


class Provider(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def reply(self, status, data, *, location=None):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        if location is not None:
            self.send_header("Location", location)
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        self.server.calls.append(self.path)
        if self.path == "/.well-known/oauth-authorization-server":
            base = self.server.origin + "/api/box/oauth2/"
            self.reply(
                200,
                {
                    "issuer": "https://boat.dev",
                    "authorization_endpoint": base + "authorize",
                    "token_endpoint": base + "token",
                    "revocation_endpoint": (
                        self.server.origin + "/api/boat/oauth2/revoke"
                        if self.server.mode == "bad-metadata"
                        else base + "revoke"
                    ),
                },
            )
            return
        if self.path == "/api/v1/me" and self.headers.get(
            "Authorization"
        ) == f"Bearer {ACCESS}":
            self.reply(
                200,
                {
                    "user": {
                        "id": "opaque-test-account",
                        "login": "old-login",
                        "displayName": "Émeline",
                    }
                },
            )
            return
        self.reply(403, {"error": "refused"})

    def do_POST(self):
        self.server.calls.append(self.path)
        if self.server.mode == "redirect-token" and self.path == "/api/box/oauth2/token":
            self.reply(302, {}, location=self.server.origin + "/trap")
            return
        if self.headers.get("Content-Type") != "application/x-www-form-urlencoded":
            self.reply(400, {"error": "invalid_request"})
            return
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        form = urllib.parse.parse_qs(raw.decode("ascii"), strict_parsing=True)
        client = {"client_id": [CLIENT_ID], "client_secret": [CLIENT_SECRET]}
        code_form = {
            **client,
            "grant_type": ["authorization_code"],
            "redirect_uri": [REDIRECT],
            "code": [CODE],
            "code_verifier": ["verifier"],
        }
        refresh_form = {
            **client,
            "grant_type": ["refresh_token"],
            "refresh_token": [REFRESH],
        }
        if self.path == "/api/box/oauth2/token" and form in (code_form, refresh_form):
            rotating = form == refresh_form
            self.reply(
                200,
                {
                    "access_token": "rotated_access" if rotating else ACCESS,
                    "refresh_token": ROTATED if rotating else REFRESH,
                    "scope": "account.read" if rotating else "exec account.read",
                    "token_type": "Bearer",
                    "expires_in": 3600,
                },
            )
            return
        if self.path == "/api/box/oauth2/revoke" and form == {"token": [ROTATED]}:
            self.reply(200, {})
            return
        self.reply(400, {"error": "invalid_grant"})


def run(hirsel, package, directory, server):
    public = directory / "public"
    pem = public / "cert.pem"
    digest = hashlib.sha256(pem.read_bytes()).hexdigest()
    port = server.server_port
    network = (
        f"Net=Resolve localhost;Connect 127.0.0.1/32 {port}-{port};"
        f"Tls localhost {port}-{port} Roots=sha256:{digest}"
    )
    executable = directory / "probe"
    env = {
        "PATH": os.environ.get("PATH", os.defpath),
        "TMPDIR": str(directory),
        "HIRSEL_JOBS": os.environ.get("HIRSEL_JOBS", "2"),
        "BOAT_CLIENT_ID": CLIENT_ID,
        "BOAT_CLIENT_SECRET": CLIENT_SECRET,
    }
    command = [
        hirsel,
        "run",
        str(package),
        "-o",
        str(executable),
        "--dir",
        str(public),
        "--grant",
        network,
        "--grant",
        "Env=BOAT_CLIENT_ID",
        "--grant",
        "Tasks",
        "--grant",
        "Clock",
        "--grant",
        "Secret:client_secret=env:BOAT_CLIENT_SECRET to localhost",
        "--grant",
        f"Secret:wrapping_key=file:{directory / 'wrap.key'} wrap",
        "--",
    ]
    discovery = "/.well-known/oauth-authorization-server"
    for mode, calls in (
        (
            "success",
            [discovery, "/api/box/oauth2/token", "/api/v1/me",
             "/api/box/oauth2/token", "/api/box/oauth2/revoke"],
        ),
        ("bad-metadata", [discovery]),
        ("redirect-token", [discovery, "/api/box/oauth2/token"]),
    ):
        server.mode = mode
        server.calls.clear()
        outcome = subprocess.run(
            [*command, server.origin, mode], check=False, env=env, cwd=directory,
            capture_output=True, text=True,
        )
        for sentinel in (CLIENT_SECRET, ACCESS, REFRESH, ROTATED, "rotated_access"):
            if sentinel in outcome.stdout or sentinel in outcome.stderr:
                raise RuntimeError(f"{mode} exposed sensitive response data")
        if outcome.returncode:
            raise RuntimeError(f"{mode} exited {outcome.returncode} after {len(server.calls)} provider requests")
        if server.calls != calls:
            raise RuntimeError(f"{mode} made an unexpected sequence of requests")
        print(f"{mode}: passed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--hirsel", default="hirsel")
    args = parser.parse_args()
    hirsel = shutil.which(args.hirsel)
    if not hirsel:
        parser.error("pinned Hirsel CLI not found")
    source = Path(__file__).resolve().parents[1] / "boat_api"
    with tempfile.TemporaryDirectory(prefix="boat-provider-") as scratch:
        directory = Path(scratch)
        shutil.copytree(source, directory / "boat_api")
        (directory / "hirsel.hcfg").write_text(
            'pkg_v1.Workspace(members: ["boat_api", "boat_api/probe"])\n'
        )
        package = directory / "boat_api" / "probe"
        (directory / "public").mkdir()
        fd = os.open(directory / "wrap.key", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(secrets.token_bytes(32))
        commands = [
            ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
             "-nodes", "-days", "1", "-subj", "/CN=Fleet Disposable Mock CA",
             "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key",
             "-out", "public/cert.pem"],
            ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
             "-nodes", "-subj", "/CN=localhost", "-keyout", "tls.key", "-out", "tls.csr"],
            ["x509", "-req", "-in", "tls.csr", "-CA", "public/cert.pem", "-CAkey", "ca.key",
             "-CAcreateserial", "-days", "1", "-extfile", "extensions", "-out", "tls.pem"],
        ]
        (directory / "extensions").write_text(
            "basicConstraints=critical,CA:FALSE\n"
            "extendedKeyUsage=serverAuth\n"
            "subjectAltName=DNS:localhost\n"
        )
        for command in commands:
            subprocess.run(
                ["openssl", *command], cwd=directory, check=True,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.set_alpn_protocols(["http/1.1"])
        context.load_cert_chain(directory / "tls.pem", directory / "tls.key")
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server:
            server.origin = f"https://localhost:{server.server_port}"
            server.calls = []
            server.socket = context.wrap_socket(server.socket, server_side=True)
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                run(str(Path(hirsel).resolve()), package, directory, server)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    main()
