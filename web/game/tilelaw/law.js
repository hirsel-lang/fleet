// Tile painter law (GUEST-SPEC §9 "Browser"): a stream from the test encoder, applied by the
// painter and uploaded into a sail texture array laid out as harbour.js lays it out, reads
// back (readPixels on the layer) as the source frame's tier image. Run by check.py.
import { createSailPainter, createTileUploader, createTierChooser, LAYER_W, LAYER_H, UPLOAD_BUDGET } from '../sailtiles.js';
import { TierEncoder, tierImage, cursorMessage, seatState } from './encoder.js';
import { createDesktop, arrowCursor } from './desktop.js';

const canvas = document.createElement('canvas');
const gl = canvas.getContext('webgl2');
const up = createTileUploader(gl);
const fbo = gl.createFramebuffer();
const readback = new Uint8Array(LAYER_W * LAYER_H * 4);

function sailArray() {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, LAYER_W, LAYER_H, 2);
  return tex;
}
function readLayer(tex, layer) {
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
  gl.framebufferTextureLayer(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, layer);
  gl.readPixels(0, 0, LAYER_W, LAYER_H, gl.RGBA, gl.UNSIGNED_BYTE, readback);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  return readback;
}
const idle = async (p) => { while (p.pending) await new Promise((r) => setTimeout(r, 0)); };
async function feed(p, msgs) { for (const m of msgs) p.apply(m); await idle(p); }
function drain(p, tex, layer) { while (p.upload(up, tex, layer, UPLOAD_BUDGET) > 0); }

// The tier image's aspect-fit rectangle in the layer, NEAREST-upscaled (integer scales only).
function expected(img) {
  const k = Math.min(LAYER_W / img.W, LAYER_H / img.H);
  if (k !== Math.floor(k)) throw new Error('law uses integer scales');
  const ox = (LAYER_W - img.W * k) >> 1, oy = (LAYER_H - img.H * k) >> 1;
  return { k, ox, oy, w: img.W * k, h: img.H * k, at: (x, y) => ((Math.floor((y - oy) / k) * img.W + Math.floor((x - ox) / k)) * 4) };
}
function compare(layer, img, overlay) {
  const e = expected(img);
  let bad = 0, max = 0, sum = 0, n = 0, first = null;
  for (let y = e.oy; y < e.oy + e.h; y++) {
    for (let x = e.ox; x < e.ox + e.w; x++) {
      const a = (y * LAYER_W + x) * 4, b = e.at(x, y);
      let worst = 0;
      for (let c = 0; c < 3; c++) {
        const want = overlay ? overlay(x, y, c, img.px[b + c]) : img.px[b + c];
        const d = Math.abs(layer[a + c] - want);
        sum += d; n++;
        if (d > worst) worst = d;
      }
      if (layer[a + 3] !== 255) worst = Math.max(worst, 255);
      if (worst > max) max = worst;
      if (worst) { bad++; first ??= [x, y, Array.from(layer.slice(a, a + 4))]; }
    }
  }
  return { bad, max, mean: sum / n, first };
}

const EDITS = ['type', 'type', 'scroll', 'chart', 'noise', 'tick', 'redraw', 'type', 'scroll', 'chart'];
const results = [];
function check(name, ok, detail) { results.push({ name, ok: !!ok, detail }); }

// Placement and scale: every quiescent point equals the source frame, exactly, at scale 1, 2, 4.
// The encoder's frame serial starts two below the wrap.
async function placement(tier) {
  const tex = sailArray(), d = createDesktop(), enc = new TierEncoder({ frame: 0xfffffffe });
  const p = createSailPainter({ tier });
  const fails = [];
  for (const edit of [null, ...EDITS]) {
    if (edit) d.edit(edit);
    const img = tierImage(d.frame(), 960, 540, tier);
    await feed(p, await enc.encode(img, tier));
    drain(p, tex, 0);
    const r = compare(readLayer(tex, 0), img);
    if (r.bad) fails.push({ edit, ...r });
  }
  check(`placement tier ${tier} (scale ${1 << tier})`, !fails.length && p.live && p.stats.gaps === 0,
    { fails, gaps: p.stats.gaps, live: p.live, records: p.stats.records });
}

// JPEG records: within the stated tolerance of the source.
async function jpegCase() {
  const tex = sailArray(), d = createDesktop(), enc = new TierEncoder({ codec: 'jpeg', quality: 0.9 });
  d.state.noise = 0;
  const p = createSailPainter({ tier: 0 });
  const worst = { mean: 0, p999: 0, max: 0 };
  for (const edit of [null, 'type', 'scroll', 'chart', 'redraw']) {
    if (edit) { d.edit(edit); d.state.noise = 0; }
    const img = tierImage(d.frame(), 960, 540, 0);
    await feed(p, await enc.encode(img, 0));
    drain(p, tex, 0);
    const layer = readLayer(tex, 0);
    const hist = new Uint32Array(256);
    let sum = 0;
    for (let i = 0; i < img.px.length; i += 4) for (let c = 0; c < 3; c++) { const v = Math.abs(layer[i + c] - img.px[i + c]); hist[v]++; sum += v; }
    const total = img.px.length / 4 * 3;
    let acc = 0, p999 = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.999) { p999 = v; break; } }
    let max = 0; for (let v = 255; v >= 0; v--) if (hist[v]) { max = v; break; }
    worst.mean = Math.max(worst.mean, sum / total); worst.p999 = Math.max(worst.p999, p999); worst.max = Math.max(worst.max, max);
  }
  // Tolerance: mean |error| ≤ 2 per channel and 99.9% of channels within 48. A misplaced or
  // stale tile on this desktop moves the mean by > 5.
  check('jpeg tier 0 within tolerance', worst.mean <= 2 && worst.p999 <= 48 && p.stats.jpeg > 0 && p.live, { ...worst, jpegMessages: p.stats.jpeg });
}

// A dropped message is a gap: reported with a refresh request, and the layer keeps the last
// whole frame instead of showing part of the new one; the refresh restores equality.
async function gapCase() {
  const tex = sailArray(), d = createDesktop(), enc = new TierEncoder();
  const gaps = [];
  const p = createSailPainter({ tier: 0, onGap: (g) => gaps.push(g) });
  let before;
  for (const edit of [null, 'type', 'scroll']) {
    if (edit) d.edit(edit);
    before = tierImage(d.frame(), 960, 540, 0);
    await feed(p, await enc.encode(before, 0));
    drain(p, tex, 0);
  }
  d.edit('redraw');
  const after = tierImage(d.frame(), 960, 540, 0);
  const msgs = await enc.encode(after, 0);
  // Apply the messages before the drop and upload, as a frame boundary may fall there.
  p.apply(msgs[0]); drain(p, tex, 0);
  await feed(p, msgs.slice(2));
  drain(p, tex, 0);
  const held = compare(readLayer(tex, 0), before);
  const reported = gaps.length === 1 && gaps[0].refresh;
  // The guest answers Refresh by owing every tile (§1.8).
  await feed(p, await enc.encode(after, 0, { all: true }));
  drain(p, tex, 0);
  const healed = compare(readLayer(tex, 0), after);
  check('dropped message is a gap, not a mixed frame', msgs.length >= 3 && reported && held.bad === 0 && healed.bad === 0,
    { messages: msgs.length, gaps, held, healed });
}

// §6: no layer until every tile is covered; a late joiner's first damage-only frame is not enough.
async function coverageCase() {
  const d = createDesktop(), enc = new TierEncoder();
  const tex = sailArray();
  await enc.encode(tierImage(d.frame(), 960, 540, 1), 1); // the stream before this viewer joined
  const p = createSailPainter({ tier: 1 });
  const seen = [];
  d.edit('scroll');
  await feed(p, await enc.encode(tierImage(d.frame(), 960, 540, 1), 1));
  seen.push(['damage only', p.live]);
  const img = tierImage(d.frame(), 960, 540, 1);
  const full = await enc.encode(img, 1, { all: true });
  for (const m of full.slice(0, -1)) { p.apply(m); seen.push([`refresh ${m[2]}`, p.live]); }
  p.apply(full[full.length - 1]);
  await idle(p);
  seen.push(['refresh complete', p.live]);
  drain(p, tex, 1);
  const r = compare(readLayer(tex, 1), img);
  const tiles = Math.ceil(480 / 32) * Math.ceil(270 / 30);
  check('no layer before full coverage', seen.slice(0, -1).every(([, l]) => !l) && seen.at(-1)[1] && r.bad === 0,
    { tiles, seen, bad: r.bad });
}

// Cursor: drawn over the tiles it covers, and gone from where it was.
async function cursorCase() {
  const tex = sailArray(), d = createDesktop(), enc = new TierEncoder();
  const p = createSailPainter({ tier: 0 });
  const cur = arrowCursor();
  const img = tierImage(d.frame(), 960, 540, 0);
  await feed(p, [await cursorMessage(cur.xhot, cur.yhot, cur.w, cur.h, 7, cur.px)]);
  await feed(p, await enc.encode(img, 0));
  const fails = [];
  for (const [x, y] of [[100, 100], [127, 119], [600, 300], [958, 538], [-5, 3]]) {
    p.setState(seatState({ RW: 960, RH: 540, x, y, shape: 7, s: 1, visible: true }));
    drain(p, tex, 0);
    const left = x - cur.xhot, top = y - cur.yhot;
    const overlay = (lx, ly, c, base) => {
      const sx = lx - left, sy = ly - top;
      if (sx < 0 || sy < 0 || sx >= cur.w || sy >= cur.h) return base;
      const o = (sy * cur.w + sx) * 4, a = cur.px[o + 3];
      return Math.round((cur.px[o + c] * a + base * (255 - a)) / 255);
    };
    const r = compare(readLayer(tex, 0), img, overlay);
    if (r.max > 1) fails.push({ x, y, ...r });
  }
  p.setState(seatState({ RW: 960, RH: 540, x: 600, y: 300, shape: 7, s: 1, visible: false }));
  drain(p, tex, 0);
  const hidden = compare(readLayer(tex, 0), img);
  check('cursor drawn where it is and nowhere else', !fails.length && hidden.bad === 0, { fails, hidden: hidden.bad });
}

// §2.5 hysteresis, hand-derived: promote at ≤ T, demote at > T + 10 m, one change per 2 s.
function tierCase() {
  const t = createTierChooser();
  const steps = [ // [distance m, ms, tier]; the hold counts from the last change
    [300, 0, -1], [250, 100, 2], [160, 200, 2], [160, 2100, 1], [165, 4200, 1], [171, 4250, 2],
    [60, 4300, 2], [60, 6250, 0], [79, 8400, 0], [81, 8500, 1], [279, 10600, 2], [280, 10700, -1],
    [255, 10800, -1], [250, 10900, 2],
  ];
  const got = steps.map(([dist, now]) => t.update(dist, now));
  check('tier hysteresis', got.every((v, i) => v === steps[i][2]), { got, want: steps.map((s) => s[2]) });
}

// ---- measurements (Full tier, one sail) ----
async function measure() {
  const tex = sailArray();
  const out = {};
  for (const kind of ['type', 'scroll', 'redraw']) {
    const d = createDesktop(), enc = new TierEncoder();
    const p = createSailPainter({ tier: 0 });
    await feed(p, await enc.encode(tierImage(d.frame(), 960, 540, 0), 0));
    drain(p, tex, 0);
    const frames = [];
    for (let i = 0; i < 24; i++) frames.push(await enc.encode(tierImage(d.edit(kind).frame(), 960, 540, 0), 0));
    const apply = [], upload = [], perRaf = [];
    let bytes = 0, uploaded = 0;
    gl.finish();
    for (const msgs of frames) {
      const t0 = performance.now();
      for (const m of msgs) { p.apply(m); bytes += m.length; }
      const t1 = performance.now();
      let n = 0, first = 0, rafs = 0;
      while ((n = p.upload(up, tex, 0, UPLOAD_BUDGET)) > 0) { uploaded += n; rafs++; if (rafs === 1) { gl.finish(); first = performance.now(); } }
      gl.finish();
      const t2 = performance.now();
      apply.push(t1 - t0); upload.push(t2 - t1); perRaf.push((rafs ? first : t2) - t1);
    }
    const med = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
    out[kind] = {
      frames: frames.length, msgsPerFrame: frames.reduce((a, f) => a + f.length, 0) / frames.length,
      wireBytesPerFrame: Math.round(bytes / frames.length), uploadBytesPerFrame: Math.round(uploaded / frames.length),
      applyMs: +med(apply).toFixed(2), uploadMs: +med(upload).toFixed(2), firstRafUploadMs: +med(perRaf).toFixed(2),
      totalMs: +(med(apply) + med(upload)).toFixed(2),
    };
  }
  return out;
}

// Cross-check against lane 8043's fixtures (guest/tiles/fixtures, passed in by check.py):
// the painter's committed image after each stream equals `tierT-final.rgba`, and so does this
// file's §1.1 downscale of the last source frame. Their scales are fractional, so the check
// reads the backing image rather than the layer.
window.__fixtures = async (cases) => {
  const bytes = (b64) => Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  const out = [];
  for (const k of cases) {
    const last = bytes(k.last);
    for (const t of k.tiers) {
      const stream = bytes(t.stream), want = bytes(t.final);
      const p = createSailPainter({ tier: t.t });
      for (let at = 0; at < stream.length;) {
        const n = stream[at] | (stream[at + 1] << 8) | (stream[at + 2] << 16) | (stream[at + 3] << 24);
        p.apply(stream.subarray(at + 4, at + 4 + n));
        at += 4 + n;
      }
      await idle(p);
      const img = p.image, mine = tierImage(last, k.rw, k.rh, t.t);
      let painter = 0, encoder = 0;
      for (let i = 0; i < want.length; i++) {
        if (!img || img.px[i] !== want[i]) painter++;
        if (mine.px[i] !== want[i]) encoder++;
      }
      out.push({ case: k.name, tier: t.t, size: img && [img.W, img.H], live: p.live, gaps: p.stats.gaps, broken: p.stats.broken,
        painterBytesOff: painter, encoderBytesOff: encoder, sizeAgrees: mine.W === t.w && mine.H === t.h && want.length === t.w * t.h * 4 });
    }
  }
  return out;
};

const mode = new URLSearchParams(location.search).get('mode') || 'law';
window.__law = (async () => {
  if (mode === 'measure') return { measure: await measure(), renderer: gl.getParameter(gl.RENDERER) };
  for (const t of [0, 1, 2]) await placement(t);
  await jpegCase();
  await gapCase();
  await coverageCase();
  await cursorCase();
  tierCase();
  return { results, ok: results.every((r) => r.ok), renderer: gl.getParameter(gl.RENDERER) };
})().catch((e) => ({ error: String(e && e.stack || e) }));
