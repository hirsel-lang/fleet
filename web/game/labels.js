// Name tags over ships: where each tag sits, and the GL pass that draws them.
//
// Layout. Nearest ships claim their spot first; a farther tag climbs above any tag it overlaps.
// A tag never jumps to its new spot: its height above the ship eases there at a capped speed, so
// two ships crossing (which swaps who is nearer) slide their tags past each other. A tag fades in
// when its ship gains one and fades out where it was when the ship loses it. A tag stays whole
// inside the safe rect: one whose ship is near an edge is pushed in from it.
//
// Drawing. The HUD worker (hud-worker.js) draws each distinct card (its lines at a pixel ratio)
// once into an ImageBitmap; the card goes into a slot of one atlas texture allocated at load, and
// the tags are drawn as screen-space quads in one instanced draw. Nothing here touches a 2D canvas.
import { program } from './gl.js';

const EASE = 12;         // 1/s: how fast a tag's height settles
const SPEED = 120;       // CSS px/s: the fastest a tag's height changes
const FADE = 1 / 0.2;    // full fade in 200 ms

export function createLabelLayout() {
  const tags = new Map(); // key -> { off, alpha, x, top, w, h, seen }
  let stamp = 0;
  return {
    // items: { key, card, x, y, w, h, depth } (any pixel unit; `scale` is pixels per CSS px);
    // safe: { left, top, right, bottom } in the same unit, the rect every tag stays inside;
    // returns { key, card, x, top, w, h, alpha } per tag still visible.
    place(items, dt, gap = 2, scale = 1, safe = null) {
      const inX = (x, w) => safe ? Math.max(safe.left + w / 2, Math.min(safe.right - w / 2, x)) : x;
      const inY = (top, h) => safe ? Math.max(safe.top, Math.min(safe.bottom - h, top)) : top;
      stamp++;
      const placed = [], out = [];
      for (const it of items.slice().sort((a, b) => a.depth - b.depth)) {
        const { w, h } = it, x = inX(it.x, w);
        let top = inY(it.y - h / 2, h);
        for (let guard = 0; guard < 12; guard++) {
          const hit = placed.find(r => x - w / 2 < r.x + r.w / 2 && x + w / 2 > r.x - r.w / 2 && top < r.top + r.h && top + h > r.top);
          if (!hit) break;
          top = hit.top - h - gap;
        }
        placed.push({ x, top, w, h });
        const want = top - it.y;
        let t = tags.get(it.key);
        if (!t) tags.set(it.key, t = { off: want, alpha: 0 });
        const step = SPEED * scale * dt;
        t.off += Math.max(-step, Math.min(step, (want - t.off) * (1 - Math.exp(-EASE * dt))));
        t.alpha = Math.min(1, t.alpha + FADE * dt);
        Object.assign(t, { x, top: inY(it.y + t.off, h), w, h, card: it.card, seen: stamp });
        out.push({ key: it.key, card: it.card, x, top: t.top, w, h, alpha: t.alpha });
      }
      for (const [key, t] of tags) {
        if (t.seen === stamp) continue;
        t.alpha -= FADE * dt;
        if (t.alpha <= 0) { tags.delete(key); continue; }
        out.push({ key, card: t.card, x: t.x, top: t.top, w: t.w, h: t.h, alpha: t.alpha });
      }
      return out;
    },
  };
}

const ATLAS_W = 2048, ATLAS_H = 1024, SLOT_W = 512, SLOT_H = 128;
const SLOTS = (ATLAS_W / SLOT_W) * (ATLAS_H / SLOT_H);
const MAX_TAGS = 64;

const TAG_VS = `#version 300 es
precision highp float;
layout(location=0) in vec2 aCorner;
layout(location=1) in vec4 iRect;   // left, top, width, height in device px
layout(location=2) in vec4 iSlot;   // atlas left, top in px; alpha
uniform vec2 uScreen; uniform vec2 uAtlas;
out vec2 vUV; out float vAlpha;
void main(){
  vec2 p = iRect.xy + aCorner * iRect.zw;
  vUV = (iSlot.xy + aCorner * iRect.zw) / uAtlas;
  vAlpha = iSlot.z;
  gl_Position = vec4(p.x / uScreen.x * 2.0 - 1.0, 1.0 - p.y / uScreen.y * 2.0, 0.0, 1.0);
}`;
const TAG_FS = `#version 300 es
precision highp float;
uniform sampler2D uTex;
in vec2 vUV; in float vAlpha; out vec4 o;
void main(){ o = texture(uTex, vUV) * vAlpha; }`;

// createLabelPass(gl, worker): card(key, lines, dpr) gives a ready card's { w, h } or null (and asks
// the worker for it once); peek(key) only looks; draw(tags, W, H) draws the placed tags.
export function createLabelPass(gl, worker) {
  const P = program(gl, TAG_VS, TAG_FS, 'tags');
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, ATLAS_W, ATLAS_H);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const quad = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quad);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const inst = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, inst);
  gl.bufferData(gl.ARRAY_BUFFER, MAX_TAGS * 8 * 4, gl.DYNAMIC_DRAW);
  for (let i = 0; i < 2; i++) {
    gl.enableVertexAttribArray(1 + i);
    gl.vertexAttribPointer(1 + i, 4, gl.FLOAT, false, 32, i * 16);
    gl.vertexAttribDivisor(1 + i, 1);
  }
  gl.bindVertexArray(null);
  const arr = new Float32Array(MAX_TAGS * 8);

  // key -> { slot, w, h, used } once drawn; key -> null while the worker draws it.
  const cards = new Map();
  const free = Array.from({ length: SLOTS }, (_, i) => SLOTS - 1 - i);
  const arrived = [];
  let frame = 0;
  const onMessage = ({ data }) => { if (data.card != null) arrived.push(data); };
  worker.addEventListener('message', onMessage);

  // Cards that arrived since the last frame go into their slots: a small sub-image each.
  function land() {
    for (const d of arrived.splice(0)) {
      if (!cards.has(d.card)) { d.bitmap.close(); continue; }
      let slot = free.pop();
      if (slot == null) {
        // The least recently drawn card gives up its slot.
        let lru = null;
        for (const [k, c] of cards) if (c && (!lru || c.used < lru[1].used)) lru = [k, c];
        slot = lru[1].slot;
        cards.delete(lru[0]);
      }
      const w = Math.min(d.w, SLOT_W), h = Math.min(d.h, SLOT_H);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, (slot % (ATLAS_W / SLOT_W)) * SLOT_W, Math.floor(slot / (ATLAS_W / SLOT_W)) * SLOT_H,
        w, h, gl.RGBA, gl.UNSIGNED_BYTE, d.bitmap);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      d.bitmap.close();
      cards.set(d.card, { slot, w, h, used: frame });
    }
  }

  return {
    card(key, lines, dpr) {
      const c = cards.get(key);
      if (c) { c.used = frame; return c; }
      if (c === undefined) {
        cards.set(key, null);
        worker.postMessage({ card: key, lines, dpr });
      }
      return null;
    },
    // A card already in the atlas, or null; asks for nothing.
    peek(key) {
      const c = cards.get(key);
      if (c) c.used = frame;
      return c || null;
    },
    draw(tags, W, H) {
      frame++;
      land();
      let n = 0;
      for (const t of tags) {
        const c = cards.get(t.card);
        if (!c || n === MAX_TAGS) continue;
        const o = 8 * n++;
        arr[o] = Math.round(t.x - c.w / 2); arr[o + 1] = Math.round(t.top); arr[o + 2] = c.w; arr[o + 3] = c.h;
        arr[o + 4] = (c.slot % (ATLAS_W / SLOT_W)) * SLOT_W; arr[o + 5] = Math.floor(c.slot / (ATLAS_W / SLOT_W)) * SLOT_H;
        arr[o + 6] = t.alpha; arr[o + 7] = 0;
      }
      if (!n) return;
      gl.useProgram(P.p);
      gl.uniform2f(P.u.uScreen, W, H);
      gl.uniform2f(P.u.uAtlas, ATLAS_W, ATLAS_H);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(P.u.uTex, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, inst);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr, 0, n * 8);
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.bindVertexArray(vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, n);
      gl.bindVertexArray(null);
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
    },
    // The pipeline, drawn once offscreen at load (harbour.js warm()).
    warm() {
      gl.useProgram(P.p);
      gl.bindVertexArray(vao);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, 1);
    },
    dispose() { worker.removeEventListener('message', onMessage); },
  };
}
