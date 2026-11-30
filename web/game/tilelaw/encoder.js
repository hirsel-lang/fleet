// Test-only guest encoder, written from GUEST-SPEC §1 alone. It shares no code with the
// painter: deflate comes from the browser's CompressionStream (zlib), JPEG from the browser's
// canvas encoder, and the tier image from the §1.1 mean written out here.

export const MSG_MAX = 16384;
const HEADER = 16, RECORD = 12, PAYLOAD_MAX = MSG_MAX - HEADER - RECORD;

// §1.1: the smallest d with ceil(RW/d) ≤ 960 and ceil(RH/d) ≤ 540; tier t uses s = d << t.
export function tierGeometry(RW, RH, tier) {
  let d = 1;
  while (Math.ceil(RW / d) > 960 || Math.ceil(RH / d) > 540) d++;
  const s = d << tier;
  return { s, W: Math.ceil(RW / s), H: Math.ceil(RH / s), TW: 64 >> tier, TH: 60 >> tier };
}

// §1.1: each tier pixel is the per-channel mean (sum + n/2) / n of its clipped s × s block.
export function tierImage(root, RW, RH, tier) {
  const { s, W, H } = tierGeometry(RW, RH, tier);
  const out = new Uint8Array(W * H * 4);
  for (let ty = 0; ty < H; ty++) {
    for (let tx = 0; tx < W; tx++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let y = ty * s; y < Math.min(RH, ty * s + s); y++) {
        for (let x = tx * s; x < Math.min(RW, tx * s + s); x++) {
          const i = (y * RW + x) * 4;
          r += root[i]; g += root[i + 1]; b += root[i + 2]; n++;
        }
      }
      const o = (ty * W + tx) * 4, h = Math.floor(n / 2);
      out[o] = Math.floor((r + h) / n); out[o + 1] = Math.floor((g + h) / n); out[o + 2] = Math.floor((b + h) / n); out[o + 3] = 255;
    }
  }
  return { W, H, px: out };
}

async function deflateRaw(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function jpeg(bytes, w, h, quality) {
  const c = new OffscreenCanvas(w, h);
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(bytes), w, h), 0, 0);
  return new Uint8Array(await (await c.convertToBlob({ type: 'image/jpeg', quality })).arrayBuffer());
}

function crop(img, x, y, w, h) {
  const out = new Uint8Array(w * h * 4);
  for (let r = 0; r < h; r++) out.set(img.px.subarray(((y + r) * img.W + x) * 4, ((y + r) * img.W + x + w) * 4), r * w * 4);
  return out;
}

function tileDiffers(a, b, x, y, w, h) {
  for (let r = 0; r < h; r++) {
    const o = ((y + r) * a.W + x) * 4;
    for (let i = o; i < o + w * 4; i++) if (a.px[i] !== b.px[i]) return true;
  }
  return false;
}

const u16 = (b, o, v) => { b[o] = v & 255; b[o + 1] = (v >> 8) & 255; };
const u32 = (b, o, v) => { u16(b, o, v & 0xffff); u16(b, o + 2, (v >>> 16) & 0xffff); };

// One tier's sender: frame serials, the previous image, runs, splitting and packing.
export class TierEncoder {
  constructor({ codec = 'deflate', quality = 0.9, frame = 0 } = {}) {
    this.codec = codec; this.quality = quality; this.frame = frame >>> 0; this.prev = null;
  }

  // `img` is a tier image { W, H, px }; returns the frame's messages (none when nothing changed).
  async encode(img, tier, { all = false } = {}) {
    const TW = 64 >> tier, TH = 60 >> tier;
    const cols = Math.ceil(img.W / TW), rows = Math.ceil(img.H / TH);
    const same = this.prev && this.prev.W === img.W && this.prev.H === img.H;
    const records = [];
    for (let r = 0; r < rows; r++) {
      const y = r * TH, h = Math.min(img.H, y + TH) - y;
      let c = 0;
      while (c < cols) {
        const sent = (cc) => all || !same || tileDiffers(img, this.prev, cc * TW, y, Math.min(img.W, cc * TW + TW) - cc * TW, h);
        if (!sent(c)) { c++; continue; }
        let e = c;
        while (e + 1 < cols && sent(e + 1)) e++;
        await this.run(img, TW, c, e + 1, y, h, records);
        c = e + 1;
      }
    }
    this.prev = { W: img.W, H: img.H, px: img.px.slice() };
    if (!records.length) return [];
    // §1.3: pack in raster order until the next record would not fit.
    const groups = [];
    let cur = [], size = HEADER;
    for (const rec of records) {
      const n = RECORD + rec.payload.length;
      if (cur.length && size + n > MSG_MAX) { groups.push(cur); cur = []; size = HEADER; }
      cur.push(rec); size += n;
    }
    groups.push(cur);
    const frame = this.frame;
    this.frame = (this.frame + 1) >>> 0;
    return groups.map((g, index) => {
      const len = HEADER + g.reduce((a, r) => a + RECORD + r.payload.length, 0);
      const m = new Uint8Array(len);
      m[0] = 0x01; m[1] = index === groups.length - 1 ? 1 : 0;
      u16(m, 2, index); u32(m, 4, frame); u16(m, 8, img.W); u16(m, 10, img.H); u16(m, 12, g.length);
      let at = HEADER;
      for (const r of g) {
        u16(m, at, r.x); u16(m, at + 2, r.y); u16(m, at + 4, r.w); u16(m, at + 6, r.h);
        m[at + 8] = r.codec; u16(m, at + 10, r.payload.length);
        m.set(r.payload, at + RECORD);
        at += RECORD + r.payload.length;
      }
      return m;
    });
  }

  // Tiles [c0, c1) of one row as one record, split at ceil(n/2) while its payload is too big.
  async run(img, TW, c0, c1, y, h, out) {
    const x = c0 * TW, w = Math.min(img.W, c1 * TW) - x;
    const raw = crop(img, x, y, w, h);
    const codec = this.codec === 'jpeg' ? 1 : 0;
    const payload = codec ? await jpeg(raw, w, h, this.quality) : await deflateRaw(raw);
    if (payload.length <= PAYLOAD_MAX) { out.push({ x, y, w, h, codec, payload }); return; }
    if (c1 - c0 === 1) throw new Error(`one tile does not fit: ${payload.length} B`);
    const mid = c0 + Math.ceil((c1 - c0) / 2);
    await this.run(img, TW, c0, mid, y, h, out);
    await this.run(img, TW, mid, c1, y, h, out);
  }
}

// §1.7 `Cursor`: header then raw DEFLATE of w·h·4 straight-alpha RGBA.
export async function cursorMessage(xhot, yhot, w, h, serial, rgba) {
  const z = await deflateRaw(rgba);
  const m = new Uint8Array(16 + z.length);
  m[0] = 0x02; u16(m, 2, xhot); u16(m, 4, yhot); u16(m, 6, w); u16(m, 8, h); u32(m, 12, serial);
  m.set(z, 16);
  return m;
}

// §1.6 seat state.
export function seatState({ RW, RH, x, y, shape, s, visible }) {
  const b = new Uint8Array(16);
  u16(b, 0, RW); u16(b, 2, RH); u16(b, 4, x & 0xffff); u16(b, 6, y & 0xffff); u32(b, 8, shape);
  b[12] = s; b[13] = visible ? 1 : 0;
  return b;
}
