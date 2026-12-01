// Sail tile painter: applies one sail's stream of desktop `Tiles` and `Cursor` messages
// (GUEST-SPEC §1) to a CPU backing store and uploads the changed tiles into that ship's layer
// of the renderer's sail texture array (§6). No network here: the caller feeds message bodies,
// Room state, lost-message counts and the tier, and sends `Refresh` when asked.
//
//   const up = createTileUploader(gl);                  // once per GL context
//   const p = createSailPainter({ tier, onGap, onBroken });
//   p.apply(bytes); p.setState(stateBytes); p.lost(n);  // from the tile room
//   p.upload(up, tex, layer, budgetBytes);              // once per animation frame
//   p.live                                              // false: draw the sail as cloth
//
// Deflate records are inflated synchronously by the small inflate below into reused buffers,
// so the steady state allocates nothing per message or tile. JPEG records go through
// `createImageBitmap`; a message holding one is queued, and later messages wait behind it so
// records still apply in arrival order. Records land in a staging store and a frame's tiles
// are committed (and become uploadable) only at its LAST message, so the layer only ever shows
// whole frames. On a sequence gap the layer holds its last whole frame until every tile has
// arrived again; a size change returns it to cloth until full coverage.

export const LAYER_W = 960, LAYER_H = 540;
export const MSG_MAX = 16384;
export const UPLOAD_BUDGET = 1 << 20; // bytes of RGBA per animation frame, all sails together
const KIND_TILES = 0x01, KIND_CURSOR = 0x02;
const CODEC_DEFLATE = 0, CODEC_JPEG = 1;
const HEADER = 16, RECORD = 12;
const REFRESH_MS = 2000;
const CURSOR_MAX = 64;
// The largest record a well-formed stream holds is one tile row: W ≤ 960, TH ≤ 60.
const RECORD_PX_MAX = LAYER_W * 60;

// ---- tier choice (§2.5): the caller drives it with distance and time ----
export const TIER = { Full: 0, Half: 1, Quarter: 2 };
const ENTER_M = 250, LEAVE_M = 280, FULL_M = 70, HALF_M = 160, HYST_M = 10, HOLD_MS = 2000;
const promoteTier = (d) => (d <= FULL_M ? 0 : d <= HALF_M ? 1 : 2);
const demoteTier = (d) => (d > HALF_M + HYST_M ? 2 : d > FULL_M + HYST_M ? 1 : 0);
// The renderer's level of detail for a ship `d` metres from the viewer, in the same bands as the
// stream tiers: 0 near, 1 mid, 2 far, and 3 (sailcloth, no name tag) from where a sail leaves
// stream range.
export const detailTier = (d) => (d >= LEAVE_M ? 3 : promoteTier(d));

// update(distanceM, nowMs, own) → tier 0..2, or -1 while the sail is out of range.
export function createTierChooser() {
  let tier = -1, changedAt = -Infinity;
  return {
    get tier() { return tier; },
    update(d, now, own = false) {
      if (own) { tier = 0; return tier; }
      if (tier < 0) {
        if (d <= ENTER_M) { tier = promoteTier(d); changedAt = now; }
        return tier;
      }
      if (d >= LEAVE_M) { tier = -1; return tier; }
      if (now - changedAt < HOLD_MS) return tier;
      const up = promoteTier(d), down = demoteTier(d);
      const next = up < tier ? up : down > tier ? down : tier;
      if (next !== tier) { tier = next; changedAt = now; }
      return tier;
    },
  };
}

// ---- raw DEFLATE (RFC 1951) into a caller buffer ----
const LBASE = new Uint16Array([3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258]);
const LEXT = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0]);
const DBASE = new Uint16Array([1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577]);
const DEXT = new Uint8Array([0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13]);
const CLORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
const hCount = new Uint16Array(16), hNext = new Uint16Array(16);
const hLens = new Uint8Array(19 + 288 + 32); // code-length code, then literal/length and distance lengths
const litTab = new Uint16Array(1 << 15), distTab = new Uint16Array(1 << 15), clTab = new Uint16Array(1 << 7);
const fixLit = new Uint16Array(1 << 9), fixDist = new Uint16Array(1 << 5);
let fixLitBits = 0, fixDistBits = 0;

// Fills `tab` (indexed by the next `max` stream bits) with (symbol << 4 | length) and returns
// `max`; 0 for an empty code, -1 for an over-subscribed one. Unused entries stay 0 (invalid).
function buildTable(lens, off, n, tab) {
  hCount.fill(0);
  let max = 0;
  for (let i = 0; i < n; i++) { const l = lens[off + i]; hCount[l]++; if (l > max) max = l; }
  if (max === 0) return 0;
  hCount[0] = 0;
  let left = 1;
  for (let len = 1; len <= 15; len++) { left = (left << 1) - hCount[len]; if (left < 0) return -1; }
  let code = 0;
  for (let len = 1; len <= max; len++) { code = (code + hCount[len - 1]) << 1; hNext[len] = code; }
  const size = 1 << max;
  tab.fill(0, 0, size);
  for (let sym = 0; sym < n; sym++) {
    const l = lens[off + sym];
    if (!l) continue;
    let c = hNext[l]++, r = 0;
    for (let i = 0; i < l; i++) { r = (r << 1) | (c & 1); c >>= 1; }
    const entry = (sym << 4) | l;
    for (let j = r; j < size; j += 1 << l) tab[j] = entry;
  }
  return max;
}
{
  for (let i = 0; i < 288; i++) hLens[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  fixLitBits = buildTable(hLens, 0, 288, fixLit);
  for (let i = 0; i < 30; i++) hLens[i] = 5;
  fixDistBits = buildTable(hLens, 0, 30, fixDist);
}

// Inflates src[pos, end) into dst[0, want). Returns the bytes written, or -1 when the stream is
// malformed, reads past its end or would write past `want`.
export function inflateRaw(src, pos, end, dst, want) {
  let bb = 0, bc = 0, out = 0;
  const byte = () => (pos < end ? src[pos++] : (pos++, 0));
  for (;;) {
    while (bc < 3) { bb |= byte() << bc; bc += 8; }
    const final = bb & 1, type = (bb >>> 1) & 3;
    bb >>>= 3; bc -= 3;
    if (type === 0) {
      const back = bc >> 3; pos -= back; bb = 0; bc = 0;
      if (pos + 4 > end) return -1;
      const len = src[pos] | (src[pos + 1] << 8), nlen = src[pos + 2] | (src[pos + 3] << 8);
      pos += 4;
      if ((len ^ 0xffff) !== nlen || pos + len > end || out + len > want) return -1;
      for (let i = 0; i < len; i++) dst[out++] = src[pos++];
    } else {
      let lt, lb, dt, db;
      if (type === 1) { lt = fixLit; lb = fixLitBits; dt = fixDist; db = fixDistBits; }
      else if (type === 2) {
        while (bc < 14) { bb |= byte() << bc; bc += 8; }
        const hlit = (bb & 31) + 257, hdist = ((bb >>> 5) & 31) + 1, hclen = ((bb >>> 10) & 15) + 4;
        bb >>>= 14; bc -= 14;
        hLens.fill(0, 0, 19);
        for (let i = 0; i < hclen; i++) {
          while (bc < 3) { bb |= byte() << bc; bc += 8; }
          hLens[CLORDER[i]] = bb & 7; bb >>>= 3; bc -= 3;
        }
        const cb = buildTable(hLens, 0, 19, clTab);
        if (cb <= 0) return -1;
        const total = hlit + hdist;
        let i = 19; // code lengths go to hLens[19 ..] so the code-length code stays intact
        while (i < 19 + total) {
          while (bc < cb) { bb |= byte() << bc; bc += 8; }
          const e = clTab[bb & ((1 << cb) - 1)], l = e & 15;
          if (!l) return -1;
          bb >>>= l; bc -= l;
          const sym = e >> 4;
          if (sym < 16) { hLens[i++] = sym; continue; }
          let rep, val = 0;
          if (sym === 16) {
            if (i === 19) return -1;
            val = hLens[i - 1];
            while (bc < 2) { bb |= byte() << bc; bc += 8; }
            rep = 3 + (bb & 3); bb >>>= 2; bc -= 2;
          } else if (sym === 17) {
            while (bc < 3) { bb |= byte() << bc; bc += 8; }
            rep = 3 + (bb & 7); bb >>>= 3; bc -= 3;
          } else {
            while (bc < 7) { bb |= byte() << bc; bc += 8; }
            rep = 11 + (bb & 127); bb >>>= 7; bc -= 7;
          }
          if (i + rep > 19 + total) return -1;
          while (rep--) hLens[i++] = val;
        }
        if (!hLens[19 + 256]) return -1;
        lb = buildTable(hLens, 19, hlit, litTab);
        db = buildTable(hLens, 19 + hlit, hdist, distTab);
        if (lb <= 0 || db < 0) return -1;
        lt = litTab; dt = distTab;
      } else return -1;
      const lm = (1 << lb) - 1, dm = (1 << db) - 1;
      for (;;) {
        while (bc < lb) { bb |= byte() << bc; bc += 8; }
        const e = lt[bb & lm], l = e & 15;
        if (!l) return -1;
        bb >>>= l; bc -= l;
        const sym = e >> 4;
        if (sym < 256) {
          if (out >= want) return -1;
          dst[out++] = sym;
          continue;
        }
        if (sym === 256) break;
        const li = sym - 257;
        if (li >= 29) return -1;
        let len = LBASE[li];
        const le = LEXT[li];
        if (le) { while (bc < le) { bb |= byte() << bc; bc += 8; } len += bb & ((1 << le) - 1); bb >>>= le; bc -= le; }
        if (db === 0) return -1;
        while (bc < db) { bb |= byte() << bc; bc += 8; }
        const de = dt[bb & dm], dl = de & 15;
        if (!dl) return -1;
        bb >>>= dl; bc -= dl;
        const ds = de >> 4;
        if (ds >= 30) return -1;
        let dist = DBASE[ds];
        const xe = DEXT[ds];
        if (xe) { while (bc < xe) { bb |= byte() << bc; bc += 8; } dist += bb & ((1 << xe) - 1); bb >>>= xe; bc -= xe; }
        if (dist > out || out + len > want) return -1;
        for (let s = out - dist, t = out + len; out < t;) dst[out++] = dst[s++];
      }
    }
    if (final) break;
  }
  // Whole bytes still buffered were never consumed; anything beyond `end` was padding.
  if (pos - (bc >> 3) > end) return -1;
  return out;
}

// ---- GL side: one per context ----
export function createTileUploader(gl) {
  const SCRATCH_W = 1024, SCRATCH_H = 64;
  const scratch = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, scratch);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, SCRATCH_W, SCRATCH_H);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const readFbo = gl.createFramebuffer(), drawFbo = gl.createFramebuffer();
  const black = new Float32Array([0, 0, 0, 1]);
  let tex = null, layer = -1;

  // 3D uploads count UNPACK_SKIP_ROWS inside UNPACK_IMAGE_HEIGHT, so that is the source height.
  function unpack(rowLength, skipX, skipY, imageHeight = 0) {
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, rowLength);
    gl.pixelStorei(gl.UNPACK_IMAGE_HEIGHT, imageHeight);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, skipX);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, skipY);
  }
  return {
    begin(t, l) { tex = t; layer = l; },
    end() {
      unpack(0, 0, 0);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    },
    clear() {
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, layer);
      gl.disable(gl.SCISSOR_TEST);
      gl.clearBufferfv(gl.COLOR, 0, black);
    },
    // Tier rectangle (sx, sy, w, h) of `px` (row stride `stride` pixels) to layer (dx, dy).
    direct(px, stride, sx, sy, w, h, dx, dy) {
      gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
      unpack(stride, sx, sy, sy + h);
      gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, dx, dy, layer, w, h, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
    },
    // Through the scratch texture, then one blit onto the layer rectangle [dx0, dx1) × [dy0, dy1).
    blit(px, stride, sx, sy, w, h, dx0, dy0, dx1, dy1, linear) {
      gl.bindTexture(gl.TEXTURE_2D, scratch);
      unpack(stride, sx, sy);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
      gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, scratch, 0);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
      gl.framebufferTextureLayer(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, tex, 0, layer);
      gl.disable(gl.SCISSOR_TEST);
      gl.blitFramebuffer(0, 0, w, h, dx0, dy0, dx1, dy1, gl.COLOR_BUFFER_BIT, linear ? gl.LINEAR : gl.NEAREST);
    },
    dispose() {
      gl.deleteTexture(scratch);
      gl.deleteFramebuffer(readFbo);
      gl.deleteFramebuffer(drawFbo);
    },
  };
}

// ---- one sail ----
export function createSailPainter(opts = {}) {
  const clock = opts.now || (() => performance.now());
  const onGap = opts.onGap, onBroken = opts.onBroken;
  const inflated = new Uint8Array(RECORD_PX_MAX * 4);
  const inflated32 = new Uint32Array(inflated.buffer);
  const composed = new Uint8Array(1024 * 64 * 4); // one upload run with the cursor drawn in
  const composed32 = new Uint32Array(composed.buffer);
  const shape = new Uint8Array(CURSOR_MAX * CURSOR_MAX * 4);
  const stats = { messages: 0, records: 0, gaps: 0, broken: 0, refreshes: 0, jpeg: 0, uploaded: 0 };

  let tier = opts.tier ?? 0, tw = 64 >> tier, th = 60 >> tier;
  // Backing store: the committed tier image `px` (what uploads read), the staging image `spx`
  // (px plus the records of the frame in flight), and per-tile dirty, staged and coverage marks.
  // A frame's records reach `px` together at its LAST, so no upload shows part of a frame.
  let W = 0, H = 0, px = null, px32 = null, spx32 = null, cols = 0, rows = 0;
  let dirty = null, staged = null, covered = null, coveredCount = 0;
  let fresh = true;          // next header sizes the store without clearing the layer (§6 tier switch)
  let clearLayer = false;    // the layer must be cleared before the next upload
  let live = false;          // every tile covered at least once since the membership began
  let holding = true;        // a gap or a new membership: uploads wait for full coverage again
  let seqKnown = false, seqFrame = 0, seqIndex = 0, seqLast = false;
  let lastRefresh = -Infinity;
  // Cursor: shape from `Cursor`, position from Room state; `cur*` is its tier rectangle as drawn.
  let shapeSerial = 0, shapeW = 0, shapeH = 0, shapeX = 0, shapeY = 0;
  let stRW = 0, stRH = 0, stX = 0, stY = 0, stShape = 0, stScale = 1, stVisible = false;
  let curOn = false, curX0 = 0, curY0 = 0, curX1 = 0, curY1 = 0;
  const queue = [];
  let pumping = false;
  let jpegCanvas = null, jpegCtx = null;

  function newStore(w, h) {
    W = w; H = h;
    px = new Uint8Array(w * h * 4);
    px32 = new Uint32Array(px.buffer);
    spx32 = new Uint32Array(w * h);
    cols = Math.ceil(w / tw); rows = Math.ceil(h / th);
    dirty = new Uint8Array(cols * rows);
    staged = new Uint8Array(cols * rows);
    covered = new Uint8Array(cols * rows);
    coveredCount = 0;
    placeCursor();
  }
  function resetCoverage() {
    if (covered) covered.fill(0);
    coveredCount = 0;
  }
  function gap(reason) {
    stats.gaps++;
    holding = true;
    resetCoverage();
    const now = clock(), refresh = now - lastRefresh >= REFRESH_MS;
    if (refresh) { lastRefresh = now; stats.refreshes++; }
    onGap?.({ reason, refresh });
  }
  function broken(reason) {
    stats.broken++;
    seqKnown = false;
    if (staged) copyTiles(staged, px32, spx32, false);
    holding = true;
    resetCoverage();
    queue.length = 0;
    onBroken?.(reason);
  }
  // Copies every marked tile from `from` to `to`, clears the mark and, if `commit`, marks it dirty.
  function copyTiles(marks, to, from, commit) {
    for (let r = 0; r < rows; r++) {
      const y0 = r * th, y1 = Math.min(H, y0 + th);
      for (let c = 0; c < cols; c++) {
        const i = r * cols + c;
        if (!marks[i]) continue;
        marks[i] = 0;
        if (commit) dirty[i] = 1;
        const x0 = c * tw, x1 = Math.min(W, x0 + tw);
        for (let y = y0; y < y1; y++) for (let k = y * W + x0, e = y * W + x1; k < e; k++) to[k] = from[k];
      }
    }
  }
  function markTiles(marks, x0, y0, x1, y1) {
    const c0 = Math.floor(x0 / tw), c1 = Math.floor((x1 - 1) / tw), r0 = Math.floor(y0 / th), r1 = Math.floor((y1 - 1) / th);
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) marks[r * cols + c] = 1;
  }
  function markDirty(x0, y0, x1, y1) {
    if (!dirty || x1 <= x0 || y1 <= y0) return;
    const c0 = Math.max(0, Math.floor(x0 / tw)), c1 = Math.min(cols - 1, Math.floor((x1 - 1) / tw));
    const r0 = Math.max(0, Math.floor(y0 / th)), r1 = Math.min(rows - 1, Math.floor((y1 - 1) / th));
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) dirty[r * cols + c] = 1;
  }
  // Tiles whose whole (clipped) rectangle lies inside the record count as covered.
  function markCovered(x, y, w, h) {
    const c0 = Math.ceil(x / tw), r0 = Math.ceil(y / th);
    const c1 = x + w >= W ? cols : Math.floor((x + w) / tw), r1 = y + h >= H ? rows : Math.floor((y + h) / th);
    for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) {
      const i = r * cols + c;
      if (!covered[i]) { covered[i] = 1; coveredCount++; }
    }
  }
  function placeCursor() {
    if (curOn) markDirty(curX0, curY0, curX1, curY1);
    curOn = stVisible && stShape !== 0 && stShape === shapeSerial && shapeW > 0 && W > 0;
    if (!curOn) return;
    const s = stScale || 1, left = stX - shapeX, top = stY - shapeY;
    curX0 = Math.max(0, Math.floor(left / s)); curY0 = Math.max(0, Math.floor(top / s));
    curX1 = Math.min(W, Math.ceil((left + shapeW) / s)); curY1 = Math.min(H, Math.ceil((top + shapeH) / s));
    if (curX1 <= curX0 || curY1 <= curY0) { curOn = false; return; }
    markDirty(curX0, curY0, curX1, curY1);
  }

  // Header checks and sequence happen on arrival; records apply in arrival order.
  function apply(msg) {
    stats.messages++;
    const n = msg.length;
    if (n < 1 || n > MSG_MAX) return broken('size');
    const kind = msg[0];
    if (kind === KIND_CURSOR) return enqueueOr(msg, applyCursor);
    if (kind !== KIND_TILES) return broken('kind');
    if (n < HEADER + RECORD) return broken('size');
    const flags = msg[1], index = msg[2] | (msg[3] << 8);
    const frame = (msg[4] | (msg[5] << 8) | (msg[6] << 16) | (msg[7] << 24)) >>> 0;
    const w = msg[8] | (msg[9] << 8), h = msg[10] | (msg[11] << 8), count = msg[12] | (msg[13] << 8);
    if ((flags & ~1) || msg[14] || msg[15] || !count || !w || !h || w > LAYER_W || h > LAYER_H) return broken('header');
    // Walk the records once: bounds, reserved bytes, codecs and the exact message length.
    let at = HEADER, jpeg = false;
    for (let i = 0; i < count; i++) {
      if (at + RECORD > n) return broken('length');
      const x = msg[at] | (msg[at + 1] << 8), y = msg[at + 2] | (msg[at + 3] << 8);
      const rw = msg[at + 4] | (msg[at + 5] << 8), rh = msg[at + 6] | (msg[at + 7] << 8);
      const codec = msg[at + 8], len = msg[at + 10] | (msg[at + 11] << 8);
      if (msg[at + 9] || codec > CODEC_JPEG || !rw || !rh || x + rw > w || y + rh > h || rw * rh > RECORD_PX_MAX) return broken('record');
      if (codec === CODEC_JPEG) jpeg = true;
      at += RECORD + len;
    }
    if (at !== n) return broken('length');
    const last = (flags & 1) === 1;
    if (seqKnown) {
      const next = seqLast ? frame === ((seqFrame + 1) >>> 0) && index === 0 : frame === seqFrame && index === seqIndex + 1;
      if (!next) gap('sequence');
    }
    seqKnown = true; seqFrame = frame; seqIndex = index; seqLast = last;
    if (jpeg) stats.jpeg++;
    if (jpeg || pumping) { queue.push(msg); pump(); return; }
    applyTiles(msg);
  }
  function enqueueOr(msg, fn) {
    if (pumping) { queue.push(msg); pump(); return; }
    fn(msg);
  }
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const msg = queue.shift();
        if (msg[0] === KIND_CURSOR) applyCursor(msg);
        else await applyTiles(msg);
      }
    } finally { pumping = false; }
  }

  function sizeStore(w, h) {
    if (w === W && h === H && px) { fresh = false; return; }
    const keep = fresh;
    newStore(w, h);
    fresh = false;
    if (keep) return;
    // §6 size change: a new store, a cleared layer, and cloth until the new size is covered.
    clearLayer = true;
    live = false;
    holding = true;
  }

  // Applies records from `i` on; returns a promise only when a JPEG record is reached.
  function applyTiles(msg) {
    sizeStore(msg[8] | (msg[9] << 8), msg[10] | (msg[11] << 8));
    return applyFrom(msg, HEADER, 0, msg[12] | (msg[13] << 8));
  }
  function applyFrom(msg, at, i, count) {
    for (; i < count; i++) {
      const x = msg[at] | (msg[at + 1] << 8), y = msg[at + 2] | (msg[at + 3] << 8);
      const rw = msg[at + 4] | (msg[at + 5] << 8), rh = msg[at + 6] | (msg[at + 7] << 8);
      const codec = msg[at + 8], len = msg[at + 10] | (msg[at + 11] << 8);
      const body = at + RECORD;
      at = body + len;
      if (codec === CODEC_JPEG) {
        const rest = at, next = i + 1;
        return decodeJpeg(msg, body, len, x, y, rw, rh).then((ok) => (ok ? applyFrom(msg, rest, next, count) : undefined));
      }
      const want = rw * rh * 4;
      if (inflateRaw(msg, body, at, inflated, want) !== want) return broken('deflate');
      blitRecord(inflated32, rw, x, y, rw, rh);
    }
    finishMessage(msg);
  }
  async function decodeJpeg(msg, body, len, x, y, rw, rh) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(new Blob([msg.subarray(body, body + len)], { type: 'image/jpeg' }),
        { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    } catch { broken('jpeg'); return false; }
    if (bitmap.width !== rw || bitmap.height !== rh || !px) { bitmap.close(); broken('jpeg'); return false; }
    if (!jpegCanvas) {
      jpegCanvas = new OffscreenCanvas(rw, rh);
      jpegCtx = jpegCanvas.getContext('2d', { willReadFrequently: true });
    }
    if (jpegCanvas.width < rw || jpegCanvas.height < rh) {
      jpegCanvas.width = Math.max(rw, jpegCanvas.width);
      jpegCanvas.height = Math.max(rh, jpegCanvas.height);
    }
    jpegCtx.drawImage(bitmap, 0, 0);
    bitmap.close();
    const data = jpegCtx.getImageData(0, 0, rw, rh).data;
    blitRecord(new Uint32Array(data.buffer, data.byteOffset, rw * rh), rw, x, y, rw, rh);
    return true;
  }
  function blitRecord(src32, stride, x, y, w, h) {
    for (let r = 0; r < h; r++) {
      let s = r * stride, d = (y + r) * W + x;
      for (let e = s + w; s < e;) spx32[d++] = src32[s++];
    }
    stats.records++;
    markTiles(staged, x, y, x + w, y + h);
    markCovered(x, y, w, h);
  }
  function finishMessage(msg) {
    if (!(msg[1] & 1)) return;
    copyTiles(staged, px32, spx32, true);
    // A held sail resumes at a frame boundary once every tile has arrived again.
    if (holding && coveredCount === cols * rows) { holding = false; live = true; }
  }

  function applyCursor(msg) {
    if (msg.length < 16) return broken('cursor');
    const xhot = msg[2] | (msg[3] << 8), yhot = msg[4] | (msg[5] << 8);
    const w = msg[6] | (msg[7] << 8), h = msg[8] | (msg[9] << 8);
    const serial = (msg[12] | (msg[13] << 8) | (msg[14] << 16) | (msg[15] << 24)) >>> 0;
    if (msg[1] || msg[10] || msg[11] || !w || !h || w > CURSOR_MAX || h > CURSOR_MAX) return broken('cursor');
    if (inflateRaw(msg, 16, msg.length, shape, w * h * 4) !== w * h * 4) return broken('cursor');
    shapeW = w; shapeH = h; shapeX = xhot; shapeY = yhot; shapeSerial = serial;
    placeCursor();
  }

  // Draws the cursor over the run (x, y, w, h) of the store into `composed`, stride w.
  function compose(x, y, w, h) {
    for (let r = 0; r < h; r++) {
      let d = r * w, s = (y + r) * W + x;
      for (const e = d + w; d < e;) composed32[d++] = px32[s++];
    }
    const s = stScale || 1, left = stX - shapeX, top = stY - shapeY;
    const x0 = Math.max(x, curX0), x1 = Math.min(x + w, curX1), y0 = Math.max(y, curY0), y1 = Math.min(y + h, curY1);
    for (let ty = y0; ty < y1; ty++) {
      const sy = ty * s + (s >> 1) - top;
      if (sy < 0 || sy >= shapeH) continue;
      for (let tx = x0; tx < x1; tx++) {
        const sx = tx * s + (s >> 1) - left;
        if (sx < 0 || sx >= shapeW) continue;
        const k = (sy * shapeW + sx) * 4, a = shape[k + 3];
        if (!a) continue;
        const o = ((ty - y) * w + (tx - x)) * 4;
        for (let ch = 0; ch < 3; ch++) composed[o + ch] = (shape[k + ch] * a + composed[o + ch] * (255 - a) + 127) / 255 | 0;
      }
    }
  }

  // Uploads dirty tiles, row by row in runs, until `budget` bytes of tier RGBA are spent.
  function upload(up, tex, layer, budget = UPLOAD_BUDGET) {
    up.begin(tex, layer);
    let used = 0;
    if (clearLayer) { up.clear(); clearLayer = false; }
    if (!px || holding) { up.end(); return 0; }
    const k = Math.min(LAYER_W / W, LAYER_H / H);
    const fw = Math.round(W * k), fh = Math.round(H * k);
    const ox = (LAYER_W - fw) >> 1, oy = (LAYER_H - fh) >> 1;
    const ik = Math.round(k), integer = Math.abs(k - ik) < 1e-9;
    outer:
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (!dirty[r * cols + c]) continue;
        let e = c;
        while (e + 1 < cols && dirty[r * cols + e + 1]) e++;
        const x = c * tw, y = r * th, w = Math.min(W, (e + 1) * tw) - x, h = Math.min(H, y + th) - y;
        const bytes = w * h * 4;
        if (used && used + bytes > budget) break outer;
        // Grow the source by one pixel each side for a fractional (LINEAR) scale.
        const g = integer ? 0 : 1;
        const gx = Math.max(0, x - g), gy = Math.max(0, y - g);
        const gw = Math.min(W, x + w + g) - gx, gh = Math.min(H, y + h + g) - gy;
        const cursor = curOn && gx < curX1 && gx + gw > curX0 && gy < curY1 && gy + gh > curY0;
        let src = px, stride = W, sx = gx, sy = gy;
        if (cursor) { compose(gx, gy, gw, gh); src = composed; stride = gw; sx = 0; sy = 0; }
        if (integer && ik === 1) up.direct(src, stride, sx, sy, gw, gh, ox + gx, oy + gy);
        else {
          up.blit(src, stride, sx, sy, gw, gh,
            ox + Math.round(gx * k), oy + Math.round(gy * k), ox + Math.round((gx + gw) * k), oy + Math.round((gy + gh) * k), !integer);
        }
        for (let i = c; i <= e; i++) dirty[r * cols + i] = 0;
        used += bytes;
        c = e;
      }
    }
    up.end();
    stats.uploaded += used;
    return used;
  }

  return {
    stats,
    get tier() { return tier; },
    get live() { return live; },
    get holding() { return holding; },
    get width() { return W; },
    get height() { return H; },
    // The committed tier image (what uploads read), without the cursor; null before a header.
    get image() { return px && { W, H, px }; },
    get pending() { return queue.length + (pumping ? 1 : 0); },
    apply,
    // The guest's 16-byte seat state in this tile room (§1.6).
    setState(b) {
      if (!b || b.length < 16) return;
      stRW = b[0] | (b[1] << 8); stRH = b[2] | (b[3] << 8);
      stX = ((b[4] | (b[5] << 8)) << 16) >> 16; stY = ((b[6] | (b[7] << 8)) << 16) >> 16;
      stShape = (b[8] | (b[9] << 8) | (b[10] << 16) | (b[11] << 24)) >>> 0;
      stScale = b[12] || 1; stVisible = (b[13] & 1) === 1;
      placeCursor();
    },
    // The Room reports `n` lost messages.
    lost(n) { if (n > 0) gap('lost'); },
    // §6 tier switch: a new stream and an empty store; the layer keeps its pixels and stays live.
    setTier(t) {
      if (t === tier) return;
      tier = t; tw = 64 >> t; th = 60 >> t;
      this.guestChanged();
    },
    // §1.5/§6 the Join peer changed: forget the sequence, start an empty store, keep the layer.
    guestChanged() {
      seqKnown = false;
      queue.length = 0;
      W = H = 0; px = px32 = spx32 = dirty = staged = covered = null; cols = rows = 0; coveredCount = 0;
      fresh = true;
      holding = !live;
      curOn = false;
    },
    // The renderer reallocated the texture array: every tile goes up again.
    invalidate() { if (dirty) dirty.fill(1); },
    upload,
    get rootSize() { return [stRW, stRH]; },
  };
}
