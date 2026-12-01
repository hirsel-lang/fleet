// The water surface: nested square levels around the camera, each a uniform grid of WATER_N cells
// from its centre to its edge, each level's cell twice the one inside it.
//
// No vertex the waves move ever slides. A level is locked to the world: its centre snaps to twice
// its own cell, so its vertices only ever sit on its own world lattice and a recentre just moves
// which lattice points the level covers. Toward its edge a level's odd vertices slide (by their
// distance from the eye, which moves smoothly) onto the next coarser lattice, so where one level
// hands over to the next, and in the strip a recentre adds or drops, the two surfaces are the
// same. Each level is drawn around the square of the one inside it, so no water is drawn twice.
//
// One vertex grid serves every level (drawWater); waterLevels() gives each level its centre, cell
// and half-size.
export const WATER_N = 32;
export const WATER_LEVELS = 8; // the most levels any quality draws (the uLevels array)

// Cell of the finest level (metres) and how many levels reach past the 900 m the ocean shows.
const QUALITY = { low: { cell: 2, levels: 5 }, medium: { cell: 1, levels: 6 }, high: { cell: 0.5, levels: 7 } };

export function waterMesh(level) {
  const n = WATER_N, side = 2 * n + 1, h = n / 2;
  const data = new Float32Array(side * side * 2);
  for (let j = 0; j < side; j++)
    for (let i = 0; i < side; i++) { data[2 * (j * side + i)] = i - n; data[2 * (j * side + i) + 1] = j - n; }
  // Every cell is split along the same diagonal, so a fine level whose odd vertices have slid
  // onto the coarse lattice is exactly the coarse level's triangles. The finest level is the
  // whole square. Every other level leaves out the square the level inside draws: n/2 of its
  // cells from that level's centre, which sits 0 or 1 of its cells either way from its own, so
  // there are nine rings, one per offset.
  const cells = (keep) => {
    const out = [];
    for (let j = 0; j < 2 * n; j++)
      for (let i = 0; i < 2 * n; i++) {
        if (!keep(i - n, j - n)) continue;
        const a = j * side + i, b = a + 1, c = a + side + 1, d = a + side;
        out.push(a, b, c, a, c, d);
      }
    return out;
  };
  const index = cells(() => true), ring = [];
  for (let oy = -1; oy <= 1; oy++)
    for (let ox = -1; ox <= 1; ox++) {
      const inside = (x, y) => x >= ox - h && x < ox + h && y >= oy - h && y < oy + h;
      const r = cells((x, y) => !inside(x, y));
      ring.push({ first: index.length, count: r.length });
      index.push(...r);
    }
  return { data, index: new Uint16Array(index), full: ring[0].first, ring, levels: QUALITY[level].levels };
}

// Draws the water with its program bound and uLevels set to `levels` (waterLevels): the finest
// level whole, then each coarser one around the square of the level inside it.
export function drawWater(gl, mesh, u, levels) {
  gl.uniform1i(u.uLevel, 0);
  gl.drawElements(gl.TRIANGLES, mesh.full, gl.UNSIGNED_SHORT, 0);
  for (let k = 1; k < mesh.levels; k++) {
    const c = levels[4 * k + 2];
    const ox = Math.round((levels[4 * k - 4] - levels[4 * k]) / c), oy = Math.round((levels[4 * k - 3] - levels[4 * k + 1]) / c);
    const r = mesh.ring[(oy + 1) * 3 + ox + 1];
    gl.uniform1i(u.uLevel, k);
    gl.drawElements(gl.TRIANGLES, r.count, gl.UNSIGNED_SHORT, 2 * r.first);
  }
}

// Per level: centre x, centre z, cell, half-size (metres), for an eye at `eye`.
export function waterLevels(eye, level, out = new Float32Array(4 * WATER_LEVELS)) {
  const { cell, levels } = QUALITY[level];
  for (let k = 0; k < levels; k++) {
    const c = cell * 2 ** k, s = 2 * c;
    out[4 * k] = Math.round(eye[0] / s) * s;
    out[4 * k + 1] = Math.round(eye[2] / s) * s;
    out[4 * k + 2] = c;
    out[4 * k + 3] = WATER_N * c;
  }
  return out;
}
