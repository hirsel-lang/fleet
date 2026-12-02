#!/usr/bin/env python3
"""Ocean UI trial.

Hirsel serves the real web/ modules (harbour/trial/boat_ui). In front of it, this script answers
the account, Boat, Room and media contracts with an isolated mock adapter (trial only), and drives
fresh Chrome profiles through the play page.

    python3 harbour/trial/boat_ui.py --suite ocean [--hirsel PATH] [--evidence DIR]
"""
import argparse
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
import selectors
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
from contextlib import ExitStack, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MOCK = Path(__file__).resolve().parent / "boat_ui" / "mock"
BROWSER = Path.home() / ".local/share/hirsel-browser/current"
PLAY = "/play/index.html"
# Module paths the mock adapter answers instead of the static server (trial only).
OVERRIDES = {
    "/net/sdk/ocean/place.js": MOCK / "place.js",
    "/net/sdk/client/durable-browser.js": MOCK / "durable-browser.js",
    "/net/media.js": MOCK / "media.js",
}
BIRDS = ["Kittiwake", "Petrel", "Puffin", "Gannet", "Fulmar", "Skua", "Shearwater", "Tern", "Guillemot", "Razorbill"]
ORGS = {
    "org-harbour": ("Harbour Lab", [("sbx-7f3a21", "design-review", "running"), ("sbx-2c9e04", "nightly-build", "running"),
                                    ("sbx-55d0aa", "archive", "stopped")]),
    "org-studio": ("Studio Nine", [("sbx-91b7c2", "render-box", "running")]),
}
GRANTS = {
    "full": ({"attach": True, "create": True, "control": True}, []),
    "attach": ({"attach": True, "create": False, "control": True}, ["sandbox.create", "sandbox.delete-own"]),
    "reduced": ({"attach": False, "create": False, "control": False}, ["desktop", "exec"]),
}


# ------------------------------------------------------------------------------------ mock adapter

class Mock:
    """In-memory stand-in for lanes 8028/8029: sessions, Boat binding, control, Room world."""

    def __init__(self):
        self.lock = threading.RLock()
        self.origin = ""
        self.sessions = {}       # sid -> session
        self.accounts = {}       # name -> account
        self.credentials = {}    # credential -> principal
        self.ships = {}          # principal -> {ship, name, generation}
        self.live = {}           # ship -> {principal, hull, helm, berth, seen, revision}
        self.next_ship = 1
        self.next_captain = 1
        self.counters = {"create": 0, "resume": 0, "fork": 0, "attach": 0}
        self.requests = []       # (sid, method, path, authorization?)
        self.mutations = []      # {sid, path, body, status}
        self.inputs = []         # {sender, target, epochs, events, status, at}
        self.fixtures = {"queue": 0, "drop": set(), "hold_ack": False, "hold_cleanup": False, "fail503": 0,
                         "next_account": "Marlow"}

    # ---- identity

    def session(self, sid):
        if sid not in self.sessions:
            self.sessions[sid] = {"csrf": secrets.token_urlsafe(24), "account": None, "guest": None, "notice": None,
                                  "oauth": None, "cleanup": None}
        return self.sessions[sid]

    def account(self, name):
        if name not in self.accounts:
            self.accounts[name] = {"name": name, "principal": "boat:acct-" + hashlib.sha256(name.encode()).hexdigest()[:8],
                                   "caps": dict(GRANTS["full"][0]), "missing": [], "binding": None,
                                   "control": {"controller": None, "epoch": 0, "releasing": False, "since": 0},
                                   "grant": 1}
        return self.accounts[name]

    def principal_of(self, s):
        return self.accounts[s["account"]]["principal"] if s["account"] else s["guest"]

    def ship_of(self, principal, default_name):
        if principal not in self.ships:
            self.ships[principal] = {"ship": self.next_ship, "name": default_name, "generation": 0}
            self.next_ship += 1
        return self.ships[principal]

    def guest_name(self):
        taken = {r["name"] for r in self.ships.values()}
        n = 0
        while True:
            name = f"Guest {BIRDS[n % len(BIRDS)]} {11 + n * 7 % 89}"
            if name not in taken:
                return name
            n += 1

    def owner_account(self, ship):
        for a in self.accounts.values():
            row = self.ships.get(a["principal"])
            if row and row["ship"] == ship:
                return a
        return None

    # ---- lazy progress

    def advance(self, a):
        now = time.monotonic()
        b = a["binding"]
        if b and not b.get("hold"):
            steps = {"attaching": ("starting", .7), "starting": ("live", .7), "creating": ("provisioning", .7),
                     "provisioning": ("live", .9)}
            while b["phase"] in steps and now - b["since"] >= steps[b["phase"]][1]:
                b["phase"], b["since"] = steps[b["phase"]][0], b["since"] + steps[b["phase"]][1]
        c = a["control"]
        if c["releasing"] and not self.fixtures["hold_ack"] and now - c["since"] >= .6:
            c["releasing"] = False

    def advance_cleanup(self, s):
        c = s["cleanup"]
        if c and c["state"] == "pending" and not self.fixtures["hold_cleanup"] and time.monotonic() - c["since"] >= 1.2:
            c["state"] = "deleted"

    def projection(self, sid):
        s = self.session(sid)
        self.advance_cleanup(s)
        out = {"status": "visitor", "principal": "guest", "csrf": s["csrf"], "capabilities": {}, "missing": [],
               "binding": {"phase": "none"}, "control": None, "grantEpoch": None,
               "cleanup": {k: v for k, v in s["cleanup"].items() if k != "since"} if s["cleanup"] else None,
               "notice": s["notice"]}
        s["notice"] = None
        if s["guest"] and s["guest"] in self.ships:
            row = self.ships[s["guest"]]
            out.update(name=row["name"], ship=row["ship"], generation=str(row["generation"]))
        if s["account"]:
            a = self.accounts[s["account"]]
            self.advance(a)
            row = self.ship_of(a["principal"], a["name"])
            b = a["binding"]
            out.update(status="signed-in", principal=a["principal"], name=row["name"], ship=row["ship"],
                       generation=str(row["generation"]), capabilities=a["caps"], missing=a["missing"],
                       binding={"phase": b["phase"], "provenance": b["provenance"], "org": b["org"],
                                "sandboxId": b.get("sandbox")} if b else {"phase": "none"},
                       control={k: a["control"][k] for k in ("controller", "epoch", "releasing")},
                       grantEpoch=str(a["grant"]))
        return out

    def desk(self, ship):
        a = self.owner_account(ship)
        if not a:
            return None
        self.advance(a)
        if not a["binding"] or a["binding"]["phase"] != "live":
            return None
        c = a["control"]
        return {"live": True, "controller": c["controller"], "epoch": c["epoch"], "releasing": c["releasing"]}

    def world(self, principal):
        now = time.monotonic()
        for ship, row in list(self.live.items()):
            if now - row["seen"] > 4:
                del self.live[ship]
        captains, ships = [], []
        for ship, row in self.live.items():
            meta = self.ships[row["principal"]]
            captains.append({"ship": ship, "name": meta["name"], "generation": meta["generation"], "desk": self.desk(ship)})
            ships.append({"ship": ship, "hull": row["hull"], "helm": row["helm"], "berth": row["berth"],
                          "revision": row["revision"]})
        meta = self.ships[principal]
        return {"captains": captains, "ships": ships, "name": meta["name"], "ship": meta["ship"]}


MOCK_STATE = Mock()

AUTHORIZE_PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Trial consent</title>
<style>body{font:15px system-ui;margin:32px;background:#f4f4f2;color:#111}a{display:block;margin:10px 0;padding:12px;
border:1px solid #888;border-radius:8px;color:#111;text-decoration:none;max-width:360px}</style></head><body>
<h1>Trial OAuth consent (mock)</h1><p>Fleet asks to use your sandboxes.</p>
<a id="grant-full" href="/auth/boat/callback?state={state}&code=c-full">Allow everything</a>
<a id="grant-attach" href="/auth/boat/callback?state={state}&code=c-attach">Allow without creating sandboxes</a>
<a id="grant-reduced" href="/auth/boat/callback?state={state}&code=c-reduced">Allow without desktop streaming</a>
<a id="grant-noid" href="/auth/boat/callback?state={state}&code=c-noid">Allow without the account id</a>
<a id="deny" href="/auth/boat/callback?state={state}&error=access_denied">Cancel</a></body></html>"""


class Quiet(ThreadingHTTPServer):
    daemon_threads = True

    def handle_error(self, request, client_address):
        if not isinstance(sys.exc_info()[1], (BrokenPipeError, ConnectionResetError)):
            super().handle_error(request, client_address)


class Front(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    upstream = 0

    def log_message(self, *args):
        pass

    # ---- plumbing

    def sid(self):
        cookie = self.headers.get("Cookie", "")
        match = re.search(r"(?:^|;\s*)fleet_session=([A-Za-z0-9_-]+)", cookie)
        if match:
            return match.group(1), None
        sid = secrets.token_urlsafe(18)
        return sid, f"fleet_session={sid}; HttpOnly; SameSite=Lax; Path=/"

    def body(self):
        size = int(self.headers.get("Content-Length") or 0)
        return self.rfile.read(size) if size else b""

    def reply(self, status, payload=None, *, headers=(), raw=None, kind="application/json"):
        data = raw if raw is not None else (b"" if payload is None else json.dumps(payload).encode())
        self.send_response(status)
        if data or status not in (204, 303):
            self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for name, value in headers:
            self.send_header(name, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def redirect(self, location, cookie):
        self.reply(303, headers=[("Location", location)] + ([("Set-Cookie", cookie)] if cookie else []))

    def proxy(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.upstream, timeout=30)
        try:
            connection.request(self.command, self.path)
            response = connection.getresponse()
            data = response.read()
        finally:
            connection.close()
        self.send_response(response.status)
        for name in ("Content-Type", "Cache-Control", "ETag", "X-Content-Type-Options"):
            if response.getheader(name):
                self.send_header(name, response.getheader(name))
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    # ---- dispatch

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        sid, cookie = self.sid()
        url = urllib.parse.urlsplit(self.path)
        query = dict(urllib.parse.parse_qsl(url.query))
        m = MOCK_STATE
        with m.lock:
            m.requests.append((sid, "GET", url.path, self.headers.get("Authorization")))
        extra = [("Set-Cookie", cookie)] if cookie else []
        if url.path in OVERRIDES:
            return self.reply(200, raw=OVERRIDES[url.path].read_bytes(), kind="text/javascript", headers=extra)
        if url.path == "/build":
            return self.reply(200, raw=b"0" * 64, kind="text/plain", headers=extra)
        if url.path == "/auth/session":
            with m.lock:
                return self.reply(200, m.projection(sid), headers=extra)
        if url.path == "/__mock/boat/authorize":
            return self.reply(200, raw=AUTHORIZE_PAGE.replace("{state}", urllib.parse.quote(query.get("state", ""))).encode(),
                              kind="text/html; charset=utf-8", headers=extra)
        if url.path == "/auth/boat/callback":
            return self.callback(sid, cookie, query)
        if url.path == "/boat/options":
            return self.options(sid, query, extra)
        if url.path == "/__mock/state":
            with m.lock:
                return self.reply(200, {
                    "counters": m.counters, "mutations": m.mutations, "inputs": m.inputs,
                    "paths": [p for _, _, p, _ in m.requests], "bearers": [p for _, _, p, a in m.requests if a],
                    "secrets": list(m.credentials) + list(m.sessions),
                    "accounts": {n: {"principal": a["principal"], "binding": a["binding"] and a["binding"]["phase"],
                                     "control": a["control"]} for n, a in m.accounts.items()},
                    "ships": m.ships, "principals": {c: p for c, p in m.credentials.items()},
                })
        return self.proxy()

    def do_POST(self):
        sid, cookie = self.sid()
        url = urllib.parse.urlsplit(self.path)
        raw = self.body()
        m = MOCK_STATE
        with m.lock:
            m.requests.append((sid, "POST", url.path, self.headers.get("Authorization")))
        if url.path.startswith("/__mock/"):
            return self.harness(url.path, json.loads(raw or b"{}"))
        # Every browser mutation is same-origin and carries the session's synchronizer token.
        if self.headers.get("Origin") != m.origin:
            return self.reply(403, {"message": "cross-origin"})
        with m.lock:
            s = m.session(sid)
            if url.path == "/auth/boat/start":
                form = dict(urllib.parse.parse_qsl(raw.decode()))
                if form.get("csrf") != s["csrf"]:
                    return self.reply(403, {"message": "bad token"})
                s["oauth"] = secrets.token_urlsafe(12)
                return self.redirect("/__mock/boat/authorize?state=" + s["oauth"], cookie)
            if self.headers.get("X-Fleet-CSRF") != s["csrf"]:
                return self.reply(403, {"message": "bad token"})
            try:
                body = json.loads(raw or b"{}")
            except ValueError:
                return self.reply(400, {"message": "bad json"})
            status, payload = self.mutate(sid, s, url.path, body)
            if url.path != "/boat/input":
                m.mutations.append({"sid": sid, "path": url.path, "body": body, "status": status})
            if status in (200, 202, 409) and url.path != "/boat/input":
                payload = {**(payload or {}), "session": m.projection(sid)}
            return self.reply(status, payload)

    # ---- OAuth

    def callback(self, sid, cookie, query):
        m = MOCK_STATE
        with m.lock:
            s = m.session(sid)
            if not s["oauth"] or query.get("state") != s["oauth"]:
                s["notice"] = "expired"
            elif query.get("error"):
                s["notice"] = "denied"
            elif query.get("code") == "c-noid":
                s["notice"] = "missing-consent"
            else:
                grant = query.get("code", "")[2:]
                caps, missing = GRANTS[grant]
                a = m.account(m.fixtures["next_account"])
                a["caps"], a["missing"] = dict(caps), list(missing)
                s["account"], s["notice"], s["cleanup"] = a["name"], "signed-in", None
            s["oauth"] = None
        return self.redirect(PLAY, cookie)

    def options(self, sid, query, extra):
        m = MOCK_STATE
        with m.lock:
            s = m.session(sid)
            if not s["account"]:
                return self.reply(401, {"message": "Sign in with boat to do that."}, headers=extra)
            a = m.accounts[s["account"]]
            if not (a["caps"]["attach"] or a["caps"]["create"]):
                return self.reply(403, {"message": "Boat consent does not allow that."}, headers=extra)
            org = query.get("org") if query.get("org") in ORGS else "org-harbour"
            return self.reply(200, {
                "org": org, "orgs": [{"id": k, "name": v[0]} for k, v in ORGS.items()],
                "sandboxes": [{"id": i, "name": n, "status": st} for i, n, st in ORGS[org][1]] if a["caps"]["attach"] else [],
                "create": {"allowed": a["caps"]["create"], "ttlSeconds": 3600, "size": "standard",
                           "environmentRequired": False},
            }, headers=extra)

    # ---- mutations

    def mutate(self, sid, s, path, body):
        m = MOCK_STATE
        if path == "/auth/place-credential":
            if not s["account"]:
                device = str(body.get("device", ""))
                if not re.fullmatch(r"[0-9a-f]{64}", device):
                    return 422, {"message": "device proof"}
                s["guest"] = "guest:" + hashlib.sha256(device.encode()).hexdigest()[:12]
            credential = "pc-" + secrets.token_urlsafe(24)
            m.credentials[credential] = m.principal_of(s)
            return 200, {"credential": credential}
        if path == "/auth/boat/disconnect":
            if not s["account"]:
                return 401, None
            a = m.accounts[s["account"]]
            b = a["binding"]
            if b and b["provenance"] == "Owned":
                s["cleanup"] = {"state": "pending", "reference": "cln-" + secrets.token_hex(3), "since": time.monotonic()}
            elif b:
                s["cleanup"] = {"state": "detached", "reference": None, "since": 0}
            a["binding"] = None
            a["control"].update(controller=None, releasing=False)
            a["control"]["epoch"] += 1
            s["account"] = None
            return 200, {}
        if path == "/boat/input":
            # A controller is often a guest: input is admitted by session principal, not by Boat account.
            return self.input(s, body)
        if not s["account"]:
            return 401, None
        a = m.accounts[s["account"]]
        m.advance(a)
        b = a["binding"]
        if path == "/boat/attach":
            if not a["caps"]["attach"]:
                return 403, None
            if b:
                return 409, None
            org, target = body.get("org"), body.get("id")
            if org not in ORGS or not any(i == target and st == "running" for i, _, st in ORGS[org][1]):
                return 422, {"message": "That sandbox is not running."}
            m.counters["attach"] += 1
            a["binding"] = {"phase": "attaching", "provenance": "Attached", "org": org, "sandbox": target,
                            "since": time.monotonic()}
            return 202, {}
        if path == "/boat/create":
            if not a["caps"]["create"]:
                return 403, None
            if b:
                return 409, None
            if m.fixtures["fail503"]:
                m.fixtures["fail503"] -= 1
                return 503, None
            m.counters["create"] += 1
            a["binding"] = {"phase": "creating", "provenance": "Owned", "org": body.get("org"),
                            "sandbox": "sbx-new" + secrets.token_hex(2), "since": time.monotonic()}
            return 202, {}
        c = a["control"]
        if path == "/boat/control/grant":
            if not a["caps"]["control"]:
                return 403, None
            if not b or b["phase"] != "live" or c["releasing"]:
                return 409, None
            target = body.get("controller") or {}
            if target.get("ship") not in m.live:
                return 409, None
            c.update(controller=target["ship"], releasing=False)
            c["epoch"] += 1
            return 200, {}
        if path == "/boat/control/revoke":
            if str(body.get("input_epoch")) != str(c["epoch"]) or c["controller"] is None:
                return 409, None
            c.update(controller=None, releasing=True, since=time.monotonic())
            c["epoch"] += 1
            return 200, {}
        return 404, None

    def input(self, s, packet):
        """Admit input only from the desktop's owner (holding input) or its current controller."""
        m = MOCK_STATE
        sender = m.principal_of(s)
        target = packet.get("target") or {}
        epochs = {"publication": packet.get("publish_epoch"), "control": packet.get("input_epoch")}
        entry = {"sender": sender, "target": target, "epochs": epochs, "events": packet.get("events"),
                 "at": time.monotonic()}
        m.inputs.append(entry)
        owner = m.owner_account(target.get("ship"))
        meta = m.ships.get(owner["principal"]) if owner else None
        if not owner or str(meta["generation"]) != str(target.get("generation")) or m.desk(target["ship"]) is None:
            entry["status"] = 409
            return 409, None
        c = owner["control"]
        if sender == owner["principal"]:
            ok = c["controller"] in (None, meta["ship"]) and str(epochs.get("publication")) == "1"
        else:
            mine = m.ships.get(sender, {}).get("ship")
            ok = mine is not None and c["controller"] == mine
        if not ok:
            entry["status"] = 403
            return 403, None
        if str(epochs.get("control")) != str(c["epoch"]):
            entry["status"] = 409
            return 409, None
        entry["status"] = 200
        return 200, {}

    # ---- the trial's own Room and fixtures

    def harness(self, path, body):
        m = MOCK_STATE
        with m.lock:
            if path == "/__mock/set":
                for key, value in body.items():
                    if key == "drop":
                        m.fixtures["drop"].add(value)
                    elif key == "ack":
                        m.accounts[value]["control"]["releasing"] = False
                    elif key == "consent_lost":
                        a = m.accounts[value]
                        a["caps"] = {"attach": False, "create": False, "control": False}
                        a["missing"] = ["desktop"]
                        if a["binding"]:
                            a["binding"]["phase"] = "blocked"
                        a["control"].update(controller=None, releasing=False)
                        a["control"]["epoch"] += 1
                    else:
                        m.fixtures[key] = value
                return self.reply(200, {})
            principal = m.credentials.get(body.get("credential"))
            if principal is None:
                return self.reply(200, {"refused": "Forbidden"})
            if path == "/__mock/room/open":
                if m.fixtures["queue"] > 0:
                    m.fixtures["queue"] -= 1
                    return self.reply(200, {"queued": m.fixtures["queue"] + 1})
                is_guest = principal.startswith("guest:")
                account = None if is_guest else next(a for a in m.accounts.values() if a["principal"] == principal)
                row = m.ship_of(principal, m.guest_name() if is_guest else account["name"])
                name = body.get("name")
                if name is not None:
                    if not name.strip() or len(name) > 24:
                        return self.reply(200, {"error": "Invalid"})
                    if any(r["name"] == name and p != principal for p, r in m.ships.items()):
                        return self.reply(200, {"error": "NameTaken"})
                    row["name"] = name
                row["generation"] += 1
                ship = row["ship"]
                hull = {"id": ship, "x": -26000 + (ship % 4) * 3500, "z": 9000 + (ship % 3) * 3000, "heading": 90, "speed": 0}
                m.live[ship] = {"principal": principal, "hull": hull, "helm": {"turn": 0, "sheet": -1, "anchored": True},
                                "berth": None, "seen": time.monotonic(), "revision": 0}
                captain = m.next_captain
                m.next_captain += 1
                return self.reply(200, {**m.world(principal), "captain": captain, "generation": row["generation"],
                                        "hull": hull})
            if path == "/__mock/room/state":
                row = m.ships.get(principal)
                if not row or row["ship"] != body.get("ship") or str(row["generation"]) != body.get("generation"):
                    return self.reply(200, {"ended": "Stale"})
                if principal in m.fixtures["drop"]:
                    m.fixtures["drop"].discard(principal)
                    m.live.pop(row["ship"], None)
                    return self.reply(200, {"drop": True})
                live = m.live.setdefault(row["ship"], {"principal": principal, "revision": 0})
                live.update(hull=body["hull"], helm=body["helm"], berth=body.get("berth"), seen=time.monotonic())
                live["revision"] += 1
                return self.reply(200, m.world(principal))
            if path == "/__mock/room/leave":
                row = m.ships.get(principal)
                if row and m.live.get(row["ship"], {}).get("principal") == principal:
                    m.live.pop(row["ship"], None)
                return self.reply(200, {})
        return self.reply(404, {})


@contextmanager
def front(upstream):
    Front.upstream = upstream
    server = Quiet(("127.0.0.1", 0), Front)
    MOCK_STATE.origin = f"http://127.0.0.1:{server.server_address[1]}"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield MOCK_STATE.origin
    finally:
        server.shutdown()
        server.server_close()


# ------------------------------------------------------------------------------------ processes

def stop_own(process, names):
    if process.poll() is None:
        name = subprocess.run(["ps", "-o", "comm=", "-p", str(process.pid)], capture_output=True, text=True).stdout.strip()
        if name not in names:
            raise RuntimeError(f"Refusing to stop PID {process.pid} ({name})")
        process.terminate()
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        process.kill()
        process.wait()


@contextmanager
def service(command, log, ready, names, *, cwd=ROOT):
    with open(log, "wb") as out:
        process = subprocess.Popen(command, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        port = None
        try:
            pending = b""
            deadline = time.monotonic() + 60
            with selectors.DefaultSelector() as watch:
                watch.register(process.stdout, selectors.EVENT_READ)
                while port is None:
                    if time.monotonic() > deadline or (process.poll() is not None and not watch.select(0)):
                        raise RuntimeError(f"{command[0]} did not report a listener. See {log}")
                    if watch.select(.2):
                        block = os.read(process.stdout.fileno(), 65536)
                        if not block and process.poll() is not None:
                            continue
                        out.write(block)
                        pending += block
                        if match := re.search(ready.encode(), pending):
                            port = int(match.group(1))
            pump = threading.Thread(target=shutil.copyfileobj, args=(process.stdout, out), daemon=True)
            pump.start()
            yield port
        finally:
            stop_own(process, names)


def preflight():
    meminfo = Path("/proc/meminfo").read_text()
    available = int(re.search(r"MemAvailable:\s+(\d+) kB", meminfo).group(1)) / 1024 / 1024
    load1 = os.getloadavg()[0]
    if available < 25 or load1 >= 24:
        sys.exit(f"Host too busy for browser load: MemAvailable {available:.1f} GB, load1 {load1:.1f}")
    print(f"preflight: MemAvailable {available:.1f} GB, load1 {load1:.1f}", flush=True)


# ------------------------------------------------------------------------------------ WebDriver

ELEMENT = "element-6066-11e4-a52e-4f735466cecf"
INSTRUMENT = """
window.__asked = [];
const refuse = name => function () { window.__asked.push(name); return Promise.reject(new DOMException('trial', 'NotAllowedError')); };
if (navigator.credentials) { navigator.credentials.get = refuse('credentials.get'); navigator.credentials.create = refuse('credentials.create'); }
if (navigator.mediaDevices) { navigator.mediaDevices.getUserMedia = refuse('getUserMedia'); navigator.mediaDevices.getDisplayMedia = refuse('getDisplayMedia'); }
window.prompt = () => { window.__asked.push('prompt'); return null; };
window.addEventListener('DOMContentLoaded', () => {
  window.__statuses = [];
  const status = document.getElementById('status');
  if (status) new MutationObserver(() => window.__statuses.push(status.textContent)).observe(status, { childList: true, characterData: true, subtree: true });
});
"""


class Browser:
    def __init__(self, driver, profile, *, phone=False):
        self.endpoint = f"http://127.0.0.1:{driver}"
        self.session = ""
        options = {"binary": str(BROWSER / "chrome"), "args": [
            "--headless=new", f"--user-data-dir={profile}", "--disable-background-networking",
            "--autoplay-policy=no-user-gesture-required", "--window-size=1280,800",
        ]}
        if phone:
            options["mobileEmulation"] = {"deviceMetrics": {"width": 360, "height": 740, "pixelRatio": 2, "touch": True}}
        value = self.call("POST", "/session", {"capabilities": {"alwaysMatch": {
            "browserName": "chrome", "goog:loggingPrefs": {"browser": "ALL"}, "goog:chromeOptions": options}}})
        self.session = f"/session/{value['sessionId']}"
        self.instrument()

    def call(self, method, path, payload=None):
        data = json.dumps(payload).encode() if payload is not None else None
        request = urllib.request.Request(self.endpoint + self.session + path, data=data,
                                         headers={"Content-Type": "application/json"}, method=method)
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                return json.load(response)["value"]
        except urllib.error.HTTPError as error:
            message = json.load(error)["value"]
            raise RuntimeError(f"{method} {path}: {message.get('message', message)}") from error

    def instrument(self):
        self.call("POST", "/goog/cdp/execute", {"cmd": "Page.addScriptToEvaluateOnNewDocument",
                                                 "params": {"source": INSTRUMENT}})

    def go(self, url):
        self.call("POST", "/url", {"url": url})

    def js(self, script, *args):
        return self.call("POST", "/execute/sync", {"script": script, "args": list(args)})

    def run(self, body, *args):
        reply = self.call("POST", "/execute/async", {"script": """
            const args = Array.from(arguments); const done = args.pop();
            (async () => { """ + body + """ })().then(value => done({ value }), error => done({ error: String(error && error.stack || error) }));
        """, "args": list(args)})
        if "error" in reply:
            raise AssertionError(reply["error"])
        return reply.get("value")

    def wait(self, expression, what, timeout=20):
        reply = self.call("POST", "/execute/async", {"script": """
            const done = arguments[arguments.length - 1]; const until = Date.now() + arguments[0];
            const probe = async () => {
              let answer; try { answer = await (async () => (""" + expression + """))(); } catch (e) { answer = undefined; }
              if (answer) done({ answer }); else if (Date.now() > until) done({ timeout: true }); else setTimeout(probe, 60);
            };
            probe();
        """, "args": [timeout * 1000]})
        if reply.get("timeout"):
            raise AssertionError(f"timed out waiting for {what}")
        return reply["answer"]

    def find(self, css):
        return self.call("POST", "/element", {"using": "css selector", "value": css})[ELEMENT]

    def click(self, css):
        # Bring it to the middle of its scroller first, as a person would, so the sticky deck
        # header never sits on top of it.
        element = self.find(css)
        self.js("arguments[0].scrollIntoView({ block: 'center' })", {ELEMENT: element})
        self.call("POST", f"/element/{element}/click", {})

    def keys(self, *sequence):
        actions = []
        for item in sequence:
            if isinstance(item, tuple):
                actions.append({"type": item[0], "value": item[1]})
            else:
                actions += [{"type": "keyDown", "value": item}, {"type": "keyUp", "value": item}]
        self.call("POST", "/actions", {"actions": [{"type": "key", "id": "kb", "actions": actions}]})

    def double_shift(self):
        """Two Shift taps 120 ms apart, stamped with when a person pressed them. WebDriver waits for
        the page to take each key before it sends the next, so on a busy host its own gaps exceed
        the gesture's window; the stamped times say what the person did."""
        start = time.time()
        for i, kind in enumerate(["rawKeyDown", "keyUp", "rawKeyDown", "keyUp"]):
            self.call("POST", "/goog/cdp/execute", {"cmd": "Input.dispatchKeyEvent", "params": {
                "type": kind, "key": "Shift", "code": "ShiftLeft", "windowsVirtualKeyCode": 16,
                "nativeVirtualKeyCode": 16, "location": 1, "modifiers": 8 if kind == "rawKeyDown" else 0,
                "timestamp": start + [0, .04, .12, .16][i]}})

    def release(self):
        self.call("DELETE", "/actions")

    def tap(self, css, *, double=False):
        x, y = self.js("const e = document.querySelector(arguments[0]); e.scrollIntoView({ block: 'center' });"
                       "const r = e.getBoundingClientRect();"
                       "return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];", css)
        steps = [{"type": "pointerMove", "x": x, "y": y, "duration": 0},
                 {"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]
        self.call("POST", "/actions", {"actions": [{"type": "pointer", "id": "finger", "parameters": {"pointerType": "touch"},
                                                    "actions": steps * (2 if double else 1)}]})

    def double_click(self, css):
        element = self.find(css)
        click = [{"type": "pointerDown", "button": 0}, {"type": "pointerUp", "button": 0}]
        self.call("POST", "/actions", {"actions": [{"type": "pointer", "id": "mouse", "parameters": {"pointerType": "mouse"},
                  "actions": [{"type": "pointerMove", "origin": {ELEMENT: element}, "x": 0, "y": 0, "duration": 0}] + click + click}]})

    def new_tab(self, url):
        handle = self.call("POST", "/window/new", {"type": "tab"})["handle"]
        self.call("POST", "/window", {"handle": handle})
        self.instrument()
        self.go(url)
        return handle

    def screenshot(self, path):
        Path(path).write_bytes(base64.b64decode(self.call("GET", "/screenshot")))

    def logs(self):
        return self.call("POST", "/se/log", {"type": "browser"})

    def quit(self):
        if self.session:
            try:
                self.call("DELETE", "")
            finally:
                self.session = ""


# ------------------------------------------------------------------------------------ helpers

def mock_get(origin):
    with urllib.request.urlopen(origin + "/__mock/state", timeout=10) as reply:
        return json.load(reply)


def mock_set(origin, **values):
    request = urllib.request.Request(origin + "/__mock/set", data=json.dumps(values).encode(),
                                     headers={"Content-Type": "application/json"}, method="POST")
    urllib.request.urlopen(request, timeout=10).read()


def visible(css):
    return f"""(() => {{ const e = document.querySelector({json.dumps(css)}); if (!e) return false;
      const r = e.getBoundingClientRect(); const s = getComputedStyle(e);
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && !e.closest('[hidden]'); }})()"""


def text(css):
    return f"(document.querySelector({json.dumps(css)})?.textContent ?? '')"


SIGNED_IN = "document.getElementById('kind').textContent.includes('Signed in')"
GUEST = "document.getElementById('kind').textContent.startsWith('Guest') && document.getElementById('status').textContent.includes('guest')"

# Pixels of the focus screen the viewer actually sees.
SCREEN_SAMPLE = """(() => { const c = document.querySelector('.hv-screen'); if (!c || !c.width) return null;
  const x = c.getContext('2d'); const d = x.getImageData(0, Math.floor(c.height / 2), c.width, 1).data;
  let h = 0; for (let i = 0; i < d.length; i += 4) h = (h * 31 + d[i] + d[i + 1] * 7 + d[i + 2] * 13) >>> 0;
  const e = x.getImageData(Math.floor(c.width * .02), Math.floor(c.height / 2), 1, 1).data;
  return { hash: h, edge: [e[0], e[1], e[2]], w: c.width }; })()"""

# Everything a page could keep across reloads.
STORED = """
const out = { local: {}, session: {}, cookie: document.cookie, idb: {} };
for (let i = 0; i < localStorage.length; i++) out.local[localStorage.key(i)] = localStorage.getItem(localStorage.key(i));
for (let i = 0; i < sessionStorage.length; i++) out.session[sessionStorage.key(i)] = sessionStorage.getItem(sessionStorage.key(i));
for (const { name } of await indexedDB.databases()) {
  out.idb[name] = await new Promise(resolve => {
    const open = indexedDB.open(name);
    open.onsuccess = () => {
      const db = open.result, rows = [];
      const stores = [...db.objectStoreNames];
      if (!stores.length) { db.close(); resolve(rows); return; }
      const tx = db.transaction(stores);
      for (const store of stores) tx.objectStore(store).openCursor().onsuccess = e => {
        const c = e.target.result; if (c) { rows.push(JSON.stringify(c.value, (k, v) => typeof v === 'bigint' ? String(v) : v)); c.continue(); } };
      tx.oncomplete = () => { db.close(); resolve(rows); };
    };
    open.onerror = () => resolve(['<unreadable>']);
  });
}
return out;
"""

HUD_CLEAR = """
const rect = e => { const r = e.getBoundingClientRect(); return r.width && r.height ? r : null; };
const hit = (a, b) => a && b && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
const hud = ['.fs-gear', '.mm-root', '.hv-hotbar'].map(s => [s, document.querySelector(s)]).filter(([, e]) => e && !e.closest('[hidden]'));
const problems = [];
for (const css of arguments[0]) {
  const e = document.querySelector(css);
  if (!e || e.closest('[hidden]')) { problems.push(css + ' missing'); continue; }
  e.scrollIntoView({ block: 'center' });
  const r = rect(e);
  if (!r) { problems.push(css + ' has no box'); continue; }
  if (r.left < 0 || r.top < 0 || r.right > innerWidth + .5 || r.bottom > innerHeight + .5) problems.push(css + ' off screen');
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (!top || !(e === top || e.contains(top))) problems.push(css + ' covered by ' + (top?.className || top?.tagName));
  for (const [name, h] of hud) if (hit(r, rect(h)) && !h.contains(e)) problems.push(css + ' overlaps ' + name);
}
const deck = document.getElementById('deck');
if (deck && !deck.closest('[hidden]') && getComputedStyle(deck).display !== 'none')
  for (const [name, h] of hud) if (hit(rect(deck), rect(h))) problems.push('deck overlaps ' + name);
if (document.documentElement.scrollWidth > innerWidth) problems.push('page scrolls sideways');
return problems;
"""


def hsl_rgb(h, s, l):
    import colorsys
    r, g, b = colorsys.hls_to_rgb(h / 360, l, s)
    return [round(r * 255), round(g * 255), round(b * 255)]


def desk_color(ship, generation):
    return hsl_rgb((ship * 67 + generation * 151) % 360, .6, .42)


def near(a, b, tolerance=34):
    return all(abs(x - y) <= tolerance for x, y in zip(a, b))


class Suite:
    def __init__(self, origin, driver, scratch, evidence):
        self.origin, self.driver, self.scratch, self.evidence = origin, driver, scratch, evidence
        self.results = []
        self.browsers = []

    def browser(self, label, *, phone=False):
        profile = Path(tempfile.mkdtemp(prefix=f"{label}-", dir=self.scratch))
        b = Browser(self.driver, profile, phone=phone)
        b.label = label
        self.browsers.append(b)
        return b

    def law(self, name, fixture, check):
        try:
            check()
            self.results.append((name, "PASS", fixture, ""))
            print(f"PASS  {name}  [{fixture}]", flush=True)
        except Exception as error:  # a failed law records and the suite continues
            detail = f"{type(error).__name__}: {error}"
            self.results.append((name, "FAIL", fixture, detail))
            print(f"FAIL  {name}  [{fixture}]\n      {detail}", flush=True)
            if os.environ.get("BOAT_UI_TRACE"):
                traceback.print_exc()
            for b in self.browsers:
                try:
                    b.screenshot(self.evidence / f"fail-{len(self.results)}-{b.label}.png")
                    (self.evidence / f"fail-{len(self.results)}-{b.label}.log.json").write_text(json.dumps(b.logs(), indent=1))
                except Exception:
                    pass

    def state(self):
        return mock_get(self.origin)

    def play(self, b):
        b.go(self.origin + PLAY)
        b.wait("document.getElementById('captain').textContent && !document.getElementById('status').textContent.includes('Joining')"
               " && window.__lastFrame?.length", "the ocean")

    def sign_in(self, b, grant, account):
        mock_set(self.origin, next_account=account)
        b.wait(visible("#signin-button") + " && !document.getElementById('signin-button').disabled", "the sign-in button")
        b.click("#signin-button")
        b.wait("location.pathname === '/__mock/boat/authorize'", "the consent page")
        b.click("#" + grant)
        b.wait("location.pathname === '/play/index.html' && window.__lastFrame?.length", "the ocean after sign-in")

    def principal(self, b):
        return b.run("return (await (await fetch('/auth/session', { cache: 'no-store' })).json()).principal")

    def own_ship(self, b):
        return b.wait("window.__lastFrame?.find(s => s.self)?.id", "own ship")


def ocean(suite):
    s = suite
    o = s.origin
    A = s.browser("owner")
    B = s.browser("visitor")
    shared = {}

    def fresh_guest():
        s.play(A)
        A.wait(GUEST, "guest sailing")
        name = A.js("return document.getElementById('captain').textContent")
        assert name.startswith("Guest "), name
        assert A.js("return [...document.querySelectorAll('dialog[open],[role=dialog],[aria-modal=true]')].filter(e => e.getBoundingClientRect().width).length") == 0
        assert A.js("return document.getElementById('rename').hidden"), "rename form is open on arrival"
        assert A.js("const f = document.getElementById('signin'); return f.method === 'post' && new URL(f.action).pathname === '/auth/boat/start' && document.getElementById('signin-csrf').value.length > 16")
        assert A.js("return window.__asked") == [], A.js("return window.__asked")
        A.js("document.activeElement?.blur(); document.body.focus()")
        for _ in range(6):
            A.keys("")
            if A.js("return document.activeElement?.id") == "signin-button":
                break
        else:
            raise AssertionError("Tab never reaches Sign in with boat")
        outline = A.js("return getComputedStyle(document.activeElement).outlineStyle")
        assert outline not in ("none", ""), "no visible focus ring on the CTA"
        A.js("document.activeElement.blur()")
        shared["guest_a"] = name
        time.sleep(1)
        A.screenshot(s.evidence / "guest-desktop.png")
    s.law("fresh profile sails at once with the boat CTA and no name or credential request", "mock HTTP+Room", fresh_guest)

    def two_profiles():
        s.play(B)
        B.wait(GUEST, "second guest")
        nb = B.js("return document.getElementById('captain').textContent")
        na = shared["guest_a"]
        assert nb != na, "two fresh profiles got the same guest name"
        A.wait(f"window.__lastFrame.some(s => !s.self && s.owner === {json.dumps(nb)})", "A sees B")
        B.wait(f"window.__lastFrame.some(s => !s.self && s.owner === {json.dumps(na)})", "B sees A")
        start = A.js(f"return window.__lastFrame.find(s => s.owner === {json.dumps(nb)})")
        B.keys(" ")
        B.keys(("keyDown", "w"))
        time.sleep(.8)
        B.keys(("keyUp", "w"))
        A.wait(f"(() => {{ const s = window.__lastFrame.find(s => s.owner === {json.dumps(nb)});"
               f" return s && Math.hypot(s.x - {start['x']}, s.z - {start['z']}) > .3; }})()", "B's ship moving on A's screen", 15)
        shared["guest_b"] = nb
    s.law("two fresh profiles see each other sail", "mock Room", two_profiles)

    def denied():
        name = shared["guest_b"]
        s.sign_in(B, "deny", "Nobody")
        B.wait(GUEST, "guest after denial")
        assert "cancelled" in B.js("return document.getElementById('notice-text').textContent")
        assert B.js("return document.getElementById('captain').textContent") == name, "denial changed the guest ship"
        assert B.js(f"return {visible('#signin-button')}"), "CTA gone after denial"
    s.law("denied OAuth returns to the same playable guest pennant", "mock OAuth", denied)

    def attach():
        s.sign_in(A, "grant-full", "Marlow")
        A.wait(SIGNED_IN + " && document.getElementById('captain').textContent === 'Marlow'", "signed-in ship")
        A.wait("document.getElementById('status').textContent.includes('boat captain')", "sailing as the boat captain")
        A.wait(visible("#attach") + " && document.querySelectorAll('#target-list input').length === 2", "running sandboxes")
        assert A.js("return document.querySelector('#target-list').textContent.includes('archive')") is False, "stopped sandbox offered"
        A.click("#target-list label:nth-of-type(2)")
        A.click("#attach-button")
        A.wait("document.getElementById('phase').classList.contains('live')", "attached desktop live")
        st = s.state()
        posts = [x for x in st["mutations"] if x["path"] == "/boat/attach"]
        assert [p["body"] for p in posts] == [{"org": "org-harbour", "id": "sbx-2c9e04"}], posts
        assert st["counters"]["create"] == st["counters"]["resume"] == st["counters"]["fork"] == 0, st["counters"]
        time.sleep(.8)
        A.js("document.getElementById('deck').scrollTop = 0")  # the card at rest, as a person first sees it
        A.screenshot(s.evidence / "signed-in-desktop.png")
    s.law("sign-in switches to the boat ship; picking a running sandbox posts that org/id, no create", "mock OAuth+Boat", attach)

    def storage():
        st = s.state()
        assert not st["bearers"], f"Authorization headers sent on {st['bearers']}"
        for b in (A, B):
            stored = json.dumps(b.run(STORED))
            leaked = [x for x in st["secrets"] if x in stored]
            assert not leaked, f"{b.label} keeps a credential or session id in storage"
        paths = st["paths"]
        bad = [p for p in paths if p.startswith("/vm/") or "unkernel" in p or (p.endswith(".wasm") and p != "/net/sailing/compute.wasm")]
        assert not bad, f"browser Linux fetched: {bad[:4]}"
    s.law("no browser Linux fetch, no bearer header, no credential in persistent storage", "mock HTTP", storage)

    def decoded_own():
        ship = s.own_ship(A)
        shared["ship_a"] = ship
        A.wait(f"window.__media.sources.some(s => s.ship === {ship} && s.remote)", "own sail from a remote track")
        frames = A.run(f"return await window.__mediaNow.decodedFrames({ship})")
        assert frames > 0, "own track decoded no frames"
        assert all(not x["publishing"] for x in A.js("return window.__media.starts")), "play page published a desktop"
    s.law("the owner's sail shows a decoded remote frame and the page never publishes", "mock media (loopback WebRTC)", decoded_own)

    def visitor_watch():
        ship = shared["ship_a"]
        B.click("#desk-toggle")
        B.wait(f"document.querySelector('#nearby-list button[data-ship=\"{ship}\"]')", "Marlow in Desktops nearby")
        B.click(f"#nearby-list button[data-ship='{ship}']")
        B.wait(visible(".hv-focus") + " && " + text(".hv-chip") + ".startsWith('View only')", "view-only focus")
        assert "Desktop of Marlow" in B.js("return document.querySelector('.hb-who').textContent")
        first = B.wait(SCREEN_SAMPLE + "?.w > 0 && " + SCREEN_SAMPLE, "visitor screen")
        B.wait(f"{SCREEN_SAMPLE}.hash !== {first['hash']}", "changing pixels")
        before = len(s.state()["inputs"])
        B.js("document.querySelector('.hv-screen').focus()")
        B.keys("a", "b", "c")
        B.tap(".hv-screen")
        time.sleep(1)
        sent = [x for x in s.state()["inputs"][before:]]
        assert not sent, f"visitor sent input to a stranger's desktop: {sent[:2]}"
    s.law("a visitor sees changing pixels on a stranger's desktop but sends no input", "mock media+Room", visitor_watch)

    def grant_and_type():
        ship_b = s.own_ship(B)
        shared["ship_b"] = ship_b
        A.wait(f"[...document.getElementById('controller').options].some(o => o.value === '{ship_b}')", "B offered for control")
        A.js(f"const s = document.getElementById('controller'); s.value = '{ship_b}'; s.dispatchEvent(new Event('change'))")
        A.js("document.getElementById('grant').focus()")
        A.keys("")
        A.wait(f"{text('#control-state')}.includes('has control')", "owner sees the controller")
        grant = [x for x in s.state()["mutations"] if x["path"] == "/boat/control/grant"]
        assert grant and grant[-1]["body"]["controller"]["ship"] == ship_b, grant
        B.wait(text(".hv-chip") + ".includes('shared by the owner')", "visitor sees control")
        B.js("document.querySelector('.hv-screen').focus()")
        mark = len(s.state()["inputs"])
        B.keys("h", "i")
        B.wait("true", "settle")
        time.sleep(.8)
        sent = s.state()["inputs"][mark:]
        keyed = [x for x in sent if any(isinstance(e, dict) and "Key" in e for e in x["events"])]
        assert keyed and all(x["status"] == 200 for x in keyed), f"controller keys not admitted: {sent[:3]}"
        assert all(x["target"]["ship"] == shared["ship_a"] for x in keyed)
        # A key held while the controller returns to the helm must be released.
        mark = len(s.state()["inputs"])
        B.keys(("keyDown", "x"))
        time.sleep(.4)
        B.tap(".hb-return")
        time.sleep(.8)
        B.release()
        after = s.state()["inputs"][mark:]
        events = [e for x in after for e in x["events"]]
        down = next((i for i, e in enumerate(events) if isinstance(e, dict) and e.get("Key") == [45, True]), None)
        assert down is not None, f"held key never sent: {events}"
        assert any(e == "Release" or (isinstance(e, dict) and e.get("Key") == [45, False]) for e in events[down + 1:]), \
            f"held key not released on helm return: {events}"
    s.law("owner grants by keyboard; the controller types; a held key releases on helm return (touch)", "mock Boat+media", grant_and_type)

    def late_generation():
        ship = shared["ship_a"]
        B.click(f"#nearby-list button[data-ship='{ship}']")
        B.wait(text(".hv-chip") + ".includes('shared by the owner')", "visitor back on Marlow's desktop")
        old = int(s.state()["ships"][s.principal(A)]["generation"])
        B.js("window.__media.holdRetired = true")
        mock_set(o, drop=s.principal(A))
        A.wait("window.__statuses.some(t => t.includes('Reconnecting'))", "owner sees reconnecting")
        A.wait("document.getElementById('status').textContent.includes('boat captain')", "owner back on the ocean", 25)
        new = int(s.state()["ships"][s.principal(A)]["generation"])
        assert new == old + 1, (old, new)
        B.wait(f"window.__media.sources.some(s => s.ship === {ship} && s.generation === '{new}')", "new-generation texture")
        B.wait(f"window.__media.late.some(l => l.generation === '{old}')", "a late callback from the retired generation", 10)
        # The owner's ship left the ocean for a moment, which closes any view of it; open it again.
        if not B.js(f"return {visible('.hv-focus')}"):
            B.wait(f"document.querySelector('#nearby-list button[data-ship=\"{ship}\"]')", "Marlow back in Desktops nearby")
            B.click(f"#nearby-list button[data-ship='{ship}']")
        B.wait(visible(".hv-focus") + " && " + text(".hv-chip") + ".includes('shared by the owner')", "control kept across reattach")
        want, stale = desk_color(ship, new), desk_color(ship, old)
        edge = B.wait(f"(() => {{ const s = {SCREEN_SAMPLE}; return s && Math.abs(s.edge[0] - {want[0]}) + Math.abs(s.edge[1] - {want[1]}) + Math.abs(s.edge[2] - {want[2]}) < 60 && s.edge; }})()",
                      "screen shows the new generation", 10)
        assert not near(edge, stale, 20) or near(want, stale, 20), f"retired generation's texture still shown: {edge}"
        assert "Desktop of Marlow" in B.js("return document.querySelector('.hb-who').textContent")
        mark = len(s.state()["inputs"])
        B.js("document.querySelector('.hv-screen').focus()")
        B.keys("k")
        time.sleep(.8)
        sent = s.state()["inputs"][mark:]
        assert sent and all(str(x["target"]["generation"]) == str(new) for x in sent), f"input not on the new generation: {sent[:2]}"
        B.js("window.__media.holdRetired = false")
    s.law("after the owner reattaches, late old-generation callbacks leave label, texture and input on the new captain",
          "mock Room+media", late_generation)

    def take_back():
        mock_set(o, hold_ack=True)
        before_epoch = s.state()["accounts"]["Marlow"]["control"]["epoch"]
        A.tap("#takeback")
        A.wait(f"{text('#control-state')}.includes('Waiting for')", "pending guest release")
        assert s.state()["accounts"]["Marlow"]["control"]["epoch"] == before_epoch + 1
        B.wait(text(".hv-chip") + ".startsWith('View only')", "visitor loses control")
        mark = len(s.state()["inputs"])
        B.js("document.querySelector('.hv-screen').focus()")
        B.keys("z", "z")
        B.tap(".hv-screen")
        time.sleep(1)
        late = s.state()["inputs"][mark:]
        assert not late, f"visitor kept sending after take-back: {late[:2]}"
        assert A.js(f"return {visible('#control-state')} && document.getElementById('control-state').classList.contains('pending')")
        mock_set(o, hold_ack=False, ack="Marlow")
        A.wait(f"{text('#control-state')}.includes('Only you')", "release confirmed")
        # The owner types into their own desktop and a blur releases what is held.
        A.click("#focus-desktop")
        A.wait(visible(".hv-focus") + " && " + text(".hv-chip") + ".includes('you')", "owner focus")
        A.js("document.querySelector('.hv-screen').focus()")
        mark = len(s.state()["inputs"])
        A.keys(("keyDown", "q"))
        time.sleep(.5)
        A.js("window.dispatchEvent(new Event('blur'))")
        time.sleep(.8)
        A.release()
        sent = s.state()["inputs"][mark:]
        events = [e for x in sent for e in x["events"]]
        assert any(isinstance(e, dict) and e.get("Key") == [16, True] for e in events), f"owner key not sent: {events}"
        assert all(x["status"] == 200 for x in sent if x["sender"] == s.principal(A)), sent
        tail = events[[i for i, e in enumerate(events) if isinstance(e, dict) and e.get("Key") == [16, True]][-1] + 1:]
        assert "Release" in tail or {"Key": [16, False]} in tail, f"blur did not release the held key: {events}"
        A.double_shift()
        A.wait("!(" + visible(".hv-focus") + ")", "helm return")
    s.law("take-back (touch) fences the visitor at once and shows pending release until the guest confirms; blur releases",
          "mock Boat (held guest ack)", take_back)

    C = s.browser("attach-only")

    def attach_only():
        s.play(C)
        s.sign_in(C, "grant-attach", "Ines")
        C.wait(SIGNED_IN + " && " + visible("#attach"), "attach form")
        assert "still attach" in C.js("return document.getElementById('missing').textContent")
        assert C.js("return document.getElementById('create').hidden"), "create offered without authority"
        s.play(C)
        C.wait(visible("#attach") + " && document.querySelectorAll('#target-list input').length", "attach form after reload")
        C.js("const s = document.getElementById('org'); s.value = 'org-studio'; s.dispatchEvent(new Event('change'))")
        C.wait("document.querySelector('#target-list').textContent.includes('render-box')", "Studio Nine sandboxes")
        C.click("#target-list label")
        C.double_click("#attach-button")
        C.wait("document.getElementById('phase').classList.contains('live')", "attached")
        st = s.state()
        mine = [x for x in st["mutations"] if x["path"] == "/boat/attach" and x["body"].get("org") == "org-studio"]
        assert [x["body"] for x in mine] == [{"org": "org-studio", "id": "sbx-91b7c2"}], mine
        s.play(C)
        C.wait("document.getElementById('phase').classList.contains('live')", "binding after reload")
        assert s.state()["counters"]["create"] == 0 and s.state()["counters"]["resume"] == 0 and s.state()["counters"]["fork"] == 0
    s.law("attach-only consent: no create offered; reload and double-click post one attach to the chosen org/id",
          "mock OAuth+Boat", attach_only)

    D = s.browser("reduced")

    def reduced():
        s.play(D)
        s.sign_in(D, "grant-reduced", "Tomas")
        D.wait(SIGNED_IN + " && " + visible("#missing"), "missing-consent explanation")
        assert "can’t show a desktop" in D.js("return document.getElementById('missing').textContent")
        assert D.js("return document.getElementById('attach').hidden && document.getElementById('create').hidden")
        s.play(D)
        D.wait(SIGNED_IN, "signed in after reload")
        time.sleep(.5)
        assert s.state()["counters"]["create"] == 0
        assert not [x for x in s.state()["mutations"] if x["path"] in ("/boat/attach", "/boat/create")
                    and x["status"] != 409 and x["body"].get("org") is None]
    s.law("reduced consent explains what is missing and offers neither attach nor create", "mock OAuth", reduced)

    E = s.browser("creator")

    def create():
        s.play(E)
        s.sign_in(E, "grant-full", "Odile")
        E.wait(visible("#create") + " && document.querySelectorAll('#terms li').length === 4", "create terms")
        terms = E.js("return document.getElementById('terms').textContent")
        for words in ("bills", "Stops automatically after 1 hour", "Permanently deleted"):
            assert words in terms, f"create terms lack {words!r}: {terms}"
        assert s.state()["counters"]["create"] == 0, "create posted before the click"
        E.js("document.getElementById('create').scrollIntoView()")
        E.screenshot(s.evidence / "signed-in-create.png")
        E.double_click("#create-button")
        E.wait("document.getElementById('phase').classList.contains('live')", "created desktop live")
        assert s.state()["counters"]["create"] == 1, s.state()["counters"]
        first = E.call("GET", "/window")
        E.new_tab(o + PLAY)
        E.wait("document.getElementById('phase').classList.contains('live') && document.getElementById('create').hidden", "second tab sees the binding")
        assert s.state()["counters"]["create"] == 1
        E.call("DELETE", "/window")
        E.call("POST", "/window", {"handle": first})
    s.law("create shows cost, TTL and deletion before one post; a second tab sees the existing binding", "mock Boat", create)

    def consent_loss():
        E.click("#focus-desktop")
        ship = s.own_ship(E)
        E.wait(visible(".hv-focus") + f" && window.__media.sources.some(s => s.ship === {ship})", "own desktop shown")
        E.wait(f"{SCREEN_SAMPLE}?.edge && {SCREEN_SAMPLE}.edge.join() !== '14,22,48'", "texture painted")
        mock_set(o, consent_lost="Odile")
        E.wait("!document.querySelector('.hv-empty').hidden", "texture cleared")
        E.wait(f"{SCREEN_SAMPLE}.edge.join() === '14,22,48'", "screen blank")
        mark = len(s.state()["inputs"])
        E.js("document.querySelector('.hv-screen').focus()")
        E.keys("a")
        E.double_shift()
        E.wait("!(" + visible(".hv-focus") + ")", "helm")
        E.wait(f"document.getElementById('live').hidden && {text('#phase-text')}.includes('consent changed')", "controls cleared")
        assert not s.state()["inputs"][mark:], "input sent after consent loss"
    s.law("after consent loss the old controls and texture clear and no input leaves", "mock Boat+media", consent_loss)

    P = s.browser("phone", phone=True)

    def phone_layout():
        s.play(P)
        P.wait(GUEST, "phone guest")
        problems = P.run("return (function () {" + HUD_CLEAR + "}).call(null, ['#signin-button', '#rename-open', '#desk-toggle', '#status'])")
        assert not problems, problems
        time.sleep(.8)
        P.screenshot(s.evidence / "guest-360.png")
        mock_set(o, queue=2)
        s.play(P)
        P.wait("window.__statuses.some(t => t.includes('ahead of you'))", "queue position")
        P.wait(GUEST, "sailing after the queue", 20)
        s.sign_in(P, "grant-full", "Pia")
        P.wait(visible("#create"), "create on phone")
        P.tap("#create-button")
        P.wait("document.getElementById('phase').classList.contains('live')", "phone desktop live")
        problems = P.run("return (function () {" + HUD_CLEAR + "}).call(null, ['#focus-desktop', '#grant-row select', '#disconnect', '#status'])")
        assert not problems, problems
        P.js("document.getElementById('deck').scrollTop = 0")
        time.sleep(.8)
        P.js("document.getElementById('deck').scrollTop = 0")  # the card at rest, as a person first sees it
        P.screenshot(s.evidence / "signed-in-360.png")
        P.tap("#focus-desktop")
        P.wait(visible(".hv-focus"), "phone focus")
        problems = P.run("return (function () {" + HUD_CLEAR + "}).call(null, ['.hb-return', '.hv-chip'])")
        assert not problems, problems
        time.sleep(.6)
        P.screenshot(s.evidence / "focus-360.png")
        P.tap(".hb-return")
        P.wait("!(" + visible(".hv-focus") + ")", "phone helm return")
    s.law("360px: CTA, queue/status, desk controls, sign-out and helm return reachable and clear of the HUD",
          "mock HTTP+Room", phone_layout)

    def desktop_layout():
        problems = A.run("return (function () {" + HUD_CLEAR + "}).call(null, ['#focus-desktop', '#disconnect', '#status', '#desk-toggle'])")
        assert not problems, problems
        A.click("#focus-desktop")
        A.wait(visible(".hv-focus"), "focus")
        problems = A.run("return (function () {" + HUD_CLEAR + "}).call(null, ['.hb-return', '.hv-chip'])")
        assert not problems, problems
        A.click(".hb-return")
    s.law("desktop: signed-in controls and focus bar reachable and clear of the HUD", "mock HTTP", desktop_layout)

    def disconnect():
        mock_set(o, hold_cleanup=True)
        principal = s.principal(P)
        assert P.run("return (await indexedDB.databases()).some(d => d.name === 'hirsel:/ocean/wire:' + arguments[0])", principal)
        P.tap("#disconnect")
        P.wait(GUEST, "guest after disconnect")
        P.wait("document.getElementById('notice-text').textContent.includes('cleanup pending')", "pending cleanup")
        assert not P.run("return (await indexedDB.databases()).some(d => d.name === 'hirsel:/ocean/wire:' + arguments[0])", principal), \
            "signed-out principal's pending SDK store survived"
        mock_set(o, hold_cleanup=False)
        P.run("document.dispatchEvent(new Event('visibilitychange'))")
        P.wait("document.getElementById('notice-text').textContent.includes('permanently deleted')", "deletion confirmed", 25)
        A.click("#disconnect")
        A.wait(GUEST + f" && document.getElementById('captain').textContent === {json.dumps(shared['guest_a'])}", "owner back on the guest ship")
        A.wait("document.getElementById('notice-text').textContent.includes('still running')", "attached sandbox kept")
    s.law("disconnect returns to the guest ship, discards the principal's store, and tells pending cleanup from deletion",
          "mock Boat", disconnect)

    def rename():
        A.click("#rename-open")
        A.js(f"document.getElementById('name').value = {json.dumps(shared['guest_b'])}")
        A.keys("")
        A.wait("document.getElementById('rename-error').textContent.includes('taken')", "duplicate-name feedback")
        A.js("document.getElementById('name').value = 'x'.repeat(25)")
        A.keys("")
        A.wait("document.getElementById('rename-error').textContent.includes('1 to 24')", "length feedback")
        A.js("document.getElementById('name').value = 'Ríona ⛵'")
        A.click("#rename button[type=submit]")
        A.wait("document.getElementById('captain').textContent === 'Ríona ⛵' && document.getElementById('rename').hidden", "renamed")
    s.law("rename keeps 1-24 scalars and duplicate-name feedback", "mock Room", rename)

    def no_errors():
        noisy = []
        for b in s.browsers:
            for entry in b.logs():
                if entry["level"] == "SEVERE" and "favicon" not in entry["message"] and "409" not in entry["message"] \
                        and "403" not in entry["message"]:
                    noisy.append(f"{b.label}: {entry['message'][:200]}")
        assert not noisy, noisy[:5]
    s.law("no uncaught page errors", "all", no_errors)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--suite", choices=["ocean"], required=True)
    parser.add_argument("--hirsel", default=os.environ.get("HIRSEL", "hirsel"))
    parser.add_argument("--evidence", type=Path, default=ROOT / ".local" / "boat-ui")
    args = parser.parse_args()
    preflight()
    args.evidence.mkdir(parents=True, exist_ok=True)
    for stale in args.evidence.glob("fail-*"):
        stale.unlink()
    unit = f"fleet-boat-ui-{os.getpid()}"
    with ExitStack() as stack:
        scratch = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix="boat-ui-")))
        server = scratch / "boat_ui_trial"
        subprocess.run([args.hirsel, "build", "harbour/trial/boat_ui", "-o", str(server)], cwd=ROOT, check=True)
        upstream = stack.enter_context(service([str(server)], scratch / "static.log", r"LISTEN 127\.0\.0\.1:(\d+)",
                                               {server.name[:15]}))
        origin = stack.enter_context(front(upstream))
        print(f"serving {origin} (Hirsel static on {upstream})", flush=True)
        driver = stack.enter_context(service(
            ["systemd-run", "--user", "--scope", "--quiet", f"--unit={unit}", str(BROWSER / "chromedriver"), "--port=0"],
            scratch / "driver.log", r"successfully on port (\d+)", {"chromedriver", "systemd-run"}))
        stack.callback(subprocess.run, ["systemctl", "--user", "stop", f"{unit}.scope"], capture_output=True)
        suite = Suite(origin, driver, scratch, args.evidence)
        try:
            ocean(suite)
        finally:
            for b in suite.browsers:
                try:
                    b.quit()
                except Exception as error:
                    print(f"close {b.label}: {error}", file=sys.stderr)
        failed = [r for r in suite.results if r[1] == "FAIL"]
        print(f"\nsuite ocean: {len(suite.results) - len(failed)}/{len(suite.results)} laws passed", flush=True)
        (args.evidence / "results.json").write_text(json.dumps(
            [{"law": n, "result": r, "fixtures": f, "detail": d} for n, r, f, d in suite.results], indent=1))
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
