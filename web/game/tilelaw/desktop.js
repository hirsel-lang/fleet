// Fixture desktop for the tile law, measurements and the scene viewer: an original terminal,
// a chart window, a photo-like gradient panel and a noise strip, drawn with canvas 2D.
// `frame(state)` returns the root RGBA (RW × RH) for a state; each edit kind changes the
// part of the screen its name says.

const LOG = [
  'tide.sh: high water 17:42, 4.1 m', 'wind 7.4 m/s NNE, gusting 9', 'reef 1 shaken out', 'bearing 112 true',
  'log line paid out: 3.2 kn', 'lamp check .......... ok', 'moorings: 3 free of 4', 'chart: basalt reef 0.4 nm',
  'hoist main .......... ok', 'heading for the light',
];

export function createDesktop(RW = 960, RH = 540) {
  const canvas = new OffscreenCanvas(RW, RH);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  const st = { scroll: 0, typed: '', clock: 0, chart: 0, noise: 1, theme: 0 };
  const sx = RW / 960, sy = RH / 540;

  function draw() {
    g.setTransform(sx, 0, 0, sy, 0, 0);
    const dark = st.theme % 2 === 0;
    g.fillStyle = dark ? '#16324A' : '#2B5E4E'; g.fillRect(0, 0, 960, 540);
    // top bar and clock
    g.fillStyle = '#0B1426'; g.fillRect(0, 0, 960, 26);
    g.fillStyle = '#E8EEF8'; g.font = '600 14px monospace'; g.textBaseline = 'middle';
    g.fillText('Activities    logbook    chart', 12, 13);
    const t = new Date(Date.UTC(2026, 10, 30, 17, 0, 0) + st.clock * 1000).toISOString().slice(11, 19);
    g.fillText(t, 870, 13);
    // terminal
    g.fillStyle = '#0E1630'; g.fillRect(24, 46, 560, 460);
    g.fillStyle = '#26345E'; g.fillRect(24, 46, 560, 24);
    g.fillStyle = '#FFD84A'; g.font = '700 13px monospace'; g.fillText('~/logbook', 34, 58);
    g.font = '14px monospace';
    for (let i = 0; i < 21; i++) {
      const n = i + st.scroll;
      g.fillStyle = i % 5 === 4 ? '#5CFF8A' : '#CFE3FF';
      g.fillText(`${String(n).padStart(4, '0')}  ${LOG[n % LOG.length]}`, 34, 86 + i * 19);
    }
    g.fillStyle = '#F4FBFF'; g.fillText(`$ ${st.typed}█`, 34, 492);
    // chart window
    g.fillStyle = '#F4FBFF'; g.fillRect(604, 46, 332, 230);
    g.fillStyle = '#1B2A6B'; g.font = '700 15px sans-serif'; g.fillText('Harbour chart', 616, 64);
    for (let i = 0; i < 6; i++) {
      const h = 40 + ((i * 47 + st.chart * 31) % 140);
      g.fillStyle = ['#22A6B3', '#E8553B', '#F2B134', '#4DBA6C', '#8E5BD6', '#5468D4'][i];
      g.fillRect(620 + i * 50, 262 - h, 36, h);
    }
    // smooth gradient panel (photo-like content)
    const grad = g.createLinearGradient(604, 296, 936, 420);
    grad.addColorStop(0, '#F27F3D'); grad.addColorStop(0.5, '#E35D9C'); grad.addColorStop(1, '#22A6B3');
    g.fillStyle = grad; g.fillRect(604, 296, 332, 124);
    g.fillStyle = 'rgba(255,255,255,0.35)';
    g.beginPath(); g.arc(700, 360, 40, 0, Math.PI * 2); g.fill();
    g.setTransform(1, 0, 0, 1, 0, 0);
    // noise strip: incompressible, so its tiles go out as stored blocks
    if (st.noise) {
      const x0 = Math.round(604 * sx), y0 = Math.round(440 * sy), w = Math.round(332 * sx), h = Math.round(66 * sy);
      const img = g.createImageData(w, h);
      let seed = 0x9e3779b9 ^ st.noise;
      for (let i = 0; i < img.data.length; i += 4) {
        seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
        img.data[i] = seed & 255; img.data[i + 1] = (seed >>> 8) & 255; img.data[i + 2] = (seed >>> 16) & 255; img.data[i + 3] = 255;
      }
      g.putImageData(img, x0, y0);
    }
  }

  return {
    RW, RH, state: st,
    // Edits: 'type' one key, 'scroll' one terminal line, 'tick' the clock, 'chart' a redraw of
    // one window, 'noise' new noise, 'redraw' the whole screen (theme change).
    edit(kind) {
      if (kind === 'type') st.typed = st.typed.length > 40 ? '' : st.typed + 'abcdefghij'[st.typed.length % 10];
      else if (kind === 'scroll') st.scroll++;
      else if (kind === 'tick') st.clock++;
      else if (kind === 'chart') st.chart++;
      else if (kind === 'noise') st.noise++;
      else if (kind === 'redraw') { st.theme++; st.scroll += 7; st.chart += 3; st.noise++; st.clock++; }
      return this;
    },
    frame() {
      draw();
      return g.getImageData(0, 0, RW, RH).data;
    },
  };
}

// A 16 × 22 arrow cursor, straight alpha, hotspot (1, 1).
export function arrowCursor() {
  const w = 16, h = 22, px = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = x <= y * 0.62 && y < 17 || (y >= 15 && x >= 4 && x <= 7 && y < 21 && x <= (y - 15) * 0.5 + 6);
      const edge = inside && (x === 0 || x >= Math.floor(y * 0.62) || y === 16);
      const o = (y * w + x) * 4;
      if (!inside) continue;
      const v = edge ? 0 : 255;
      px[o] = v; px[o + 1] = v; px[o + 2] = v; px[o + 3] = edge ? 255 : 230;
    }
  }
  return { w, h, xhot: 1, yhot: 1, px };
}
