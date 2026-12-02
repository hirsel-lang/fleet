#!/usr/bin/env python3
"""Boat sign-in and sandbox lifecycle against a loopback TLS mock Boat.

--suite lifecycle runs the Store laws (provided clock, disposable Disk Store,
Store restarts) and then the real processes: a disposable Ocean Place and the
Harbour gateway under the Hirsel launcher, each on an OS-assigned loopback port,
driven through the gateway's HTTP entry. The mock counts provider operations per Boat identity
and never prints a token; every log and the Store volume are scanned for the
sentinel tokens at the end.
"""

import argparse
import base64
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
from contextlib import ExitStack
from types import SimpleNamespace

from browser import Chrome, start
from room_browser import edge
from workspace import gateway_fixture

FLEET = Path(__file__).resolve().parents[2]
CLIENT_ID = "fixture-client"
CLIENT_SECRET = "fixture +&=% client secret"
ISSUER = "https://boat.dev"
SCOPES = "account.read sandbox.read desktop exec sandbox.create sandbox.delete-own"
SENTINEL = "SENTINEL"


class Fail(Exception):
    pass


def check(condition, message):
    if not condition:
        raise Fail(message)


def b64url(raw):
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


class Boat:
    """Provider state shared by the mock's handler threads."""

    def __init__(self):
        self.lock = threading.Lock()
        self.counts = {}
        self.codes = {}
        self.access = {}
        self.refresh = {}
        self.spent_refresh = set()
        self.users = {}
        self.sandboxes = {}
        self.idempotency = {}
        self.operations = {}
        self.capture = None
        self.desktop_cases = {}
        self.modes = {}
        self.next_user = None
        self.authorizations = []
        self.hold_create = threading.Event()
        self.hold_create.set()
        self.hung = set()
        self.release = threading.Event()
        self.serial = 0
        self.paths = []

    def count(self, user, op):
        with self.lock:
            self.counts.setdefault(user, {}).setdefault(op, 0)
            self.counts[user][op] += 1

    def n(self, user, op):
        with self.lock:
            return self.counts.get(user, {}).get(op, 0)

    def once(self, mode):
        with self.lock:
            left = self.modes.get(mode, 0)
            if left:
                self.modes[mode] = left - 1
                return True
            return False

    def arm(self, mode, times=1):
        with self.lock:
            self.modes[mode] = times

    def token(self, kind, user):
        with self.lock:
            self.serial += 1
            # Access tokens are RFC 6750 b64token; refresh tokens are opaque and
            # carry form-reserved characters.
            tail = "" if kind == "access" else " +&=%"
            return f"{SENTINEL}_{kind}_{user}_{self.serial}{tail}"

    def issue(self, user, scopes, lifetime):
        access = self.token("access", user)
        refresh = self.token("refresh", user)
        with self.lock:
            self.access[access] = user
            self.refresh[refresh] = user
        return {"access_token": access, "refresh_token": refresh, "scope": scopes,
                "token_type": "Bearer", "expires_in": lifetime}


class MockServer(http.server.ThreadingHTTPServer):
    def handle_error(self, request, client_address):
        # Dropped replies and aborted TLS sessions are staged faults, not mock bugs.
        if isinstance(sys.exc_info()[1], (ssl.SSLError, ConnectionError)):
            return
        super().handle_error(request, client_address)


def sandbox_receipt(sandbox):
    return {**{k: sandbox[k] for k in ("id", "name", "state", "labels")},
            "desktopAvailable": sandbox.get("desktopAvailable", True)}


class Provider(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    @property
    def boat(self):
        return self.server.boat

    def reply(self, status, data=None, *, location=None):
        raw = b"" if data is None else json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        if location is not None:
            self.send_header("Location", location)
        self.end_headers()
        self.wfile.write(raw)

    def fail(self, status, code):
        # Boat's documented error envelope (docs.boat.dev/api/v1.md#error-model).
        return self.reply(status, {"ok": False, "type": "sandbox.error", "status": status,
                                   "code": code, "message": code,
                                   "error": {"code": code, "message": code, "status": status}})

    def drop(self):
        # The provider acted but its reply is lost.
        self.close_connection = True
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def bearer(self):
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return None
        with self.boat.lock:
            return self.boat.access.get(header[7:])

    def body(self):
        length = int(self.headers.get("Content-Length", "0"))
        return self.rfile.read(length) if length else b""

    def do_GET(self):
        self.boat.paths.append("GET " + self.path.split("?")[0])
        url = urllib.parse.urlsplit(self.path)
        query = urllib.parse.parse_qs(url.query, keep_blank_values=True)
        origin = self.server.origin
        if url.path == "/.well-known/oauth-authorization-server":
            base = origin + "/api/box/oauth2/"
            return self.reply(200, {"issuer": ISSUER, "authorization_endpoint": base + "authorize",
                                    "token_endpoint": base + "token",
                                    "revocation_endpoint": base + "revoke"})
        if url.path == "/api/box/oauth2/authorize":
            one = {k: v[0] for k, v in query.items() if len(v) == 1}
            check(len(one) == len(query), "authorize repeated a parameter")
            check(one.get("client_id") == CLIENT_ID, "authorize client id")
            check(one.get("response_type") == "code", "authorize response type")
            check(one.get("code_challenge_method") == "S256", "authorize without S256 PKCE")
            check(one.get("scope") == SCOPES, "authorize scope")
            check(len(one.get("state", "")) >= 22, "authorize state too short")
            user = self.boat.next_user
            code = f"c o+d&e=% {secrets.token_hex(8)}"
            with self.boat.lock:
                self.boat.codes[code] = {"user": user, "challenge": one["code_challenge"],
                                         "redirect": one["redirect_uri"], "used": False}
                self.boat.authorizations.append(one)
            target = one["redirect_uri"] + "?" + urllib.parse.urlencode(
                {"code": code, "state": one["state"], "iss": ISSUER})
            return self.reply(302, location=target)
        user = self.bearer()
        if user is None:
            return self.fail(401, "unauthorized")
        if url.path == "/api/v1/me":
            self.boat.count(user, "me")
            if self.boat.once("me-drop"):
                return self.drop()
            profile = self.boat.users[user]
            if self.boat.once("me-missing-id"):
                return self.reply(200, {"user": {"login": profile["login"]}})
            return self.reply(200, {"user": {"id": user, "login": profile["login"],
                                             "displayName": profile["display"]}})
        if url.path == "/api/v1/orgs":
            return self.reply(200, {"orgs": [
                {"id": user, "name": "Personal", "type": "personal"},
                {"id": "team", "name": "Test team", "type": "org"},
            ]})
        target = re.fullmatch(r"/api/v1/sandboxes/([^/]+)", url.path)
        if target:
            self.boat.count(user, "sandbox")
            sandbox = self.boat.sandboxes.get(target.group(1))
            org = query.get("org", [""])[0]
            if (not sandbox or sandbox["state"] == "deleted" or user not in sandbox["visible"]
                    or sandbox["org"] != org):
                return self.fail(404, "not_found")
            return self.reply(200, {"sandbox": sandbox_receipt(sandbox)})
        if url.path == "/api/v1/sandboxes":
            self.boat.count(user, "list")
            org = query.get("org", [""])[0]
            rows = [s for s in self.boat.sandboxes.values()
                    if s["org"] == org and user in s["visible"] and s["state"] != "deleted"]
            return self.reply(200, {"sandboxes": [
                sandbox_receipt(s) for s in rows], "pageInfo": {"nextCursor": None}})
        match = re.fullmatch(r"/api/v1/deletion-operations/(bdop_\w+)", url.path)
        if match:
            self.boat.count(user, "poll")
            op = self.boat.operations.get(match.group(1))
            if op is None or op["user"] != user:
                return self.fail(404, "not_found")
            op["polls"] += 1
            status = "completed" if op["polls"] >= 2 else "processing"
            if status == "completed":
                self.boat.sandboxes[op["sandbox"]]["state"] = "deleted"
            return self.reply(200, {"operation": {"id": op["id"], "status": status,
                                                  "kind": "sandbox", "targetId": op["sandbox"]}})
        return self.fail(404, "not_found")

    def do_POST(self):
        self.boat.paths.append("POST " + self.path.split("?")[0])
        url = urllib.parse.urlsplit(self.path)
        raw = self.body()
        if url.path.startswith("/api/box/oauth2/"):
            check(self.headers.get("Content-Type") == "application/x-www-form-urlencoded",
                  "token form content type")
            form = urllib.parse.parse_qs(raw.decode("ascii"), strict_parsing=True,
                                         keep_blank_values=True)
            check(all(len(v) == 1 for v in form.values()), "token form repeated a field")
            form = {k: v[0] for k, v in form.items()}
            if url.path.endswith("/revoke"):
                with self.boat.lock:
                    user = self.boat.refresh.get(form.get("token")) or "unknown"
                self.boat.count(user, "revoke")
                with self.boat.lock:
                    self.boat.refresh.pop(form.get("token"), None)
                return self.reply(200, {})
            if form.get("client_id") != CLIENT_ID or form.get("client_secret") != CLIENT_SECRET:
                self.boat.paths.append("refused:client")
                return self.reply(401, {"error": "invalid_client"})
            if form.get("grant_type") == "authorization_code":
                with self.boat.lock:
                    grant = self.boat.codes.get(form.get("code"))
                    fresh = grant is not None and not grant["used"]
                    if grant is not None:
                        grant["used"] = True
                user = grant["user"] if grant else "unknown"
                self.boat.count(user, "exchange")
                if not fresh or form.get("redirect_uri") != grant["redirect"]:
                    self.boat.paths.append(f"refused:code fresh={fresh} keys={sorted(form)}")
                    return self.reply(400, {"error": "invalid_grant"})
                challenge = b64url(hashlib.sha256(form.get("code_verifier", "").encode()).digest())
                if challenge != grant["challenge"]:
                    self.boat.paths.append("refused:verifier")
                    self.boat.count(user, "bad-verifier")
                    return self.reply(400, {"error": "invalid_grant"})
                tokens = self.boat.issue(user, self.boat.users[user]["scopes"],
                                         self.boat.users[user]["lifetime"])
                if self.boat.once("exchange-drop"):
                    return self.drop()
                return self.reply(200, tokens)
            if form.get("grant_type") == "refresh_token":
                presented = form.get("refresh_token")
                with self.boat.lock:
                    user = self.boat.refresh.pop(presented, None)
                    reused = presented in self.boat.spent_refresh
                    self.boat.spent_refresh.add(presented)
                if user is None:
                    self.boat.count("unknown", "refresh-reuse" if reused else "refresh-unknown")
                    return self.reply(400, {"error": "invalid_grant"})
                self.boat.count(user, "refresh")
                profile = self.boat.users[user]
                return self.reply(200, self.boat.issue(user, profile["scopes"], profile["lifetime"]))
            return self.reply(400, {"error": "unsupported_grant_type"})
        user = self.bearer()
        if user is None:
            return self.fail(401, "unauthorized")
        desktop = re.fullmatch(r"/api/v1/sandboxes/([^/]+)/(desktop|commands)", url.path)
        if desktop:
            target, operation = desktop.groups()
            sandbox = self.boat.sandboxes.get(target)
            org = urllib.parse.parse_qs(url.query).get("org", [""])[0]
            fixture = self.boat.desktop_cases.get(user)
            if (not (fixture or (self.boat.capture and user == "u-alice")) or not sandbox
                    or user not in sandbox["visible"] or sandbox["org"] != org):
                return self.fail(403, "forbidden")
            if operation == "desktop":
                self.boat.count(user, "desktop")
                check(urllib.parse.parse_qs(url.query).get("vnc") == ["1"], "wrong desktop mode")
                if fixture:
                    if sandbox.get("desktop_refusal"):
                        return self.fail(sandbox["desktop_refusal"], "desktop_unavailable")
                    for status in (200, 202):
                        if self.boat.once(f"provision-{status}"):
                            self.boat.count(user, f"provision-{status}")
                            return self.reply(status, {"ok": True, "type": "desktop.provisioning",
                                                       "provisioning": True})
                return self.reply(200, {"ok": True, "type": "desktop.url", "success": True,
                                        "mode": "vnc", "desktopUrl": "https://desktop.invalid"})
            self.boat.count(user, "capture")
            if fixture:
                check(self.boat.n(user, "provision-200") == self.boat.n(user, "provision-202") == 1,
                      "guest bootstrap ran while Boat was still provisioning")
                return self.reply(200, {"ok": True, "type": "command.finished", "success": True,
                                        "timedOut": False, "exitCode": 0, "stderr": "",
                                        "stdout": json.dumps({"helper": fixture, "ticket": "23" * 32})})
            return self.reply(200, self.boat.capture(json.loads(raw)))
        if url.path == "/api/v1/sandboxes":
            org = urllib.parse.parse_qs(url.query).get("org", [""])[0]
            key = self.headers.get("Idempotency-Key", "")
            check(len(key) >= 32, "create without an idempotency key")
            self.boat.count(user, "create-request")
            body = json.loads(raw)
            if self.boat.once("create-limited"):
                return self.fail(429, "rate_limited")
            if self.boat.once("create-in-progress"):
                return self.fail(409, "idempotency_in_progress")
            with self.boat.lock:
                prior = self.boat.idempotency.get((user, org, key))
            if prior is not None:
                if prior["body"] != raw:
                    return self.fail(409, "idempotency_key_reused")
                sandbox = self.boat.sandboxes[prior["id"]]
            else:
                self.boat.count(user, "charged")
                with self.boat.lock:
                    self.boat.serial += 1
                    sid = f"sbx_{self.boat.serial}"
                    sandbox = {"id": sid, "name": body["name"], "state": "running", "org": org,
                               "labels": body.get("labels", {}), "visible": {user}, "owner": user}
                    if user in self.boat.desktop_cases and self.boat.counts[user]["charged"] == 2:
                        sandbox["desktop_refusal"] = 422
                    self.boat.sandboxes[sid] = sandbox
                    self.boat.idempotency[(user, org, key)] = {"id": sid, "body": raw}
            self.boat.hold_create.wait(60)
            if user in self.boat.hung:
                self.boat.release.wait(120)
            if self.boat.once("create-drop"):
                return self.drop()
            return self.reply(202, {"sandbox": {"id": sandbox["id"], "name": sandbox["name"],
                                                "state": "starting", "labels": sandbox["labels"]}})
        return self.fail(404, "not_found")

    def do_DELETE(self):
        self.boat.paths.append("DELETE " + self.path.split("?")[0])
        url = urllib.parse.urlsplit(self.path)
        user = self.bearer()
        if user is None:
            return self.fail(401, "unauthorized")
        match = re.fullmatch(r"/api/v1/sandboxes/([\w-]+)", url.path)
        if not match:
            return self.fail(404, "not_found")
        sid = match.group(1)
        self.boat.count(user, "delete")
        sandbox = self.boat.sandboxes.get(sid)
        if sandbox is None or user not in sandbox["visible"] or sandbox["state"] == "deleted":
            return self.fail(404, "not_found")
        if self.headers.get("X-Ascii-Confirm-Delete") != sid:
            return self.fail(400, "confirmation_required")
        if sandbox["owner"] != user:
            return self.fail(403, "forbidden")
        with self.boat.lock:
            op = next((o for o in self.boat.operations.values() if o["sandbox"] == sid), None)
            if op is None:
                self.boat.serial += 1
                op = {"id": f"bdop_{self.boat.serial}", "sandbox": sid, "user": user, "polls": 0}
                self.boat.operations[op["id"]] = op
        if self.boat.once("delete-drop"):
            return self.drop()
        return self.reply(202, {"operation": {"id": op["id"], "status": "pending",
                                              "kind": "sandbox", "targetId": op["sandbox"]}})


class Browser:
    """One browser profile against the gateway: a cookie jar and fetch metadata."""

    def __init__(self, origin, port):
        self.origin = origin
        self.port = port
        self.cookies = {}
        self.cookie_expiry = {}

    def request(self, method, path, *, body=None, headers=None, same_origin=True):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=60)
        h = {"Host": f"127.0.0.1:{self.port}"}
        if same_origin:
            h["Origin"] = self.origin
            h["Sec-Fetch-Site"] = "same-origin"
        if self.cookies:
            h["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        h.update(headers or {})
        if body is not None and "Content-Type" not in h:
            h["Content-Type"] = "application/x-www-form-urlencoded"
        conn.request(method, path, body=body, headers=h)
        response = conn.getresponse()
        data = response.read()
        set_cookies = response.headers.get_all("Set-Cookie") or []
        for line in set_cookies:
            name, _, rest = line.partition("=")
            value = rest.split(";", 1)[0]
            name = name.strip()
            self.cookies[name] = value
            age = re.search(r";\s*max-age=(\d+)", rest, re.IGNORECASE)
            if age:
                self.cookie_expiry[name] = int(time.time()) + int(age[1])
        conn.close()
        return response.status, response.headers, data, set_cookies

    def session(self):
        status, _, data, _ = self.request("GET", "/auth/session")
        check(status == 200, f"session status {status}")
        return json.loads(data)

    def start(self):
        csrf = self.session()["csrf"]
        status, headers, _, _ = self.request("POST", "/auth/boat/start",
                                             body=urllib.parse.urlencode({"csrf": csrf}))
        check(status == 303, f"start status {status}")
        return headers["Location"]

    def callback(self, url):
        parts = urllib.parse.urlsplit(url)
        status, headers, _, set_cookies = self.request("GET", parts.path + "?" + parts.query,
                                                       same_origin=False)
        check(status == 303, f"callback status {status}")
        return headers["Location"], set_cookies

    def json(self, method, path, payload):
        csrf = self.session()["csrf"]
        status, _, data, _ = self.request(method, path, body=json.dumps(payload).encode(),
                                          headers={"Content-Type": "application/json",
                                                   "X-Fleet-Csrf": csrf})
        return status, (json.loads(data) if data else None)


def authorize(boat, context, url, user):
    """The provider's consent page: returns the callback URL Boat redirects to."""
    boat.next_user = user
    parts = urllib.parse.urlsplit(url)
    conn = http.client.HTTPSConnection("localhost", parts.port, context=context, timeout=30)
    conn.request("GET", parts.path + "?" + parts.query)
    response = conn.getresponse()
    response.read()
    conn.close()
    check(response.status == 302, f"authorize status {response.status}")
    return response.headers["Location"]


def wait_for(predicate, message, timeout=40):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.25)
    raise Fail(message)


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def logged_address(process, log, pattern, what, timeout=60):
    """The address a child prints in its log, once it is listening."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = re.search(pattern, log.read_text(errors="replace"))
        if found:
            return found[1]
        if process.poll() is not None:
            return None
        time.sleep(0.1)
    raise Fail(f"{what} did not report its listener")


def private_file(path, data):
    path.unlink(missing_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as out:
        out.write(data)


class Processes:
    # Each service first binds port 0 and keeps the port it was given across restarts.
    def __init__(self, hirsel, root, origin, mock_port, digest, harbour_port=0):
        self.hirsel = hirsel
        self.root = root
        self.origin = origin
        self.mock_port = mock_port
        self.port = harbour_port
        self.ocean_address = "127.0.0.1:0"
        self.sfu_address = None
        self.digest = digest
        self.ocean = None
        self.harbour = None
        self.sfu = None
        self.fixture = root / "fixture/harbour"
        self.logs = root / "logs"
        self.logs.mkdir(exist_ok=True)
        self.env = {"HOME": str(Path.home()), "PATH": os.environ.get("PATH", os.defpath),
                    "TMPDIR": os.environ.get("TMPDIR", str(root)),
                    "HIRSEL_JOBS": os.environ.get("HIRSEL_JOBS", "2")}
        if "XDG_CACHE_HOME" in os.environ:
            self.env["XDG_CACHE_HOME"] = os.environ["XDG_CACHE_HOME"]

    def build(self, *, media=False):
        gateway_fixture(self.root / "fixture")
        shutil.copytree(FLEET / "web", self.root / "web", dirs_exist_ok=True,
                        ignore=shutil.ignore_patterns("sdk"))
        subprocess.run([self.hirsel, "build", str(FLEET / "harbour/ocean"), "--locked", "--release", "-o",
                        str(self.root / "bin/ocean")], check=True, env=self.env, cwd=FLEET,
                       stdout=subprocess.DEVNULL)
        subprocess.run(self.harbour_build(), check=True, env=self.env, cwd=FLEET,
                       stdout=subprocess.DEVNULL)
        subprocess.run([self.hirsel, "sdk", "ts", str(self.root / "bin/ocean"),
                        "--output", str(self.root / "web/net/sdk/ocean")], check=True,
                       env=self.env, cwd=FLEET, stdout=subprocess.DEVNULL)

        if media:
            subprocess.run([self.hirsel, "build", str(FLEET / "harbour/sfu"), "--locked",
                            "--release", "-o", str(self.root / "bin/sfu")], check=True, env=self.env, cwd=FLEET,
                           stdout=subprocess.DEVNULL)

    def start_sfu(self):
        path = self.logs / "sfu.log"
        path.write_bytes(b"")
        log = open(path, "ab")
        self.sfu = subprocess.Popen([self.root / "bin/sfu", "127.0.0.1:0", "127.0.0.1",
            "127.0.0.1", "127.0.0.1", "0", "0", "--origin", self.origin], env=self.env, cwd=self.root,
            stdout=log, stderr=log)
        self.sfu_address = logged_address(self.sfu, path, r"SFU listening (\S+)", "sfu")
        if self.sfu_address is None:
            raise Fail(f"sfu exited {self.sfu.returncode}")

    def start_ocean(self):
        path = self.logs / "ocean.log"
        for attempt in range(2):
            mark = path.stat().st_size if path.exists() else 0
            log = open(path, "ab")
            self.ocean = subprocess.Popen([str(self.root / "bin/ocean"), "--listen",
                                           self.ocean_address, "--origin", self.origin], cwd=self.root,
                                          env=self.env, stdout=log, stderr=log)
            deadline = time.monotonic() + 60
            while self.ocean.poll() is None and time.monotonic() < deadline:
                found = re.search(rb"Ocean listening (\S+)", path.read_bytes()[mark:])
                if found:
                    self.ocean_address = found[1].decode()
                    return
                time.sleep(0.1)
            status = self.ocean.poll()
            if status == 78 and attempt == 0:
                log.write(b"Ocean mock fixture starting one standalone install\n")
                log.flush()
                subprocess.run([str(self.root / "bin/ocean"), "--hirsel-install"], cwd=self.root,
                               env=self.env, check=True, stdout=log, stderr=log)
                continue
            raise Fail(f"ocean did not listen (status {status})")

    def harbour_build(self):
        net = (f"Net=Listen 127.0.0.1/32 1-65535;Connect 127.0.0.1/32 1-65535;Resolve localhost;"
               f"Tls localhost 1-65535 Roots=sha256:{self.digest}")
        return [self.hirsel, "build", str(self.fixture), "--locked", "-o", str(self.root / "bin/harbour"),
                "--dir", str(self.root / "web"),
                "--dir", str(self.root / "ocean-volume/harbour-private"),
                "--grant", net, "--grant", "Clock", "--grant", "Tasks", "--grant", "Random",
                "--grant", "Stdout", "--grant", "Stderr", "--grant", "Env=BOAT_CLIENT_ID",
                "--grant", "Secret:client_secret=env:BOAT_CLIENT_SECRET to localhost",
                "--grant", f"Secret:wrapping_key=file:{self.root / 'boat-wrap.key'} wrap"]

    def start_harbour(self):
        env = dict(self.env, BOAT_CLIENT_ID=CLIENT_ID, BOAT_CLIENT_SECRET=CLIENT_SECRET)
        path = self.logs / "harbour.log"
        mark = path.stat().st_size if path.exists() else 0
        log = open(path, "ab")
        # Native DNS needs the launcher, so Harbour starts under hirsel run. Without an SFU
        # its media peer is a closed port.
        command = self.harbour_build()
        command[1] = "run"
        command += ["--", str(self.port), self.ocean_address,
                    self.sfu_address or f"127.0.0.1:{free_port()}",
                    "--origin", self.origin, "--boat-mock", f"https://localhost:{self.mock_port}"]
        self.harbour = subprocess.Popen(command, cwd=self.root, env=env,
                                        stdout=log, stderr=log)
        deadline = time.monotonic() + 600
        while time.monotonic() < deadline:
            if self.harbour.poll() is not None:
                raise Fail(f"harbour exited {self.harbour.returncode}")
            found = re.search(rb"^LISTEN 127\.0\.0\.1:(\d+)$", path.read_bytes()[mark:], re.M)
            if found:
                self.port = int(found[1])
                return
            time.sleep(0.2)
        raise Fail("harbour did not listen")

    @staticmethod
    def stop(process, name):
        if process is None or process.poll() is not None:
            return
        comm = subprocess.run(["ps", "-o", "comm=", "-p", str(process.pid)], capture_output=True,
                              text=True).stdout.strip()
        check(comm in (name, "hirsel", "harbour", "ocean"), f"unexpected process {comm}")
        process.kill()
        process.wait()

    def kill_harbour(self):
        # The launcher runs the program as a child; kill the whole group it started.
        self.stop_tree(self.harbour)
        self.harbour = None

    def stop_tree(self, process):
        if process is None or process.poll() is not None:
            return
        children = subprocess.run(["pgrep", "-P", str(process.pid)], capture_output=True,
                                  text=True).stdout.split()
        for child in children:
            comm = subprocess.run(["ps", "-o", "comm=", "-p", child], capture_output=True,
                                  text=True).stdout.strip()
            if comm in ("harbour", "place", "ocean"):
                os.kill(int(child), 9)
        process.kill()
        process.wait()

    def kill_ocean(self):
        self.stop_tree(self.ocean)
        self.ocean = None

    def close(self):
        self.kill_harbour()
        self.kill_ocean()
        if self.sfu is not None:
            if self.sfu.poll() is None:
                assert subprocess.check_output(["ps", "-o", "comm=", "-p", str(self.sfu.pid)],
                                               text=True).strip() == "sfu"
                self.sfu.terminate()
            self.sfu.wait()


def provision(root, pem):
    for d in ("ocean-config", "ocean-volume/harbour-private", "web", "bin", "keys"):
        (root / d).mkdir(parents=True, exist_ok=True)
    for d in ("ocean-config", "ocean-volume", "ocean-volume/harbour-private"):
        (root / d).chmod(0o700)
    config = root / "ocean-config"
    private = root / "ocean-volume/harbour-private"
    gateway = secrets.token_bytes(32)
    private_file(config / "world.token", secrets.token_bytes(32))
    private_file(config / "gateway.token", gateway)
    private_file(private / "gateway.token", gateway)
    private_file(private / "boat-mock.pem", pem)
    private_file(root / "boat-wrap.key", secrets.token_bytes(32))
    # The gateway signs Place credentials; Ocean holds only the public key.
    subprocess.run(["openssl", "genpkey", "-algorithm", "ed25519", "-outform", "DER", "-out",
                    str(root / "keys/place.der")], check=True, stdout=subprocess.DEVNULL)
    der = (root / "keys/place.der").read_bytes()
    public = subprocess.run(["openssl", "pkey", "-inform", "DER", "-in", str(root / "keys/place.der"),
                             "-pubout", "-outform", "DER"], check=True, capture_output=True).stdout
    private_file(private / "place.key", der)
    private_file(config / "place.pub", public[-32:])
    (root / "keys/place.der").unlink()


def mock_tls(root):
    (root / "tls").mkdir()
    (root / "tls/extensions").write_text(
        "basicConstraints=critical,CA:FALSE\nextendedKeyUsage=serverAuth\n"
        "subjectAltName=DNS:localhost\n")
    for command in (
        ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days",
         "1", "-subj", "/CN=Fleet Disposable Boat CA", "-addext",
         "basicConstraints=critical,CA:TRUE", "-keyout", "ca.key", "-out", "ca.pem"],
        ["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-subj",
         "/CN=localhost", "-keyout", "tls.key", "-out", "tls.csr"],
        ["x509", "-req", "-in", "tls.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
         "-days", "1", "-extfile", "extensions", "-out", "tls.pem"],
    ):
        subprocess.run(["openssl", *command], cwd=root / "tls", check=True,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    return (root / "tls/ca.pem").read_bytes()


def tls_contexts(root):
    server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.set_alpn_protocols(["http/1.1"])
    server.load_cert_chain(root / "tls/tls.pem", root / "tls/tls.key")
    client = ssl.create_default_context(cafile=str(root / "tls/ca.pem"))
    return server, client, (root / "tls/ca.pem").read_bytes()


def store_laws(hirsel):
    outcome = subprocess.run([hirsel, "test", "-j", "2", str(FLEET / "harbour/ocean")], cwd=FLEET,
                             capture_output=True, text=True)
    summary = [line for line in outcome.stdout.splitlines() + outcome.stderr.splitlines()
               if line.startswith(("pass ", "fail ", "test result"))]
    for line in summary:
        print("  " + line)
    check(outcome.returncode == 0, "Store account laws failed")


def prepare(hirsel):
    print("store laws (provided clock, disposable Disk Store, Store restart)", flush=True)
    store_laws(hirsel)
    root = Path(tempfile.mkdtemp(prefix="boat-oauth-", dir=os.environ.get("TMPDIR")))
    pem = mock_tls(root)
    provision(root, pem)
    # The lifecycle drives the gateway directly; this origin only names the page.
    origin = f"http://localhost:{free_port()}"
    print("building ocean and harbour", flush=True)
    Processes(hirsel, root, origin, 0, hashlib.sha256(pem).hexdigest()).build()
    return root, origin


# Logs each /auth/ request the page makes and whether the page showed a signed-in
# account when it made it.
AUTH_REQUESTS = """
window.__auth = [];
const pageFetch = window.fetch;
window.fetch = function (input, init) {
  const path = new URL(String(input?.url ?? input), location.href).pathname;
  if (path.startsWith('/auth/'))
    window.__auth.push({ path, signedIn: !!document.body?.classList.contains('signed-in') });
  return pageFetch.call(this, input, init);
};
"""


def pushed_sign_out(chrome, origin, account):
    """A sign-out committed by another client reaches the open page before the page asks."""
    chrome.call("POST", "/goog/cdp/execute", {"cmd": "Page.addScriptToEvaluateOnNewDocument",
                                              "params": {"source": AUTH_REQUESTS}})
    chrome.go(origin + "/blank.html")
    for name, value in account.cookies.items():
        chrome.call("POST", "/cookie", {"cookie": {
            "name": name, "value": value, "path": "/", "httpOnly": True, "sameSite": "Lax",
            "expiry": account.cookie_expiry[name]}})
    view = account.session()
    chrome.go(origin + "/")
    chrome.call("POST", "/timeouts", {"script": 60000})
    chrome.wait_js("document.body.classList.contains('signed-in') && "
                   f"document.querySelector('#captain')?.textContent === {json.dumps(view['name'])}")
    mark = chrome.evaluate("return window.__auth.length")
    status, body = account.json("POST", "/auth/boat/disconnect", {})
    check(status == 200 and not body["signed_in"], f"frank disconnect gave {status}")
    chrome.call("POST", "/timeouts", {"script": 10000})
    try:
        chrome.wait_js("!document.body.classList.contains('signed-in')")
    except RuntimeError as error:
        raise Fail(f"the page still shows the account 10 s after its sign-out: {error}")
    asked = [r["path"] for r in chrome.evaluate("return window.__auth")[mark:] if r["signedIn"]]
    check(not asked, f"the page asked {asked} before showing its sign-out")


def lifecycle(root, origin, started=None, signed_in=None, capture=None, pixels=None, revoked=None,
              harbour_port=0, page=None, desktop_browser=None):
    boat = Boat()
    boat.capture = capture
    boat.users = {
        "u-alice": {"login": "alice", "display": "Émeline", "scopes": SCOPES, "lifetime": 3600},
        "u-bob": {"login": "bob", "display": "ÉMELINE", "scopes": SCOPES, "lifetime": 3600},
        "u-carol": {"login": "carol", "display": "Carol", "scopes": SCOPES, "lifetime": 3600},
        "u-dave": {"login": "dave", "display": "Dave", "scopes": SCOPES, "lifetime": 121},
        "u-erin": {"login": "erin", "display": "Erin", "scopes": SCOPES, "lifetime": 3600},
        "u-frank": {"login": "frank", "display": "Frank", "scopes": SCOPES, "lifetime": 3600},
        "u-grace": {"login": "grace", "display": "Grace", "scopes": SCOPES, "lifetime": 3600},
        "u-heidi": {"login": "heidi", "display": "Heidi", "scopes": SCOPES, "lifetime": 3600},
        "u-iris": {"login": "iris", "display": "Iris", "scopes": SCOPES, "lifetime": 3600},
        "u-jane": {"login": "jane", "display": "Jane", "scopes": SCOPES, "lifetime": 3600},
    }
    server_tls, client_tls, pem = tls_contexts(root)
    httpd = MockServer(("127.0.0.1", 0), Provider)
    httpd.daemon_threads = True
    httpd.boat = boat
    httpd.origin = f"https://localhost:{httpd.server_port}"
    httpd.socket = server_tls.wrap_socket(httpd.socket, server_side=True)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    procs = Processes(os.environ["BOAT_OAUTH_HIRSEL"], root, origin, httpd.server_port,
                      hashlib.sha256(pem).hexdigest(), harbour_port)
    port = None
    passed = []

    def law(name):
        passed.append(name)
        print(f"  pass {name}", flush=True)

    def sign_in(user, browser=None):
        b = browser or Browser(origin, port)
        location, cookies = b.callback(authorize(boat, client_tls, b.start(), user))
        check(location == "/" and cookies, f"sign-in for {user} landed on {location}")
        return b

    try:
        procs.start_ocean()
        if capture:
            procs.start_sfu()
        procs.start_harbour()
        port = procs.port
        if started is not None:
            started(procs)
        print("lifecycle", flush=True)

        # Sign-in with reserved characters in the code, secret and tokens.
        alice = sign_in("u-alice")
        view = alice.session()
        check(view["signed_in"] and view["ship"] is not None, "alice is not signed in")
        check(boat.n("u-alice", "exchange") == 1 and boat.n("u-alice", "me") == 1,
              "alice's ceremony made unexpected provider calls")
        law("ceremony with PKCE and reserved form characters signs in once")

        if page is not None:
            page(sign_in("u-iris"))
            law("a server-side sign-out reaches the open page without a request")

        # Duplicate and raced callbacks never mint a second session.
        b = Browser(origin, port)
        url = authorize(boat, client_tls, b.start(), "u-erin")
        results = []
        racers = [threading.Thread(target=lambda: results.append(b.callback(url)))
                  for _ in range(3)]
        for t in racers:
            t.start()
        for t in racers:
            t.join()
        landed = [r for r in results if r[0] == "/"]
        check(len(landed) == 1, f"raced callbacks landed {len(landed)} times")
        check(boat.n("u-erin", "exchange") == 1, "a raced callback exchanged the code twice")
        location, cookies = b.callback(url)
        check(location != "/" and not cookies, "a replayed callback minted a session")
        law("duplicate and raced callbacks mint one session")

        # Swapped browsers: the victim's callback delivered to another browser.
        victim = Browser(origin, port)
        attacker = Browser(origin, port)
        attacker.session()
        url = authorize(boat, client_tls, victim.start(), "u-carol")
        location, cookies = attacker.callback(url)
        check(location != "/" and not cookies, "a swapped browser was signed in")
        location, cookies = victim.callback(url)
        check(location != "/" and not cookies, "a state spent by a swapped browser was reused")
        check(boat.n("u-carol", "exchange") == 0, "a swapped callback reached the token endpoint")
        law("swapped browser spends the state without an exchange")

        # Bad issuer, denied consent and an unknown state.
        b = Browser(origin, port)
        url = authorize(boat, client_tls, b.start(), "u-carol")
        bad = url.replace("iss=https%3A%2F%2Fboat.dev", "iss=https%3A%2F%2Fevil.example")
        check(bad != url, "callback carried no iss")
        location, _ = b.callback(bad)
        check(location != "/", "bad issuer accepted")
        location, _ = b.callback(url)
        check(location != "/", "state reused after a bad issuer")
        url = authorize(boat, client_tls, b.start(), "u-carol")
        state = urllib.parse.parse_qs(urllib.parse.urlsplit(url).query)["state"][0]
        location, _ = b.callback(f"/auth/boat/callback?error=access_denied&state={state}")
        check(location == "/?boat=denied", f"denied consent landed on {location}")
        location, _ = b.callback(url)
        check(location != "/", "state reused after denial")
        location, _ = b.callback("/auth/boat/callback?code=x&state=" + "A" * 43)
        check(location != "/", "unknown state accepted")
        check(boat.n("u-carol", "exchange") == 0, "refused callbacks reached the token endpoint")
        law("bad issuer, denial and unknown state never exchange")

        # A lost code reply requires a new ceremony.
        boat.arm("exchange-drop")
        b = Browser(origin, port)
        url = authorize(boat, client_tls, b.start(), "u-carol")
        location, cookies = b.callback(url)
        check(location != "/" and not cookies, "a lost exchange reply signed in")
        location, _ = b.callback(url)
        check(location != "/", "a lost exchange reply's state was reused")
        check(boat.n("u-carol", "exchange") == 1, "a lost code reply was retried")
        sign_in("u-carol", b)
        law("lost code reply needs a new ceremony")

        # A /me reply without user.id cannot claim a captain.
        boat.arm("me-missing-id")
        b = Browser(origin, port)
        location, cookies = b.callback(authorize(boat, client_tls, b.start(), "u-alice"))
        check(location != "/" and not cookies, "a reply without user.id signed in")
        check(not b.session()["signed_in"], "a reply without user.id produced a session")
        law("missing user.id claims nothing")

        # Same Boat user on another browser: same captain. A Unicode-colliding name gets its own.
        phone = sign_in("u-alice")
        check(phone.session()["ship"] == view["ship"], "one Boat user got two captains")
        bob = sign_in("u-bob")
        bob_view = bob.session()
        check(bob_view["ship"] != view["ship"] and bob_view["name"] != view["name"],
              "a colliding display name took an existing captain")
        law("one captain per Boat user; colliding names stay distinct")

        # Place credential: owner-only, CSRF-fenced.
        status, _, _, _ = alice.request("POST", "/auth/place-credential", body=b"")
        check(status == 403, f"place credential without CSRF gave {status}")
        status, _, _, _ = Browser(origin, port).request(
            "POST", "/auth/place-credential", body=b"", headers={"X-Fleet-Csrf": "AAAA"})
        check(status in (401, 403), f"anonymous place credential gave {status}")
        status, body = alice.json("POST", "/auth/place-credential", {})
        check(status == 200 and body["credential"].count(".") == 2, "place credential refused")
        status, _, _, _ = alice.request("POST", "/boat/create", body=b'{"org":"personal"}',
                                        headers={"Content-Type": "application/json",
                                                 "Origin": "https://evil.example",
                                                 "X-Fleet-Csrf": alice.session()["csrf"]})
        check(status == 403, f"cross-origin create gave {status}")
        law("credential and paid actions need origin and CSRF")

        # Two tabs, two orgs, a lost 202 and a 409 in progress: one charged sandbox.
        boat.arm("create-drop")
        boat.arm("create-in-progress")
        results = []
        tabs = [threading.Thread(target=lambda org=org: results.append(
            alice.json("POST", "/boat/create", {"org": org, "environment": "trial"}))) for org in ("personal", "team")]
        for t in tabs:
            t.start()
        for t in tabs:
            t.join()
        check(all(s == 202 for s, _ in results), f"create replies {[s for s, _ in results]}")
        bound = wait_for(lambda: (lambda v: v if v.get("phase") == "bound" else None)(
            alice.session()), "alice's sandbox never bound", timeout=60)
        check(boat.n("u-alice", "charged") == 1, "two tabs charged two sandboxes")
        check(boat.n("u-alice", "create-request") >= 3, "the lost 202 and 409 were not retried")
        keys = {k for (u, _, k) in boat.idempotency if u == "u-alice"}
        check(len(keys) == 1, "the create retried with a new idempotency key")
        check(bound["org"] in ("personal", "team"), "bound to an unknown org")
        alice_target = bound["target"]
        law("two tabs, two orgs, lost 202 and 409 in progress charge one sandbox")
        if signed_in is not None:
            signed_in(alice, view)
        if pixels is not None:
            pixels(alice)

        def bound_view(browser):
            return (lambda v: v if v.get("phase") == "bound" else None)(browser.session())

        # One captain's provider never answers; another captain's create is not held up.
        frank = sign_in("u-frank")
        grace = sign_in("u-grace")
        boat.hung.add("u-frank")
        status, _ = frank.json("POST", "/boat/create", {"org": "personal"})
        check(status == 202, f"frank create gave {status}")
        wait_for(lambda: boat.n("u-frank", "create-request") >= 1,
                 "frank's create never reached Boat")
        began = time.monotonic()
        status, _ = grace.json("POST", "/boat/create", {"org": "personal"})
        check(status == 202, f"grace create gave {status}")
        wait_for(lambda: bound_view(grace), "grace never bound behind a hung captain", timeout=60)
        waited = time.monotonic() - began
        check(waited < 5, f"a hung captain delayed another captain's create by {waited:.1f} s")
        check(bound_view(frank) is None, "the hung create bound")
        boat.hung.clear()
        boat.release.set()
        wait_for(lambda: bound_view(frank), "frank never bound after Boat answered", timeout=60)
        check(boat.n("u-frank", "charged") == 1, "retries of a hung create charged twice")
        law("a provider that hangs for one captain does not delay another's step")

        # A step waiting on a provider rate limit when both processes die runs once afterwards.
        heidi = sign_in("u-heidi")
        boat.arm("create-limited")
        status, _ = heidi.json("POST", "/boat/create", {"org": "personal"})
        check(status == 202, f"heidi create gave {status}")
        wait_for(lambda: boat.n("u-heidi", "create-request") == 1,
                 "heidi's create never reached Boat")
        procs.kill_harbour()
        procs.kill_ocean()
        procs.start_ocean()
        procs.start_harbour()
        if started is not None:
            started(procs)
        wait_for(lambda: bound_view(heidi), "heidi's pending create did not run after restarts",
                 timeout=60)
        check(boat.n("u-heidi", "create-request") == 2 and boat.n("u-heidi", "charged") == 1,
              f"a pending create ran {boat.n('u-heidi', 'create-request') - 1} times after restarts")
        law("after a restart every pending step still runs exactly once")

        # Gateway crash while a create is outstanding, then an Ocean restart.
        erin = sign_in("u-erin")
        boat.hold_create.clear()
        status, _ = erin.json("POST", "/boat/create", {"org": "personal"})
        check(status == 202, f"erin create gave {status}")
        wait_for(lambda: boat.n("u-erin", "charged") == 1, "erin's create never reached Boat")
        procs.kill_harbour()
        boat.hold_create.set()
        procs.kill_ocean()
        procs.start_ocean()
        procs.start_harbour()
        if started is not None:
            started(procs)
        bound = wait_for(lambda: (lambda v: v if v.get("phase") == "bound" else None)(
            erin.session()), "erin's create did not recover after restarts", timeout=60)
        check(boat.n("u-erin", "charged") == 1, "a crash charged a second sandbox")
        reopened = alice.session()
        check(reopened["target"] == alice_target and reopened["ship"] == view["ship"],
              "a restart lost alice's captain or binding")
        law("gateway crash mid-create and Store restart replay one frozen create")

        # Borrowed target survives disconnect; owned target is deleted once, forged labels ignored.
        boat.sandboxes["sbx_lent"] = {"id": "sbx_lent", "name": "lent", "state": "running",
                                      "org": "personal", "labels": {}, "visible": {"u-carol"},
                                      "owner": "u-carol"}
        boat.sandboxes["sbx_forged"] = {
            "id": "sbx_forged", "name": "forged", "state": "running", "org": bound["org"],
            "labels": {"fleet.intent": "forged"}, "visible": {"u-erin"}, "owner": "u-erin"}
        carol = sign_in("u-carol")
        status, body = carol.json("POST", "/boat/attach", {"org": "personal", "id": "sbx_nope"})
        check(status == 403, f"attaching an invisible sandbox gave {status}")
        status, body = carol.json("POST", "/boat/attach", {"org": "personal", "id": "sbx_lent"})
        check(status == 200 and body["provenance"] == "borrowed", f"attach gave {status}")
        boat.arm("delete-drop")
        retired = (("u-carol", carol, "detached"), ("u-erin", erin, "deleted"),
                   ("u-alice", alice, "deleted"))
        if revoked is not None:
            revoked[0]()
        for who, b, _ in retired:
            status, body = b.json("POST", "/auth/boat/disconnect", {})
            check(status == 200 and not body["signed_in"], f"{who} disconnect gave {status}")
            check(body["cleanup"] == {"state": "pending", "provider_revoked": False},
                  f"{who} guest session lost the outstanding cleanup receipt")
        wait_for(lambda: all(boat.n(who, "revoke") == 1 for who, _, _ in retired),
                 "disconnect cleanup never revoked", timeout=60)
        check(boat.sandboxes["sbx_lent"]["state"] == "running", "a borrowed sandbox was deleted")
        check(boat.sandboxes["sbx_forged"]["state"] == "running", "a forged label was deleted")
        check(boat.sandboxes[bound["target"]]["state"] == "deleted", "the owned sandbox remains")
        check(boat.sandboxes[alice_target]["state"] == "deleted", "the captured owned sandbox remains")
        check(boat.n("u-carol", "delete") == 0, "a borrowed target received a delete")
        check(boat.n("u-erin", "charged") == 1, "cleanup created a sandbox")
        for _, browser, state in retired:
            wait_for(lambda: browser.session()["cleanup"] == {"state": state, "provider_revoked": True},
                     f"guest session did not confirm {state} and provider revoke")
        check(not Browser(origin, port).session()["cleanup"], "cleanup leaked into a fresh session")
        status, _ = erin.json("POST", "/boat/create", {"org": "personal"})
        check(status == 401, f"create after disconnect gave {status}")
        law("disconnect deletes only the owned sandbox, then revokes")
        if revoked is not None:
            revoked[1]()

        # POST /boat/connect re-attaches an existing Fleet sandbox directly, or auto-creates one.
        boat.sandboxes["sbx_runner"] = {
            "id": "sbx_runner", "name": "hirsel-runner-base", "state": "running",
            "desktopAvailable": False, "org": "personal",
            "labels": {"fleet.intent": "leftover"}, "visible": {"u-bob", "u-jane"},
            "owner": "u-bob",
        }
        boat.sandboxes["sbx_fleet_existing"] = {
            "id": "sbx_fleet_existing", "name": "fleet-existing", "state": "running",
            "org": "personal", "labels": {"fleet.intent": "existing"}, "visible": {"u-bob"},
            "owner": "u-bob",
        }
        status, body = bob.json("POST", "/boat/connect", {})
        check(status == 200 and body["target"] == "sbx_fleet_existing" and body["provenance"] == "borrowed",
              f"bob /boat/connect did not reattach existing Fleet sandbox: {status}")
        status2, body2 = bob.json("POST", "/boat/connect", {})
        check(status2 == 200 and body2["target"] == "sbx_fleet_existing",
              f"repeated /boat/connect changed binding: {status2}")
        check(boat.n("u-bob", "charged") == 0, "reattaching existing Fleet sandbox charged a create")
        law("POST /boat/connect reattaches an existing Fleet sandbox idempotently without creating")

        jane = sign_in("u-jane")
        status, _ = jane.json("POST", "/boat/connect", {})
        check(status == 202, f"connect attached a runner without a desktop ({status})")
        first = wait_for(lambda: bound_view(jane), "connect never created a desktop")["target"]
        check(first != "sbx_runner" and boat.sandboxes[first]["labels"].get("fleet.intent"),
              "connect did not create a Fleet sandbox")
        law("connect skips a running headless sandbox even when it carries a Fleet label")

        if desktop_browser is not None:
            boat.desktop_cases["u-jane"] = hashlib.sha256(
                (root / "web/guest/desktop.py").read_bytes()).hexdigest()
            boat.sandboxes[first]["state"] = "deleted"
            desktop_browser.go(origin + "/blank.html")
            for name, value in jane.cookies.items():
                desktop_browser.call("POST", "/cookie", {"cookie": {
                    "name": name, "value": value, "path": "/", "httpOnly": True}})
            desktop_browser.go(origin + "/")
            failed = wait_for(lambda: (v := jane.session())["phase"] == "retry" and v,
                              "the second stale target never reached Retry")
            replacement = failed["target"]
            check(replacement and replacement != first, "deleted binding never re-provisioned")
            desktop_browser.wait_js("!document.getElementById('phase-retry').hidden")
            log = (procs.logs / "harbour.log").read_text()
            check(f"sandbox={first} refused http 404" in log
                  and f"sandbox={replacement} refused http 422" in log,
                  "desktop failures lost the sandbox or provider HTTP status")
            check(boat.n("u-jane", "charged") == 2, "stale binding charged more than one replacement")
            law("deleted binding is replaced once and a second stale target offers Retry")

            boat.arm("provision-200")
            boat.arm("provision-202")
            desktop_browser.evaluate("document.getElementById('phase-retry').click()")
            wait_for(lambda: boat.n("u-jane", "capture") > 0, "Retry never reached guest bootstrap")
            last = jane.session()["target"]
            check(last not in (first, replacement) and boat.n("u-jane", "charged") == 3,
                  "Retry did not provision exactly one fresh desktop")
            check(f"sandbox={last} provisioning http 202" in (procs.logs / "harbour.log").read_text(),
                  "accepted provisioning response lost its HTTP status")
            law("Retry starts a new desktop and both provisioning responses reach capture")

        # Near-expiry tokens rotate once; a reduced scope stops paid actions.
        dave = sign_in("u-dave")
        boat.users["u-dave"]["scopes"] = "account.read sandbox.read desktop exec"
        wait_for(lambda: boat.n("u-dave", "refresh") >= 1, "dave's token never rotated")
        time.sleep(2)
        check(boat.n("unknown", "refresh-reuse") == 0, "a spent refresh token was reused")
        view = wait_for(lambda: (lambda v: v if not v["create"] else None)(dave.session()),
                        "reduced scope still allows create")
        status, _ = dave.json("POST", "/boat/create", {"org": "personal"})
        check(status in (403, 409), f"create without scope gave {status}")
        check(boat.n("u-dave", "create-request") == 0, "a paid action followed scope loss")
        law("rotation is single-use and scope loss stops paid actions")
    except (Fail, AssertionError, RuntimeError):
        print("  provider paths: " + " ".join(boat.paths[-12:]), flush=True)
        print(f"  mock provider call counts: {boat.counts}", flush=True)
        raise
    finally:
        procs.close()
        httpd.shutdown()
        sentinels = [CLIENT_SECRET.encode(), SENTINEL.encode()]
        for b_list in (boat.access, boat.refresh):
            sentinels += [t.encode() for t in b_list]
        leaked = []
        for path in root.rglob("*"):
            if path.is_file() and "tls" not in path.parts and path.name != "boat-wrap.key":
                data = path.read_bytes()
                if any(s in data for s in sentinels):
                    leaked.append(str(path.relative_to(root)))
        if leaked:
            print(f"  FAIL sentinel tokens leaked into {leaked}", flush=True)
        if os.environ.get("BOAT_OAUTH_KEEP"):
            print(f"  kept {root}")
        if leaked:
            raise Fail("token sentinel leaked")
    print(f"lifecycle: {len(passed)} laws passed; per-identity provider operations:")
    for user in sorted(boat.counts):
        print(f"  {user}: " + ", ".join(f"{k}={v}" for k, v in sorted(boat.counts[user].items())))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=["lifecycle"], required=True)
    parser.add_argument("--hirsel", default="hirsel")
    args = parser.parse_args()
    hirsel = shutil.which(args.hirsel)
    if not hirsel:
        parser.error("pinned Hirsel CLI not found")
    os.umask(0o077)
    try:
        root, origin = prepare(str(Path(hirsel).resolve()))
    except Fail as error:
        print(f"FAIL {error}", flush=True)
        return 1
    os.environ["BOAT_OAUTH_HIRSEL"] = str(Path(hirsel).resolve())
    browsers = Path.home() / ".local/share/hirsel-browser/current"
    try:
        with ExitStack() as stack:
            harbour_port = free_port()
            site = stack.enter_context(edge(harbour_port, "127.0.0.1:9", int(origin.rsplit(":", 1)[1])))
            driver = stack.enter_context(start([str(browsers / "chromedriver"), "--port=0"],
                                               root / "logs/chromedriver.log",
                                               r"started successfully on port (\d+)"))
            chrome = Chrome(driver, SimpleNamespace(chrome=str(browsers / "chrome"), chrome_arg=[]),
                            root / "logs", root / "chrome-profile", netlog=False)
            stack.callback(chrome.quit)
            private = root / "ocean-volume/harbour-private"
            private_file(private / "mock-capture-origin", b"https://localhost:443")
            private_file(private / "mock-capture-ca", str(root / "tls/ca.pem").encode())
            lifecycle(root, origin, started=lambda procs: site.route_ocean(procs.ocean_address),
                      harbour_port=harbour_port, desktop_browser=chrome,
                      page=lambda account: pushed_sign_out(chrome, origin, account))
        status = 0
    except Fail as error:
        print(f"FAIL {error}", flush=True)
        status = 1
    finally:
        if not os.environ.get("BOAT_OAUTH_KEEP"):
            shutil.rmtree(root, ignore_errors=True)
    print("PASS lifecycle" if status == 0 else "FAIL lifecycle", flush=True)
    return status


if __name__ == "__main__":
    sys.exit(main())
