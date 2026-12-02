// WebDriver async script, run by the two-captain session check on a fresh harbour-origin page.
// Render-frame laws: what the main thread does inside a frame, and what the picture does across
// a frame. The law owns the frame clock: requestAnimationFrame callbacks run only when `pump(now)`
// is called, so two runs of the renderer see the same frame times.
const { createHarbourView, ISLES } = await import('/game/harbour.js');
const { buildHarbour } = await import('/game/meshes.js');
const { CEL_STRIDE } = await import('/game/gl.js');
const { SailMedia } = await import('/net/media.js');
const { createLabelLayout } = await import('/game/labels.js');
const { WATER_VS } = await import('/game/shaders.js');
const { waterMesh, waterLevels, drawWater } = await import('/game/water.js');
const { program } = await import('/game/gl.js');

const report = {};
const sleep = ms => new Promise(done => setTimeout(done, ms));
const frameMs = 1000 / 60;

// ---- the frame clock ----
let queued = [], nextId = 1, inFrame = false;
const realRaf = window.requestAnimationFrame, realCancel = window.cancelAnimationFrame;
window.requestAnimationFrame = cb => { const id = nextId++; queued.push({ id, cb }); return id; };
window.cancelAnimationFrame = id => { queued = queued.filter(q => q.id !== id); };
function pump(now) {
  const run = queued; queued = [];
  inFrame = true;
  try { for (const q of run) q.cb(now); } finally { inFrame = false; }
}

// ---- call counters (main thread only) ----
const calls = { canvas2d: 0, texStorage3D: 0, texImage3D: 0, texImage2D: 0, blit: 0, videoDraw: 0, videoUpload: 0 };
const isVideo = s => s instanceof HTMLVideoElement || (typeof VideoFrame !== 'undefined' && s instanceof VideoFrame);
for (const proto of [CanvasRenderingContext2D.prototype, globalThis.OffscreenCanvasRenderingContext2D?.prototype].filter(Boolean)) {
  for (const name of Object.getOwnPropertyNames(proto)) {
    const d = Object.getOwnPropertyDescriptor(proto, name);
    if (typeof d.value !== 'function' || name === 'constructor') continue;
    proto[name] = function (...a) {
      if (inFrame) calls.canvas2d++;
      if (name === 'drawImage' && isVideo(a[0])) calls.videoDraw++;
      return d.value.apply(this, a);
    };
  }
}
const G = WebGL2RenderingContext.prototype;
for (const [name, count] of [['texStorage3D', a => calls.texStorage3D++], ['texImage3D', a => calls.texImage3D++],
  ['texImage2D', a => calls.texImage2D++], ['blitFramebuffer', a => calls.blit++],
  ['texSubImage3D', a => { if (isVideo(a.at(-1))) calls.videoUpload++; }]]) {
  const f = G[name];
  G[name] = function (...a) { count(a); return f.apply(this, a); };
}
const reset = () => { for (const k in calls) calls[k] = 0; };

function stage(width = 640, height = 360) {
  const hud = document.createElement('main');
  hud.style.cssText = `position:fixed;left:0;top:0;width:${width}px;height:${height}px;margin:0;padding:0`;
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%';
  hud.append(canvas);
  document.body.replaceChildren(hud);
  return { hud, canvas };
}
const ship = (id, owner, x, z, heading, extra = {}) => ({ id, x, z, heading, heel: 0, trim: 0.5, speed: 0,
  isSelf: false, isAgent: false, owner, ...extra });

const failed = {};
async function law(name, body) {
  try { await body(); } catch (e) { failed[name] = String(e?.message || e); }
  finally { queued = []; document.body.replaceChildren(); }
}
try {
  localStorage.removeItem('fleet.minimap');

  // 1. No canvas-2D call inside a frame: the minimap and the name tags are drawn elsewhere.
  //    Six ships about the harbour, one of them on a stale sail, the chart shown, 3 s of frames.
  await law('canvas2d', async () => {
    const { hud, canvas } = stage();
    let t = 0;
    const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => ({
      tick: t, timeOfDay: 0.2, wind: { dir: 2.2, speed: 6 }, ships: [
        ship(1, 'Marlinspike', 30 + t * .002, -20, 0.4, { isSelf: true }),
        ship(2, 'Bram', 40, 10 + t * .003, 1.9), ship(3, 'Tove', 20, 15, -2.4, { anchored: true }),
        ship(4, 'Ines', 60 - t * .002, 0, 0.3, { isAgent: true }), ship(5, 'Odd', 10, 30, 2.8, { moored: true }),
        ship(6, 'Pia', 45, 25, -1)] }) });
    const still = Object.assign(document.createElement('canvas'), { width: 480, height: 270 });
    view.setSailSource(3, still, { stale: true, ageMs: 4000 });
    for (let i = 0; i < 30; i++) { t += frameMs; pump(t); await sleep(4); }
    reset();
    for (let i = 0; i < 180; i++) { t += frameMs; pump(t); await sleep(4); }
    report.canvas2dCallsInFrames = calls.canvas2d;
    view.dispose();
    if (calls.canvas2d !== 0) throw Error(`${calls.canvas2d} canvas-2D calls inside 180 frames`);
  });

  // 2. Two ships cross on screen and swap which is nearer: each name tag moves at most 4 px a
  //    frame. The anchors move under 1 px a frame, so any larger step is the tag changing slot.
  await law('labels', async () => {
    const layout = createLabelLayout();
    const last = new Map();
    let worst = 0;
    for (let i = 0; i <= 240; i++) {
      const f = i / 240;
      const items = [
        { key: 'A', x: 300 + 200 * f, y: 200, w: 96, h: 21, depth: 50 + 20 * f },
        { key: 'B', x: 500 - 200 * f, y: 200, w: 96, h: 21, depth: 70 - 20 * f },
      ];
      for (const p of layout.place(items, frameMs / 1000)) {
        const prev = last.get(p.key);
        if (prev) worst = Math.max(worst, Math.hypot(p.x - prev.x, p.top - prev.top));
        last.set(p.key, p);
      }
    }
    report.labelStepPx = +worst.toFixed(2);
    if (worst > 4) throw Error(`a crossing name tag moved ${worst.toFixed(1)} px in one frame`);
  });

  // 3. Adding the 2nd..8th sail allocates no texture storage; each sail still reaches the GPU.
  await law('sailAlloc', async () => {
    const { hud, canvas } = stage();
    let t = 0;
    const fleet = [ship(1, 'Self', 0, 0, 0, { isSelf: true })];
    for (let i = 2; i <= 9; i++) fleet.push(ship(i, 'S' + i, Math.cos(i) * 30, Math.sin(i) * 30, i));
    const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true,
      sampleFrame: () => ({ tick: t, timeOfDay: 0, wind: { dir: 1, speed: 6 }, ships: fleet }) });
    const sail = () => { const c = Object.assign(document.createElement('canvas'), { width: 960, height: 540 });
      c.getContext('2d').fillRect(0, 0, 10, 10); return c; };
    view.setSailSource(2, sail());
    for (let i = 0; i < 10; i++) { t += frameMs; pump(t); await sleep(2); }
    reset();
    for (let id = 3; id <= 9; id++) {
      view.setSailSource(id, sail());
      for (let i = 0; i < 10; i++) { t += frameMs; pump(t); await sleep(2); }
    }
    report.sailAllocations = calls.texStorage3D + calls.texImage3D;
    view.dispose();
    if (report.sailAllocations) throw Error(`adding sails 3..9 allocated texture storage ${report.sailAllocations} times`);
  });

  // 4. A decoded video frame reaches its sail layer in one copy: the video element is the upload
  //    source, never drawn into a 2D canvas or staged through another texture first.
  await law('videoCopy', async () => {
    const { hud, canvas } = stage();
    let t = performance.now();
    const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => ({
      tick: 0, timeOfDay: 0, wind: { dir: 1, speed: 6 },
      ships: [ship(1, 'Self', 0, 0, 0, { isSelf: true }), ship(5, 'Desk', 0, 20, 0)] }) });
    const desk = Object.assign(document.createElement('canvas'), { width: 480, height: 270 });
    const dctx = desk.getContext('2d');
    const track = desk.captureStream(30).getVideoTracks()[0];
    let n = 0;
    const paint = setInterval(() => { dctx.fillStyle = n++ % 2 ? '#E8553B' : '#22A6B3'; dctx.fillRect(0, 0, 480, 270); }, 33);
    const media = new SailMedia({ prediction: { current: { captains: [{ ship: 5, attached: true, generation: '1' }] } } },
      view, () => {});
    const w = { sail: { ship: 5, generation: '1' }, last: 0, started: performance.now(), binding: {} };
    media.watches.set(5, w);
    media.bind(w, { track }, w.binding);
    const until = performance.now() + 4000;
    while (!w.last && performance.now() < until) { pump(t = performance.now()); await sleep(frameMs); }
    reset();
    for (let i = 0; i < 60; i++) { pump(t = performance.now()); await sleep(frameMs); }
    clearInterval(paint);
    report.video = { uploads: calls.videoUpload, drawnInto2d: calls.videoDraw, texImage2D: calls.texImage2D, blits: calls.blit };
    const decoded = !!w.last;
    media.clear(w);
    track.stop();
    view.dispose();
    if (!decoded) throw Error('the test video never decoded');
    if (calls.videoDraw || calls.texImage2D || calls.blit || !calls.videoUpload)
      throw Error('a video frame took more than one copy to its sail: ' + JSON.stringify(report.video));
  });

  // 5. The water surface at a fixed world point does not change when the grid recentres on the
  //    camera. The production vertex shader, mesh and snap draw the water top down into a small
  //    target whose fragment shader writes height; the pixel at P is read before and after the
  //    camera crosses a snap boundary by 2 cm, at a frozen time.
  await law('waterSnap', async () => {
    const HEIGHT_FS = `#version 300 es
precision highp float;
in vec3 vWorld; out vec4 o;
void main(){
  float h = clamp((vWorld.y + 4.0) / 8.0, 0.0, 1.0) * 65535.0;
  o = vec4(floor(h / 256.0) / 255.0, mod(floor(h), 256.0) / 255.0, 0.0, 1.0); }`;
    const c = Object.assign(document.createElement('canvas'), { width: 33, height: 33 });
    const gl = c.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
    const P = program(gl, WATER_VS, HEIGHT_FS, 'water-height');
    const waves = new Float32Array([[0.0, 0.42, 31], [0.55, 0.3, 17], [-0.6, 0.18, 9]].flatMap(([off, a, l]) =>
      [Math.sin(1.1 + off), Math.cos(1.1 + off), a, l]));
    const vao = gl.createVertexArray(), vb = gl.createBuffer(), ib = gl.createBuffer();
    gl.bindVertexArray(vao);
    const height = (mesh, eye, px, pz, level) => {
      const s = 1; // half-extent of the target in metres
      // Top-down orthographic: world x → clip x, world z → clip y, height → depth (higher wins).
      const vp = new Float32Array([1 / s, 0, 0, 0, 0, 0, -0.1, 0, 0, 1 / s, 0, 0, -px / s, -pz / s, 0, 1]);
      gl.viewport(0, 0, 33, 33);
      gl.clearColor(0, 0, 0, 0); gl.clearDepth(1);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); gl.disable(gl.CULL_FACE);
      gl.useProgram(P.p);
      const u = P.u;
      gl.uniformMatrix4fv(u.uViewProj, false, vp);
      const levels = waterLevels(eye, level);
      gl.uniform4fv(u.uLevels, levels);
      gl.uniform3f(u.uCamPos, eye[0], eye[1], eye[2]);
      gl.uniform1f(u.uTime, 12.5);
      gl.uniform4fv(u.uWaves, waves);
      gl.uniform1f(u.uWaveScale, 1);
      drawWater(gl, mesh, u, levels);
      const px8 = new Uint8Array(4);
      gl.readPixels(16, 16, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px8);
      if (px8[3] === 0) throw Error('no water drawn at the probe point');
      return (px8[0] * 256 + px8[1]) / 65535 * 8 - 4;
    };
    let worst = 0, straddles = 0;
    for (const level of ['low', 'medium', 'high']) {
      const mesh = waterMesh(level);
      gl.bindBuffer(gl.ARRAY_BUFFER, vb);
      gl.bufferData(gl.ARRAY_BUFFER, mesh.data, gl.STATIC_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.index, gl.STATIC_DRAW);
      for (const [ex, ez, dx, dz] of [[3.3, -7.1, 1, 0], [-41.7, 12.2, 0, 1], [118.4, 60.6, -0.6, 0.8]]) {
        // Walk the camera 70 m; at the first recentre of each level, straddle it by 2 cm.
        const at = d => [ex + dx * d, 9, ez + dz * d];
        let prev = waterLevels(at(0), level);
        const seen = new Set();
        for (let d = 0.005; d < 70; d += 0.005) {
          const cur = waterLevels(at(d), level);
          const moved = [];
          for (let k = 0; k < cur.length / 4; k++) if ((cur[4 * k] !== prev[4 * k] || cur[4 * k + 1] !== prev[4 * k + 1]) && !seen.has(k)) moved.push(k);
          prev = cur;
          if (!moved.length) continue;
          moved.forEach(k => seen.add(k));
          straddles++;
          const before = at(d - 0.01), after = at(d + 0.01);
          for (const [ox, oz] of [[17.3, 24.1], [-63.2, 41.9], [130.7, -88.4], [-201.5, -150.2]]) {
            const px = before[0] + ox, pz = before[2] + oz;
            worst = Math.max(worst, Math.abs(height(mesh, before, px, pz, level) - height(mesh, after, px, pz, level)));
          }
        }
      }
    }
    if (straddles < 9) throw Error('the water grid never recentred');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    report.waterSnapCm = +(worst * 100).toFixed(2);
    if (worst >= 0.02) throw Error(`water height at a fixed point jumped ${(worst * 100).toFixed(1)} cm when the grid recentred`);
  });

  // 6. A level-of-detail change cross-fades. Two runs of the renderer see the same frames at the
  //    same times; in the second the ship ahead moves 4 cm at frame 60, across the 160 m line
  //    from the mid to the far level. The picture difference between the runs one frame after the
  //    change is under half of the settled difference (a switch puts all of it in that one frame).
  await law('lodFade', async () => {
    const run = async change => {
      const { hud, canvas } = stage(320, 240);
      let t = 0, i = 0;
      const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => ({
        tick: i, timeOfDay: 0, wind: { dir: 1, speed: 6 }, ships: [
          ship(1, 'Self', -100, -20, 0, { isSelf: true, anchored: true }),
          ship(2, 'Ahead', -100, -20 + (change && i >= 60 ? 160.02 : 159.98), 0.6, { anchored: true })] }) });
      const gl = canvas.getContext('webgl2');
      const shots = [];
      for (i = 0; i < 110; i++) {
        t += frameMs; pump(t);
        if (i >= 58) { const px = new Uint8Array(320 * 240 * 4); gl.readPixels(0, 0, 320, 240, gl.RGBA, gl.UNSIGNED_BYTE, px); shots[i] = px; }
        // Let anything the view prepares off the frame (its name tag) arrive before the frames compared.
        await sleep(i === 40 ? 300 : 1);
      }
      view.dispose();
      return shots;
    };
    const same = await run(false), dropped = await run(true);
    const diff = i => { let s = 0; const a = same[i], b = dropped[i]; for (let k = 0; k < a.length; k++) s += Math.abs(a[k] - b[k]); return s; };
    const first = diff(60), settled = diff(109);
    report.lodFade = { firstFrame: first, settled, before: diff(59) };
    if (diff(59) !== 0) throw Error('the two runs differ before the change: ' + diff(59));
    if (!settled) throw Error('the far level looks the same as the near level');
    if (first > settled / 2) throw Error(`level change drew ${Math.round(100 * first / settled)}% of its difference in one frame`);
  });

  // 7. Name tags follow the ship, not its media. Two guests, neither with a desktop: the media
  //    client marks every ship it does not watch 'pennant' (web/net/media.js). The other guest,
  //    40 m ahead, gets a tag with its captain's name; a third ship 300 m ahead, beyond the
  //    280 m tag range (sailtiles.js detailTier), gets none.
  await law('guestTags', async () => {
    const { hud, canvas } = stage();
    const asked = [];
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (m, ...rest) { if (m?.card != null) asked.push(m.lines.map(l => l[0])); return post.call(this, m, ...rest); };
    let t = 0;
    try {
      const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => ({
        tick: t, timeOfDay: 0, wind: { dir: 1, speed: 6 }, ships: [
          ship(1, 'north', -100, -20, 0, { isSelf: true, lod: 'near' }),
          ship(2, 'south', -100, 20, 0.3, { lod: 'pennant' }),
          ship(3, 'yonder', -100, 280, 0, { lod: 'pennant' })] }) });
      for (let i = 0; i < 40; i++) { t += frameMs; pump(t); await sleep(4); }
      view.dispose();
    } finally { Worker.prototype.postMessage = post; }
    report.guestTags = asked;
    if (!asked.some(l => l[0] === 'south')) throw Error('no name tag "south" over the guest 40 m ahead: ' + JSON.stringify(asked));
    if (asked.some(l => l[0] === 'yonder')) throw Error('a name tag over a ship beyond tag range');

    // On a 390 px wide screen a guest 40 m ahead slides sideways out past each edge (1 m in 0.1 s).
    // Every tag drawn is whole, inside the canvas.
    const tagRects = [];
    const sub = G.bufferSubData;
    // The tag pass uploads [left, top, width, height, …] per tag from its 512-float instance array.
    G.bufferSubData = function (...a) {
      if (a[2] instanceof Float32Array && a[2].length === 512 && a.length === 5)
        for (let i = 0; i < a[4] / 8; i++) tagRects.push(Array.from(a[2].subarray(i * 8, i * 8 + 4)));
      return sub.apply(this, a);
    };
    try {
      for (const side of [1, -1]) {
        const { hud, canvas } = stage(390, 844);
        let off = 0;
        t = 0;
        const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => ({
          tick: t, timeOfDay: 0, wind: { dir: 1, speed: 6 }, ships: [
            ship(1, 'north', -100, -20, 0, { isSelf: true }),
            ship(2, 'edge', -100 + side * off, 20, 0, { anchored: true })] }) });
        // 3 s for the camera to settle behind the own ship.
        for (let i = 0; i < 30; i++) { t += 100; pump(t); await sleep(4); }
        const W = canvas.width;
        let edgeMost = 0;
        for (off = 0; off <= 14; off += 0.1) {
          tagRects.length = 0;
          t += 100; pump(t); await sleep(2);
          for (const [left, , w] of tagRects) {
            if (left < 0 || left + w > W) throw Error(`a name tag runs off the ${W} px screen: ${left}..${left + w} (guest ${(side * off).toFixed(1)} m aside)`);
          }
          if (tagRects.length) edgeMost = Math.max(edgeMost, off);
        }
        view.dispose();
        report.guestTagEdge = { ...report.guestTagEdge, [side]: +edgeMost.toFixed(1) };
      }
    } finally { G.bufferSubData = sub; }
  });

  // 8. The spyglass never shows the own ship. Raised with the yard eased out abeam, it names no
  //    ship while the own ship is alone; with another ship 60 m ahead (both sailing at 6 m/s) it
  //    names that ship. A view from inside the rig has the own sail under its reticle.
  await law('spyglass', async () => {
    const named = async (others, heading) => {
      const { hud, canvas } = stage();
      let t = 0;
      const fx = Math.sin(heading), fz = Math.cos(heading), at = d => [-100 + fx * d, -20 + fz * d];
      const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => {
        const run = t / 1000 * 6, [x, z] = at(run), [ox, oz] = at(run + 60);
        return { tick: t, timeOfDay: 0, wind: { dir: heading + Math.PI / 2, speed: 7 }, ships: [
          ship(1, 'north', x, z, heading, { isSelf: true, trim: 1 }),
          ...(others ? [ship(2, 'south', ox, oz, heading, { trim: 1 })] : [])] };
      } });
      const seen = [];
      view.onIntent(it => { if (it.kind === 'spyglass') seen.push(it.shipId); });
      for (let i = 0; i < 10; i++) { t += frameMs; pump(t); await sleep(1); }
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyZ', key: 'z' }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyZ', key: 'z' }));
      for (let i = 0; i < 120; i++) { t += frameMs; pump(t); await sleep(1); }
      view.dispose();
      return seen;
    };
    report.spyglass = {};
    for (const heading of [0, 2.3]) {
      const alone = await named(false, heading), ahead = await named(true, heading);
      report.spyglass[heading] = { alone, ahead };
      if (alone.includes(1)) throw Error(`at heading ${heading} the raised spyglass names the own ship`);
      if (ahead.at(-1) !== 2) throw Error(`at heading ${heading} the spyglass names ${ahead.at(-1)}, not the ship ahead`);
    }
  });
  // 9. The chase camera never looks through land. The own ship rides at anchor just outside each
  //    island's hull exclusion (sim/sailing.hirsel `land`: the radius + 2 m, the lighthouse
  //    21.5 m) at six bearings, once with its stern to the island (the boom points into it) and
  //    once beam-on, from 1.2 s of frames each (the eye still easing in from the case before).
  //    Every frame, the straight line from the eye to the ship's deck and to its mid-sail crosses no
  //    triangle of the harbour mesh, and once the eye settles it is at least 6 m from the ship.
  await law('cameraLand', async () => {
    const { hud, canvas } = stage(160, 90);
    const mesh = buildHarbour(ISLES);
    const tris = [];
    for (let v = 0; v + 2 < mesh.length / CEL_STRIDE; v += 3) {
      const p = k => [mesh[(v + k) * CEL_STRIDE], mesh[(v + k) * CEL_STRIDE + 1], mesh[(v + k) * CEL_STRIDE + 2]];
      tris.push([p(0), p(1), p(2)]);
    }
    const S = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
    const X = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const D = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    // Möller–Trumbore on the segment a→b.
    const crosses = (a, b) => tris.some(([p0, p1, p2]) => {
      const d = S(b, a), e1 = S(p1, p0), e2 = S(p2, p0), h = X(d, e2), det = D(e1, h);
      if (Math.abs(det) < 1e-12) return false;
      const s = S(a, p0), u = D(s, h) / det; if (u < 0 || u > 1) return false;
      const q = X(s, e1), w = D(d, q) / det; if (w < 0 || u + w > 1) return false;
      const t = D(e2, q) / det; return t > 0 && t < 1;
    });
    let at = { x: 0, z: 30, heading: 0 }, t = 0;
    const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: true, sampleFrame: () => ({
      tick: t, timeOfDay: 0, wind: { dir: 1, speed: 6 },
      ships: [ship(1, 'north', at.x, at.z, at.heading, { isSelf: true, anchored: true })] }) });
    const bad = [];
    let cases = 0, nearest = Infinity;
    for (const isle of ISLES) {
      const out = (isle.h ? isle.r + 2 : 21.5) + 1;
      for (let b = 0; b < 6; b++) {
        const bearing = b * Math.PI / 3 + 0.2;
        const bx = Math.sin(bearing), bz = Math.cos(bearing);
        for (const [kind, heading] of [['stern-to', bearing], ['beam-on', bearing + Math.PI / 2]]) {
          // Ship frame: +x east, z = -chart north; heading h faces (sin h, cos h).
          at = { x: isle.x + bx * out, z: -isle.z + bz * out, heading };
          cases++;
          for (let i = 0; i < 12; i++) {
            t += 100; pump(t);
            const eye = view.eye();
            for (const y of [1.5, 5]) if (crosses(eye, [at.x, y, at.z]))
              bad.push(`isle (${isle.x}, ${isle.z}) bearing ${b} ${kind} frame ${i}: eye ${eye.map(v => v.toFixed(1))} sees land before the ship at ${y} m`);
            if (i === 11) nearest = Math.min(nearest, Math.hypot(eye[0] - at.x, eye[1] - 3, eye[2] - at.z));
          }
          await sleep(1);
        }
      }
    }
    view.dispose();
    report.cameraLand = { cases, blocked: bad.length, nearestSettledM: +nearest.toFixed(1) };
    if (bad.length) throw Error(`${bad.length} frames look through land, first: ${bad[0]}`);
    if (nearest < 6) throw Error(`the eye settled ${nearest.toFixed(1)} m from the ship`);
  });

  // 10. Wind gust steps never teleport the ocean surface or boat waves: stepping wind.dir by
  //     1 degree every 5 frames while sailing at x = -200 m leaves the wave directions uploaded
  //     to WATER_VS constant (0 cm surface jump), and uses simulated hull speed for wakes with
  //     0 forced layout reads inside rAF.
  await law('waveSmoothWind', async () => {
    const { hud, canvas } = stage(320, 240);
    let t = 0, i = 0, layoutInFrame = 0;
    const origRect = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function (...a) {
      if (inFrame) layoutInFrame++;
      return origRect.apply(this, a);
    };
    const seenWaves = [], seenShipSpeeds = [];
    const origU4fv = G.uniform4fv;
    G.uniform4fv = function (loc, data, ...rest) {
      if (data instanceof Float32Array && data.length === 12) seenWaves.push(Float32Array.from(data));
      else if (data instanceof Float32Array && data.length === 192) seenShipSpeeds.push(data[3]);
      return origU4fv.call(this, loc, data, ...rest);
    };
    try {
      const view = createHarbourView(canvas, { hudRoot: hud, reducedMotion: false, sampleFrame: () => ({
        tick: i, timeOfDay: 0,
        wind: { dir: 1.1 + Math.floor(i / 5) * (Math.PI / 180), speed: 6, swell: 1.1 },
        ships: [ship(1, 'Self', -200 - i * 0.15, 0, -Math.PI / 2, { isSelf: true, speed: 9000 })],
      }) });
      for (i = 0; i < 60; i++) {
        // Alternate jittery frame dt (10 ms / 40 ms) to verify simulated velocity does not spike.
        t += i % 2 === 0 ? 10 : 40;
        pump(t);
      }
      view.dispose();
    } finally {
      Element.prototype.getBoundingClientRect = origRect;
      G.uniform4fv = origU4fv;
    }
    const waveH = (u, x, z, sec) => {
      let h = 0;
      for (let k = 0; k < 3; k++) {
        const dx = u[4 * k], dz = u[4 * k + 1], amp = u[4 * k + 2], len = u[4 * k + 3];
        const wn = (Math.PI * 2) / len, c = Math.sqrt(9.8 / wn);
        h += amp * Math.sin(wn * (dx * x + dz * z - c * sec));
      }
      return h;
    };
    let maxJumpCm = 0;
    for (let k = 1; k < seenWaves.length; k++) {
      const dh = Math.abs(waveH(seenWaves[k], -200, 0, 12.5) - waveH(seenWaves[k - 1], -200, 0, 12.5)) * 100;
      if (dh > maxJumpCm) maxJumpCm = dh;
    }
    const maxSpeedErr = seenShipSpeeds.slice(2).reduce((m, v) => Math.max(m, Math.abs(v - 9)), 0);
    report.waveSmoothWind = { maxJumpCm: +maxJumpCm.toFixed(3), maxSpeedErr: +maxSpeedErr.toFixed(3), layoutInFrame };
    if (seenWaves.length < 10) throw Error('no water waves uploaded');
    if (maxJumpCm >= 2) throw Error(`water surface jumped ${maxJumpCm.toFixed(1)} cm on wind steps`);
    if (maxSpeedErr > 0.05) throw Error(`wake velocity deviated ${maxSpeedErr.toFixed(2)} m/s under jittery dt`);
    if (layoutInFrame !== 0) throw Error(`${layoutInFrame} layout reads inside rAF`);
  });
} finally {
  window.requestAnimationFrame = realRaf;
  window.cancelAnimationFrame = realCancel;
}
report.failed = failed;
return report;
