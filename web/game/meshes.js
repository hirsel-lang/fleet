// Original low-poly geometry authored in code: cog, penguin captain, lighthouse,
// quay, basalt islets, clouds, sail grid, ribbons and the lighthouse beam.
import { hexRgb as C, rng, sub, cross, normalize, dot } from './math.js';
import { RIG } from './shaders.js';
import { CEL_STRIDE } from './gl.js';

// Materials (flags.x): 0 cel, 1 player hue, 2 dark player hue, 3 lamp, 4 emissive, 5 lantern glass.
// Parts (flags.z): 0 rigid, 1 penguin, 2 pennant, 3 scarf tail, 4 yard/boom.
const F = (mat = 0, flex = 0, part = 0) => [mat, flex, part, 0];

export const PAL = {
  hull: C('#8A5A3A'), hullDark: C('#5E3A26'), deck: C('#C99563'), deckDark: C('#B8834F'),
  rope: C('#E4CFA0'), castle: C('#9C6842'), spar: C('#6E4529'),
  ink: C('#1D2233'), belly: C('#FDF8EE'), beak: C('#FF9E2C'), crest: C('#FFD84A'),
  white: C('#F7F4EC'), teal: C('#1F8A8C'), tealDark: C('#176468'), copper: C('#C2763E'),
  stone: C('#B9B6AE'), basalt: C('#4B4F66'), basalt2: C('#575C77'), basaltTop: C('#7B819A'),
  grass: C('#5FBF5A'), grassDark: C('#3E9A4F'), sand: C('#F3DFA8'), rock: C('#8C93A6'),
  cream: C('#F1E6CF'), cloud: [1.22, 1.2, 1.16], lampOff: C('#6B5A3C'), key: C('#DDE6F0'),
};

export class Builder {
  constructor() { this.v = []; this.m = null; }
  // Affine transform: translate t, rotations (x then z then y), scale s.
  xf(o) {
    if (!o) { this.m = null; return this; }
    const { t = [0, 0, 0], rx = 0, ry = 0, rz = 0, s = [1, 1, 1] } = o;
    const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry), cz = Math.cos(rz), sz = Math.sin(rz);
    // R = Ry * Rz * Rx
    const Rx = [1, 0, 0, 0, cx, -sx, 0, sx, cx];
    const Rz = [cz, -sz, 0, sz, cz, 0, 0, 0, 1];
    const Ry = [cy, 0, sy, 0, 1, 0, -sy, 0, cy];
    const m3 = (a, b) => {
      const r = new Array(9);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
      return r;
    };
    const R = m3(Ry, m3(Rz, Rx));
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R[i * 3 + j] *= s[j];
    this.m = { r: R, t };
    return this;
  }
  tp(p) {
    if (!this.m) return p;
    const r = this.m.r, t = this.m.t;
    return [r[0] * p[0] + r[1] * p[1] + r[2] * p[2] + t[0], r[3] * p[0] + r[4] * p[1] + r[5] * p[2] + t[1], r[6] * p[0] + r[7] * p[1] + r[8] * p[2] + t[2]];
  }
  // ref: a local point the face should point away from.
  tri(a, b, c, col, fl = F(), ref = null) {
    a = this.tp(a); b = this.tp(b); c = this.tp(c);
    let n = cross(sub(b, a), sub(c, a));
    const l = Math.hypot(n[0], n[1], n[2]);
    if (l < 1e-9) return;
    n = [n[0] / l, n[1] / l, n[2] / l];
    if (ref) {
      const r = this.tp(ref);
      const g = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
      if (dot(n, sub(g, r)) < 0) { [b, c] = [c, b]; n = [-n[0], -n[1], -n[2]]; }
    }
    for (const p of [a, b, c]) this.v.push(p, n, col, typeof fl === 'function' ? fl(p) : fl);
  }
  quad(a, b, c, d, col, fl, ref) { this.tri(a, b, c, col, fl, ref); this.tri(a, c, d, col, fl, ref); }
  // Two-sided flat quad (flags, banners).
  card(a, b, c, d, col, fl) {
    const n = normalize(cross(sub(b, a), sub(c, a)));
    const g = [(a[0] + c[0]) / 2, (a[1] + c[1]) / 2, (a[2] + c[2]) / 2];
    this.quad(a, b, c, d, col, fl, sub(g, n));
    this.quad(a, b, c, d, col, fl, [g[0] + n[0], g[1] + n[1], g[2] + n[2]]);
  }
  box(c, s, col, fl = F()) {
    const [x, y, z] = c, [hx, hy, hz] = [s[0] / 2, s[1] / 2, s[2] / 2];
    const P = (i, j, k) => [x + i * hx, y + j * hy, z + k * hz];
    const faces = [
      [P(1, -1, -1), P(1, 1, -1), P(1, 1, 1), P(1, -1, 1)], [P(-1, -1, -1), P(-1, -1, 1), P(-1, 1, 1), P(-1, 1, -1)],
      [P(-1, 1, -1), P(-1, 1, 1), P(1, 1, 1), P(1, 1, -1)], [P(-1, -1, -1), P(1, -1, -1), P(1, -1, 1), P(-1, -1, 1)],
      [P(-1, -1, 1), P(1, -1, 1), P(1, 1, 1), P(-1, 1, 1)], [P(-1, -1, -1), P(-1, 1, -1), P(1, 1, -1), P(1, -1, -1)],
    ];
    for (const f of faces) this.quad(f[0], f[1], f[2], f[3], col, fl, c);
  }
  // Thin box from a to b.
  beam(a, b, w, col, fl = F()) {
    const d = sub(b, a), len = Math.hypot(d[0], d[1], d[2]);
    const ry = Math.atan2(d[0], d[2]);
    const rx = -Math.atan2(d[1], Math.hypot(d[0], d[2]));
    const save = this.m;
    this.xf({ t: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2], ry, rx });
    this.box([0, 0, 0], [w, w, len], col, fl);
    this.m = save;
  }
  // Lathe around the y axis through (cx, cz). prof: [[r, y], ...] bottom to top.
  lathe(c, prof, n, col, fl = F(), phase = 0) {
    const [cx, cy, cz] = c;
    const ring = (r, y, i) => {
      const a = phase + (i / n) * Math.PI * 2;
      return [cx + Math.sin(a) * r, cy + y, cz + Math.cos(a) * r];
    };
    for (let k = 0; k < prof.length - 1; k++) {
      const [r0, y0] = prof[k], [r1, y1] = prof[k + 1];
      const colk = typeof col === 'function' ? null : col;
      for (let i = 0; i < n; i++) {
        const cc = colk || col(k, i);
        const ff = typeof fl === 'function' && fl.length === 2 ? fl(k, i) : fl;
        const ref = [cx, cy + (y0 + y1) / 2 - (r1 - r0) * 0.0, cz];
        const a = ring(r0, y0, i), b = ring(r0, y0, i + 1), cc1 = ring(r1, y1, i + 1), d = ring(r1, y1, i);
        if (r0 < 1e-6) this.tri(a, cc1, d, cc, ff, [cx, cy + y1 + 1, cz]);
        else if (r1 < 1e-6) this.tri(a, b, d, cc, ff, [cx, cy + y0 - 1, cz]);
        else this.quad(a, b, cc1, d, cc, ff, ref);
      }
    }
  }
  cyl(c, r0, r1, h, n, col, fl = F(), caps = true, phase = 0) {
    this.lathe(c, [[r0, 0], [r1, h]], n, col, fl, phase);
    if (!caps) return;
    const [cx, cy, cz] = c;
    for (let i = 0; i < n; i++) {
      const a0 = phase + (i / n) * Math.PI * 2, a1 = phase + ((i + 1) / n) * Math.PI * 2;
      const cc = typeof col === 'function' ? col(0, i) : col;
      if (r1 > 1e-6) this.tri([cx, cy + h, cz], [cx + Math.sin(a0) * r1, cy + h, cz + Math.cos(a0) * r1], [cx + Math.sin(a1) * r1, cy + h, cz + Math.cos(a1) * r1], cc, fl, [cx, cy + h - 1, cz]);
      if (r0 > 1e-6) this.tri([cx, cy, cz], [cx + Math.sin(a0) * r0, cy, cz + Math.cos(a0) * r0], [cx + Math.sin(a1) * r0, cy, cz + Math.cos(a1) * r0], cc, fl, [cx, cy + 1, cz]);
    }
  }
  ellip(c, r, nLat, nLon, col, fl = F()) {
    const P = (i, j) => {
      const th = (i / nLat) * Math.PI, ph = (j / nLon) * Math.PI * 2;
      return [c[0] + Math.sin(th) * Math.sin(ph) * r[0], c[1] - Math.cos(th) * r[1], c[2] + Math.sin(th) * Math.cos(ph) * r[2]];
    };
    for (let i = 0; i < nLat; i++)
      for (let j = 0; j < nLon; j++) {
        const cc = typeof col === 'function' ? col(P(i + 0.5, j + 0.5)) : col;
        this.quad(P(i, j), P(i, j + 1), P(i + 1, j + 1), P(i + 1, j), cc, fl, c);
      }
  }
  // Interleave and compute smooth outline normals over coincident positions.
  build({ chart = false } = {}) {
    const key = (p) => `${Math.round(p[0] * 500)},${Math.round(p[1] * 500)},${Math.round(p[2] * 500)}`;
    const acc = new Map();
    for (let i = 0; i < this.v.length; i += 4) {
      const k = key(this.v[i]);
      const s = acc.get(k) || [0, 0, 0];
      const n = this.v[i + 1];
      s[0] += n[0]; s[1] += n[1]; s[2] += n[2];
      acc.set(k, s);
    }
    const out = new Float32Array((this.v.length / 4) * CEL_STRIDE);
    // Reflect chart north into WebGL -z, reversing the winding of each face.
    const corners = chart ? [0, 2, 1] : [0, 1, 2];
    for (let vertex = 0; vertex < out.length / CEL_STRIDE; vertex++) {
      const i = 4 * (vertex - vertex % 3 + corners[vertex % 3]);
      const o = vertex * CEL_STRIDE;
      const [p, n, c, f] = [this.v[i], this.v[i + 1], this.v[i + 2], this.v[i + 3]];
      const s = normalize(acc.get(key(p)));
      out.set(p, o); out.set(n, o + 3); out.set(c, o + 6); out.set(f, o + 9); out.set(s, o + 13);
      if (chart) {
        out[o + 2] *= -1;
        out[o + 5] *= -1;
        out[o + 15] *= -1;
      }
    }
    return out;
  }
}

function hull(b, near) {
  const zs = near ? [-3.2, -2.7, -1.8, -0.7, 0.5, 1.6, 2.5, 3.15] : [-3.2, -1.6, 0.6, 2.4, 3.15];
  const beam = (z) => (z < 0 ? 2.0 * (1 - 0.33 * (z / 3.2) ** 2) : 2.0 * Math.sqrt(Math.max(0.08, 1 - (z / 3.45) ** 2)));
  const keel = (z) => -0.45 + 0.3 * (z / 3.2) ** 2;
  const gun = (z) => 1.45 + 0.4 * (z / 3.2) ** 2;
  // Right half from keel to gunwale; colours per segment.
  const half = (z) => {
    const w = beam(z), k = keel(z), g = gun(z);
    return [[0, k], [0.72 * w, k + 0.28], [w, 0.8], [w * 1.02, 1.08], [w * 1.03, 1.22], [w * 1.03, g]];
  };
  const segCol = [PAL.hullDark, PAL.hull, PAL.hull, PAL.hullDark, PAL.hull];
  const section = (z) => {
    const h = half(z);
    const right = h.map(([x, y]) => [x, y, z]);
    const left = h.map(([x, y]) => [-x, y, z]);
    return { right, left };
  };
  const secs = zs.map(section);
  for (let s = 0; s < secs.length - 1; s++) {
    const A = secs[s], B = secs[s + 1];
    const zr = ((zs[s] + zs[s + 1]) / 2) * 0.6;
    for (const side of ['right', 'left'])
      for (let i = 0; i < 5; i++) {
        b.quad(A[side][i], B[side][i], B[side][i + 1], A[side][i + 1], segCol[i], F(), [0, 0.5, zr]);
      }
  }
  // Bow stem and transom.
  const bow = secs[secs.length - 1], stern = secs[0];
  const stem = [0, gun(3.3) + 0.15, 3.55];
  for (const side of ['right', 'left'])
    for (let i = 0; i < 5; i++) b.tri(bow[side][i], bow[side][i + 1], stem, segCol[i], F(), [0, 0.6, 2.4]);
  const tc = [0, 0.6, -3.22];
  for (const side of ['right', 'left'])
    for (let i = 0; i < 5; i++) b.tri(stern[side][i], stern[side][i + 1], tc, PAL.hullDark, F(), [0, 0.6, -2.0]);
  // Deck planks.
  const dy = 1.22;
  for (let s = 0; s < zs.length - 1; s++) {
    const w0 = beam(zs[s]) * 0.98, w1 = beam(zs[s + 1]) * 0.98;
    b.quad([-w0, dy, zs[s]], [w0, dy, zs[s]], [w1, dy, zs[s + 1]], [-w1, dy, zs[s + 1]], s % 2 ? PAL.deck : PAL.deckDark, F(), [0, dy - 1, (zs[s] + zs[s + 1]) / 2]);
  }
}

function penguin(b, near) {
  const [tx, ty, tz] = RIG.tiller;
  const S = 1.2;
  const P = (x, y, z) => [tx + x * S, ty + y * S, tz + z * S];
  const R = (x, y, z) => [x * S, y * S, z * S];
  const fp = F(0, 0, 1);
  const lat = near ? 6 : 4, lon = near ? 10 : 6;
  b.ellip(P(0, 0.43, 0), R(0.34, 0.44, 0.31), lat, lon, PAL.ink, fp);
  b.ellip(P(0, 0.41, 0.085), R(0.27, 0.36, 0.25), lat, lon, PAL.belly, fp);
  b.ellip(P(0, 0.95, 0.01), R(0.26, 0.24, 0.25), lat, lon, PAL.ink, fp);
  b.box(P(-0.13, 0.03, 0.08), R(0.15, 0.06, 0.24), PAL.beak, fp);
  b.box(P(0.13, 0.03, 0.08), R(0.15, 0.06, 0.24), PAL.beak, fp);
  // Crest: two yellow tufts swept back and out.
  for (const sx of [-1, 1]) {
    b.xf({ t: P(sx * 0.09, 1.14, -0.02), rz: -sx * 0.5, rx: -0.55 });
    b.cyl([0, 0, 0], 0.07 * S, 0, 0.32 * S, near ? 5 : 3, PAL.crest, fp, true);
    b.xf(null);
  }
  b.xf({ t: P(0, 0.93, 0.24), rx: Math.PI / 2 });
  b.cyl([0, 0, 0], 0.075 * S, 0, 0.17 * S, near ? 6 : 4, PAL.beak, fp, true);
  b.xf(null);
  if (!near) return;
  b.ellip(P(0, 0.93, 0.13), R(0.17, 0.14, 0.13), 4, 8, PAL.belly, fp);
  for (const sx of [-1, 1]) {
    b.box(P(sx * 0.085, 1.0, 0.245), R(0.075, 0.08, 0.03), PAL.white, fp);
    b.box(P(sx * 0.095, 0.995, 0.262), R(0.04, 0.05, 0.02), PAL.ink, fp);
    b.xf({ t: P(sx * 0.34, 0.45, -0.02), rz: sx * 0.22 });
    b.ellip([0, 0, 0], R(0.06, 0.27, 0.15), 4, 6, PAL.ink, fp);
    b.xf(null);
  }
  // Patterned scarf: alternating hue and dark-hue faces.
  b.lathe(P(0, 0.66, 0), [[0.33 * S, 0], [0.3 * S, 0.15 * S]], 12, PAL.cream, (k, i) => F(i % 3 === 0 ? 2 : 1, 0, 1));
  // Scarf tail streams downwind from the neck.
  const [nx, ny, nz] = RIG.neck;
  const segs = 4, L = 0.85;
  for (let i = 0; i < segs; i++) {
    const z0 = (i / segs) * L, z1 = ((i + 1) / segs) * L;
    const flex0 = z0 / L, flex1 = z1 / L;
    const fl = (p) => [i % 2 ? 2 : 1, Math.max(0, (p[2] - nz)) / L, 3, 0];
    b.card([nx, ny + 0.07, nz + z0], [nx, ny - 0.07, nz + z0], [nx, ny - 0.06, nz + z1], [nx, ny + 0.06, nz + z1], PAL.cream, fl);
    void flex0; void flex1;
  }
}

export function buildShip(near) {
  const b = new Builder();
  hull(b, near);
  const mz = RIG.mastZ;
  b.box([0, 1.72, -2.5], [2.7, 0.92, 1.45], PAL.castle);
  b.box([0, 2.19, -2.5], [2.85, 0.06, 1.55], PAL.deck);
  b.box([0, 1.52, 2.45], [2.0, 0.6, 1.0], PAL.castle);
  b.cyl([0, 1.2, mz], 0.17, 0.11, 6.35, near ? 7 : 5, PAL.spar);
  b.box([0, RIG.sailY0 + RIG.sailH + 0.05, mz], [RIG.sailW + 0.6, 0.17, 0.17], PAL.spar, F(0, 0, 4));
  b.box([0, RIG.sailY0 - 0.06, mz], [RIG.sailW + 0.3, 0.13, 0.13], PAL.spar, F(0, 0, 4));
  b.box([0, 7.25, mz], [0.3, 0.26, 0.3], PAL.rope, F(3));
  b.box([0, 1.85, -2.0], [0.12, 0.1, 0.95], PAL.spar);
  // Desk where the captain works when the sail is focused.
  b.box([0, 1.88, -0.5], [1.3, 0.08, 0.55], PAL.deck);
  b.box([0, 1.55, -0.5], [0.12, 0.6, 0.12], PAL.spar);
  b.box([0, 1.94, -0.58], [0.7, 0.04, 0.22], PAL.key, F(4));
  if (near) {
    for (const sx of [-1, 1]) {
      b.beam([0, 7.0, mz + 0.05], [sx * 1.9, 1.45, mz + 0.6], 0.045, PAL.rope);
      b.beam([0, 7.0, mz + 0.05], [sx * 1.7, 1.5, mz + 1.6], 0.045, PAL.rope);
      for (let k = 0; k < 4; k++) b.box([sx * 1.36, 2.4, -3.1 + k * 0.42], [0.08, 0.36, 0.08], PAL.spar);
      b.box([sx * 1.36, 2.6, -2.5], [0.1, 0.07, 1.5], PAL.spar);
    }
    b.beam([0, 7.0, mz], [0, 1.9, 3.5], 0.045, PAL.rope);
  }
  penguin(b, near);
  // Masthead pennant: tapered, banded, streams in the apparent wind.
  const [px, py, pz] = RIG.masthead;
  const segs = near ? 7 : 4, L = 2.4;
  for (let i = 0; i < segs; i++) {
    const z0 = (i / segs) * L, z1 = ((i + 1) / segs) * L;
    const h0 = 0.28 * (1 - z0 / L) + 0.03, h1 = 0.28 * (1 - z1 / L) + 0.03;
    const fl = (p) => [i % 2 ? 2 : 1, (p[2] - pz) / L, 2, 0];
    b.card([px, py + h0, pz + z0], [px, py - h0, pz + z0], [px, py - h1, pz + z1], [px, py + h1, pz + z1], PAL.cream, fl);
  }
  return b.build();
}

// Lighthouse island, quay, hut and the basalt islets.
export function buildHarbour(isles) {
  const b = new Builder();
  b.lathe([0, 0, 0], [[17.5, -1.2], [16.2, 0.35], [14.6, 0.6]], 18, PAL.sand);
  b.lathe([0, 0, 0], [[14.6, 0.6], [13.6, 1.6], [12.4, 2.2]], 14, PAL.rock, F(), 0.2);
  b.cyl([0, 2.2, 0], 12.4, 11.6, 0.35, 14, PAL.grass, F(), true, 0.2);
  for (let i = 0; i < 9; i++) {
    const a = i * 0.7 + 0.3, r = 8 + (i % 3) * 1.4;
    b.xf({ t: [Math.sin(a) * r, 2.5, Math.cos(a) * r], ry: a });
    b.ellip([0, 0, 0], [0.9 + (i % 2) * 0.4, 0.55, 0.8], 3, 6, i % 2 ? PAL.grassDark : PAL.grass);
    b.xf(null);
  }
  // Tower: stone plinth, white shaft with one broad teal band, gallery, copper lantern.
  const T = [0, 2.5, 0];
  b.cyl([0, 2.4, 0], 3.7, 3.5, 1.0, 8, PAL.stone, F(), true, Math.PI / 8);
  b.lathe([0, 3.4, 0], [[3.0, 0], [2.62, 9.0]], 8, PAL.white, F(), Math.PI / 8);
  b.lathe([0, 3.4, 0], [[2.62, 9.0], [2.52, 11.4]], 8, PAL.teal, F(), Math.PI / 8);
  b.lathe([0, 3.4, 0], [[2.52, 11.4], [2.25, 18.2]], 8, PAL.white, F(), Math.PI / 8);
  b.cyl([0, 21.6, 0], 3.1, 3.2, 0.45, 8, PAL.tealDark, F(), true, Math.PI / 8);
  for (let i = 0; i < 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    b.box([Math.sin(a) * 3.0, 22.4, Math.cos(a) * 3.0], [0.1, 0.8, 0.1], PAL.tealDark);
  }
  b.box([0, 22.8, 0], [0.01, 0.01, 0.01], PAL.tealDark);
  b.cyl([0, 22.05, 0], 1.75, 1.75, 2.5, 8, PAL.cream, F(5), false, Math.PI / 8);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2 + Math.PI / 8;
    b.box([Math.sin(a) * 1.78, 23.3, Math.cos(a) * 1.78], [0.16, 2.5, 0.16], PAL.copper);
  }
  b.cyl([0, 24.55, 0], 2.25, 0.25, 2.1, 8, PAL.copper, F(), true, Math.PI / 8);
  b.ellip([0, 26.9, 0], [0.35, 0.35, 0.35], 3, 6, PAL.copper);
  b.box([0, 4.4, 2.9], [1.2, 2.0, 0.3], PAL.tealDark);
  void T;
  // Keeper's hut with a teal roof.
  b.xf({ t: [6.5, 2.55, -4.5], ry: 0.5 });
  b.box([0, 1.0, 0], [4.2, 2.0, 3.0], PAL.cream);
  b.quad([-2.3, 2.0, -1.7], [2.3, 2.0, -1.7], [2.3, 3.2, 0], [-2.3, 3.2, 0], PAL.teal, F(), [0, 1.0, 0]);
  b.quad([-2.3, 2.0, 1.7], [2.3, 2.0, 1.7], [2.3, 3.2, 0], [-2.3, 3.2, 0], PAL.teal, F(), [0, 1.0, 0]);
  b.tri([-2.1, 2.0, -1.5], [-2.1, 2.0, 1.5], [-2.1, 3.05, 0], PAL.cream, F(), [0, 1.5, 0]);
  b.tri([2.1, 2.0, -1.5], [2.1, 2.0, 1.5], [2.1, 3.05, 0], PAL.cream, F(), [0, 1.5, 0]);
  b.box([0, 0.75, 1.52], [0.8, 1.5, 0.06], PAL.tealDark);
  b.xf(null);
  // Curved quay on the south-west with piles and copper mooring rings.
  const q0 = Math.PI * 0.95, q1 = Math.PI * 1.62, segs = 14, rin = 16.0, rout = 20.2;
  for (let i = 0; i < segs; i++) {
    const a0 = q0 + ((q1 - q0) * i) / segs, a1 = q0 + ((q1 - q0) * (i + 1)) / segs;
    const P = (r, a, y) => [Math.sin(a) * r, y, Math.cos(a) * r];
    const am = (a0 + a1) / 2;
    b.quad(P(rin, a0, 1.0), P(rout, a0, 1.0), P(rout, a1, 1.0), P(rin, a1, 1.0), i % 2 ? PAL.deck : PAL.deckDark, F(), P((rin + rout) / 2, am, 0));
    b.quad(P(rout, a0, 1.0), P(rout, a0, 0.55), P(rout, a1, 0.55), P(rout, a1, 1.0), PAL.hullDark, F(), P(rin, am, 0.8));
    b.quad(P(rin, a0, 1.0), P(rin, a0, 0.55), P(rin, a1, 0.55), P(rin, a1, 1.0), PAL.hullDark, F(), P(rout, am, 0.8));
    if (i % 2 === 0) b.cyl(P(rout - 0.25, a0, -1.8), 0.28, 0.28, 3.1, 6, PAL.spar);
    if (i % 4 === 1) {
      const c = P(rout - 0.6, am, 1.0);
      b.cyl(c, 0.32, 0.26, 0.55, 8, PAL.spar);
      b.xf({ t: [c[0], c[1] + 0.35, c[2]], ry: am, rz: Math.PI / 2 });
      b.lathe([0, -0.05, 0], [[0.42, 0], [0.42, 0.1]], 8, PAL.copper);
      b.xf(null);
    }
  }
  // Offset basalt islets: clusters of hexagonal columns, a few with grass caps.
  for (const isl of isles.slice(1)) {
    const r = rng(isl.seed);
    const n = Math.round(isl.r * 0.9) + 5;
    b.lathe([isl.x, 0, isl.z], [[isl.r * 1.05, -1.5], [isl.r * 0.95, 0.4]], 10, PAL.rock, F(), r() * 2);
    for (let i = 0; i < n; i++) {
      const a = r() * Math.PI * 2, d = Math.sqrt(r()) * isl.r * 0.72;
      const x = isl.x + Math.sin(a) * d, z = isl.z + Math.cos(a) * d;
      const lean = (Math.sin(a - isl.lean) * 0.5 + 0.5);
      const h = isl.h * (0.35 + 0.65 * lean) * (0.75 + r() * 0.35) * (1 - (d / isl.r) * 0.45);
      const w = 1.2 + r() * 1.3 + isl.r * 0.06;
      b.cyl([x, -0.5, z], w, w * 0.96, h, 6, (k, j) => (j % 2 ? PAL.basalt : PAL.basalt2), F(), false, r());
      const ph = r();
      b.cyl([x, h - 0.5, z], w * 0.96, 0, 0.001, 6, PAL.basaltTop, F(), true, ph);
      if (r() < 0.35) b.cyl([x, h - 0.5, z], w * 0.97, w * 0.8, 0.5, 6, PAL.grass, F(), true, ph);
    }
  }
  return b.build({ chart: true });
}

export function buildCloud(seed) {
  const b = new Builder();
  const r = rng(seed);
  const n = 4 + Math.floor(r() * 3);
  for (let i = 0; i < n; i++) {
    const x = (i - n / 2) * 7 + r() * 3, z = (r() - 0.5) * 8;
    const s = 6 + r() * 6 - Math.abs(i - n / 2) * 1.2;
    b.ellip([x, s * 0.18, z], [s, s * 0.3, s * 0.8], 4, 7, PAL.cloud);
  }
  return b.build();
}

export function sailGrid(nu = 24, nv = 15) {
  const out = [];
  for (let j = 0; j < nv; j++)
    for (let i = 0; i < nu; i++) {
      const u0 = i / nu, u1 = (i + 1) / nu, v0 = j / nv, v1 = (j + 1) / nv;
      out.push(u0, v0, u1, v0, u1, v1, u0, v0, u1, v1, u0, v1);
    }
  return new Float32Array(out);
}

export function ribbonStrip(n = 40) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const s0 = i / n, s1 = (i + 1) / n;
    out.push(s0, -1, s1, -1, s1, 1, s0, -1, s1, 1, s0, 1);
  }
  return new Float32Array(out);
}

export function waterGrid(n = 160) {
  const out = [];
  const g = (i) => (i / n) * 2 - 1;
  for (let j = 0; j < n; j++)
    for (let i = 0; i < n; i++) out.push(g(i), g(j), g(i + 1), g(j), g(i + 1), g(j + 1), g(i), g(j), g(i + 1), g(j + 1), g(i), g(j + 1));
  return new Float32Array(out);
}

// Two opposed beams leaving the lantern: (x,y,z, alpha) per vertex.
export function beamCone() {
  const out = [];
  const L = 70, r0 = 0.9, r1 = 9, n = 10;
  for (const dir of [1, -1])
    for (let i = 0; i < n; i++) {
      const a0 = (i / n) * Math.PI * 2, a1 = ((i + 1) / n) * Math.PI * 2;
      const P = (r, a, z, al) => [Math.cos(a) * r, Math.sin(a) * r * 0.6, z * dir, al];
      const A = P(r0, a0, 0, 0.55), B = P(r0, a1, 0, 0.55), Cc = P(r1, a1, L, 0), D = P(r1, a0, L, 0);
      out.push(...A, ...B, ...Cc, ...A, ...Cc, ...D);
    }
  return new Float32Array(out);
}
