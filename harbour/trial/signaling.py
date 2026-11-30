"""Check decoded frame ownership while reusing live SFU receive sections."""
import copy
import json

CAPTAINS = {"Aster": "#d73027", "Beryl": "#1a9850", "Cobalt": "#4575b4"}
SWAPS = 20

PROBE = r"""
const {HarbourSession} = await import('/net/session.js');
const {SailMedia} = await import('/net/media.js');
const [name, color, tcp] = args;
const diagnostics = window.diagnostics = [];
let session;
try {
  session = await HarbourSession.open({name, onError: error => {
    window.mediaFailure = error.message;
  }});
} catch (error) {
  diagnostics.push({roomOpen: error.stack, refusal: error.reason});
  throw error;
}
const canvas = document.createElement('canvas');
canvas.width = 640;
canvas.height = 480;
const ctx = canvas.getContext('2d');
let frame = 0;
setInterval(() => {
  ctx.fillStyle = color;
  ctx.fillRect(0, 0, 640, 480);
  ctx.fillStyle = 'white';
  ctx.fillRect(frame++ % 600, 60, 20, 20);
}, 66);

const samples = new Map();
const targets = new WeakMap();
const videoFrames = new WeakMap();
const receiverProbes = new WeakMap();
const peersWithProbe = new WeakSet();
const sampledFrames = [];
const workerUrl = URL.createObjectURL(new Blob([`
  self.onrtctransform = ({transformer}) => {
    const {port} = transformer.options;
    const keyframes = new Set();
    transformer.readable.pipeThrough(new TransformStream({
      transform(frame, output) {
        const {synchronizationSource: ssrc, rtpTimestamp = frame.timestamp} = frame.getMetadata();
        const keyframe = frame.type === 'key';
        port.postMessage({rtpTimestamp, ssrc, keyframe,
          afterKeyframe: keyframes.has(ssrc)});
        if (keyframe) keyframes.add(ssrc);
        output.enqueue(frame);
      }
    })).pipeTo(transformer.writable);
  };
`], {type: 'text/javascript'}));
const frameWorker = new Worker(workerUrl);
URL.revokeObjectURL(workerUrl);
function observeReceiver(receiver) {
  if (receiverProbes.has(receiver)) return;
  const {port1, port2} = new MessageChannel();
  const encoded = new Map();
  receiverProbes.set(receiver, encoded);
  port1.onmessage = ({data}) => {
    const matches = encoded.get(data.rtpTimestamp) ?? [];
    matches.push(data);
    encoded.set(data.rtpTimestamp, matches);
  };
  receiver.transform = new RTCRtpScriptTransform(frameWorker, {port: port2}, [port2]);
}
function frameEvidence(sample) {
  const {encoded, ...fields} = sample;
  const matches = encoded?.get(fields.rtpTimestamp) ?? [];
  const source = matches.length === 1 ? matches[0] : matches.find(f => f.ssrc === fields.receiverSsrc);
  return {...fields, encodedSsrc: source?.ssrc ?? null, keyframe: source?.keyframe ?? null,
    afterKeyframe: source?.afterKeyframe ?? null};
}
const swaps = [];
const misbound = [];
const unattributed = [];
const routes = [];
let peer;
let glare = null;
const view = {requestedSailLayer: () => 2, setSailSource(ship, source) {
  if (!source) samples.delete(ship);
}};
const frameCallback = HTMLVideoElement.prototype.requestVideoFrameCallback;
HTMLVideoElement.prototype.requestVideoFrameCallback = function (read) {
  return frameCallback.call(this, (now, metadata) => {
    const {width, height, presentedFrames, processingDuration, rtpTimestamp} = metadata;
    videoFrames.set(this, {width, height, presentedFrames, processingDuration,
      rtpTimestamp: rtpTimestamp ?? null});
    read(now, metadata);
  });
};
const colorError = (actual, expected) =>
  expected.reduce((sum, channel, i) => sum + (channel - actual[i]) ** 2, 0);
const draw = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (...input) {
  draw.apply(this, input);
  const target = targets.get(this.canvas);
  if (!target) return;
  const {watch, receiver} = target;
  const ship = watch.sail.ship;
  const expected = window.colors?.[ship];
  if (!expected) return;
  const pixel = (x, y) => Array.from(this.getImageData(x, y, 1, 1).data.slice(0, 3));
  // The moving marker crosses y=15 on the 160x120 layer.
  const middle = this.canvas.height >> 1;
  const first = pixel(15, middle);
  const binding = watch.binding;
  const key = [watch.sail.publication, binding.mid, binding.source.primary].join('/');
  const video = input[0];
  const sources = receiver.getSynchronizationSources();
  const current = sources.reduce((latest, source) =>
    !latest || source.timestamp > latest.timestamp ? source : latest, null);
  const frame = {key, ship, rtpTimestamp: null, ...videoFrames.get(video), receiverSsrc: current?.source ?? null,
    encoded: receiverProbes.get(receiver)};
  sampledFrames.push(frame);
  if (colorError(first, expected) >= 45 ** 2) {
    const pixels = [first, pixel(this.canvas.width >> 1, middle), pixel(15, this.canvas.height - 16)];
    const owner = Object.keys(window.colors).find(id => pixels.every(
      rgb => colorError(rgb, window.colors[id]) < 45 ** 2));
    const faults = owner ? misbound : unattributed;
    if (!faults.some(row => row.key === key && row.owner === owner)) {
      faults.push({key, ship, owner, pixels, expected, frame,
        videoSize: [video.videoWidth, video.videoHeight], readyState: video.readyState,
        muted: video.srcObject?.getVideoTracks()[0]?.muted, firstFrame: !watch.last});
    }
    return;
  }
  if (samples.get(ship)?.key !== key) {
    const sample = {ship, key, admission: watch.sail.admission, mid: binding.mid};
    swaps.push(sample);
    samples.set(ship, sample);
  }
};
const bind = SailMedia.prototype.bind;
SailMedia.prototype.bind = function (watch, receiver) {
  bind.call(this, watch, receiver);
  targets.set(watch.canvas, {watch, receiver});
};
const rollback = RTCPeerConnection.prototype.setLocalDescription;
RTCPeerConnection.prototype.setLocalDescription = async function (description) {
  await rollback.call(this, description);
  if (description.type === 'rollback') diagnostics.push({rollback: true, state: this.signalingState});
};
const remote = RTCPeerConnection.prototype.setRemoteDescription;
RTCPeerConnection.prototype.setRemoteDescription = async function (description) {
  if (!peersWithProbe.has(this)) {
    peersWithProbe.add(this);
    this.addEventListener('track', ({receiver}) => observeReceiver(receiver));
  }
  const row = {remote: description.type, sections: description.sdp.split(/\r?\nm=/).length - 1};
  diagnostics.push(row);
  try { await remote.call(this, description); }
  catch (error) { row.error = error.message; throw error; }
};

const media = session.media.bind(session);
session.media = async (admission, action) => {
  const kind = typeof action === 'string' ? action : Object.keys(action)[0];
  let state;
  try {
    state = await media(admission, action);
  } catch (error) {
    diagnostics.push({kind, error: error.message});
    throw error;
  }
  const row = {kind, released: state.releases?.map(r => [r.publication, r.stop?.primary.ssrc]),
    result: state.result && Object.keys(state.result)[0], offer: state.offer?.[0],
    needed: state.needed};
  if (kind !== 'Pulse' || row.result || row.offer || row.released?.length) diagnostics.push(row);
  if (glare?.armed && state.offer && !state.result && !peer.pending) {
    glare.armed = false;
    glare.offer = state.offer[0];
    // The room really has the proposal outstanding. Delay its delivery by one
    // response so the live client offer crosses it.
    return {...state, offer: null, needed: peer.slots + 1};
  }
  return state;
};

async function publish() {
  peer = new SailMedia(session, view, media => {
    if (media.reason) window.mediaFailure = media.reason;
    if (media.pc) window.pcs = [media.pc];
  });
  await peer.start(canvas, tcp);
}
window.probe = {
  samples, swaps, routes,
  get frames() { return sampledFrames.map(frameEvidence); },
  get misbound() { return misbound.map(row => ({...row, frame: frameEvidence(row.frame)})); },
  get unattributed() { return unattributed.map(row => ({...row, frame: frameEvidence(row.frame)})); },
  armGlare() { glare = {armed: true}; },
  glareResult() {
    const named = diagnostics.findIndex(row => row.result === 'Glare' && row.offer === glare?.offer);
    const retry = diagnostics.slice(named + 1);
    return glare?.offer && named >= 0 && retry.some(row => row.rollback) &&
      retry.some(row => row.kind === 'Answer') && retry.some(row => row.result === 'Accepted') &&
      peer.pc.signalingState === 'stable';
  },
  async route() {
    const report = await peer.pc.getStats();
    const transport = [...report.values()].find(s => s.type === 'transport' && s.selectedCandidatePairId);
    const pair = report.get(transport?.selectedCandidatePairId);
    const local = report.get(pair?.localCandidateId);
    const row = {candidate: local?.candidateType, protocol: local?.protocol, relay: local?.relayProtocol};
    routes.push(row);
    return row;
  },
  async connection() {
    if (!peer.pc) return null;
    const pc = peer.pc;
    const report = await pc.getStats();
    return {ice: pc.iceConnectionState, gathering: pc.iceGatheringState,
      candidates: [...report.values()].filter(row => row.type.endsWith('-candidate')).map(
        ({type, candidateType, protocol, relayProtocol}) => ({type, candidateType, protocol, relayProtocol}))};
  },
  get own() { return peer.own; },
  get failure() { return peer.reason || window.mediaFailure; },
  async replace() {
    peer.close();
    await publish();
  },
  async stop() {
    peer.close();
    await session.close();
    frameWorker.terminate();
  }
};
await publish();
return session.prediction.current.ship;
"""


def wait(browser, predicate):
    result = browser.wait_js(f"""(() => {{
      if (probe.failure) return {{error: probe.failure}};
      if ({predicate}) return {{ok: true}};
    }})()""")
    assert result == {"ok": True}, result


def voyage(args, driver, origin, stack, profiles, route, browsers):
    from check import Chrome
    tcp = route == "signaling-tcp"
    options = copy.copy(args)
    options.chrome_arg = [*args.chrome_arg, "--disable-gpu", "--autoplay-policy=no-user-gesture-required"]
    if tcp:
        options.chrome_arg.append("--force-webrtc-ip-handling-policy=disable_non_proxied_udp")
    captains = []
    colors = {}
    for name, color in CAPTAINS.items():
        evidence = args.evidence / route / name
        evidence.mkdir(parents=True)
        work = profiles / (route + name)
        work.mkdir()
        browser = Chrome(driver, options, work, work / "profile", netlog=False)
        stack.callback(browser.quit)
        browser.go(origin + "/net/session.js")
        browsers.append((browser, evidence))
        ship = browser.guest(PROBE, name, color, tcp)
        colors[ship] = list(bytes.fromhex(color[1:]))
        captains.append((browser, evidence, ship))
    completed = 0
    try:
        for browser, _, _ in captains:
            browser.evaluate("window.colors = arguments[0]", colors)
            wait(browser, "probe.samples.size === 2")
            assert_route(browser, tcp)
        aster = captains[0][0]
        assert aster.evaluate("""return diagnostics.find(row => row.remote === 'answer').sections === 1 &&
          diagnostics.some(row => row.remote === 'answer' && row.sections === 3)""")
        aster.evaluate("probe.armGlare()")
        for number in range(SWAPS):
            browser, _, ship = captains[1 + number % 2]
            previous = browser.evaluate("return probe.own.admission")
            browser.guest("await probe.replace()")
            wait(browser, f"probe.own && probe.own.admission !== '{previous}' && probe.samples.size === 2")
            admission = browser.evaluate("return probe.own.admission")
            assert_route(browser, tcp)
            for viewer, _, viewer_ship in captains:
                if viewer_ship == ship:
                    continue
                wait(viewer, f"probe.samples.size === 2 && probe.samples.get({ship})?.admission === '{admission}'")
            completed += 1
            print(f"{route} swap {completed} decoded on both viewers", flush=True)
        wait(aster, "probe.glareResult()")
        for browser, _, _ in captains:
            misbound = browser.evaluate("return probe.misbound")
            assert not misbound, f"decoded frame belongs to a different captain: {misbound}"
            unattributed = browser.evaluate("return probe.unattributed")
            assert not unattributed, f"copied frame has no captain color: {unattributed}"
    finally:
        for browser, evidence, _ in captains:
            data = browser.guest("""return {samples: [...probe.samples.values()], swaps: probe.swaps,
                frames: probe.frames, misbound: probe.misbound, unattributed: probe.unattributed,
                glare: probe.glareResult(), routes: probe.routes,
                diagnostics, completed: args[0], failure: probe.failure, connection: await probe.connection()}""",
                completed)
            (evidence / "signaling.json").write_text(json.dumps(data, indent=2))
    for browser, _, _ in captains:
        browser.guest("await probe.stop()")


def assert_route(browser, tcp):
    row = browser.guest("return await probe.route()")
    if tcp:
        assert (row.get("candidate"), row.get("relay")) == ("relay", "tcp"), row
    else:
        assert row.get("candidate") in ("host", "srflx", "prflx") and row.get("protocol") == "udp", row
