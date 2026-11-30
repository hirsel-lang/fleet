#!/usr/bin/env python3
"""Qualify the Fleet cutover without following a real Boat authorization URL."""
import argparse
from contextlib import ExitStack
import http.cookiejar
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener

from boat_oauth import FLEET, HARBOUR_PORT, MOCK_PORT, PUBLIC_ORIGIN, Processes, lifecycle, mock_tls, provision
from browser import Chrome, start, wait_listener
from room_browser import edge


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def request(opener, url, *, data=None, headers=None):
    try:
        response = opener.open(Request(url, data=data, headers=headers or {}), timeout=20)
    except HTTPError as error:
        response = error
    with response:
        return response.code, response.headers, response.read(1 << 20)


def public_entry(origin, opener):
    status, headers, _ = request(opener, origin + "/")
    assert (status, headers.get("Location")) == (302, "/play/index.html"), "root did not open play"
    status, headers, body = request(opener, origin + "/play/index.html")
    assert status == 200 and b"/vm/" not in body, "play is missing or imports VM assets"
    assert all(name not in headers for name in ("Cross-Origin-Opener-Policy",
        "Cross-Origin-Embedder-Policy", "Cross-Origin-Resource-Policy")), "isolation headers remain"
    assert "'wasm-unsafe-eval'" in headers.get("Content-Security-Policy", ""), "sailing CSP missing"
    status, _, body = request(opener, origin + "/net/sailing/compute.wasm")
    assert status == 200 and body.startswith(b"\x00asm"), "sailing compute missing"
    retired = ("/vm/boot.html", "/licenses", "/vm/assets/unkernel-0.2.0-261128-df6d726-fleet.3/"
               "corresponding-source.tar", "/vm/sail.js")
    for path in retired:
        assert request(opener, origin + path)[0] == 404, f"retired route responds {path}"
    print("PASS root, play, Wasm, CSP and retired asset routes", flush=True)

    status, _, body = request(opener, origin + "/auth/session", headers={"Sec-Fetch-Site": "same-origin"})
    assert status == 200 and json.loads(body)["signed_in"] is False, "fresh profile is not a visitor"
    csrf = json.loads(body)["csrf"]
    mutation = {"Origin": origin, "Sec-Fetch-Site": "same-origin", "X-Fleet-CSRF": csrf,
                "Content-Type": "application/json"}
    # The valid guest session may receive media. It may not publish or pair.
    status, _, _ = request(opener, origin + "/auth/place-credential",
        data=json.dumps({"device": os.urandom(32).hex()}).encode(), headers=mutation)
    assert status == 200, f"guest seat credential returned {status}"
    for path in ("/ocean/boat-pair", "/ocean/boat-ticket", "/boat/pair"):
        status, _, _ = request(opener, origin + path, data=b"{}", headers=mutation)
        assert status in (404, 405), f"retired POST remains on {path}"
    status, _, _ = request(opener, origin + "/ocean/media", data=json.dumps(
        {"generation": "0", "admission": "0", "action": {"Join": [True, "Desktop"]}}).encode(),
        headers=mutation)
    assert status == 403, f"public publisher request returned {status}"
    print("PASS guest credential and public publication refusals", flush=True)

    return csrf


def deployed(origin):
    opener = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))
    csrf = public_entry(origin, opener)

    discovery = "https://boat.dev/.well-known/oauth-authorization-server"
    status, _, body = request(opener, discovery)
    assert status == 200, f"Boat discovery returned {status}"
    metadata = json.loads(body)
    assert metadata["issuer"] == "https://boat.dev"
    status, headers, _ = request(opener, origin + "/auth/boat/start",
        data=urlencode({"csrf": csrf}).encode(),
        headers={"Origin": origin, "Sec-Fetch-Site": "same-origin",
                 "Content-Type": "application/x-www-form-urlencoded"})
    assert status == 303, f"gateway discovery or authorize returned {status}"
    target = urlsplit(headers.get("Location", ""))
    expected = urlsplit(metadata["authorization_endpoint"])
    assert (target.scheme, target.netloc, target.path, target.fragment) == (
        "https", "boat.dev", expected.path, ""), "authorize issuer or discovery endpoint differs"
    fields = parse_qs(target.query, strict_parsing=True)
    assert fields.get("redirect_uri") == [origin + "/auth/boat/callback"], "wrong callback URI"
    assert fields.get("code_challenge_method") == ["S256"], "missing S256"
    for name in ("state", "code_challenge"):
        assert len(fields.get(name, [])) == 1 and re.fullmatch(r"[A-Za-z0-9_-]{43}", fields[name][0]), name
    assert headers.get("Referrer-Policy") == "no-referrer"
    print("PASS gateway Boat discovery, authorization redirect, state, S256 and exact callback", flush=True)


def build_baseline(hirsel, baseline, root, config):
    baseline.mkdir()
    with tempfile.TemporaryFile() as archive:
        subprocess.run(["git", "archive", "fde451c"], cwd=FLEET, stdout=archive, check=True)
        archive.seek(0)
        subprocess.run(["tar", "-xf", "-", "-C", baseline], stdin=archive, check=True)
    subprocess.run([hirsel, "build", str(baseline / "harbour/ocean"), "--locked", "-o",
                    str(root / "bin/ocean-before")], cwd=root, check=True)
    subprocess.run([hirsel, "sdk", "ts", str(root / "bin/ocean-before"),
                    "--output", str(baseline / "web/net/sdk/ocean")], cwd=root, check=True)
    # The old HTTP gateway still has a mandatory release Dir. Use an empty one
    # because the old device claim runs directly through the generated Room client.
    (baseline / "web/blank.html").write_bytes((FLEET / "web/blank.html").read_bytes())
    release = baseline / "empty-release"
    release.mkdir()
    subprocess.run([hirsel, "build", str(baseline / "harbour"), "--locked", "-o",
        str(root / "bin/harbour-before"), "--dir", str(baseline / "web"),
        "--dir", str(release), "--dir", str(config),
        "--grant", "Clock", "--grant", "Tasks", "--grant", "Random", "--grant", "Stdout",
        "--grant", "Stderr",
        "--grant", f"Net=Listen 127.0.0.1/32 {HARBOUR_PORT}-{HARBOUR_PORT};"
                   "Connect 127.0.0.1/32 18004-18005"], cwd=root, check=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--suite", choices=["install", "deployed"], required=True)
    parser.add_argument("--origin")
    parser.add_argument("--hirsel", default=os.environ.get("HIRSEL", "hirsel"))
    parser.add_argument("--baseline-hirsel", default=os.environ.get("FLEET_8026_HIRSEL"))
    args = parser.parse_args()
    os.umask(0o077)
    if args.suite == "deployed":
        if not args.origin or urlsplit(args.origin).scheme != "https":
            parser.error("--suite deployed requires the HTTPS --origin")
        deployed(args.origin.rstrip("/"))
        return
    if not shutil.which(args.hirsel) or not args.baseline_hirsel or not shutil.which(args.baseline_hirsel):
        parser.error("--suite install needs the Fleet pin and 8026 pin via --hirsel and --baseline-hirsel")
    install(args)


def install(args):
    import hashlib
    # Do the real build before entering the private loopback namespace. Its
    # interpreter may not fetch packages.
    with tempfile.TemporaryDirectory(prefix="fleet-cutover-") as directory:
        root = Path(directory)
        pem = mock_tls(root)
        provision(root, PUBLIC_ORIGIN, pem)
        procs = Processes(str(Path(shutil.which(args.hirsel)).resolve()), root, MOCK_PORT,
                          HARBOUR_PORT, hashlib.sha256(pem).hexdigest())
        build_baseline(str(Path(shutil.which(args.baseline_hirsel)).resolve()), root / "baseline",
                       root, root / "ocean-volume/harbour-private")
        procs.build()
        context = dict(os.environ, BOAT_OAUTH_ROOT=str(root), BOAT_OAUTH_HIRSEL=procs.hirsel)
        subprocess.run(["bwrap", "--dev-bind", "/", "/", "--unshare-net", "--die-with-parent",
            sys.executable, __file__, "_install", str(root)], check=True, env=context)


def install_inner(root):
    browser_dir = Path.home() / ".local/share/hirsel-browser/current"
    checks = runpy.run_path(str(FLEET / "harbour/trial/check-session.py"))
    open_captain = checks["open_captain"]
    profile = root / "device-profile"
    evidence = root / "logs"
    with ExitStack() as stack:
        origin = stack.enter_context(edge(HARBOUR_PORT, 8080))
        assert origin == PUBLIC_ORIGIN
        driver = stack.enter_context(start([str(browser_dir / "chromedriver"), "--port=0"],
            evidence / "chromedriver.log", r"started successfully on port (\d+)"))
        browser = Chrome(driver, SimpleNamespace(chrome=str(browser_dir / "chrome"), chrome_arg=[]),
                         evidence, profile, netlog=False)
        stack.callback(browser.quit)
        browser.call("POST", "/timeouts", {"script": 120000})
        name = "Cutover " + os.urandom(4).hex()

        with (evidence / "ocean-before.log").open("wb") as log:
            process = subprocess.Popen([root / "bin/ocean-before"], cwd=root, stdout=log, stderr=log)
            try:
                wait_listener(process, 18004)
                with start([str(root / "bin/harbour-before"), str(HARBOUR_PORT)],
                    evidence / "harbour-before.log", r"^LISTEN 127\.0\.0\.1:(\d+)$", cwd=root):
                    opened = open_captain(browser, origin, name)
                    berthed = browser.guest("""
                        await sailToRing();
                        const frame = await session.intent({Moor: 3});
                        return { ship: frame.ship, berth: own(frame).berth,
                          name: frame.captains.find(row => row.ship === frame.ship).name };
                    """)
                    assert berthed == {"ship": opened["ship"], "berth": 3, "name": name}, berthed
                    refusal = subprocess.run([root / "bin/ocean", "--hirsel-install"], cwd=root,
                                             capture_output=True, text=True, timeout=30)
                    (evidence / "install-refused.log").write_text(refusal.stderr)
                    assert refusal.returncode != 0 and re.search(r"lock|busy|writer", refusal.stderr, re.I), (
                        "Runner did not report the old writer's Store lock")
                    assert browser.guest("return (await image()).ship") == berthed["ship"]
                    print("PASS Runner refused install while the old Store writer held its lock",
                          flush=True)
                    browser.guest("await session.close(); sea.dispose()")
            finally:
                if process.poll() is None:
                    process.terminate()
                process.wait()
        print("PASS 8026 captain and berth " + json.dumps(berthed), flush=True)

        def recovered():
            opener = build_opener(NoRedirect(), HTTPCookieProcessor(http.cookiejar.CookieJar()))
            public_entry(origin, opener)
            issued = open_captain(browser, origin, None)
            row = next(row for row in issued["captains"] if row["ship"] == issued["ship"])
            ship = next(ship for ship in issued["fleet"] if ship["hull"]["id"] == issued["ship"])
            found = {"ship": issued["ship"], "berth": ship["berth"], "name": row["name"]}
            assert found == berthed, f"device recovered different ownership {found}"
            print("PASS original captain and berth recovered " + json.dumps(found), flush=True)
            browser.guest("await session.close(); sea.dispose()")

        def signed_in(account, view):
            owner = Chrome(driver, SimpleNamespace(chrome=str(browser_dir / "chrome"), chrome_arg=[]),
                           evidence, root / "owner-profile", netlog=False)
            try:
                owner.go(origin + "/blank.html")
                for name, value in account.cookies.items():
                    owner.call("POST", "/cookie", {"cookie": {"name": name, "value": value,
                               "path": "/", "httpOnly": True, "sameSite": "Lax"}})
                opened = open_captain(owner, origin, None)
                row = next(row for row in opened["captains"] if row["ship"] == opened["ship"])
                assert opened["ship"] == view["ship"] and row["name"] == view["name"]
                assert opened["ship"] != berthed["ship"], "Boat account reused the device's ship"
                owner.guest("await session.close(); sea.dispose()")
                print("PASS mock OAuth account opened a distinct captain through the watched Place",
                      flush=True)
            finally:
                owner.quit()

        lifecycle(root, started=recovered, signed_in=signed_in)
        baseline = (evidence / "ocean-before.log").read_text()
        candidate = (evidence / "ocean.log").read_text()
        before = re.findall(r"Ocean serving activation (\d+)", baseline)
        after = re.findall(r"Ocean serving activation (\d+)", candidate)
        assert len(before) == 1 and len(after) >= 2, "Runner activation receipts missing"
        assert int(after[0]) == int(before[0]) + 1 and len(set(after)) == 1, (before, after)
        print(f"PASS one standalone install, activation {before[0]} -> {after[0]}, same-build reopen",
              flush=True)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "_install":
        install_inner(Path(sys.argv[2]))
    else:
        main()
