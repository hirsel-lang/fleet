"""An open play page recovers its seat across credential loss, restart and release."""
import argparse
import json
import shutil
import sys
import tempfile
import time
from contextlib import ExitStack, contextmanager
from pathlib import Path

from browser import Chrome, launched, start
from room_browser import closed_port, edge, ocean

ROOT = Path(__file__).resolve().parents[2]
SEATED_WITHIN_S = 10
# The old exponential backoff has grown past 10 seconds by the end of this outage.
DOWN_S = 16
PAGE = """const cap = document.getElementById('captain')?.textContent ?? '';
  const offline = document.getElementById('offline');
  const offlineText = offline && !offline.hidden ? offline.textContent : '';
  return {status: offlineText || cap, seated: !!cap && !cap.startsWith('Joining') && (!offline || offline.hidden),
    captain: cap && !cap.startsWith('Joining') ? cap : null,
    loads: Number(sessionStorage.getItem('fleet-law-loads')),
    wireClose: Number(sessionStorage.getItem('fleet-law-wire-close')),
    credentials: window.credentialRequests ?? [], sailingFetches: window.sailingFetches};"""
OBSERVE = """
if (window.top === window) {
  const key = 'fleet-law-loads';
  sessionStorage.setItem(key, Number(sessionStorage.getItem(key)) + 1);
  new MutationObserver(() => {
    if (document.body?.innerText.includes('Unbound')) {
      sessionStorage.setItem('fleet-law-unbound-shown', '1');
    }
  }).observe(document, {subtree: true, childList: true, characterData: true});
}
window.credentialRequests = [];
window.sailingFetches = 0;
const fetchPage = window.fetch;
window.fetch = async function (input, ...options) {
  const response = await fetchPage.call(this, input, ...options);
  const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
  if (path === '/net/sailing/compute.wasm') sailingFetches++;
  if (path === '/auth/session' || path === '/auth/place-credential') {
    credentialRequests.push([path, response.status]);
  }
  return response;
};
window.oceanWires = [];
const Wire = window.WebSocket;
window.WebSocket = class extends Wire {
  constructor(url, protocols) {
    const ocean = new URL(url, location.href).pathname === '/ocean/wire';
    const retired = ocean && window.retireWire;
    super(url, retired ? ['hirsel.8', 'hirsel'] : protocols);
    if (ocean) oceanWires.push(this);
    if (retired) this.addEventListener('close', event => sessionStorage.setItem('fleet-law-wire-close', event.code));
  }
};
"""


def until(chrome, wanted, seconds):
    began = time.monotonic()
    while True:
        try:
            seen = chrome.guest(PAGE)
        except (AssertionError, RuntimeError):  # the document is being replaced
            seen = {"status": "", "seated": False, "captain": None, "loads": 0}
        elapsed = time.monotonic() - began
        if wanted(seen) or elapsed >= seconds:
            return seen, elapsed
        time.sleep(0.1)


def observe(chrome):
    chrome.call("POST", "/goog/cdp/execute", {
        "cmd": "Page.addScriptToEvaluateOnNewDocument", "params": {"source": OBSERVE}})
    chrome.call("POST", "/timeouts", {"script": 30000})


def seated(chrome, captain, loads, what, within=SEATED_WITHIN_S):
    seat, elapsed = until(chrome, lambda seen: seen["seated"] and seen["loads"] >= loads, within)
    print(f"{what} ({elapsed:.2f} s): {json.dumps(seat)}", flush=True)
    assert seat["seated"] and elapsed <= within, f"{what}: no seat within {within} s: {seat}"
    assert seat["loads"] == loads and (captain is None or seat["captain"] == captain), seat
    return seat


def check_credentials(chrome, captain, cookie):
    for replace, refusal in [(False, 401), (True, 403)]:
        chrome.call("POST", "/goog/cdp/execute", {"cmd": "Network.deleteCookies", "params": {
            "name": cookie, "url": chrome.guest("return location.origin + '/'")}})
        if replace:
            # Another tab can establish a new cookie. Its token never enters the open page's Account.
            assert chrome.guest("return (await fetch('/auth/session', {cache: 'no-store'})).status") == 200
        assert chrome.guest("""
            credentialRequests.length = 0;
            const wire = oceanWires.findLast(ws => ws.readyState === WebSocket.OPEN);
            wire?.close(4000);
            return !!wire;
        """), "missing open ocean connection"
        what = "changed CSRF" if replace else "missing session cookie"
        rejected = ["/auth/place-credential", refusal]
        refreshed = ["/auth/session", 200]
        minted = ["/auth/place-credential", 200]

        def reauthenticated(seen):
            requests = seen.get("credentials", [])
            if rejected not in requests:
                return False
            later = requests[requests.index(rejected) + 1:]
            return minted in later and refreshed in later[:later.index(minted)] and seen["seated"]

        back, elapsed = until(chrome, reauthenticated, SEATED_WITHIN_S)
        print(f"{what} ({elapsed:.2f} s): {json.dumps(back)}", flush=True)
        assert reauthenticated(back) and elapsed <= SEATED_WITHIN_S, \
            f"{what}: no credential was minted after session refresh: {back}"
        assert back["captain"] == captain and back["loads"] == 1, back
        assert not chrome.guest("return sessionStorage.getItem('fleet-law-unbound-shown')"), back


def check_wire_revision(chrome, captain):
    assert chrome.guest("""
        window.retireWire = true;
        const wire = oceanWires.findLast(ws => ws.readyState === WebSocket.OPEN);
        wire?.close(4000);
        return !!wire;
    """), "missing open ocean connection"
    back = seated(chrome, captain, 2, "retired wire revision")
    assert back["wireClose"] == 4405, back


def check(args):
    with tempfile.TemporaryDirectory(prefix="fleet-restart-") as scratch, ExitStack() as browser:
        path = Path(scratch)
        site_port, ocean_port, harbour_port, sfu_port = [closed_port() for _ in range(4)]
        origin, wire = f"http://localhost:{site_port}", f"127.0.0.1:{ocean_port}"
        release = path / "release"
        shutil.copytree(ROOT / "web", release / "web")
        (release / "web/play/release.txt").write_text("the next release\n")
        (release / ".local").symlink_to(ROOT / ".local")

        @contextmanager
        def serve(root):
            with ExitStack() as stack:
                stack.enter_context(ocean(args.ocean, args.ocean_dir, path / "ocean.log", origin, ocean_port))
                stack.enter_context(start(
                    launched(args.harbour, str(harbour_port), wire, f"127.0.0.1:{sfu_port}", "--origin", origin),
                    path / "harbour.log", r"^LISTEN 127\.0\.0\.1:(\d+)$", cwd=root))
                stack.enter_context(edge(harbour_port, wire, site_port))
                yield

        driver = browser.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                             r"started successfully on port (\d+)"))
        with serve(ROOT):
            chrome = Chrome(driver, args, path, path / "profile", netlog=False)
            browser.callback(chrome.quit)
            observe(chrome)
            chrome.go(origin + "/")
            first = seated(chrome, None, 1, "initial seat", within=60)
            captain = first["captain"]
            assert captain
            check_credentials(chrome, captain, "fleet-session-local")
            check_wire_revision(chrome, captain)
        lost, _ = until(chrome, lambda seen: not seen["seated"], SEATED_WITHIN_S)
        assert not lost["seated"], f"the page did not notice the stack stopping: {lost}"
        time.sleep(DOWN_S)
        with serve(ROOT):
            assert seated(chrome, captain, 2, "same build")["sailingFetches"] == 1
        lost, _ = until(chrome, lambda seen: not seen["seated"], SEATED_WITHIN_S)
        assert not lost["seated"], f"the page did not notice the old build stopping: {lost}"
        with serve(release):
            assert seated(chrome, captain, 3, "next build")["sailingFetches"] == 1
            time.sleep(6)
            seated(chrome, captain, 3, "next build after reconnect interval")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--harbour", required=True)
    parser.add_argument("--ocean", required=True)
    parser.add_argument("--ocean-dir", type=Path, required=True)
    parser.add_argument("--chromedriver", default="chromedriver")
    parser.add_argument("--chrome")
    parser.add_argument("--chrome-arg", action="append", default=[])
    try:
        check(parser.parse_args())
    except AssertionError as error:
        print(f"FAIL {error}", flush=True)
        sys.exit(1)
