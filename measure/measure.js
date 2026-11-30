import { createHarbourView } from '/game/harbour.js';
import { HarbourSession, deviceProof } from '/net/session.js';
import { SailMedia, deviceClass } from '/net/media.js';
import { Account } from '/play/account.js';

const status = document.querySelector('#status');
const output = document.querySelector('#result');
const canvas = document.querySelector('#water');
const stages = [0, 1, 4, 8];
const tiers = [2, 2, 1, 1, 1, 1, 0, 0];
const widths = [240, 480, 960];
const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const account = new Account();
let session, viewer;
const requested = new Map();
let view, interrupted = false, pressure = null, observer;
let frameTimes, lastFrame, failReason, sampleScene;
const fail = error => { failReason ??= error.message; };

function healthy() {
  if (failReason || interrupted || document.hidden || (viewer && !viewer.active))
    throw Error(failReason || viewer?.reason || 'Measurement interrupted. Reopen this page in the foreground.');
}

async function until(predicate, label) {
  const deadline = performance.now() + 45000;
  while (!predicate()) {
    healthy();
    if (performance.now() >= deadline) throw Error('Timed out waiting for ' + label);
    await sleep(100);
  }
}

function scene(viewer, moving, start, now) {
  const frame = viewer.session.snapshot(now);
  const own = frame.ships.find(s => s.isSelf);
  const elapsed = (now - start) / 1000;
  // Fill the qualification scene to 32 hulls without admitting invented media identities.
  frame.ships = [own, ...Array.from(requested.keys(), id => frame.ships.find(s => s.id === id)).filter(Boolean)];
  while (frame.ships.length < 32) {
    const i = frame.ships.length;
    frame.ships.push({...own, id: -i, owner: '', isSelf: false, anchored: true});
  }
  for (let i = 0; i < frame.ships.length; i++) {
    const s = frame.ships[i];
    if (!i) {
      s.x = -35;
      s.z = moving ? -52 + 5 * elapsed : -52;
      s.heading = 0;
    } else {
      s.x = -35 + (i % 2 ? 1 : -1) * (10 + 5 * Math.floor(i / 2));
      s.z = -30 + 4 * i;
    }
  }
  viewer.frame(frame);
  return frame;
}

async function inbound(viewer) {
  const reports = await viewer.pc.getStats();
  return [...viewer.watches.values()].map(w => {
    const row = [...reports.values()].find(s => s.type === 'inbound-rtp' &&
      s.ssrc === w.binding?.source.primary);
    if (!row || !w.last || w.stale || !w.video || w.canvas?.width !== widths[requested.get(w.sail.ship)] ||
        reports.get(row.codecId)?.mimeType?.toLowerCase() !== 'video/vp8') {
      throw Error('Missing live VP8 tier ' + JSON.stringify({ ship: w.sail.ship, ssrc: w.binding?.source.primary,
        mid: w.binding?.mid, expected: widths[requested.get(w.sail.ship)], width: w.canvas?.width,
        stale: w.stale, decoded: row?.framesDecoded, codec: reports.get(row?.codecId)?.mimeType,
        inbound: [...reports.values()].filter(r => r.type === 'inbound-rtp').map(r => r.ssrc) }));
    }
    return {ship: w.sail.ship, ssrc: row.ssrc, tier: w.tier, width: w.canvas.width,
      painted: w.last, frames: row.framesDecoded, dropped: row.framesDropped ?? null,
      decodeSeconds: row.totalDecodeTime ?? null, bytes: row.bytesReceived};
  });
}

async function sample(viewer, count, moving, battery) {
  healthy();
  const before = await inbound(viewer);
  const start = performance.now();
  const intervals = [];
  frameTimes = intervals;
  lastFrame = null;
  sampleScene = now => scene(viewer, moving, start, now);
  try { await sleep(6000); }
  finally { sampleScene = null; frameTimes = null; }
  healthy();
  if (intervals.length < 2) throw Error('Renderer stopped');
  const after = await inbound(viewer);
  if (after.length !== count || before.length !== count) throw Error('Concurrent sail count changed');
  const tracks = after.map((end, i) => {
    const begin = before[i];
    if (end.ssrc !== begin.ssrc || end.frames <= begin.frames || end.painted <= begin.painted)
      throw Error('A remote sail stopped decoding or painting');
    const frames = end.frames - begin.frames;
    return {ship: end.ship, tier: end.tier, width: end.width, frames,
      dropped: end.dropped == null ? null : end.dropped - begin.dropped,
      decodeMsPerFrame: end.decodeSeconds == null ? null : 1000 * (end.decodeSeconds - begin.decodeSeconds) / frames,
      payloadBps: (end.bytes - begin.bytes) * 8000 / (performance.now() - start)};
  });
  intervals.sort((a,b) => a - b);
  const target = deviceClass() === 'phone' ? 33.3 : 16.7;
  return {count, view: moving ? 'sail-by' : 'stationary', samples: intervals.length,
    p50: percentile(intervals, .50), p95: percentile(intervals, .95),
    late: intervals.filter(ms => ms > target).length, tracks,
    heapBytes: performance.memory?.usedJSHeapSize ?? null, pressure,
    battery: battery ? {level: battery.level, charging: battery.charging} : null};
}

function renderer() {
  const gl = canvas.getContext('webgl2');
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
}

async function run() {
  if (sessionStorage.getItem('fleet-measure-running')) {
    sessionStorage.removeItem('fleet-measure-running');
    throw Error('The previous run was interrupted by a reload. Reopen the page to start a fresh measurement.');
  }
  sessionStorage.setItem('fleet-measure-running', '1');
  const response = await fetch('/measure/setup', {cache: 'no-store'});
  if (!response.ok) throw Error('Captain measurement setup unavailable (HTTP ' + response.status + ')');
  const {captain, run, key, sources} = await response.json();
  const device = deviceClass();
  const target = device === 'phone' ? 33.3 : 16.7;
  let battery = null;
  try { battery = await navigator.getBattery?.(); } catch {}
  try {
    observer = new PressureObserver(rows => { pressure = rows.at(-1)?.state ?? null; });
    await observer.observe('cpu');
  } catch {}
  view = createHarbourView(canvas, {sampleFrame: now => sampleScene?.(now), onFrame() {
    const now = performance.now();
    if (frameTimes && lastFrame != null) frameTimes.push(now - lastFrame);
    lastFrame = now;
  }});
  const gpu = renderer();
  const proxy = /swiftshader|llvmpipe|softpipe|software rasterizer/i.test(gpu);
  const scope = proxy ? 'PROXY' : device;
  view.reserveSailLayers(8);
  status.textContent = 'Opening receiver…';
  const identity = await account.refresh();
  session = await HarbourSession.open({
    principal: identity.principal,
    csrf: () => account.state.csrf,
    credential: async () => account.placeCredential(await deviceProof()),
    onError: fail,
    onQueue: n => { status.textContent = 'Ocean full, ' + n + ' ahead'; },
  });
  viewer = new SailMedia(session, {
    setSailSource: (...args) => view.setSailSource(...args),
    sailLayerCeiling: id => requested.get(id),
    requestedSailLayer: id => requested.get(id),
    measureSources: () => [...requested.keys()],
  }, () => {});
  await viewer.start(null, false, {measure: true});
  sampleScene = now => scene(viewer, false, now, now);
  const rows = [];
  for (const count of stages) {
    status.textContent = 'Connecting ' + count + ' remote sails…';
    while (requested.size < count) {
      const i = requested.size;
      requested.set(sources[i], tiers[i]);
    }
    await until(() => [...requested].every(([id, tier]) => {
      const w = viewer.watches.get(id);
      return w?.last && !w.stale && w.canvas.width === widths[tier] && w.tier === ['far','mid','near'][tier];
    }), 'all ' + count + ' negotiated VP8 tiers');
    for (const moving of [false, true]) {
      status.textContent = count + ' remote sails · ' + (moving ? 'sail-by' : 'stationary view');
      rows.push(await sample(viewer, count, moving, battery));
    }
  }
  const cap = Math.max(0, ...stages.filter(n => rows.filter(r => r.count <= n).every(r => r.p95 <= target)));
  const details = {device, target, gpu, deviceMemoryGiB: navigator.deviceMemory ?? null,
    thermalState: navigator.thermalState ?? null, workload: 'boat-receiver-32', rows};
  const body = JSON.stringify({captain, device, scope, cap, details: JSON.stringify(details)});
  const bytes = Uint8Array.from(key.match(/../g), byte => parseInt(byte, 16));
  const signingKey = await crypto.subtle.importKey('raw', bytes, {name: 'HMAC', hash: 'SHA-256'}, false, ['sign']);
  const tag = await crypto.subtle.sign('HMAC', signingKey, new TextEncoder().encode(body));
  const signature = Array.from(new Uint8Array(tag), b => b.toString(16).padStart(2,'0')).join('');
  const post = await fetch('/measure/result', {method: 'POST', body, headers: {
    'Content-Type': 'application/json', 'X-Measure-Run': run, 'X-Measure-Signature': signature}});
  if (post.status !== 201 || (await post.text()) !== run) throw Error('Harbour did not confirm the signed result (HTTP ' + post.status + ')');
  output.textContent = scope + ' · ' + cap + ' remote sails · p95 target ' + target + ' ms · ' + run;
  status.textContent = 'Result saved';
  const copy = document.querySelector('#copy');
  copy.hidden = false;
  copy.onclick = () => navigator.clipboard.writeText(output.textContent);
}
document.addEventListener('visibilitychange', () => { if (document.hidden) interrupted = true; });
canvas.addEventListener('webglcontextlost', () => fail(Error('Graphics context lost')));
async function close() {
  observer?.disconnect();
  viewer?.close();
  await session?.close();
  view?.dispose();
}
window.addEventListener('pagehide', () => { interrupted = true; void close(); }, {once: true});
run().catch(e => { status.textContent = 'Measurement stopped. ' + e.message; })
  .finally(async () => {
    sessionStorage.removeItem('fleet-measure-running');
    await close();
  });
