"""Exchange Glimmer frames in two invite sessions, then repeat with Chromium's UDP disabled."""
import argparse
import base64
import copy
import json
from contextlib import ExitStack, contextmanager
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import re

import multi_sail

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "vm"))
from check import Chrome, start
import raft_stage

# Observe the production page's actual peer and last authoritative ocean image.
# Never retain request headers, SDP or TURN credentials in evidence.
OBSERVE = """
window.pcs = [];
window.diagnostics = [];
const trace = data => {
  diagnostics.push({ms: Math.round(performance.now()), ...data});
  if (diagnostics.length > 180) diagnostics.shift();
};
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(config) { super(config); pcs.push(this); }
};
const captureStream = HTMLCanvasElement.prototype.captureStream;
HTMLCanvasElement.prototype.captureStream = function (...args) {
  window.publishedCanvas = this;
  return captureStream.apply(this, args);
};
const play = HTMLVideoElement.prototype.play;
HTMLVideoElement.prototype.play = function () { window.remoteSail = this; return play.call(this); };
const send = window.fetch;
window.fetch = async (...args) => {
  const r = await send(...args);
  if (r.url.endsWith('/harbour/media') || r.url.endsWith('/harbour/session')) {
    const packet = JSON.parse(args[1].body);
    const action = packet.action ?? packet;
    if (r.ok && action.WatchSail) window.selection = action.WatchSail;
    const kind = typeof action === 'string' ? action : Object.keys(action)[0];
    if (!r.ok || !['Pulse', 'Snapshot'].includes(kind)) trace({kind, status:r.status});
  }
  if (r.ok && r.url.endsWith('/harbour/session')) {
    const image = await r.clone().json();
    if (!window.ocean || BigInt(image.tick) >= BigInt(ocean.tick)) {
      window.ocean = image;
      window.dispatchEvent(new Event('ocean-frame'));
    }
  }
  return r;
};
window.canWatch = () => {
  const status = document.querySelector('#media-state').textContent;
  if (/refused|did not answer|expired|closed|disconnected|unknown video/i.test(status)) throw Error(status);
  return !document.querySelector('#watch').disabled;
};
window.own = () => ocean.fleet.find(s => s.hull.id === ocean.ship);
window.separation = () => {
  const [a,b] = ocean.fleet;
  return b ? Math.hypot(a.hull.x-b.hull.x, a.hull.z-b.hull.z)/1000 : 0;
};
window.rtc = async () => {
  const stats = await pcs.at(-1).getStats();
  const inbound = [...stats.values()].find(s => s.type === 'inbound-rtp' && s.kind === 'video');
  const transport = [...stats.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
  const pair = transport && stats.get(transport.selectedCandidatePairId);
  const candidate = pair && stats.get(pair.localCandidateId);
  return {frames: inbound?.framesDecoded || 0, bytes: inbound?.bytesReceived || 0,
    width: inbound?.frameWidth, codec: stats.get(inbound?.codecId)?.mimeType,
    candidate: candidate?.candidateType, protocol: candidate?.protocol, relay: candidate?.relayProtocol};
};
setInterval(async () => {
  if (!pcs.length || pcs.at(-1).connectionState !== 'connected') return;
  const m = await pcs.at(-1).getStats();
  const outbound = [...m.values()].filter(s => s.type === 'outbound-rtp').map(
    s => [s.rid, s.frameWidth, s.framesEncoded, s.targetBitrate, s.qualityLimitationReason, s.active]);
  const transport = [...m.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
  const pair = transport && m.get(transport.selectedCandidatePairId);
  trace({rtc: await rtc(), outbound, available: pair?.availableOutgoingBitrate, tick:window.ocean?.tick});
}, 1000);
window.palette = source => {
  const c = document.createElement('canvas'); c.width=640; c.height=480;
  const ctx = c.getContext('2d'); ctx.drawImage(source, 0, 0, c.width, c.height);
  const pixels = ctx.getImageData(0, 0, c.width, c.height).data;
  // Average all pixels of each block. A single sample can miss the moon,
  // stars and HUD in Glimmer's dark sky, or land on a moving sprite.
  const rgb = Array(16 * 12 * 3).fill(0);
  let peak = 0;
  for (let y=0; y<480; ++y) for (let x=0; x<640; ++x) {
    const block = (Math.floor(y/40)*16 + Math.floor(x/40))*3;
    const at = (y*640+x)*4;
    peak = Math.max(peak, pixels[at]);
    for (let k=0; k<3; ++k) rgb[block+k] += pixels[at+k];
  }
  return {peak, rgb:rgb.map(sum => sum/1600)};
};
window.hearts = () => {
  const v = window.remoteSail;
  if (!v?.srcObject || !v.videoWidth) return false;
  const c = document.createElement('canvas'); c.width=640; c.height=480;
  const ctx = c.getContext('2d'); ctx.drawImage(v,0,0,640,480);
  const d = ctx.getImageData(0,0,640,40).data;
  // Pink life counters only appear after Enter on Glimmer's title screen.
  let pink=0;
  for (let i=0;i<d.length;i+=4)
    if(Math.abs(d[i]-255)<23 && Math.abs(d[i+1]-122)<20 && Math.abs(d[i+2]-168)<20) pink++;
  return pink>12;
};
"""


@contextmanager
def service(executable, cwd, logfile):
    with logfile.open("w") as log, subprocess.Popen([executable], cwd=cwd, stdout=log,
                                                     stderr=subprocess.STDOUT) as proc:
        try:
            yield
        finally:
            if proc.poll() is None:
                name = subprocess.check_output(["ps", "-o", "comm=", "-p", str(proc.pid)], text=True).strip()
                if not Path(executable).name.startswith(name):
                    raise RuntimeError(f"Unexpected service process {name}")
                proc.terminate()
            proc.wait()


def wait(c, predicate):
    message = c.evaluate("""
        const done = arguments[0];
        function sample() {
          try {
            if ((""" + predicate + """)) return done(null);
            const media = document.querySelector('#media-state').textContent;
            if (/refused|expired|did not answer|disconnected/i.test(media)) return done(media);
            requestAnimationFrame(sample);
          } catch (error) { done(error.message); }
        }
        sample();
    """, asynchronous=True)
    if message:
        raise AssertionError(f"{predicate}: {message}")


def click(c, name):
    c.evaluate("document.getElementById(arguments[0]).click()", name)


def capture(c, target, stage):
    (target / (stage + ".png")).write_bytes(base64.b64decode(c.call("GET", "/screenshot")))
    sample = c.guest("""return {route: await rtc(), distance: separation(), hull: own().hull,
        status: document.querySelector('#media-state').textContent, tick:ocean.tick,
        generation:ocean.generation, berth:own().berth, selection:window.selection, hearts:hearts()}""")
    (target / (stage + ".json")).write_text(json.dumps(sample, indent=2))
    stats = sample["route"]
    print(f"{target.parent.name}/{target.name}/{stage}  tick {sample['tick']}  "
          f"{sample['distance']:.1f} m  {sample['status']}  "
          f"{stats['frames']} frames at {stats.get('width')} px  "
          f"{stats.get('candidate')}/{stats.get('relay') or stats.get('protocol')}", flush=True)
    return sample


def run(args, driver, origin, stack, profiles, route, browsers):
    names = ("north", "south", "east", "west") if route == "raft-stage" else ("north", "south")
    for name in names:
        evidence = args.evidence / route / name
        evidence.mkdir(parents=True, exist_ok=True)
        options = copy.copy(args)
        options.chrome_arg = [*args.chrome_arg]
        if route == "tcp":
            options.chrome_arg.append("--force-webrtc-ip-handling-policy=disable_non_proxied_udp")
        work = profiles / (route + name)
        work.mkdir()
        c = Chrome(driver, options, work, work / "profile", netlog=False)
        stack.callback(c.quit)
        c.call("POST", "/timeouts", {"script": None})
        c.call("POST", "/goog/cdp/execute", {"cmd": "Page.addScriptToEvaluateOnNewDocument",
                                            "params": {"source": OBSERVE + (raft_stage.FAULTS if route == "raft-stage" else "")}})
        c.go(origin)
        token = (args.ocean_dir / "ocean-config" / (name + ".jwt")).read_text().strip()
        c.evaluate("""document.querySelector('#tcp').checked=arguments[1];
            if (arguments[2]) document.querySelector('#disk').value=arguments[2];
            document.querySelector('#ticket').value=arguments[0]; document.querySelector('#join').requestSubmit()""",
                   token, route == "tcp", ("disposable" if name == "south" else "none") if route == "raft-stage" else None)
        browsers.append((c, evidence))
        if route == "raft-stage":
            wait(c, "window.ocean && pcs.at(-1)?.connectionState === 'connected'")
    if route == "raft-stage":
        raft_stage.run(browsers, click, wait)
        return
    for c, _ in browsers:
        wait(c, "!document.querySelector('#share').disabled")
        click(c, "share")
    for c, evidence in browsers:
        wait(c, "canWatch() && pcs.at(-1)?.connectionState === 'connected'")
        # A declined, in-range publication has no decoder traffic.
        stats = c.guest("return rtc()")
        assert stats["bytes"] == 0 and stats["frames"] == 0, stats
        capture(c, evidence, "before-consent")
        click(c, "watch")
    for c, evidence in browsers:
        wait(c, "window.remoteSail?.videoWidth > 0")
        assert not c.evaluate("return hearts()")
        s = capture(c, evidence, "title")
        assert s["route"]["codec"].lower() == "video/vp8"
        if route == "tcp":
            assert (s["route"]["candidate"], s["route"]["relay"]) == ("relay", "tcp"), s
        else:
            assert s["route"]["candidate"] in ("host", "srflx", "prflx"), s
    for i, (publisher, _) in enumerate(browsers):
        publisher.evaluate("document.activeElement.blur()")
        publisher.key("\ue006")
        wait(publisher, "document.activeElement.matches('.hv-screen')")
        publisher.key("\ue006")
        publisher.evaluate("document.querySelector('.hv-helm').click()")
        viewer, evidence = browsers[1-i]
        wait(viewer, "hearts()")
        capture(viewer, evidence, "playing")
        if i == 0:
            assert not publisher.evaluate("return hearts()"), "viewer decoded its own sail"

    for c, evidence in browsers:
        wait(c, "window.remoteSail?.videoWidth === 640")
        capture(c, evidence, "near")

    for c, _ in browsers:
        click(c, "hide")
    for c, evidence in browsers:
        wait(c, "!remoteSail.srcObject && document.querySelector('#hide').disabled")
        capture(c, evidence, "consent-refused")
    previous = [c.evaluate("return selection.admission") for c, _ in browsers]
    for c, _ in browsers:
        click(c, "rejoin")
    for c, _ in browsers:
        wait(c, "canWatch()")
        click(c, "watch")
    for i, (c, evidence) in enumerate(browsers):
        wait(c, "remoteSail?.srcObject && remoteSail.videoWidth === 640")
        fresh = capture(c, evidence, "fresh-exchange")
        assert fresh["selection"]["admission"] != previous[i] and fresh["route"]["frames"] > 0
        # Glimmer can finish its round between receipts. Match the new decoder
        # to the other VM's current screen, including the game's end screen.
        peer = browsers[1-i][0].evaluate("return palette(publishedCanvas)")
        received = c.evaluate("return palette(remoteSail)")
        error = sum(abs(x-y) for x, y in zip(peer["rgb"], received["rgb"])) / len(peer["rgb"])
        match = {"publisherPeak": peer["peak"], "decoderPeak": received["peak"], "meanRgbError": error}
        (evidence / "fresh-pixels.json").write_text(json.dumps(match, indent=2))
        assert min(peer["peak"], received["peak"]) > 40 and error < 18, match

    # Suspend the two real senders while their VMs and authenticated helms continue.
    for c, _ in browsers:
        c.guest("""const s=pcs.at(-1).getSenders().find(s=>s.track); window.resumeTrack=s.track;
                   window.sender=s; await s.replaceTrack(null)""")
    for c, evidence in browsers:
        wait(c, "document.querySelector('#media-state').textContent.includes('Stale')")
        capture(c, evidence, "stale")
    south, evidence = browsers[1]
    click(south, "anchor")
    wait(south, "own().hull.x > -26000 && own().hull.speed > 0")
    click(south, "anchor")
    wait(south, "own().helm.anchored && !own().hull.speed")
    click(south, "moor")
    wait(south, "own().berth != null")
    capture(south, evidence, "berthed-with-stale-media")
    click(south, "cast")
    wait(south, "own().berth == null")
    for c, _ in browsers:
        c.guest("await sender.replaceTrack(resumeTrack)")

    # Sail north towards open water. The server computes every distance.
    north = browsers[0][0]
    north.evaluate("""
        function steady() {
          if (own().hull.heading < 166) return;
          window.removeEventListener('ocean-frame', steady);
          window.dispatchEvent(new KeyboardEvent('keyup', {code:'KeyA'}));
        }
        let clearingReef = false;
        function avoidReef() {
          const ship = own();
          if (separation() >= 280) {
            window.removeEventListener('ocean-frame', avoidReef);
            if (clearingReef) window.dispatchEvent(new KeyboardEvent('keyup', {code:'KeyD'}));
            return;
          }
          if (!clearingReef && !ship.helm.anchored && ship.hull.speed === 0 && separation() > 30) {
            clearingReef = true;
            window.dispatchEvent(new KeyboardEvent('keydown', {code:'KeyD'}));
          } else if (clearingReef && ship.hull.speed >= 1500) {
            clearingReef = false;
            window.dispatchEvent(new KeyboardEvent('keyup', {code:'KeyD'}));
          }
        }
        window.addEventListener('ocean-frame', steady);
        window.addEventListener('ocean-frame', avoidReef);
        window.dispatchEvent(new KeyboardEvent('keydown', {code:'KeyA'}))""")
    click(north, "anchor")
    wait(north, "own().hull.heading >= 166 && own().helm.turn === 0")
    for c, evidence in browsers:
        wait(c, "remoteSail?.videoWidth === 320 && separation()>70")
        capture(c, evidence, "mid")
    for c, evidence in browsers:
        wait(c, "remoteSail?.videoWidth === 160 && separation()>160")
        capture(c, evidence, "far")
    for c, evidence in browsers:
        wait(c, "separation() >= 280 && !remoteSail.srcObject")
        capture(c, evidence, "exit")
    click(north, "anchor")
    wait(north, "own().helm.anchored && !own().hull.speed")
    # Rejoin media outside the AOI. No fresh seat may inherit the last pixels.
    for c, _ in browsers:
        click(c, "rejoin")
    for c, evidence in browsers:
        wait(c, "pcs.at(-1)?.connectionState === 'connected' && document.querySelector('#watch').disabled")
        s = capture(c, evidence, "rejoin")
        assert s["route"]["frames"] == 0 and s["distance"] >= 280
    print(route + " passed", flush=True)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for exe in ("harbour", "ocean", "sfu", "chromedriver", "chrome"):
        p.add_argument("--" + exe, required=True)
    p.add_argument("--route", choices=("direct", "tcp", "both", "raft-stage", "multi"), default="both")
    p.add_argument("--chrome-arg", action="append", default=[])
    p.add_argument("--ocean-dir", type=Path, required=True)
    p.add_argument("--evidence", type=Path, required=True)
    args = p.parse_args()
    for name in ("harbour", "ocean", "sfu", "chromedriver", "chrome"):
        executable = shutil.which(getattr(args, name))
        if executable is None:
            p.error(f"{name} executable not found: {getattr(args, name)}")
        setattr(args, name, str(Path(executable).resolve()))
    args.evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as services:
        path = Path(scratch)
        driver = services.enter_context(start([args.chromedriver, "--port=0"], args.evidence / "driver.log",
                                              r"started successfully on port (\d+)"))
        for route in (("direct", "tcp") if args.route == "both" else (args.route,)):
            # Separate durable oceans give both voyages the same real spawn positions.
            with tempfile.TemporaryDirectory(dir=scratch) as home, ExitStack() as voyage:
                home = Path(home)
                (home / "ocean-config").symlink_to((args.ocean_dir / "ocean-config").resolve())
                (home / "ocean-volume").mkdir()
                voyage.enter_context(service(args.ocean, home, args.evidence / (route + "-ocean.log")))
                port = voyage.enter_context(start([args.harbour, "0"], args.evidence / (route + "-harbour.log"),
                                                  r"^LISTEN 127\.0\.0\.1:(\d+)$"))
                # Keep lifecycle events. TURN's packet diagnostics contain wire bytes.
                voyage.enter_context(start([args.sfu], args.evidence / (route + "-sfu.log"),
                    r"^turn listening (\d+)$", cwd=home,
                    keep=re.compile(r"^(?:media Room:|turn listening |served |SFU )").match))
                browsers = []
                try:
                    origin = f"http://127.0.0.1:{port}"
                    if route == "multi":
                        multi_sail.voyage(args, driver, origin, voyage, path, route, browsers, wait)
                    else:
                        run(args, driver, origin, voyage, path, route, browsers)
                except BaseException:
                    for c, evidence in browsers:
                        state = c.evaluate("""return {page:location.pathname,
                            status:document.querySelector('#status')?.textContent,
                            media:document.querySelector('#media-state')?.textContent,
                            guest:document.querySelector('#guest')?.textContent,
                            pcs:window.pcs?.map(p => [p.connectionState,p.signalingState]),
                            diagnostics:window.diagnostics}""")
                        (evidence / "console.json").write_text(json.dumps(c.call("POST", "/log", {"type":"browser"}), indent=2))
                        (evidence / "failure.json").write_text(json.dumps(state, indent=2))
                        print({key: state[key] for key in ("status", "media", "guest")}, flush=True)
                    raise


if __name__ == "__main__":
    main()
