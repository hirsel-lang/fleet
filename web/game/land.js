// Land as the camera sees it: the harbour mesh the renderer draws (and the minimap charts its
// coasts from), turned once at load into a height field per island. A cell holds the highest
// point of any land triangle over it, raised and widened by CLEAR so that a point the field calls
// clear is at least CLEAR from any land surface sideways or above (more than the 0.5 m near plane).
import { CEL_STRIDE } from './gl.js';

const CELL = 0.5;   // m
const CLEAR = 1;    // m of air kept around land
const STEP = 0.25;  // m between the samples a run takes (half a cell)

// mesh: CEL_STRIDE floats per vertex, triangles; isles: [{ x, z, r }] in the same frame. A
// triangle belongs to the island whose centre is nearest, within r + 8 (as chart.js bakeCoast).
export function landField(mesh, isles) {
  const fields = isles.map((s) => {
    const half = Math.ceil((s.r + 8 + CLEAR) / CELL) * CELL, n = Math.round((2 * half) / CELL);
    return { x0: s.x - half, z0: s.z - half, n, top: new Float32Array(n * n).fill(-Infinity) };
  });
  const at = (v, k) => mesh[v * CEL_STRIDE + k];
  for (let v = 0; v + 2 < mesh.length / CEL_STRIDE; v += 3) {
    const ys = [at(v, 1), at(v + 1, 1), at(v + 2, 1)], ymax = Math.max(...ys);
    if (ymax < 0) continue;
    const xs = [at(v, 0), at(v + 1, 0), at(v + 2, 0)], zs = [at(v, 2), at(v + 1, 2), at(v + 2, 2)];
    const gx = (xs[0] + xs[1] + xs[2]) / 3, gz = (zs[0] + zs[1] + zs[2]) / 3;
    let best = -1, bestD = Infinity;
    isles.forEach((s, i) => { const d = Math.hypot(gx - s.x, gz - s.z); if (d < s.r + 8 && d < bestD) { bestD = d; best = i; } });
    if (best < 0) continue;
    const f = fields[best];
    // Every cell the triangle's footprint touches, widened by CLEAR.
    const i0 = Math.max(0, Math.floor((Math.min(...xs) - CLEAR - f.x0) / CELL));
    const i1 = Math.min(f.n - 1, Math.floor((Math.max(...xs) + CLEAR - f.x0) / CELL));
    const j0 = Math.max(0, Math.floor((Math.min(...zs) - CLEAR - f.z0) / CELL));
    const j1 = Math.min(f.n - 1, Math.floor((Math.max(...zs) + CLEAR - f.z0) / CELL));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const k = j * f.n + i;
      if (f.top[k] < ymax + CLEAR) f.top[k] = ymax + CLEAR;
    }
  }
  return fields;
}

function inLand(fields, x, y, z) {
  for (const f of fields) {
    const i = Math.floor((x - f.x0) / CELL), j = Math.floor((z - f.z0) / CELL);
    if (i < 0 || j < 0 || i >= f.n || j >= f.n) continue;
    if (y < f.top[j * f.n + i]) return true;
  }
  return false;
}

// How far from `from` toward `to` (metres, at most the whole length) the straight run stays
// clear of land. `from` itself is taken as clear.
export function clearRun(fields, from, to) {
  const d = [to[0] - from[0], to[1] - from[1], to[2] - from[2]];
  const len = Math.hypot(d[0], d[1], d[2]);
  if (!len) return 0;
  const n = Math.ceil(len / STEP);
  for (let s = 1; s <= n; s++) {
    const t = s / n;
    if (inLand(fields, from[0] + d[0] * t, from[1] + d[1] * t, from[2] + d[2] * t)) return (len * (s - 1)) / n;
  }
  return len;
}
