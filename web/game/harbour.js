// Fleet harbour view: plain WebGL2, no libraries. See README.md for the contract.
import {
  clamp, lerp, smooth, perspective, lookAt, mul, invert, transformPoint,
  rotY, add, sub, normalize, cross, dot, hexRgb, hashString, rng,
} from './math.js';
import { program, celVao, instanceAttrs, dynamicBuffer } from './gl.js';
import * as S from './shaders.js';
import { buildShip, buildHarbour, buildCloud, sailGrid, ribbonStrip, waterGrid, beamCone } from './meshes.js';
import { paletteAt } from './palette.js';
import { createControls } from './controls.js';
import { createAudio } from './audio.js';
import { createSettings } from './settings.js';
import { createMinimap } from './minimap.js';
import { createTileUploader, UPLOAD_BUDGET } from './sailtiles.js';

const MAX_SHIPS = 64;
const WATER_SHIPS = 48;
// Graphics quality: pixel-ratio cap, ships whose shadows and wakes the water draws, draw lists
// that get the outline pass (harbour, near ships, far ships, clouds), water grid cells per side.
const QUALITY = {
  low: { dpr: 1, waterShips: 8, outlined: 2, grid: 64 },
  medium: { dpr: 1.5, waterShips: 24, outlined: 3, grid: 112 },
  high: { dpr: 2, waterShips: WATER_SHIPS, outlined: 4, grid: 160 },
};
const LAYER_W = 960, LAYER_H = 540;
const INST = 20; // floats per instance (5 vec4)
const TIERS = { near: 0, mid: 1, far: 2, pennant: 3 };
const HUES = ['#E8553B', '#F2B134', '#4DBA6C', '#8E5BD6', '#E35D9C', '#22A6B3', '#F27F3D', '#5468D4'].map(hexRgb);
const LAMP = { live: hexRgb('#5CFF8A'), stale: hexRgb('#FFB84A'), agent: hexRgb('#5CA8FF'), off: hexRgb('#6B5A3C') };
// Swell relative to the wind: [angle offset, amplitude m, wavelength m].
const WAVES = [[0.0, 0.42, 31], [0.55, 0.3, 17], [-0.6, 0.18, 9]];

// Chart coordinates (+z north). Lighthouse island first; then the basalt islets (x, z, radius, height, lean, seed).
const ISLES = [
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
// The lighthouse berths (sim/sailing.hirsel `mooring`) and the half-width of the square ocean.
const MOORINGS = [[-1.676, -24.443], [-15.211, -19.206], [-23.409, -7.23], [-23.393, 7.283]];
const OCEAN_HALF = 500;
// Palette colours each pass reads: [uniform, palette key].
const SKY_UNIFORMS = [['uZenith', 'zenith'], ['uMidSky', 'mid'], ['uHorizon', 'horizon'], ['uSunDir', 'sunDir'], ['uSunCol', 'sunCol'], ['uFog', 'fog']];
const WATER_UNIFORMS = [['uDeep', 'deep'], ['uMid', 'midW'], ['uShoal', 'shoal'], ['uFoam', 'foam'], ['uSunDir', 'sunDir'], ['uSunCol', 'sunCol']];
const renderIsles = ISLES.map(isle => ({ ...isle, z: -isle.z }));
const renderMoorings = MOORINGS.map(([east, north]) => [east, -north]);
// The lighthouse, quay and islets, built once: the renderer draws it and the minimap bakes its
// coastlines from it.
const HARBOUR_MESH = buildHarbour(ISLES);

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
  const waterP = program(gl, S.WATER_VS, S.WATER_FS, 'water');
  const skyP = program(gl, S.SKY_VS, S.SKY_FS, 'sky');
  const sailP = program(gl, S.SAIL_VS, S.SAIL_FS, 'sail');
  const ribbonP = program(gl, S.RIBBON_VS, S.RIBBON_FS, 'ribbon');
  const glowP = program(gl, S.GLOW_VS, S.GLOW_FS, 'glow');

  const shipNearBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const shipFarBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const sailBuf = dynamicBuffer(gl, MAX_SHIPS * INST);
  const shipNear = celVao(gl, buildShip(true), shipNearBuf);
  const shipFar = celVao(gl, buildShip(false), shipFarBuf);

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
  let waterCount = 0;
  let quality = QUALITY.high;
  function applyQuality(level) {
    quality = QUALITY[level];
    const wg = waterGrid(quality.grid);
    gl.bindBuffer(gl.ARRAY_BUFFER, wgBuf);
    gl.bufferData(gl.ARRAY_BUFFER, wg, gl.STATIC_DRAW);
    waterCount = wg.length / 2;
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

  // ---- sail textures: one array layer per live sail ----
  // One level with LINEAR filtering: a mip chain would be rebuilt over every layer on each upload.
  let sailTex;
  let layerCount = 0;
  const freeLayers = [];
  const zeros = new Uint8Array(LAYER_W * LAYER_H * 4);
  function reserveSailLayers(count) {
    if (count <= layerCount) return;
    if (sailTex) gl.deleteTexture(sailTex);
    sailTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
    gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, LAYER_W, LAYER_H, count);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    for (let i = count - 1; i >= layerCount; i--) freeLayers.push(i);
    layerCount = count;
    for (const e of sails.values()) { e.dirty = true; e.last = -Infinity; e.tiles?.invalidate(); }
  }
  // A source of another size goes to a scratch texture, then the GPU scales it into its layer.
  const scratchTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, scratchTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  const scratchFbo = gl.createFramebuffer(), layerFbo = gl.createFramebuffer();
  const sails = new Map(); // shipId -> { source | tiles, layer, stale, ageMs, ageAt, last, dirty, w, h }
  let tileUp = null;
  const tileSails = [];

  reserveSailLayers(1);

  function clearLayer(layer) {
    gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, layer, LAYER_W, LAYER_H, 1, gl.RGBA, gl.UNSIGNED_BYTE, zeros);
  }
  const srcReady = (s) => !!s && (s instanceof HTMLVideoElement ? s.readyState >= 2 : (s.width || 0) > 0);

  // ---- world state ----
  const ships = new Map();
  let wind = { dir: 0, speed: 6 };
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
    if (frame.wind) wind = frame.wind;
    if (typeof frame.timeOfDay === 'number') timeOfDay = frame.timeOfDay;
    const stamp = ++frameStamp;
    for (const s of frame.ships || []) {
      const st = shipState(s);
      st.stamp = stamp;
      if (dt > 0) {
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
      if (!freeLayers.length) reserveSailLayers(layerCount + 1);
      e = { id: shipId, layer: freeLayers.pop(), last: -1e9 };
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
        if (e.layer >= 0) { clearLayer(e.layer); freeLayers.push(e.layer); }
        sails.delete(shipId);
        if (F.id === shipId && F.mode === 'focused') controls.drawFocus({ owner: ships.get(shipId)?.data.owner, isSelf: !!ships.get(shipId)?.data.isSelf, source: null, access: access.get(shipId) });
      }
      return;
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
    tileUp ||= createTileUploader(gl);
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
    const src = next.source, w = src.videoWidth || src.width || 0, h = src.videoHeight || src.height || 0;
    next.w = w; next.h = h;
    if (w === LAYER_W && h === LAYER_H) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, sailTex);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, next.layer, LAYER_W, LAYER_H, 1, gl.RGBA, gl.UNSIGNED_BYTE, src);
    } else {
      gl.bindTexture(gl.TEXTURE_2D, scratchTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, scratchFbo);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, scratchTex, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, layerFbo);
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, sailTex, 0, next.layer);
      gl.blitFramebuffer(0, 0, w, h, 0, 0, LAYER_W, LAYER_H, gl.COLOR_BUFFER_BIT, gl.LINEAR);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    }
    next.last = now;
    next.dirty = false;
  }

  // ---- waves on the CPU, matching WATER_VS ----
  const dirs = WAVES.map(([, amp, len]) => [0, 0, amp, len]);
  const waveU = new Float32Array(WAVES.length * 4);
  function waveDirs() {
    for (let i = 0; i < WAVES.length; i++) {
      const off = WAVES[i][0], d = dirs[i];
      d[0] = waveU[4 * i] = Math.sin(wind.dir + off);
      d[1] = waveU[4 * i + 1] = Math.cos(wind.dir + off);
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
    if (st.data.isSelf) emit({ kind: 'lash', on: true });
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
    if (st?.data.isSelf) emit({ kind: 'lash', on: false });
    F.id = null;
    F.leftId = id;
    for (const cb of focusCbs) cb({ shipId: null, focused: false, reason, previous: id });
  }

  // ---- camera ----
  const cam = { eye: [60, 30, -60], at: [0, 8, 0], fov: 0.87, vp: null, inv: null, aspect: 1 };
  let spyTarget = null;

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
      const eye = [self.x, self.y + 4.6, self.z];
      eye[0] += Math.sin(self.heading) * -1.5; eye[2] += Math.cos(self.heading) * -1.5;
      const fwd = [Math.sin(yaw), 0.02 - controls.orbitPitch * 0.3, Math.cos(yaw)];
      return { eye, at: add(eye, fwd.map((v) => v * 100)), fov: 0.22 };
    }
    const dist = 21, height = 9.5 + controls.orbitPitch * 14;
    const eye = [self.x - Math.sin(yaw) * dist, self.y + height, self.z - Math.cos(yaw) * dist];
    const at = [self.x + Math.sin(yaw) * 9, self.y + 3.8, self.z + Math.cos(yaw) * 9];
    void now;
    return { eye, at, fov: 0.87 };
  }

  function updateCamera(dt, now) {
    const self = selfShip();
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
      cam.eye = F.camFrom.eye.map((v, i) => lerp(v, want.eye[i], e));
      cam.at = F.camFrom.at.map((v, i) => lerp(v, want.at[i], e));
      cam.fov = lerp(F.camFrom.fov, want.fov, e);
      if (F.t >= 1) {
        if (F.mode === 'entering') { F.mode = 'focused'; controls.showFocus(F.id); }
        else F.mode = 'helm';
      }
    } else if (F.mode === 'focused') {
      cam.eye = want.eye; cam.at = want.at; cam.fov = want.fov;
    } else {
      cam.eye = cam.eye.map((v, i) => lerp(v, want.eye[i], k));
      cam.at = cam.at.map((v, i) => lerp(v, want.at[i], k));
      cam.fov = lerp(cam.fov, want.fov, controls.spyglass ? 1 - Math.exp(-dt * 8) : k);
    }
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
  function pick(x, y) {
    if (!cam.inv) return null;
    const r = ray(x, y);
    let best = null, bestT = 1e9;
    for (const st of ships.values()) {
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
  const octx = controls.overlay.getContext('2d');
  const audio = createAudio({ root });
  const minimap = createMinimap({
    root, isles: renderIsles, moorings: renderMoorings, land: HARBOUR_MESH, bound: OCEAN_HALF,
    ships: () => ships.values(),
    wind: () => wind,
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
    const wv = [Math.sin(wind.dir) * wind.speed, Math.cos(wind.dir) * wind.speed];
    for (const st of ships.values()) {
      const s = st.data;
      // Apparent wind in the hull frame (direction it blows toward).
      const ax = wv[0] - st.vx, az = wv[1] - st.vz;
      const lx = ax * Math.cos(st.heading) - az * Math.sin(st.heading);
      const lz = ax * Math.sin(st.heading) + az * Math.cos(st.heading);
      st.awa = Math.atan2(lx, lz);
      st.wstr = clamp(Math.hypot(ax, az) / 9, 0.15, 1);
      const trim = clamp(s.trim ?? 0.5, 0, 1);
      const opt = clamp(0.15 + (Math.abs(st.awa) / Math.PI) * 1.1, 0.1, 1);
      const still = s.anchored || s.moored || F.id === s.id || (F.mode === 'leaving' && F.leftId === s.id && F.t < 1);
      const luffT = still || reducedMotion ? 0 : clamp((opt - trim) * 2.6, 0, 1);
      const power = clamp(1 - Math.abs(trim - opt) * 1.4, 0.2, 1);
      const k = 1 - Math.exp(-dt * 3);
      st.luff = lerp(st.luff, luffT, k);
      st.billow = lerp(st.billow, still ? 0 : 0.35 + 0.65 * power, F.id === s.id ? 1 - Math.exp(-dt * 6) : k);
      const swingT = still ? 0 : clamp(-st.awa * 0.42, -1.05, 1.05) * (0.45 + 0.55 * trim);
      st.swing = lerp(st.swing, F.id === s.id ? 0 : swingT, k);
      const poseT = F.id === s.id && s.isSelf ? 1 : 0;
      st.pose = lerp(st.pose, poseT, reducedMotion ? 1 : 1 - Math.exp(-dt * 3.5));
      // Ride the swell.
      const fx = Math.sin(st.heading), fz = Math.cos(st.heading);
      const hb = waveHeight(dirs, st.x + fx * 3, st.z + fz * 3, now / 1000, cam.eye);
      const hs = waveHeight(dirs, st.x - fx * 3, st.z - fz * 3, now / 1000, cam.eye);
      const hp = waveHeight(dirs, st.x + fz * 2, st.z - fx * 2, now / 1000, cam.eye);
      const hm = waveHeight(dirs, st.x - fz * 2, st.z + fx * 2, now / 1000, cam.eye);
      const damp = s.moored ? 0.35 : 1;
      const flat = F.id === s.id && F.mode === 'focused' ? 0.15 : 1;
      st.y = ((hb + hs + hp + hm) / 4) * 0.8 * damp - 0.15;
      st.pitch = Math.atan2(hs - hb, 6) * 0.8 * damp * flat;
      st.roll = (Math.atan2(hp - hm, 4) * 0.6 * damp + (s.heel || 0)) * flat;
    }
  }

  function tierOf(st) {
    if (F.id === st.id || (F.mode === 'leaving' && F.leftId === st.id)) return 0;
    if (spyTarget === st.id) return 0;
    return TIERS[st.data.lod] ?? 1;
  }

  const nearArr = new Float32Array(MAX_SHIPS * INST), farArr = new Float32Array(MAX_SHIPS * INST), sailArr = new Float32Array(MAX_SHIPS * INST);
  const cloudArr = new Float32Array(clouds.length * INST);
  // Clouds keep their height, yaw, scale and white tint; each frame moves x and z.
  clouds.forEach((c, i) => cloudArr.set([0, c[1], 0, c[3], 0, 0, 0, c[7], 1, 1, 1], i * INST));
  const list = [], byDist = [];
  // Cel draw lists in outline order: harbour, near ships, far ships, clouds.
  const drawMeshes = [harbourMesh, shipNear, shipFar, cloudMesh], drawCounts = [1, 0, 0, clouds.length];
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
  const sized = new ResizeObserver(([e]) => { cssW = e.contentRect.width; cssH = e.contentRect.height; });
  sized.observe(canvas);
  function render(now) {
    raf = requestAnimationFrame(render);
    const t0 = performance.now();
    // A long frame or a hidden tab moves the camera and controls by at most 100 ms.
    const dt = clamp((now - last) / 1000, 0, .1);
    last = now;
    const dpr = Math.min(window.devicePixelRatio || 1, quality.dpr);
    const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    const ov = controls.overlay;
    if (ov.width !== W || ov.height !== H) { ov.width = W; ov.height = H; }
    cam.aspect = W / Math.max(1, H);

    const frame = opts.sampleFrame?.(now);
    if (frame) applyFrame(frame, now);
    controls.update(dt);
    const pal = paletteAt(timeOfDay);
    const dirs = waveDirs();
    stepShips(dt, now, dirs);
    updateCamera(dt, now);
    const proj = perspective(cam.fov, cam.aspect, 0.5, 2600);
    const view = lookAt(cam.eye, cam.at, [0, 1, 0]);
    cam.vp = mul(proj, view);
    cam.inv = invert(cam.vp);
    uploadSails(now);
    uploadTileSails();

    // Spyglass names the ship nearest the reticle so the world can raise its layer.
    if (controls.spyglass) {
      const id = pick(0.5, 0.5);
      if (id !== spyTarget) { spyTarget = id; emit({ kind: 'spyglass', shipId: id }); }
    } else spyTarget = null;

    // Instances.
    let nn = 0, nf = 0, ns = 0;
    list.length = 0;
    for (const st of ships.values()) list.push(st);
    for (const st of list) {
      const tier = tierOf(st);
      const lamp = lampOf(st);
      const near = tier <= 1, arr = near ? nearArr : farArr, o = INST * (near ? nn++ : nf++);
      arr[o] = st.x; arr[o + 1] = st.y; arr[o + 2] = st.z; arr[o + 3] = st.heading;
      arr[o + 4] = st.roll; arr[o + 5] = st.pitch; arr[o + 6] = st.pose; arr[o + 7] = 1;
      arr[o + 8] = st.hue[0]; arr[o + 9] = st.hue[1]; arr[o + 10] = st.hue[2]; arr[o + 11] = st.luff;
      arr[o + 12] = st.awa; arr[o + 13] = st.wstr; arr[o + 14] = 0; arr[o + 15] = 0;
      arr[o + 16] = lamp[0]; arr[o + 17] = lamp[1]; arr[o + 18] = lamp[2]; arr[o + 19] = st.swing;
      const e = sails.get(st.id);
      const live = e && e.layer >= 0 && (e.tiles ? e.tiles.live : e.w);
      const q = INST * ns++;
      sailArr[q] = st.x; sailArr[q + 1] = st.y; sailArr[q + 2] = st.z; sailArr[q + 3] = st.heading;
      sailArr[q + 4] = st.roll; sailArr[q + 5] = st.pitch; sailArr[q + 6] = 0; sailArr[q + 7] = 1;
      sailArr[q + 8] = live ? e.layer : -1; sailArr[q + 9] = st.billow; sailArr[q + 10] = st.luff; sailArr[q + 11] = tier;
      sailArr[q + 12] = e && e.stale ? 1 : 0; sailArr[q + 13] = st.pattern; sailArr[q + 14] = live ? (e.tiles ? LAYER_W / LAYER_H : e.w / e.h) : 4 / 3;
      sailArr[q + 15] = st.swing;
      sailArr[q + 16] = st.hue[0]; sailArr[q + 17] = st.hue[1]; sailArr[q + 18] = st.hue[2]; sailArr[q + 19] = 0;
    }
    const drift = ((now / 1000) * 1.2 * motion) % 1400;
    for (let i = 0; i < clouds.length; i++) {
      const c = clouds[i], o = i * INST;
      cloudArr[o] = ((c[0] + Math.sin(wind.dir) * drift + 700) % 1400 + 1400) % 1400 - 700;
      cloudArr[o + 2] = ((c[2] + Math.cos(wind.dir) * drift + 700) % 1400 + 1400) % 1400 - 700;
    }

    gl.viewport(0, 0, W, H);
    gl.clearColor(...pal.fog, 1);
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
    gl.useProgram(celP.p);
    setCommon(celP, pal, now);
    gl.uniform3fv(celP.u.uRim, pal.rim);
    gl.uniform3fv(celP.u.uGlass, pal.glass);
    gl.bindBuffer(gl.ARRAY_BUFFER, shipNearBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, nearArr, 0, nn * INST);
    gl.bindBuffer(gl.ARRAY_BUFFER, shipFarBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, farArr, 0, nf * INST);
    gl.bindBuffer(gl.ARRAY_BUFFER, cloudBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, cloudArr);
    drawCounts[1] = nn;
    drawCounts[2] = nf;
    for (let pass = 0; pass < 2; pass++) {
      gl.cullFace(pass ? gl.FRONT : gl.BACK);
      gl.uniform1f(celP.u.uOutline, pass ? 1 : 0);
      for (let d = 0, end = pass ? quality.outlined : drawMeshes.length; d < end; d++) {
        const m = drawMeshes[d], n = drawCounts[d];
        if (!n) continue;
        gl.bindVertexArray(m.vao);
        gl.drawArraysInstanced(gl.TRIANGLES, 0, m.count, n);
      }
    }
    gl.cullFace(gl.BACK);

    // Water.
    gl.useProgram(waterP.p);
    setCommon(waterP, pal, now);
    const u = waterP.u;
    const R = 900;
    gl.uniform2f(u.uCenter, Math.round(cam.eye[0] / 16) * 16, Math.round(cam.eye[2] / 16) * 16);
    gl.uniform1f(u.uRadius, R);
    gl.uniform4fv(u.uWaves, waveU);
    gl.uniform1f(u.uWaveScale, motion);
    for (const [k, v] of WATER_UNIFORMS) gl.uniform3fv(u[k], pal[v]);
    gl.uniform1f(u.uGolden, pal.golden);
    gl.uniform2f(u.uWindDir, Math.sin(wind.dir), Math.cos(wind.dir));
    byDist.length = 0;
    for (const s of list) { s.dist = Math.hypot(s.x - cam.eye[0], s.z - cam.eye[2]); byDist.push(s); }
    byDist.sort(nearer);
    const wet = Math.min(byDist.length, quality.waterShips);
    for (let i = 0; i < wet; i++) {
      const s = byDist[i];
      shipU[4 * i] = s.x; shipU[4 * i + 1] = s.z; shipU[4 * i + 2] = s.heading;
      shipU[4 * i + 3] = s.data.moored || s.data.anchored ? 0 : Math.hypot(s.vx, s.vz);
    }
    gl.uniform4fv(u.uShips, shipU);
    gl.uniform1i(u.uShipCount, wet);
    gl.uniform4fv(u.uIsles, isleU);
    gl.uniform1i(u.uIsleCount, ISLES.length);
    gl.disable(gl.CULL_FACE);
    gl.bindVertexArray(waterVao);
    gl.drawArrays(gl.TRIANGLES, 0, waterCount);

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
    gl.uniform2f(ribbonP.u.uWind, Math.sin(wind.dir), Math.cos(wind.dir));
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

    drawLabels(list, now, dpr);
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
    minimap.tick(now);
    onFrame?.(performance.now() - t0);
  }

  function drawLabels(list, now, dpr) {
    const W = controls.overlay.width, H = controls.overlay.height;
    octx.clearRect(0, 0, W, H);
    if (F.mode !== 'helm') return;
    octx.font = `700 ${Math.round(12.5 * dpr)}px system-ui, sans-serif`;
    octx.textAlign = 'center';
    octx.textBaseline = 'middle';
    // Nearest ships claim their spot first; farther tags climb above any overlap.
    const placed = [];
    const items = [];
    for (const st of list) {
      if (tierOf(st) >= 3 || st.data.isSelf) continue;
      const p = transformPoint(cam.vp, [st.x, st.y + 9.2, st.z]);
      if (p[3] <= 0) continue;
      const x = ((p[0] / p[3]) * 0.5 + 0.5) * W, y = (1 - ((p[1] / p[3]) * 0.5 + 0.5)) * H;
      if (x < -50 || x > W + 50 || y < -20 || y > H + 20) continue;
      items.push([p[3], st, x, y]);
    }
    items.sort((a, b) => a[0] - b[0]);
    for (const [, st, x, y] of items) {
      const s = st.data;
      const lines = [];
      lines.push([`${s.owner ?? s.id}${s.isAgent ? ' · agent' : ''}`, '#2A2440']);
      const e = sails.get(st.id);
      if (e?.stale) lines.push([`stale · ${Math.round((e.ageMs + now - e.ageAt) / 1000)} s`, '#B7741A']);
      if (s.moored) lines.push(['moored', '#5E5772']);
      else if (s.anchored) lines.push(['at anchor', '#5E5772']);
      const bw = Math.max(...lines.map(([t]) => octx.measureText(t).width)) + 16 * dpr;
      const bh = lines.length * 21 * dpr;
      let top = y - bh / 2;
      for (let guard = 0; guard < 12; guard++) {
        const hit = placed.find((r) => x - bw / 2 < r[0] + r[2] && x + bw / 2 > r[0] && top < r[1] + r[3] && top + bh > r[1]);
        if (!hit) break;
        top = hit[1] - bh - 2 * dpr;
      }
      placed.push([x - bw / 2, top, bw, bh]);
      let yy = top + 10.5 * dpr;
      for (const [text, color] of lines) {
        const w = octx.measureText(text).width + 16 * dpr, h = 19 * dpr;
        octx.fillStyle = 'rgba(252,246,234,0.9)';
        octx.beginPath();
        octx.roundRect(x - w / 2, yy - h / 2, w, h, 9.5 * dpr);
        octx.fill();
        octx.fillStyle = color;
        octx.fillText(text, x, yy + 0.5 * dpr);
        yy += 21 * dpr;
      }
    }
  }

  raf = requestAnimationFrame(render);

  return {
    applyFrame,
    applyAuthority: (frame) => audio.authority(frame),
    setSailSource,
    setSailTiles,
    setSailAccess(shipId, value) { if (value) access.set(shipId, value); else access.delete(shipId); },
    get focused() { return F.mode === 'focused' || F.mode === 'entering' ? F.id : null; },
    focusExtra: controls.focusExtra,
    // The hotbar's overflow menu: the page adds its own rows (the charted route).
    hotbarMenu: controls.hotbarMenu,
    // { anchored, moored, canMoor, sheet, course, desk: { ok, reason }, waypoint } for the hotbar.
    setHelm: (state) => controls.setHelm(state),
    reserveSailLayers,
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
      controls.dispose();
      settings.dispose();
      minimap.dispose();
      audio.dispose();
      sails.clear();
      tileUp?.dispose();
      intentCbs.clear();
      focusCbs.clear();
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}
