// Fleet harbour view: plain WebGL2, no libraries. See README.md for the contract.
import {
  clamp, lerp, smooth, perspective, lookAt, mul, invert, transformPoint,
  rotY, add, sub, normalize, cross, dot, hexRgb, hashString, rng,
} from './math.js';
import { program, celVao, instanceAttrs, dynamicBuffer, CEL_STRIDE } from './gl.js';
import * as S from './shaders.js';
import { buildShip, buildHarbour, buildCloud, sailGrid, ribbonStrip, beamCone } from './meshes.js';
import { paletteAt } from './palette.js';
import { createControls } from './controls.js';
import { createAudio } from './audio.js';
import { createSettings } from './settings.js';
import { createMinimap } from './minimap.js';
import { createTileUploader, UPLOAD_BUDGET, detailTier } from './sailtiles.js';
import { waterMesh, waterLevels, drawWater } from './water.js';
import { createLabelLayout, createLabelPass } from './labels.js';
import { landField, clearRun } from './land.js';

const MAX_SHIPS = 64;
const WATER_SHIPS = 48;
// Graphics quality: pixel-ratio cap, ships whose shadows and wakes the water draws, draw lists
// that get the outline pass (harbour, near ships, far ships, clouds). The water's own detail per
// level is in water.js.
const QUALITY = {
  low: { dpr: 1, waterShips: 8, outlined: 2 },
  medium: { dpr: 1.5, waterShips: 24, outlined: 3 },
  high: { dpr: 2, waterShips: WATER_SHIPS, outlined: 4 },
};
const LAYER_W = 960, LAYER_H = 540;
// Sail texture layers: the most desktops one viewer watches (harbour/media/admission.hirsel
// MAX_WATCHES) and the viewer's own.
const SAIL_LAYERS = 9;
const INST = 20; // floats per instance (5 vec4)
// Tiers per second a ship's level of detail moves toward its tier: one step cross-fades in a third
// of a second rather than switching between frames.
const LOD_RATE = 3;
const HUES = ['#E8553B', '#F2B134', '#4DBA6C', '#8E5BD6', '#E35D9C', '#22A6B3', '#F27F3D', '#5468D4'].map(hexRgb);
const LAMP = { live: hexRgb('#5CFF8A'), stale: hexRgb('#FFB84A'), agent: hexRgb('#5CA8FF'), off: hexRgb('#6B5A3C') };
// Swell relative to the wind: [angle offset, amplitude m, wavelength m].
const WAVES = [[0.0, 0.42, 31], [0.55, 0.3, 17], [-0.6, 0.18, 9]];

// Chart coordinates (+z north). Lighthouse island first; then the basalt islets (x, z, radius, height, lean, seed).
export const ISLES = [
  { x: 0, z: 0, r: 17.5 },
  { x: -64, z: 52, r: 9, h: 14, lean: 0.8, seed: 11 },
  { x: 82, z: -38, r: 12, h: 21, lean: 2.4, seed: 23 },
  { x: 40, z: 122, r: 8, h: 11, lean: 4.0, seed: 37 },
  { x: -135, z: -84, r: 16, h: 27, lean: 1.1, seed: 41 },
  { x: 196, z: 74, r: 19, h: 34, lean: 3.3, seed: 53 },
  { x: -250, z: 262, r: 30, h: 48, lean: 5.2, seed: 67 },
  { x: 310, z: 236, r: 25, h: 40, lean: 0.4, seed: 71 },
  { x: -60, z: -230, r: 22, h: 32, lean: 2.0, seed: 83 },
  { x: 250, z: -210, r: 26, h: 36, lean: 4.4, seed: 97 },
];
const OCEAN_HALF = 500;
// Palette colours each pass reads: [uniform, palette key].
const SKY_UNIFORMS = [['uZenith', 'zenith'], ['uMidSky', 'mid'], ['uHorizon', 'horizon'], ['uSunDir', 'sunDir'], ['uSunCol', 'sunCol'], ['uFog', 'fog']];
const WATER_UNIFORMS = [['uDeep', 'deep'], ['uMid', 'midW'], ['uShoal', 'shoal'], ['uFoam', 'foam'], ['uSunDir', 'sunDir'], ['uSunCol', 'sunCol']];
const renderIsles = ISLES.map(isle => ({ ...isle, z: -isle.z }));
// The lighthouse, quay and islets, built once: the renderer draws it and the minimap bakes its
// coastlines from it.
const HARBOUR_MESH = buildHarbour(ISLES);
// The same land as the chase camera's height field (land.js).
const LAND = landField(HARBOUR_MESH, renderIsles);

export function createHarbourView(canvas, opts = {}) {
  const gl = canvas.getContext('webgl2', { antialias: true, alpha: false, powerPreference: 'high-performance' });
  if (!gl) throw new Error('harbour: WebGL2 is not available');
  const root = opts.hudRoot || canvas.parentElement;
  if (getComputedStyle(root).position === 'static') root.style.position = 'relative';
  const reducedMotion = opts.reducedMotion ?? matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sailFps = opts.sailFps ?? 15;
  const motion = reducedMotion ? 0.25 : 1;

  // ---- programs and geometry ----
  const celP = program(gl, S.CEL_VS, S.CEL_FS, 'cel');
  const celFadeP = program(gl, S.CEL_VS, S.CEL_FADE_FS, 'cel-fade');
  const waterP = program(gl, S.WATER_VS, S.WATER_FS, 'water');
  const skyP = program(gl, S.SKY_VS, S.SKY_FS, 'sky');
  const sailP = program(gl, S.SAIL_VS, S.SAIL_FS, 'sail');
  const ribbonP = program(gl, S.RIBBON_VS, S.RIBBON_FS, 'ribbon');
  const glowP = program(gl, S.GLOW_VS, S.GLOW_FS, 'glow');

  const shipNearBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const shipFarBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const shipNearFadeBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const shipFarFadeBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const sailBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const nearShip = buildShip(true);
  const shipNear = celVao(gl, nearShip, shipNearBuf);
  const shipFar = celVao(gl, buildShip(false), shipFarBuf);
  // Ships in a level-of-detail cross-fade, drawn with the screen-door cel program.
  const shipNearFade = celVao(gl, null, shipNearFadeBuf, shipNear);
  const shipFarFade = celVao(gl, null, shipFarFadeBuf, shipFar);

  const staticInst = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, staticInst);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]), gl.STATIC_DRAW);
  const harbourMesh = celVao(gl, HARBOUR_MESH, staticInst);

  const clouds = [];
  const cr = rng(5);
  for (let i = 0; i < 20; i++) {
    const a = cr() * Math.PI * 2, d = 330 + cr() * 330;
    clouds.push([Math.sin(a) * d, 70 + cr() * 60, Math.cos(a) * d, cr() * 6, 0, 0, 0, 1.2 + cr() * 1.6]);
  }
  const cloudBuf = dynamicBuffer(gl, clouds.length * INST);
  const cloudMesh = celVao(gl, buildCloud(9), cloudBuf);

  const sailVao = gl.createVertexArray();
  gl.bindVertexArray(sailVao);
  const sg = sailGrid();
  const sgBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, sgBuf);
  gl.bufferData(gl.ARRAY_BUFFER, sg, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  instanceAttrs(gl, sailBuf, 5, 5);
  const sailCount = sg.length / 2;

  const waterVao = gl.createVertexArray();
  gl.bindVertexArray(waterVao);
  const wgBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, wgBuf);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const wiBuf = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, wiBuf);
  gl.bindVertexArray(null);
  let water = null, waterQuality = 'high';
  const waterU = new Float32Array(4 * 8);
  let quality = QUALITY.high;
  function applyQuality(level) {
    quality = QUALITY[level];
    waterQuality = level;
    water = waterMesh(level);
    gl.bindVertexArray(waterVao);
    gl.bindBuffer(gl.ARRAY_BUFFER, wgBuf);
    gl.bufferData(gl.ARRAY_BUFFER, water.data, gl.STATIC_DRAW);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, water.index, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  const ribbonVao = gl.createVertexArray();
  gl.bindVertexArray(ribbonVao);
  const rs = ribbonStrip();
  const rsBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, rsBuf);
  gl.bufferData(gl.ARRAY_BUFFER, rs, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const ribbons = [];
  const rr = rng(17);
  for (let i = 0; i < 30; i++) {
    const high = i >= 24;
    ribbons.push(
      (rr() - 0.5) * 220, high ? 28 + rr() * 22 : 2.5 + rr() * 6, (rr() - 0.5) * 220, high ? 50 + rr() * 40 : 14 + rr() * 18,
      rr() * 6.28, 2.5 + rr() * 2.5, high ? 0.3 : 0.05 + rr() * 0.03, high ? 0.5 : 0.7,
    );
  }
  const ribbonInst = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, ribbonInst);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(ribbons), gl.STATIC_DRAW);
  for (let i = 0; i < 2; i++) {
    gl.enableVertexAttribArray(5 + i);
    gl.vertexAttribPointer(5 + i, 4, gl.FLOAT, false, 32, i * 16);
    gl.vertexAttribDivisor(5 + i, 1);
  }
  const ribbonCount = rs.length / 2;

  const glowVao = gl.createVertexArray();
  gl.bindVertexArray(glowVao);
  const bc = beamCone();
  const bcBuf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, bcBuf);
  gl.bufferData(gl.ARRAY_BUFFER, bc, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);
  const glowCount = bc.length / 4;
  gl.bindVertexArray(null);

  // ---- sail textures: one array layer per live sail, allocated once at its full size ----
  // One level with LINEAR filtering: a mip chain would be rebuilt over every layer on each upload.
  // A source of any size up to the layer is copied once, into the layer's top-left corner; the sail
  // instance carries the part of the layer it fills.
  const sailTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, LAYER_W, LAYER_H, SAIL_LAYERS);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const freeLayers = Array.from({ length: SAIL_LAYERS }, (_, i) => SAIL_LAYERS - 1 - i);
  const layerFbo = gl.createFramebuffer();
  const sails = new Map(); // shipId -> { source | tiles, layer, stale, ageMs, ageAt, last, dirty, w, h }
  const tileUp = createTileUploader(gl);
  const tileSails = [];

  // A freed layer is cleared on the GPU and goes to a sail still waiting for one.
  function releaseLayer(layer) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, layerFbo);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, sailTex, 0, layer);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    for (const e of sails.values()) {
      if (e.layer >= 0) continue;
      e.layer = layer; e.dirty = true; e.last = -1e9; e.tiles?.invalidate();
      return;
    }
    freeLayers.push(layer);
  }
  const sourceSize = (s) => s instanceof HTMLVideoElement ? [s.videoWidth, s.videoHeight] : [s.width || 0, s.height || 0];
  const srcReady = (s) => !!s && (s instanceof HTMLVideoElement ? s.readyState >= 2 : (s.width || 0) > 0);

  // ---- world state ----
  const ships = new Map();
  let wind = { dir: 0, speed: 6 };
  // Ocean swell direction stays constant for the whole ocean (matching sailing.weather's fixed
  // prevailing bearing), so wave phase k*(dot(dir, worldPos) - c*t) never snaps or whips when
  // gusts shift by 1 degree. Visual wind (sails, flags, clouds, ribbons, vane) eases smoothly.
  let swellDir = null, smoothWind = null;
  const cloudDrift = [0, 0], ribbonDrift = [0, 0];
  let timeOfDay = 0;
  let lastFrameAt, frameStamp = 0;
  const intentCbs = new Set(), focusCbs = new Set();
  const emit = (it) => { for (const cb of intentCbs) cb(it); };

  function selfShip() {
    for (const st of ships.values()) if (st.data.isSelf) return st;
  }

  function shipState(s) {
    let st = ships.get(s.id);
    if (!st) {
      const hue = hashString(String(s.owner ?? s.id)) % HUES.length;
      st = {
        id: s.id, x: s.x, z: s.z, heading: s.heading,
        vx: 0, vz: 0, billow: 0.5, pose: 0, swing: 0, luff: 0, awa: Math.PI, wstr: 0.5, heel: 0,
        hue: HUES[hue], pattern: hue % 4, y: 0, roll: 0, pitch: 0, data: s,
      };
      ships.set(s.id, st);
    }
    return st;
  }

  function applyFrame(frame, now = performance.now()) {
    const dt = lastFrameAt == null ? 0 : (now - lastFrameAt) / 1000;
    lastFrameAt = now;
    if (frame.wind) {
      wind = frame.wind;
      if (swellDir == null) swellDir = typeof frame.wind.swell === 'number' ? frame.wind.swell : frame.wind.dir;
      if (smoothWind == null) smoothWind = frame.wind.dir;
    }
    if (typeof frame.timeOfDay === 'number') timeOfDay = frame.timeOfDay;
    const stamp = ++frameStamp;
    for (const s of frame.ships || []) {
      const st = shipState(s);
      st.stamp = stamp;
      // Use the simulated hull velocity directly for wakes and apparent wind (no noisy
      // finite-difference spikes from frame dt jitter or playout holds).
      if (typeof s.speed === 'number' && s.speed !== 0) {
        const sp = s.speed / 1000;
        st.vx = sp * Math.sin(s.heading);
        st.vz = sp * Math.cos(s.heading);
      } else if (typeof s.speed === 'number') {
        st.vx = 0;
        st.vz = 0;
      } else if (dt > 0) {
        const vx = (s.x - st.x) / dt, vz = (s.z - st.z) / dt;
        if (Math.hypot(vx, vz) < 40) {
          const k = 1 - Math.exp(-Math.LN2 * dt / .1);
          st.vx = lerp(st.vx, vx, k);
          st.vz = lerp(st.vz, vz, k);
        }
      }
      st.x = s.x;
      st.z = s.z;
      st.heading = s.heading;
      st.data = s;
    }
    for (const [id, st] of ships) if (st.stamp !== stamp) ships.delete(id);
    audio.view(frame);
  }

  function sailEntry(shipId) {
    let e = sails.get(shipId);
    if (!e) {
      // With every layer taken the sail flies its cloth until one is released.
      e = { id: shipId, layer: freeLayers.pop() ?? -1, last: -1e9 };
      sails.set(shipId, e);
    }
    return e;
  }

  // A tile painter (sailtiles.js) paints this sail instead of a canvas or video source.
  function setSailTiles(shipId, painter) {
    if (!painter) { setSailSource(shipId, null); return; }
    const e = sailEntry(shipId);
    e.source = null; e.stale = false; e.w = 0;
    if (e.tiles !== painter) { e.tiles = painter; painter.invalidate(); }
  }

  function setSailSource(shipId, source, meta = {}) {
    let e = sails.get(shipId);
    if (!source) {
      if (e) {
        sails.delete(shipId);
        if (e.layer >= 0) releaseLayer(e.layer);
        if (F.id === shipId && F.mode === 'focused') controls.drawFocus({ owner: ships.get(shipId)?.data.owner, isSelf: !!ships.get(shipId)?.data.isSelf, source: null, access: access.get(shipId) });
      }
      return;
    }
    if (!(source instanceof HTMLVideoElement)) {
      const [w, h] = sourceSize(source);
      if (w > LAYER_W || h > LAYER_H) throw new Error(`harbour: a sail source is at most ${LAYER_W}×${LAYER_H}, not ${w}×${h}`);
    }
    e = sailEntry(shipId);
    e.tiles = null;
    if (e.source !== source) {
      e.source = source;
      e.dirty = true;
      if (source instanceof HTMLVideoElement && source.requestVideoFrameCallback) {
        const mark = () => { if (e.source === source && sails.get(shipId) === e) { e.dirty = true; source.requestVideoFrameCallback(mark); } };
        source.requestVideoFrameCallback(mark);
      }
    }
    e.stale = !!meta.stale;
    e.ageMs = meta.ageMs || 0;
    e.ageAt = performance.now();
    if (e.stale) e.dirty = true;
  }

  // Tile sails: dirty tiles, nearest sail first, up to UPLOAD_BUDGET bytes in all.
  const byEye = (a, b) => a.eyeDist - b.eyeDist;
  function uploadTileSails() {
    tileSails.length = 0;
    for (const e of sails.values()) {
      if (!e.tiles || e.layer < 0) continue;
      const st = ships.get(e.id);
      e.eyeDist = st && cam.eye ? Math.hypot(st.x - cam.eye[0], st.z - cam.eye[2]) : Infinity;
      tileSails.push(e);
    }
    if (!tileSails.length) return;
    tileSails.sort(byEye);
    let left = UPLOAD_BUDGET;
    for (const e of tileSails) {
      left -= e.tiles.upload(tileUp, sailTex, e.layer, left);
      if (left <= 0) break;
    }
  }

  // At most one sail per frame: the most overdue one.
  function uploadSails(now) {
    let next = null;
    for (const e of sails.values()) {
      if (e.tiles || e.layer < 0 || !srcReady(e.source)) continue;
      const due = e.stale ? e.dirty : now - e.last >= 1000 / sailFps - 2 && (e.dirty || !(e.source instanceof HTMLVideoElement));
      if (due && (!next || e.last < next.last)) next = e;
    }
    if (!next) return;
    const src = next.source, [w, h] = sourceSize(src);
    next.last = now;
    next.dirty = false;
    // A video larger than a layer (the publisher sends at most one) is not shown rather than cropped.
    if (w > LAYER_W || h > LAYER_H) { next.w = 0; return; }
    next.w = w; next.h = h;
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, next.layer, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, src);
  }

  // ---- waves on the CPU, matching WATER_VS ----
  const dirs = WAVES.map(([, amp, len]) => [0, 0, amp, len]);
  const waveU = new Float32Array(WAVES.length * 4);
  function waveDirs() {
    const base = swellDir ?? wind.dir;
    for (let i = 0; i < WAVES.length; i++) {
      const off = WAVES[i][0], d = dirs[i];
      d[0] = waveU[4 * i] = Math.sin(base + off);
      d[1] = waveU[4 * i + 1] = Math.cos(base + off);
      waveU[4 * i + 2] = d[2];
      waveU[4 * i + 3] = d[3];
    }
    return dirs;
  }
  function waveHeight(dirs, x, z, t, cam) {
    const fade = 1 - smooth(clamp((Math.hypot(x - cam[0], z - cam[2]) - 140) / 240, 0, 1));
    let h = 0;
    for (const [dx, dz, amp, len] of dirs) {
      const k = (Math.PI * 2) / len, c = Math.sqrt(9.8 / k);
      h += amp * motion * fade * Math.sin(k * (dx * x + dz * z - c * t));
    }
    return h;
  }

  // ---- focus ----
  const F = { mode: 'helm', id: null, t: 0, camFrom: null };
  // Per ship: whether this viewer may type into its desktop, from the page's authority state.
  const access = new Map();
  function enterFocus(id, reason = 'api') {
    if (!ships.has(id)) return;
    if (F.id === id && (F.mode === 'focused' || F.mode === 'entering')) return;
    if (F.id != null && F.id !== id) controls.hideFocus();
    F.mode = 'entering';
    F.id = id;
    F.t = 0;
    F.camFrom = { eye: cam.eye.slice(), at: cam.at.slice(), fov: cam.fov };
    controls.releaseHelm();
    const st = ships.get(id);
    if (st.data.isSelf) emit({ kind: 'stop', on: true });
    for (const cb of focusCbs) cb({ shipId: id, focused: true, reason });
  }
  function exitFocus(reason = 'api') {
    if (F.id == null) return;
    const id = F.id;
    controls.hideFocus();
    F.mode = 'leaving';
    F.t = 0;
    F.camFrom = { eye: cam.eye.slice(), at: cam.at.slice(), fov: cam.fov };
    const st = ships.get(id);
    if (st?.data.isSelf) emit({ kind: 'stop', on: false });
    F.id = null;
    F.leftId = id;
    for (const cb of focusCbs) cb({ shipId: null, focused: false, reason, previous: id });
  }

  // ---- camera ----
  const cam = { eye: [60, 30, -60], at: [0, 8, 0], fov: 0.87, vp: null, inv: null, aspect: 1 };
  let spyTarget = null, camBase = null;
  // How far any part of a ship reaches from its origin under any yard swing, heel or pitch: each
  // hull and rig point at its farthest about the mast, and the sail's corners at full billow.
  const SHIP_REACH = (() => {
    const { sailW, sailH, sailY0, sailZ, mastZ } = S.RIG;
    const about = (x, y, z) => Math.hypot(Math.hypot(x, z - mastZ) + Math.abs(mastZ), y);
    let r = 0;
    for (let o = 0; o < nearShip.length; o += CEL_STRIDE) r = Math.max(r, about(nearShip[o], nearShip[o + 1], nearShip[o + 2]));
    for (const x of [-sailW / 2, sailW / 2]) for (const y of [sailY0, sailY0 + sailH])
      for (const z of [sailZ - 0.08 * sailW, sailZ + 0.08 * sailW]) r = Math.max(r, about(x, y, z));
    return r + 0.5;
  })();

  function sailFrame(st) {
    const { sailW, sailH, sailY0, sailZ, mastZ } = S.RIG;
    const local = add(rotY([0, sailY0 + sailH / 2, sailZ - mastZ], st.swing), [0, 0, mastZ]);
    const toWorld = (p) => add(rotY(rotZ(rotX(p, st.pitch), st.roll), st.heading), [st.x, st.y, st.z]);
    const center = toWorld(local);
    const nAft = sub(toWorld(add(local, rotY([0, 0, -1], st.swing))), center);
    const right = sub(toWorld(add(local, rotY([-1, 0, 0], st.swing))), center);
    return { center, nAft: normalize(nAft), right: normalize(right), w: sailW, h: sailH };
  }
  const rotX = (p, a) => { const c = Math.cos(a), s = Math.sin(a); return [p[0], p[1] * c - p[2] * s, p[1] * s + p[2] * c]; };
  const rotZ = (p, a) => { const c = Math.cos(a), s = Math.sin(a); return [p[0] * c - p[1] * s, p[0] * s + p[1] * c, p[2]]; };

  function focusPose(st) {
    const f = sailFrame(st);
    const fov = 0.87;
    const t = Math.tan(fov / 2);
    const d = Math.max((f.h * 1.5) / 2 / t, (f.w * 1.25) / 2 / (t * cam.aspect));
    return { eye: add(add(f.center, f.nAft.map((v) => v * d)), [0, 0.8, 0]), at: add(f.center, [0, 0.15, 0]), fov };
  }

  function chasePose(self, now) {
    const yaw = self.heading + controls.orbitYaw;
    if (controls.spyglass) {
      // The glass looks from the edge of the own ship's reach, out along the look direction: every
      // part of the own ship is behind the eye, so none of it is in the view.
      const ux = Math.sin(yaw), uz = Math.cos(yaw);
      const eye = [self.x + ux * SHIP_REACH, self.y + 4.6, self.z + uz * SHIP_REACH];
      const fwd = [ux, 0.02 - controls.orbitPitch * 0.3, uz];
      return { eye, at: add(eye, fwd.map((v) => v * 100)), fov: 0.22 };
    }
    // The free end of the boom; boomEye() keeps the eye on the clear part of it.
    const dist = 21, height = 9.5 + controls.orbitPitch * 14;
    const eye = [self.x - Math.sin(yaw) * dist, self.y + height, self.z - Math.cos(yaw) * dist];
    const at = [self.x + Math.sin(yaw) * 9, self.y + 3.8, self.z + Math.cos(yaw) * 9];
    void now;
    return { eye, at, fov: 0.87 };
  }

  // The chase camera. The eye rides a boom from the pivot, the own ship's deck 3 m above its
  // origin, back along the look yaw to the rig point chasePose() gives (21 m back, 6.5 m above the
  // pivot, higher as the view tips down), and looks 9 m ahead of the ship. It knows land only as
  // LAND, the height field of the harbour mesh that the renderer draws and the minimap charts
  // (land.js). When land lies on the boom the eye comes in along it to the last clear point, so the
  // eye is never in land and no land stands between it and the ship; when that point is nearer
  // than BOOM_MIN the boom also tips up (at most to BOOM_TOP) until it is not. Tip and length ease
  // in, looking along the boom the eye is easing toward as well as the one it is on, and ease back
  // out when clear; the eye never passes the clear point, so it slides in rather than snaps unless
  // land appears all at once.
  const BOOM_MIN = 9, BOOM_TOP = 1.45, TIP_STEP = 0.09, PIVOT = 3, BOOM_RATE = 6;
  const boom = { frac: 1, tip: 0 };
  let rigEye = cam.eye;
  let camYaw = null, camPitch = 0, camY = 0;
  const angleDelta = (from, to) => Math.atan2(Math.sin(to - from), Math.cos(to - from));
  function nearAnyIsle(x, z) {
    for (let i = 0; i < renderIsles.length; i++) {
      const s = renderIsles[i], r = s.r + 34;
      const dx = x - s.x, dz = z - s.z;
      if (dx * dx + dz * dz <= r * r) return true;
    }
    return false;
  }
  function onBoom(P, eye, tip) {
    const d = sub(eye, P), h = Math.hypot(d[0], d[2]);
    const e = Math.min(BOOM_TOP, Math.atan2(d[1], h) + tip);
    const ux = h > 1e-6 ? d[0] / h : 0, uz = h > 1e-6 ? d[2] / h : 0;
    const len = Math.hypot(h, d[1]);
    return { end: add(P, [Math.cos(e) * ux * len, Math.sin(e) * len, Math.cos(e) * uz * len]), len, top: e >= BOOM_TOP };
  }
  // The least tip (in TIP_STEP steps) whose boom toward `eye` is clear for BOOM_MIN.
  function tipFor(P, eye) {
    for (let tip = 0; ; tip += TIP_STEP) {
      const b = onBoom(P, eye, tip);
      if (b.top || clearRun(LAND, P, b.end) >= Math.min(b.len, BOOM_MIN)) return tip;
    }
  }
  function boomEye(self, rig, want, dt) {
    const k = 1 - Math.exp(-dt * BOOM_RATE);
    if (!nearAnyIsle(self.x, self.z)) {
      if (boom.tip !== 0) { boom.tip *= 1 - k; if (Math.abs(boom.tip) < 1e-4) boom.tip = 0; }
      if (boom.frac < 1) { boom.frac += (1 - boom.frac) * k; if (boom.frac > 0.999) boom.frac = 1; }
      if (boom.tip === 0 && boom.frac === 1) return rig;
    }
    const P = [self.x, self.y + PIVOT, self.z];
    boom.tip += (Math.max(tipFor(P, rig), tipFor(P, want)) - boom.tip) * k;
    const b = onBoom(P, rig, boom.tip), w = onBoom(P, want, boom.tip);
    if (!b.len) return rig;
    const reach = clearRun(LAND, P, b.end) / b.len;
    const ahead = w.len ? clearRun(LAND, P, w.end) / w.len : 1;
    boom.frac = Math.min(reach, boom.frac + (Math.min(reach, ahead) - boom.frac) * k);
    if (boom.frac > 0.999 && reach === 1 && ahead === 1) boom.frac = 1;
    return [lerp(P[0], b.end[0], boom.frac), lerp(P[1], b.end[1], boom.frac), lerp(P[2], b.end[2], boom.frac)];
  }

  function updateCamera(dt, now) {
    const self = selfShip();
    const chase = !!self && !controls.spyglass && (F.mode === 'helm' || F.mode === 'leaving');
    // Off the boom, the eye is where the camera is.
    if (!chase) { rigEye = cam.eye; boom.frac = 1; boom.tip = 0; camYaw = null; }
    let want;
    if (self) want = chasePose(self, now);
    else {
      const a = now * 0.00004 * motion + 2.2;
      want = { eye: [Math.sin(a) * 95, 34, Math.cos(a) * 95], at: [0, 9, 0], fov: 0.87 };
    }
    if (F.mode === 'entering' || F.mode === 'focused') {
      const st = ships.get(F.id);
      if (!st) { exitFocus('ship-gone'); return; }
      want = focusPose(st);
    }
    const k = 1 - Math.exp(-dt * (F.mode === 'focused' ? 12 : 5));
    if (F.mode === 'entering' || F.mode === 'leaving') {
      F.t = reducedMotion ? 1 : Math.min(1, F.t + dt / 0.65);
      const e = smooth(F.t);
      rigEye = [lerp(F.camFrom.eye[0], want.eye[0], e), lerp(F.camFrom.eye[1], want.eye[1], e), lerp(F.camFrom.eye[2], want.eye[2], e)];
      cam.at = [lerp(F.camFrom.at[0], want.at[0], e), lerp(F.camFrom.at[1], want.at[1], e), lerp(F.camFrom.at[2], want.at[2], e)];
      cam.fov = lerp(F.camFrom.fov, want.fov, e);
      if (F.t >= 1) {
        if (F.mode === 'entering') { F.mode = 'focused'; controls.showFocus(F.id); }
        else {
          F.mode = 'helm';
          if (self) { camYaw = self.heading + controls.orbitYaw; camPitch = controls.orbitPitch; camY = self.y * 0.2; }
        }
      }
    } else if (F.mode === 'focused') {
      rigEye = want.eye; cam.at = want.at; cam.fov = want.fov;
    } else if (chase && self) {
      // Anchor the chase camera to the own ship's horizontal pose and ease only yaw/pitch/bob
      // smoothly: eliminates dt-dependent world-space lag jiggle while sailing straight and
      // keeps turns on a clean circular arc around the hull.
      const wantYaw = self.heading + controls.orbitYaw;
      if (camYaw == null) {
        camYaw = wantYaw;
        camPitch = controls.orbitPitch;
        camY = self.y * 0.2;
      } else {
        const ky = 1 - Math.exp(-dt * 6);
        camYaw += angleDelta(camYaw, wantYaw) * ky;
        camPitch += (controls.orbitPitch - camPitch) * ky;
        camY += (self.y * 0.2 - camY) * (1 - Math.exp(-dt * 2));
      }
      const dist = 21, height = 9.5 + camPitch * 14;
      const sx = Math.sin(camYaw), cz = Math.cos(camYaw);
      rigEye = [self.x - sx * dist, camY + height, self.z - cz * dist];
      cam.at = [self.x + sx * 9, camY + 3.8, self.z + cz * 9];
      cam.fov = lerp(cam.fov, want.fov, k);
    } else {
      // Under the glass the camera first moves with the ship, so the ship's own speed never eases
      // the eye back into its rig.
      if (controls.spyglass && self && camBase) {
        const d = [self.x - camBase[0], self.y - camBase[1], self.z - camBase[2]];
        rigEye = add(rigEye, d); cam.at = add(cam.at, d);
      }
      rigEye = [lerp(rigEye[0], want.eye[0], k), lerp(rigEye[1], want.eye[1], k), lerp(rigEye[2], want.eye[2], k)];
      cam.at = [lerp(cam.at[0], want.at[0], k), lerp(cam.at[1], want.at[1], k), lerp(cam.at[2], want.at[2], k)];
      cam.fov = lerp(cam.fov, want.fov, controls.spyglass ? 1 - Math.exp(-dt * 8) : k);
    }
    cam.eye = chase ? boomEye(self, rigEye, want.eye, dt) : rigEye;
    camBase = self ? [self.x, self.y, self.z] : null;
    controls.relaxOrbit(Math.exp(-dt * 0.4));
  }

  // ---- picking ----
  function ray(x, y) {
    const n = [x * 2 - 1, 1 - y * 2];
    const a = transformPoint(cam.inv, [n[0], n[1], -1]);
    const b = transformPoint(cam.inv, [n[0], n[1], 1]);
    const p0 = [a[0] / a[3], a[1] / a[3], a[2] / a[3]], p1 = [b[0] / b[3], b[1] / b[3], b[2] / b[3]];
    return { o: p0, d: normalize(sub(p1, p0)) };
  }
  function pick(x, y, others = false) {
    if (!cam.inv) return null;
    const r = ray(x, y);
    let best = null, bestT = 1e9;
    for (const st of ships.values()) {
      if (others && st.data.isSelf) continue;
      const f = sailFrame(st);
      const n = f.nAft;
      const den = dot(r.d, n);
      if (Math.abs(den) < 1e-4) continue;
      const t = dot(sub(f.center, r.o), n) / den;
      if (t <= 0 || t >= bestT) continue;
      const p = add(r.o, r.d.map((v) => v * t));
      const rel = sub(p, f.center);
      const up = cross(n, f.right);
      if (Math.abs(dot(rel, f.right)) <= f.w / 2 && Math.abs(dot(rel, up)) <= f.h / 2) { best = st.id; bestT = t; }
    }
    return best;
  }
  function seaPoint(x, y) {
    if (!cam.inv) return null;
    const r = ray(x, y);
    if (r.d[1] >= -1e-4) return null;
    const t = -r.o[1] / r.d[1];
    return [r.o[0] + r.d[0] * t, r.o[2] + r.d[2] * t];
  }

  const controls = createControls({
    canvas, root, emit, reducedMotion,
    horn: () => audio.controls.horn(),
    view: {
      pick, seaPoint, enterFocus, exitFocus,
      entering: () => F.mode === 'entering',
      self: () => selfShip() || null,
    },
  });
  const audio = createAudio({ root });
  // The HUD's 2D drawing (the chart, the name-tag cards) happens in this worker, never in a frame.
  const hudWorker = new Worker(new URL('./hud-worker.js', import.meta.url), { type: 'module' });
  const tagPass = createLabelPass(gl, hudWorker);
  const minimap = createMinimap({
    root, worker: hudWorker, isles: renderIsles, land: HARBOUR_MESH, bound: OCEAN_HALF,
    ships: () => ships.values(),
    wind: () => ({ dir: smoothWind ?? wind.dir, speed: wind.speed }),
    camera: () => cam,
    hidden: () => F.mode !== 'helm',
  });
  const settings = createSettings({
    root,
    audio: audio.controls,
    minimap: minimap.controls,
    graphics: { apply: applyQuality },
    captain: () => selfShip()?.data.owner ?? null,
    blocked: () => controls.spyglass || F.id != null,
  });

  // ---- per-frame ship dynamics ----
  function stepShips(dt, now, dirs) {
    const wd = smoothWind ?? wind.dir;
    const wvx = Math.sin(wd) * wind.speed, wvz = Math.cos(wd) * wind.speed;
    const self = selfShip();
    const vx = self ? self.x : cam.eye[0], vz = self ? self.z : cam.eye[2];
    for (const st of ships.values()) {
      const s = st.data;
      const tier = st.tier = tierOf(st, vx, vz);
      st.lod = st.lod == null ? tier : st.lod + clamp(tier - st.lod, -LOD_RATE * dt, LOD_RATE * dt);
      // Apparent wind in the hull frame (direction it blows toward).
      const ax = wvx - st.vx, az = wvz - st.vz;
      const lx = ax * Math.cos(st.heading) - az * Math.sin(st.heading);
      const lz = ax * Math.sin(st.heading) + az * Math.cos(st.heading);
      st.awa = Math.atan2(lx, lz);
      st.wstr = clamp(Math.hypot(ax, az) / 9, 0.15, 1);
      const focused = F.id === s.id || (F.mode === 'leaving' && F.leftId === s.id && F.t < 1);
      const speedFrac = clamp(Math.abs(s.speed ?? 0) / 9000, 0, 1);
      const k = 1 - Math.exp(-dt * 3);
      st.luff = 0;
      st.billow = lerp(st.billow, focused ? 0 : 0.28 + 0.62 * speedFrac, F.id === s.id ? 1 - Math.exp(-dt * 6) : k);
      const swingT = focused ? 0 : clamp(-st.awa * 0.25, -0.55, 0.55) * (0.4 + 0.6 * speedFrac);
      st.swing = lerp(st.swing, F.id === s.id ? 0 : swingT, k);
      const poseT = F.id === s.id && s.isSelf ? 1 : 0;
      st.pose = lerp(st.pose, poseT, reducedMotion ? 1 : 1 - Math.exp(-dt * 3.5));
      // Ride the swell.
      const fx = Math.sin(st.heading), fz = Math.cos(st.heading);
      const hb = waveHeight(dirs, st.x + fx * 3, st.z + fz * 3, now / 1000, cam.eye);
      const hs = waveHeight(dirs, st.x - fx * 3, st.z - fz * 3, now / 1000, cam.eye);
      const hp = waveHeight(dirs, st.x + fz * 2, st.z - fx * 2, now / 1000, cam.eye);
      const hm = waveHeight(dirs, st.x - fz * 2, st.z + fx * 2, now / 1000, cam.eye);
      const flat = F.id === s.id && F.mode === 'focused' ? 0.15 : 1;
      st.y = ((hb + hs + hp + hm) / 4) * 0.8 - 0.15;
      st.pitch = Math.atan2(hs - hb, 6) * 0.8 * flat;
      st.roll = (Math.atan2(hp - hm, 4) * 0.6 + (s.heel || 0)) * flat;
    }
  }

  // A ship's level of detail, and with it whether it has a name tag, follows only its distance
  // from the viewer (the own ship, or the camera with none); a focused, spyglassed or own ship is
  // near. Whether a sail carries a desktop decides only what the sail shows.
  function tierOf(st, vx, vz) {
    if (st.data.isSelf || F.id === st.id || (F.mode === 'leaving' && F.leftId === st.id)) return 0;
    if (spyTarget === st.id) return 0;
    return detailTier(Math.hypot(st.x - vx, st.z - vz));
  }

  const nearArr = new Float32Array(MAX_SHIPS * INST), farArr = new Float32Array(MAX_SHIPS * INST), sailArr = new Float32Array(MAX_SHIPS * INST);
  const nearFadeArr = new Float32Array(MAX_SHIPS * INST), farFadeArr = new Float32Array(MAX_SHIPS * INST);
  const cloudArr = new Float32Array(clouds.length * INST);
  // Clouds keep their height, yaw, scale and white tint; each frame moves x and z.
  clouds.forEach((c, i) => cloudArr.set([0, c[1], 0, c[3], 0, 0, 0, c[7], 1, 1, 1], i * INST));
  const list = [], byDist = [];
  // Cel draw lists: harbour, near ships, far ships, clouds, then the near and far ships in a
  // cross-fade; outlineRank is each list's place in the outline order (quality.outlined).
  const drawMeshes = [harbourMesh, shipNear, shipFar, cloudMesh, shipNearFade, shipFarFade];
  const drawCounts = [1, 0, 0, clouds.length, 0, 0], outlineRank = [0, 1, 2, 3, 1, 2], FADING = 4;
  const nearer = (a, b) => a.dist - b.dist;
  const shipU = new Float32Array(WATER_SHIPS * 4);
  const isleU = new Float32Array(12 * 4);
  renderIsles.forEach((s, i) => isleU.set([s.x, s.z, s.r, 0], i * 4));

  function lampOf(st) {
    if (st.data.isAgent) return LAMP.agent;
    const e = sails.get(st.id);
    if (!e) return LAMP.off;
    return e.stale ? LAMP.stale : LAMP.live;
  }

  function setCommon(P, pal, now) {
    const u = P.u;
    gl.uniformMatrix4fv(u.uViewProj, false, cam.vp);
    if (u.uCamPos) gl.uniform3fv(u.uCamPos, cam.eye);
    if (u.uTime) gl.uniform1f(u.uTime, now / 1000);
    if (u.uMotion) gl.uniform1f(u.uMotion, motion);
    if (u.uFog) { gl.uniform3fv(u.uFog, pal.fog); gl.uniform1f(u.uFogNear, pal.fogNear); gl.uniform1f(u.uFogFar, pal.fogFar); }
    if (u.uLightDir) gl.uniform3fv(u.uLightDir, pal.lightDir);
    if (u.uLit) gl.uniform3fv(u.uLit, pal.lit);
    if (u.uShade) gl.uniform3fv(u.uShade, pal.shade);
  }

  // ---- frame ----
  let raf = 0, last = performance.now(), disposed = false;
  const onFrame = opts.onFrame;

  // The canvas's CSS size, kept by an observer: reading clientWidth in render() would force a
  // layout of the whole page (HUD included) every frame.
  let cssW = canvas.clientWidth, cssH = canvas.clientHeight;
  // The device's safe-area insets (CSS px), read with the size: a notch or rounded corner never
  // hides a name tag.
  const insetProbe = document.createElement('div');
  insetProbe.style.cssText = 'position:absolute;inset:0;visibility:hidden;pointer-events:none;' +
    'padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
  root.append(insetProbe);
  const inset = { top: 0, right: 0, bottom: 0, left: 0 };
  const readInset = () => { const cs = getComputedStyle(insetProbe); for (const k in inset) inset[k] = parseFloat(cs['padding-' + k]) || 0; };
  readInset();
  const sized = new ResizeObserver(([e]) => { cssW = e.contentRect.width; cssH = e.contentRect.height; readInset(); });
  sized.observe(canvas);
  const projM = new Float32Array(16), viewM = new Float32Array(16), vpM = new Float32Array(16), invM = new Float32Array(16);
  const upVec = [0, 1, 0], palBuf = {}, tagPt = [0, 0, 0], tagClip = [0, 0, 0, 0];
  function render(now) {
    raf = requestAnimationFrame(render);
    const t0 = performance.now();
    // A long frame or a hidden tab moves the camera and controls by at most 100 ms.
    const dt = clamp((now - last) / 1000, 0, .1);
    last = now;
    const dpr = Math.min(window.devicePixelRatio || 1, quality.dpr);
    const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    cam.aspect = W / Math.max(1, H);

    const frame = opts.sampleFrame?.(now);
    if (frame) applyFrame(frame, now);
    if (smoothWind == null) smoothWind = wind.dir;
    else smoothWind += angleDelta(smoothWind, wind.dir) * (1 - Math.exp(-dt * 2));
    const swx = Math.sin(smoothWind), swz = Math.cos(smoothWind);
    cloudDrift[0] = (cloudDrift[0] + swx * 1.2 * motion * dt) % 1400;
    cloudDrift[1] = (cloudDrift[1] + swz * 1.2 * motion * dt) % 1400;
    ribbonDrift[0] += swx * motion * dt;
    ribbonDrift[1] += swz * motion * dt;
    controls.update(dt);
    const pal = paletteAt(timeOfDay, palBuf);
    const dirs = waveDirs();
    stepShips(dt, now, dirs);
    updateCamera(dt, now);
    perspective(cam.fov, cam.aspect, 0.8, 1800, projM);
    lookAt(cam.eye, cam.at, upVec, viewM);
    cam.vp = mul(projM, viewM, vpM);
    cam.inv = invert(cam.vp, invM);
    uploadSails(now);
    uploadTileSails();

    // Spyglass names the ship nearest the reticle so the world can raise its layer.
    if (controls.spyglass) {
      const id = pick(0.5, 0.5, true);
      if (id !== spyTarget) { spyTarget = id; emit({ kind: 'spyglass', shipId: id }); }
    } else spyTarget = null;

    // Instances.
    let nn = 0, nf = 0, ns = 0, nnf = 0, nff = 0;
    list.length = 0;
    for (const st of ships.values()) list.push(st);
    for (const st of list) {
      const tier = st.lod;
      const lamp = lampOf(st);
      // The near hull up to tier 1, the far one from tier 2; in between both, each drawing its
      // share of a screen-door pattern (the cel shader's fade: + keeps below it, - the rest).
      const nearShare = clamp(2 - tier, 0, 1);
      for (const near of [true, false]) {
        const share = near ? nearShare : 1 - nearShare;
        if (!share) continue;
        const arr = share < 1 ? (near ? nearFadeArr : farFadeArr) : near ? nearArr : farArr;
        const o = INST * (share < 1 ? (near ? nnf++ : nff++) : near ? nn++ : nf++);
        arr[o] = st.x; arr[o + 1] = st.y; arr[o + 2] = st.z; arr[o + 3] = st.heading;
        arr[o + 4] = st.roll; arr[o + 5] = st.pitch; arr[o + 6] = st.pose; arr[o + 7] = 1;
        arr[o + 8] = st.hue[0]; arr[o + 9] = st.hue[1]; arr[o + 10] = st.hue[2]; arr[o + 11] = st.luff;
        arr[o + 12] = st.awa; arr[o + 13] = st.wstr; arr[o + 14] = share === 1 ? 0 : near ? nearShare : -nearShare; arr[o + 15] = 0;
        arr[o + 16] = lamp[0]; arr[o + 17] = lamp[1]; arr[o + 18] = lamp[2]; arr[o + 19] = st.swing;
      }
      const e = sails.get(st.id);
      const live = e && e.layer >= 0 && (e.tiles ? e.tiles.live : e.w);
      const q = INST * ns++;
      sailArr[q] = st.x; sailArr[q + 1] = st.y; sailArr[q + 2] = st.z; sailArr[q + 3] = st.heading;
      // The part of the layer this sail's pixels fill (a tile painter fills the whole layer).
      const fillW = live && !e.tiles ? e.w / LAYER_W : 1, fillH = live && !e.tiles ? e.h / LAYER_H : 1;
      sailArr[q + 4] = st.roll; sailArr[q + 5] = st.pitch; sailArr[q + 6] = fillW; sailArr[q + 7] = 1;
      sailArr[q + 8] = live ? e.layer : -1; sailArr[q + 9] = st.billow; sailArr[q + 10] = st.luff; sailArr[q + 11] = tier;
      sailArr[q + 12] = e && e.stale ? 1 : 0; sailArr[q + 13] = st.pattern; sailArr[q + 14] = live ? (e.tiles ? LAYER_W / LAYER_H : e.w / e.h) : 4 / 3;
      sailArr[q + 15] = st.swing;
      sailArr[q + 16] = st.hue[0]; sailArr[q + 17] = st.hue[1]; sailArr[q + 18] = st.hue[2]; sailArr[q + 19] = fillH;
    }
    for (let i = 0; i < clouds.length; i++) {
      const c = clouds[i], o = i * INST;
      cloudArr[o] = ((c[0] + cloudDrift[0] + 700) % 1400 + 1400) % 1400 - 700;
      cloudArr[o + 2] = ((c[2] + cloudDrift[1] + 700) % 1400 + 1400) % 1400 - 700;
    }

    gl.viewport(0, 0, W, H);
    gl.clearColor(pal.fog[0], pal.fog[1], pal.fog[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    // Sky.
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(false);
    gl.useProgram(skyP.p);
    gl.uniformMatrix4fv(skyP.u.uInvVP, false, cam.inv);
    gl.uniform3fv(skyP.u.uCamPos, cam.eye);
    for (const [k, v] of SKY_UNIFORMS) gl.uniform3fv(skyP.u[k], pal[v]);
    gl.uniform1f(skyP.u.uSunSize, pal.sunSize);
    gl.bindVertexArray(null);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.depthMask(true);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.CULL_FACE);

    // Cel geometry: fill pass then inverted-hull outline pass.
    for (const P of nnf + nff ? [celFadeP, celP] : [celP]) {
      gl.useProgram(P.p);
      setCommon(P, pal, now);
      gl.uniform3fv(P.u.uRim, pal.rim);
      gl.uniform3fv(P.u.uGlass, pal.glass);
    }
    const upload = (buf, arr, n) => { if (n) { gl.bindBuffer(gl.ARRAY_BUFFER, buf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr, 0, n * INST); } };
    upload(shipNearBuf, nearArr, nn); upload(shipFarBuf, farArr, nf);
    upload(shipNearFadeBuf, nearFadeArr, nnf); upload(shipFarFadeBuf, farFadeArr, nff);
    gl.bindBuffer(gl.ARRAY_BUFFER, cloudBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, cloudArr);
    drawCounts[1] = nn; drawCounts[2] = nf; drawCounts[4] = nnf; drawCounts[5] = nff;
    for (let pass = 0; pass < 2; pass++) {
      gl.cullFace(pass ? gl.FRONT : gl.BACK);
      let P = null;
      for (let d = 0; d < drawMeshes.length; d++) {
        const m = drawMeshes[d], n = drawCounts[d];
        if (!n || (pass && outlineRank[d] >= quality.outlined)) continue;
        const want = d >= FADING ? celFadeP : celP;
        if (want !== P) { P = want; gl.useProgram(P.p); gl.uniform1f(P.u.uOutline, pass ? 1 : 0); }
        gl.bindVertexArray(m.vao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, m.count, n);
      }
    }
    gl.cullFace(gl.BACK);

    // Water.
    gl.useProgram(waterP.p);
    setCommon(waterP, pal, now);
    const u = waterP.u;
    gl.uniform4fv(u.uLevels, waterLevels(cam.eye, waterQuality, waterU));
    gl.uniform4fv(u.uWaves, waveU);
    gl.uniform1f(u.uWaveScale, motion);
    for (const [k, v] of WATER_UNIFORMS) gl.uniform3fv(u[k], pal[v]);
    gl.uniform1f(u.uGolden, pal.golden);
    const swell = swellDir ?? wind.dir;
    gl.uniform2f(u.uWindDir, Math.sin(swell), Math.cos(swell));
    byDist.length = 0;
    for (const s of list) { s.dist = Math.hypot(s.x - cam.eye[0], s.z - cam.eye[2]); byDist.push(s); }
    byDist.sort(nearer);
    const wet = Math.min(byDist.length, quality.waterShips);
    for (let i = 0; i < wet; i++) {
      const s = byDist[i];
      shipU[4 * i] = s.x; shipU[4 * i + 1] = s.z; shipU[4 * i + 2] = s.heading;
      shipU[4 * i + 3] = Math.hypot(s.vx, s.vz);
    }
    gl.uniform4fv(u.uShips, shipU);
    gl.uniform1i(u.uShipCount, wet);
    gl.uniform4fv(u.uIsles, isleU);
    gl.uniform1i(u.uIsleCount, ISLES.length);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(waterVao);
    drawWater(gl, water, u, waterU);

    // Sails (two-sided; back face shows the unmirrored image dimmed under weave).
    gl.useProgram(sailP.p);
    setCommon(sailP, pal, now);
    gl.uniform1f(sailP.u.uGain, pal.sailGain);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
    gl.uniform1i(sailP.u.uTex, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, sailBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, sailArr, 0, ns * INST);
    gl.bindVertexArray(sailVao);
    if (ns) gl.drawArraysInstanced(gl.TRIANGLES, 0, sailCount, ns);

    // Wind ribbons and the dusk beam.
    gl.enable(gl.BLEND);
    gl.depthMask(false);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(ribbonP.p);
    setCommon(ribbonP, pal, now);
    gl.uniform2f(ribbonP.u.uWind, swx, swz);
    gl.uniform2f(ribbonP.u.uRibbonDrift, ribbonDrift[0], ribbonDrift[1]);
    gl.uniform1f(ribbonP.u.uSpan, 220);
    gl.uniform3fv(ribbonP.u.uColor, pal.ribbon);
    gl.bindVertexArray(ribbonVao);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, ribbonCount, ribbons.length / 8);
    if (pal.dusk > 0.3) {
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(glowP.p);
      gl.uniformMatrix4fv(glowP.u.uViewProj, false, cam.vp);
      gl.uniform3f(glowP.u.uOrigin, 0, 23.3, 0);
      gl.uniform1f(glowP.u.uYaw, (now / 1000) * (reducedMotion ? 0.08 : 0.5));
      gl.uniform3f(glowP.u.uColor, 1.0, 0.86, 0.5);
      gl.uniform1f(glowP.u.uAlpha, ((pal.dusk - 0.3) / 0.7) * 0.32);
      gl.bindVertexArray(glowVao);
      gl.drawArrays(gl.TRIANGLES, 0, glowCount);
    }
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);

    drawLabels(list, now, dpr, dt, W, H);
    if (F.mode === 'focused') {
      const st = ships.get(F.id);
      const e = sails.get(F.id);
      controls.drawFocus({
        owner: st?.data.owner ?? String(F.id), isSelf: !!st?.data.isSelf,
        source: e?.source || null, ready: !!(e && srcReady(e.source)),
        stale: !!e?.stale, ageMs: e ? e.ageMs + (e.stale ? now - e.ageAt : 0) : 0,
        access: access.get(F.id),
      });
    }
    const self = list.find((st) => st.data.isSelf);
    if (self) controls.nav({ heading: self.heading, vx: self.vx, vz: self.vz, wind });
    onFrame?.(performance.now() - t0);
  }

  const labelLayout = createLabelLayout();
  const tagItems = [], shownCard = new Map(), tagSafe = { left: 0, top: 0, right: 0, bottom: 0 };
  // CSS px between a tag and the edge of the safe area.
  const TAG_MARGIN = 6;
  function drawLabels(list, now, dpr, dt, W, H) {
    tagItems.length = 0;
    if (F.mode === 'helm') for (const st of list) {
      if (st.tier >= 3 || st.data.isSelf) continue;
      tagPt[0] = st.x; tagPt[1] = st.y + 9.2; tagPt[2] = st.z;
      const p = transformPoint(cam.vp, tagPt, tagClip);
      if (p[3] <= 0) continue;
      const x = ((p[0] / p[3]) * 0.5 + 0.5) * W, y = (1 - ((p[1] / p[3]) * 0.5 + 0.5)) * H;
      // A ship has a tag while the point over its mast is on screen; the layout keeps the tag whole.
      if (x < 0 || x > W || y < -20 * dpr || y > H) continue;
      const s = st.data;
      const lines = [];
      lines.push([`${s.owner ?? s.id}${s.isAgent ? ' · agent' : ''}`, '#2A2440']);
      const e = sails.get(st.id);
      if (e?.stale) lines.push([`stale · ${Math.round((e.ageMs + now - e.ageAt) / 1000)} s`, '#B7741A']);
      // A changed card shows the ship's previous one until the worker has drawn it.
      let key = lines.join('|') + '@' + dpr, c = tagPass.card(key, lines, dpr);
      if (c) shownCard.set(st.id, key);
      else if ((key = shownCard.get(st.id))) c = tagPass.peek(key);
      if (!c) continue;
      tagItems.push({ key: st.id, card: key, x, y, w: c.w, h: c.h, depth: p[3] });
    }
    for (const id of shownCard.keys()) if (!ships.has(id)) shownCard.delete(id);
    const m = TAG_MARGIN * dpr;
    tagSafe.left = (inset.left * dpr) + m; tagSafe.top = (inset.top * dpr) + m;
    tagSafe.right = W - inset.right * dpr - m; tagSafe.bottom = H - inset.bottom * dpr - m;
    tagPass.draw(labelLayout.place(tagItems, dt, 2 * dpr, dpr, tagSafe), W, H);
  }

  // Every pipeline draws once offscreen at load, so none is first built mid-game (the dusk beam
  // is first needed at dusk).
  (function warm() {
    const rb = gl.createRenderbuffer(), db = gl.createRenderbuffer(), fb = gl.createFramebuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.RGBA8, 1, 1);
    gl.bindRenderbuffer(gl.RENDERBUFFER, db);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, 1, 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.RENDERBUFFER, rb);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, db);
    gl.viewport(0, 0, 1, 1);
    gl.enable(gl.DEPTH_TEST);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
    const draws = [[skyP, null, 3, 0], [celP, harbourMesh.vao, 3, 1], [celFadeP, harbourMesh.vao, 3, 1], [waterP, waterVao, 3, 1],
      [sailP, sailVao, 3, 1], [ribbonP, ribbonVao, 3, 1], [glowP, glowVao, 3, 0], [null, null, 0, 0]];
    for (const blend of [false, true]) {
      if (blend) { gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); }
      for (const [P, vao, n, inst] of draws) {
        if (!P) { tagPass.warm(); continue; }
        gl.useProgram(P.p);
        gl.bindVertexArray(vao);
        if (inst) gl.drawArraysInstanced(gl.TRIANGLES, 0, n, inst); else gl.drawArrays(gl.TRIANGLES, 0, n);
      }
    }
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
    gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb); gl.deleteRenderbuffer(rb); gl.deleteRenderbuffer(db);
  })();

  raf = requestAnimationFrame(render);

  return {
    applyFrame,
    applyAuthority: (frame) => audio.authority(frame),
    setSailSource,
    setSailTiles,
    setSailAccess(shipId, value) { if (value) access.set(shipId, value); else access.delete(shipId); },
    // Where the camera's eye is, in world metres.
    eye: () => cam.eye.slice(),
    get focused() { return F.mode === 'focused' || F.mode === 'entering' ? F.id : null; },
    focusExtra: controls.focusExtra,
    // { course, desk: { ok, reason }, edge } for the bottom bar.
    setHelm: (state) => controls.setHelm(state),
    requestedSailLayer(id) {
      if (F.id === id || spyTarget === id) return 2;
      const st = ships.get(id);
      if (!st || !cam.vp) return 0;
      const f = sailFrame(st);
      const edge = sign => transformPoint(cam.vp, add(f.center, f.right.map(v => sign * v * f.w / 2)));
      const a = edge(-1), b = edge(1);
      if (a[3] <= 0 || b[3] <= 0) return 0;
      const width = Math.hypot((a[0] / a[3] - b[0] / b[3]) * canvas.width / 2,
        (a[1] / a[3] - b[1] / b[3]) * canvas.height / 2);
      return width > 320 ? 2 : width > 160 ? 1 : 0;
    },
    focusSail(shipId) { if (shipId == null) exitFocus('api'); else enterFocus(shipId, 'api'); },
    onIntent(cb) { intentCbs.add(cb); return () => intentCbs.delete(cb); },
    onFocusChange(cb) { focusCbs.add(cb); return () => focusCbs.delete(cb); },
    dispose() {
      if (disposed) return;
      disposed = true;
      cancelAnimationFrame(raf);
      sized.disconnect();
      insetProbe.remove();
      controls.dispose();
      settings.dispose();
      minimap.dispose();
      tagPass.dispose();
      hudWorker.terminate();
      audio.dispose();
      sails.clear();
      tileUp.dispose();
      intentCbs.clear();
      focusCbs.clear();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
