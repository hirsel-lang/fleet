// The chart the minimap shows, as pure drawing: the coast baked from the harbour mesh, and one
// paint of the chart from a plain state object. The minimap (minimap.js) works out the view and
// where each ship sits; the HUD worker (hud-worker.js) paints it on an OffscreenCanvas.
//
// World frame (the renderer's): metres, y up, heading 0 along +z and increasing toward +x.
// The chart is a top-down view of that frame centred on your ship: +x to the right and -z up
// (north). Heading-up turns it so your heading points up.
import { CEL_STRIDE } from './gl.js';
import { PAL } from './meshes.js';

// Half the chart's width in metres around your ship: close enough that the lighthouse island and
// its shallows fill a good part of even the smallest chart.
export const SPAN = 80;
const INK = '#0E1630';
export const hex = ([r, g, b]) => `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
export const COLORS = {
  deep: '#0B4FA8', mid: '#1877D6', shoal: '#2EC4C6', shelf: '#1E8CD4', foam: '#F4FBFF',
  self: '#FFFFFF', quay: hex(PAL.deck), sand: hex(PAL.sand), grass: hex(PAL.grass),
  rock: hex(PAL.basalt2), rockTop: hex(PAL.basaltTop), tower: hex(PAL.white), teal: hex(PAL.teal),
};

// ---- coastlines, baked once from the harbour mesh ----
// Each island's footprint is the part of its mesh above the waterline (y >= 0), seen from above.
// For every island and class of surface, cast BINS rays from the island's centre across the
// footprint's triangle edges and keep the farthest hit: a star-shaped outline of the real shape.
// Classes: 0 land (every surface but the quay), 1 the quay, 2 the island's top (grass, column caps).
const BINS = 96;
const STEP = (Math.PI * 2) / BINS;
const QUAY = [PAL.deck, PAL.deckDark, PAL.hullDark, PAL.spar, PAL.copper];
const TOP = [PAL.grass, PAL.grassDark, PAL.basaltTop];
const baked = new WeakMap();

function clipAbove(tri) {
  const out = [];
  for (let i = 0; i < 3; i++) {
    const a = tri[i], b = tri[(i + 1) % 3];
    if (a[1] >= 0) out.push([a[0], a[2]]);
    if ((a[1] >= 0) !== (b[1] >= 0)) {
      const t = a[1] / (a[1] - b[1]);
      out.push([a[0] + (b[0] - a[0]) * t, a[2] + (b[2] - a[2]) * t]);
    }
  }
  return out;
}

function cast(rad, px, pz, qx, qz) {
  const rp = Math.hypot(px, pz);
  const own = ((Math.round(Math.atan2(pz, px) / STEP) % BINS) + BINS) % BINS;
  if (rp > rad[own]) rad[own] = rp;
  const a0 = Math.atan2(pz, px);
  let da = Math.atan2(qz, qx) - a0;
  if (da > Math.PI) da -= Math.PI * 2;
  if (da <= -Math.PI) da += Math.PI * 2;
  if (Math.abs(da) > Math.PI - 1e-6) return;
  const lo = Math.min(a0, a0 + da), hi = Math.max(a0, a0 + da);
  const ex = qx - px, ez = qz - pz;
  for (let k = Math.ceil(lo / STEP); k <= Math.floor(hi / STEP); k++) {
    const dx = Math.cos(k * STEP), dz = Math.sin(k * STEP);
    const den = dx * ez - dz * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = (px * ez - pz * ex) / den;
    const i = ((k % BINS) + BINS) % BINS;
    if (t > rad[i]) rad[i] = t;
  }
}

// Fill bins no surface reached by interpolating between the nearest reached ones.
function close(rad) {
  const hit = [];
  for (let i = 0; i < BINS; i++) if (rad[i] > 0) hit.push(i);
  if (hit.length === 0 || hit.length === BINS) return;
  for (let h = 0; h < hit.length; h++) {
    const a = hit[h], b = hit[(h + 1) % hit.length];
    const gap = (b - a + BINS) % BINS || BINS;
    for (let g = 1; g < gap; g++) rad[(a + g) % BINS] = rad[a] + ((rad[b] - rad[a]) * g) / gap;
  }
}

export function bakeCoast(mesh, isles) {
  if (baked.has(mesh)) return baked.get(mesh);
  const same = (c, p) => Math.abs(c[0] - p[0]) + Math.abs(c[1] - p[1]) + Math.abs(c[2] - p[2]) < 1e-3;
  const rads = isles.map(() => [new Float32Array(BINS), new Float32Array(BINS), new Float32Array(BINS)]);
  const vert = (v) => [mesh[v * CEL_STRIDE], mesh[v * CEL_STRIDE + 1], mesh[v * CEL_STRIDE + 2]];
  for (let v = 0; v + 2 < mesh.length / CEL_STRIDE; v += 3) {
    const tri = [vert(v), vert(v + 1), vert(v + 2)];
    if (tri[0][1] < 0 && tri[1][1] < 0 && tri[2][1] < 0) continue;
    const poly = clipAbove(tri);
    if (poly.length < 2) continue;
    const gx = poly.reduce((s, p) => s + p[0], 0) / poly.length, gz = poly.reduce((s, p) => s + p[1], 0) / poly.length;
    let at = -1, best = Infinity;
    isles.forEach((s, i) => { const d = Math.hypot(gx - s.x, gz - s.z); if (d < s.r + 8 && d < best) { best = d; at = i; } });
    if (at < 0) continue;
    const o = CEL_STRIDE * v + 6, col = [mesh[o], mesh[o + 1], mesh[o + 2]];
    const quay = QUAY.some((p) => same(col, p));
    const classes = quay ? [1] : TOP.some((p) => same(col, p)) ? [0, 2] : [0];
    const { x, z } = isles[at];
    for (const c of classes)
      for (let i = 0; i < poly.length; i++) {
        const p = poly[i], q = poly[(i + 1) % poly.length];
        cast(rads[at][c], p[0] - x, p[1] - z, q[0] - x, q[1] - z);
      }
  }
  // World-frame outlines: [land, quay, top] per island, each null when the island has none.
  const out = rads.map((cls, i) => cls.map((rad, c) => {
    if (!rad.some((r) => r > 0)) return null;
    if (c !== 1) close(rad);
    const pts = new Float32Array(BINS * 2);
    for (let k = 0; k < BINS; k++) {
      pts[k * 2] = isles[i].x + Math.cos(k * STEP) * rad[k];
      pts[k * 2 + 1] = isles[i].z + Math.sin(k * STEP) * rad[k];
    }
    return pts;
  }));
  baked.set(mesh, out);
  return out;
}

// The view for a chart `size` device pixels wide centred on `self` (or the harbour).
export function chartView(size, self, headingUp) {
  return {
    half: size / 2, cx: self ? self.x : 0, cz: self ? self.z : 0,
    rot: headingUp && self ? self.heading - Math.PI : 0, // heading up turns it to -y
    scale: size / (2 * SPAN),
  };
}

// Chart pixels for a world point under a view.
export function toChart(view, x, z) {
  const dx = x - view.cx, dy = z - view.cz; // screen y down = +z
  const c = Math.cos(view.rot), s = Math.sin(view.rot);
  return [view.half + (dx * c - dy * s) * view.scale, view.half + (dx * s + dy * c) * view.scale];
}

// Ship arrow length and the inset that keeps an arrow whole at the chart's edge.
export const shipLen = (size, dpr) => Math.max(4.5 * dpr, size * 0.03);

// One full paint. s: { size, dpr, view, coast, isles, moorings, bound, ships: [{ x, y, heading, fill }]
// (chart pixels), self: { x, y, heading } | null, cam: { eye, at, fov, aspect } | null, wind, headingUp }
export function paintChart(ctx, s) {
  const { size, dpr, view, coast, isles, moorings, bound } = s;
  const settings = { headingUp: s.headingUp };
  const camera = () => s.cam;
  const chart = (x, z) => toChart(view, x, z);
  const arcAngle = (h) => Math.PI / 2 - (h - view.rot);
  function outline(pts) {
    ctx.beginPath();
    for (let k = 0; k < pts.length; k += 2) {
      const [x, y] = chart(pts[k], pts[k + 1]);
      if (k === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath();
  }
  function disc(x, y, r, fill) {
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = fill;
    ctx.fill();
  }

  function paintCoast() {
    ctx.save();
    // Ocean, the world edge as a foam line, the shallows the water shader rings each island
    // with (22 m and 10 m out), then each island's footprint, its top and the quay.
    ctx.fillStyle = COLORS.deep;
    ctx.fillRect(0, 0, size, size);
    const corners = [[-bound, -bound], [bound, -bound], [bound, bound], [-bound, bound]].map(([x, z]) => chart(x, z));
    ctx.beginPath();
    corners.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fillStyle = COLORS.mid;
    ctx.fill();
    ctx.lineWidth = 1.5 * dpr;
    ctx.setLineDash([4 * dpr, 3 * dpr]);
    ctx.strokeStyle = 'rgba(244,251,255,.55)';
    ctx.stroke();
    ctx.setLineDash([]);
    const reach = view.half * Math.SQRT2;
    const near = isles.map((s) => Math.hypot(...chart(s.x, s.z).map((v) => v - view.half)) - (s.r + 22) * view.scale < reach);
    for (const [band, fill] of [[22, COLORS.shelf], [10, COLORS.shoal]])
      isles.forEach((s, i) => { if (near[i]) disc(...chart(s.x, s.z), (s.r + band) * view.scale, fill); });
    ctx.lineJoin = 'round';
    ctx.lineWidth = 1.1 * dpr;
    ctx.strokeStyle = INK;
    isles.forEach((s, i) => {
      if (!near[i]) return;
      const [shore, quay, top] = coast[i];
      if (quay) { outline(quay); ctx.fillStyle = COLORS.quay; ctx.fill(); ctx.stroke(); }
      if (shore) { outline(shore); ctx.fillStyle = i === 0 ? COLORS.sand : COLORS.rock; ctx.fill(); ctx.stroke(); }
      if (top) { outline(top); ctx.fillStyle = i === 0 ? COLORS.grass : COLORS.rockTop; ctx.fill(); }
    });
    ctx.restore();
  }

  // The harbour: the lighthouse tower, a foam ring at each berth and an anchor badge just outside
  // them, all at a fixed pixel size so they read on the smallest chart.
  function paintHarbour() {
    const home = isles[0];
    const [hx, hy] = chart(home.x, home.z);
    disc(hx, hy, 2.6 * dpr, INK);
    disc(hx, hy, 1.7 * dpr, COLORS.tower);
    if (!moorings.length) return;
    ctx.lineWidth = 1.2 * dpr;
    ctx.strokeStyle = INK;
    let mx = 0, my = 0, far = 0;
    for (const [x, z] of moorings) {
      const [px, py] = chart(x, z);
      mx += px / moorings.length; my += py / moorings.length;
      far = Math.max(far, Math.hypot(px - hx, py - hy));
      ctx.beginPath();
      ctx.arc(px, py, 2.1 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.foam;
      ctx.fill();
      ctx.stroke();
    }
    const ux = mx - hx, uy = my - hy, ul = Math.hypot(ux, uy) || 1;
    const R = 7.5 * dpr, out = far + R + 3 * dpr;
    const ax = hx + (ux / ul) * out, ay = hy + (uy / ul) * out;
    anchor(ax, ay, R);
  }
  function anchor(x, y, R) {
    disc(x, y, R + 1.2 * dpr, COLORS.foam);
    disc(x, y, R, INK);
    ctx.save();
    ctx.strokeStyle = COLORS.foam;
    ctx.lineWidth = 1.4 * dpr;
    ctx.lineCap = 'round';
    const u = R / 7.5;
    ctx.beginPath();
    ctx.arc(x, y - 4 * u, 1.3 * u, 0, Math.PI * 2); // ring
    ctx.moveTo(x, y - 2.7 * u); ctx.lineTo(x, y + 4.4 * u); // shank
    ctx.moveTo(x - 2.6 * u, y - 1.2 * u); ctx.lineTo(x + 2.6 * u, y - 1.2 * u); // stock
    ctx.moveTo(x - 4 * u, y + 1.2 * u);
    ctx.quadraticCurveTo(x - 3.2 * u, y + 4.6 * u, x, y + 4.6 * u); // flukes
    ctx.quadraticCurveTo(x + 3.2 * u, y + 4.6 * u, x + 4 * u, y + 1.2 * u);
    ctx.stroke();
    ctx.restore();
  }

  // Where the camera looks: a short translucent wedge from your ship, as wide as the view.
  function paintCone(px, py) {
    const c = camera();
    if (!c) return;
    const fx = c.at[0] - c.eye[0], fz = c.at[2] - c.eye[2];
    if (Math.hypot(fx, fz) < 1e-6) return;
    const half = Math.min(0.8, Math.max(0.3, Math.atan(Math.tan(c.fov / 2) * (c.aspect || 1))));
    const a = arcAngle(Math.atan2(fx, fz)), len = size * 0.24;
    const g = ctx.createRadialGradient(px, py, 0, px, py, len);
    g.addColorStop(0, 'rgba(255,255,255,.62)');
    g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.beginPath();
    ctx.moveTo(px, py);
    ctx.arc(px, py, len, a - half, a + half);
    ctx.closePath();
    ctx.fillStyle = g;
    ctx.fill();
  }

  // A hull-shaped arrow pointing along `heading` (the renderer's convention).
  function paintShip(px, py, heading, fill, len, self) {
    const a = heading - view.rot;
    const fx = Math.sin(a), fy = Math.cos(a); // chart vector of the heading (y down = +z)
    const sx = -fy, sy = fx;
    ctx.beginPath();
    ctx.moveTo(px + fx * len, py + fy * len);
    ctx.lineTo(px - fx * len * 0.7 + sx * len * 0.62, py - fy * len * 0.7 + sy * len * 0.62);
    ctx.lineTo(px - fx * len * 0.35, py - fy * len * 0.35);
    ctx.lineTo(px - fx * len * 0.7 - sx * len * 0.62, py - fy * len * 0.7 - sy * len * 0.62);
    ctx.closePath();
    ctx.lineJoin = 'round';
    if (self) {
      // A dark halo first so the white hull reads on sand and foam alike.
      ctx.lineWidth = 4.5 * dpr;
      ctx.strokeStyle = 'rgba(14,22,48,.55)';
      ctx.stroke();
    }
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineWidth = (self ? 2 : 1.4) * dpr;
    ctx.strokeStyle = INK;
    ctx.stroke();
  }

  function paintWind(w) {
    // A small vane in the top-left corner: the arrow points where the wind blows.
    const r = 11 * dpr, px = 6 * dpr + r, py = 6 * dpr + r;
    disc(px, py, r, 'rgba(14,22,48,.72)');
    const a = w.dir - view.rot;
    const fx = Math.sin(a), fy = Math.cos(a), sx = -fy, sy = fx;
    const l = r * 0.72;
    ctx.beginPath();
    ctx.moveTo(px - fx * l, py - fy * l);
    ctx.lineTo(px + fx * l * 0.5, py + fy * l * 0.5);
    ctx.lineWidth = 2 * dpr;
    ctx.lineCap = 'round';
    ctx.strokeStyle = COLORS.foam;
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(px + fx * l, py + fy * l);
    ctx.lineTo(px + fx * l * 0.25 + sx * l * 0.5, py + fy * l * 0.25 + sy * l * 0.5);
    ctx.lineTo(px + fx * l * 0.25 - sx * l * 0.5, py + fy * l * 0.25 - sy * l * 0.5);
    ctx.closePath();
    ctx.fillStyle = COLORS.foam;
    ctx.fill();
    if (settings.headingUp) {
      // North marker on the rim so a turned chart still reads.
      const rim = view.half - 9 * dpr;
      const nx = view.half + Math.sin(view.rot) * rim, ny = view.half - Math.cos(view.rot) * rim;
      ctx.font = `700 ${Math.round(10 * dpr)}px system-ui, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      disc(nx, ny, 6.5 * dpr, INK);
      ctx.fillStyle = COLORS.foam;
      ctx.fillText('N', nx, ny + 0.5 * dpr);
    }
  }

  paintCoast();
  paintHarbour();
  const len = shipLen(size, dpr);
  if (s.self) paintCone(s.self.x, s.self.y);
  for (const p of s.ships) paintShip(p.x, p.y, p.heading, p.fill, len, false);
  if (s.self) paintShip(s.self.x, s.self.y, s.self.heading, COLORS.self, len * 1.5, true);
  paintWind(s.wind);
}
