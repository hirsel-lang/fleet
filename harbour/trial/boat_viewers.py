"""Two sandboxed headless Chrome viewers on the Boat VM for the real suite.

Usage: python3 boat_viewers.py ORIGIN SPKI SECONDS
One viewer uses ordinary ICE; the other may only use TURN/TCP. Each joins the
ocean as a fresh captain on the production play page and prints one JSON line
per sample and a final summary. It prints no credentials, SDP or page data.
Chrome is driven over --remote-debugging-pipe, so only the standard library and
the VM's Chrome are needed.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time

OBSERVE = r"""
window.pcs = []; window.videos = [];
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(config) { super(config); pcs.push(this); }
};
const play = HTMLVideoElement.prototype.play;
HTMLVideoElement.prototype.play = function () { videos.push(this); return play.call(this); };
window.sample = async () => {
  const pc = pcs.at(-1);
  let route = {frames: 0};
  if (pc) {
    const stats = await pc.getStats();
    const video = [...stats.values()].filter(s => s.type === 'inbound-rtp' && s.kind === 'video');
    const t = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = t && stats.get(t.selectedCandidatePairId);
    const local = pair && stats.get(pair.localCandidateId);
    const remote = pair && stats.get(pair.remoteCandidateId);
    route = {frames: video.reduce((n, s) => n + (s.framesDecoded || 0), 0),
      width: Math.max(0, ...video.map(s => s.frameWidth || 0)),
      codec: stats.get(video[0]?.codecId)?.mimeType, candidate: local?.candidateType,
      protocol: local?.protocol, relay: local?.relayProtocol, remote: remote?.address};
  }
  const v = videos.filter(v => v.srcObject && v.videoWidth).at(-1);
  let colour = null;
  if (v) {
    const c = document.createElement('canvas'); c.width = 64; c.height = 48;
    const ctx = c.getContext('2d'); ctx.drawImage(v, 0, 0, 64, 48);
    const d = ctx.getImageData(16, 12, 32, 24).data, rgb = [0, 0, 0];
    for (let i = 0; i < d.length; i += 4) for (let k = 0; k < 3; ++k) rgb[k] += d[i + k];
    colour = rgb.map(n => Math.round(n / (d.length / 4)));
  }
  return {...route, colour};
};
"""


class Browser:
    def __init__(self, chrome, spki, tcp):
        self.profile = tempfile.mkdtemp(prefix="fleet-viewer-")
        to_chrome, self.write = os.pipe()
        self.read, from_chrome = os.pipe()
        args = [chrome, "--headless=new", "--remote-debugging-pipe", "--no-first-run",
                "--autoplay-policy=no-user-gesture-required", f"--user-data-dir={self.profile}",
                f"--ignore-certificate-errors-spki-list={spki}"]
        if tcp:
            args.append("--force-webrtc-ip-handling-policy=disable_non_proxied_udp")

        def wire():
            os.dup2(to_chrome, 3)
            os.dup2(from_chrome, 4)

        self.proc = subprocess.Popen(args, pass_fds=(to_chrome, from_chrome), preexec_fn=wire,
                                     stdout=subprocess.DEVNULL,
                                     stderr=open(os.path.join(self.profile, "chrome.err"), "wb"))
        os.close(to_chrome)
        os.close(from_chrome)
        self.next = 0
        self.buffer = b""
        self.session = None
        target = self.call("Target.createTarget", {"url": "about:blank"})["targetId"]
        self.session = self.call("Target.attachToTarget", {"targetId": target,
                                                           "flatten": True})["sessionId"]

    def call(self, method, params=None):
        self.next += 1
        message = {"id": self.next, "method": method, "params": params or {}}
        if self.session:
            message["sessionId"] = self.session
        os.write(self.write, json.dumps(message).encode() + b"\0")
        while True:
            while b"\0" not in self.buffer:
                block = os.read(self.read, 1 << 20)
                if not block:
                    with open(os.path.join(self.profile, "chrome.err"), "rb") as err:
                        tail = err.read()[-400:].decode(errors="replace").strip()
                    raise RuntimeError(f"browser closed (exit {self.proc.poll()}): {tail}")
                self.buffer += block
            raw, self.buffer = self.buffer.split(b"\0", 1)
            reply = json.loads(raw)
            if reply.get("id") == self.next:
                if "error" in reply:
                    raise RuntimeError(reply["error"].get("message", "cdp error"))
                return reply["result"]

    def js(self, expression):
        result = self.call("Runtime.evaluate", {"expression": expression, "awaitPromise": True,
                                                "returnByValue": True})
        if "exceptionDetails" in result:
            raise RuntimeError(result["exceptionDetails"].get("text", "script error"))
        return result["result"].get("value")

    def close(self):
        self.proc.terminate()
        try:
            self.proc.wait(10)
        except subprocess.TimeoutExpired:
            self.proc.kill()
        shutil.rmtree(self.profile, ignore_errors=True)


def viewer(name, origin, chrome, spki, tcp, seconds, lock, summary):
    record = {"viewer": name, "tcp": tcp, "colours": [], "route": None, "error": None}
    summary.append(record)
    b = None
    try:
        b = Browser(chrome, spki, tcp)
        b.call("Page.enable")
        b.call("Page.addScriptToEvaluateOnNewDocument", {"source": OBSERVE})
        b.call("Page.navigate", {"url": origin + "/"})
        deadline = time.monotonic() + 30
        while not b.js("Boolean(document.querySelector('#rename'))"):
            if time.monotonic() > deadline:
                raise RuntimeError("page did not load")
            time.sleep(.5)
        b.js(f"""document.querySelector('#tcp').checked = {json.dumps(tcp)};
            document.querySelector('#name').value = {json.dumps(name)};
            document.querySelector('#rename').requestSubmit(); true""")
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            s = b.js("sample()")
            with lock:
                print(json.dumps({"viewer": name, "t": round(seconds - (end - time.monotonic()), 1),
                                  **s}), flush=True)
            if s.get("frames"):
                record["route"] = {k: s.get(k) for k in ("candidate", "protocol", "relay",
                                                         "codec", "width", "frames", "remote")}
            if s.get("colour"):
                r, g, bl = s["colour"]
                name_ = ("green" if g > 120 and g > r + 60 and g > bl + 60 else
                         "blue" if bl > 120 and bl > r + 60 and bl > g + 40 else
                         "yellow" if r > 150 and g > 120 and bl < 90 else None)
                if name_ and (not record["colours"] or record["colours"][-1] != name_):
                    record["colours"].append(name_)
            time.sleep(1)
    except Exception as error:  # Reported, never raised: the other viewer keeps running.
        record["error"] = str(error)[:200]
    finally:
        if b:
            b.close()


def main():
    origin, spki, seconds = sys.argv[1], sys.argv[2], int(sys.argv[3])
    chrome = shutil.which("google-chrome-stable") or shutil.which("google-chrome")
    if not chrome:
        sys.exit("no Chrome on the VM")
    lock, summary = threading.Lock(), []
    tag = os.urandom(3).hex()
    threads = [threading.Thread(target=viewer, args=(f"vm-{kind}-{tag}", origin, chrome, spki,
                                                     kind == "tcp", seconds, lock, summary))
               for kind in ("udp", "tcp")]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    print(json.dumps({"summary": summary}), flush=True)


if __name__ == "__main__":
    main()
