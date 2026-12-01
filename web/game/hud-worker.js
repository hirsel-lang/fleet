// The HUD's 2D drawing, off the render thread: the minimap chart on its OffscreenCanvas, and the
// name-tag cards the renderer draws from its label atlas (labels.js).
//
// In:  { chart: OffscreenCanvas, coast, isles, moorings, bound }   once
//      { paint: { size, dpr, view, ships, self, cam, wind, headingUp } }   at most 15 times a second
//      { card: key, lines: [[text, colour]], dpr }
// Out: { card: key, bitmap: ImageBitmap, w, h }
import { paintChart } from './chart.js';

let chart = null, ctx = null, land = null;
// Every canvas here rasterises on this thread's CPU (willReadFrequently), so the HUD never queues
// work on the GPU the 3D frame is drawn with.
const SOFT = { willReadFrequently: true };
const probe = new OffscreenCanvas(1, 1).getContext('2d', SOFT);

// A tag card: one pill per line, centred, as the HUD has always drawn them.
function card(lines, dpr) {
  const font = `700 ${Math.round(12.5 * dpr)}px system-ui, sans-serif`;
  probe.font = font;
  const widths = lines.map(([text]) => probe.measureText(text).width + 16 * dpr);
  const w = Math.ceil(Math.max(...widths)), h = Math.ceil(lines.length * 21 * dpr);
  const c = new OffscreenCanvas(w, h), g = c.getContext('2d', SOFT);
  g.font = font;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  let yy = 10.5 * dpr;
  lines.forEach(([text, color], i) => {
    const pw = widths[i], ph = 19 * dpr;
    g.fillStyle = 'rgba(252,246,234,0.9)';
    g.beginPath();
    g.roundRect(w / 2 - pw / 2, yy - ph / 2, pw, ph, 9.5 * dpr);
    g.fill();
    g.fillStyle = color;
    g.fillText(text, w / 2, yy + 0.5 * dpr);
    yy += 21 * dpr;
  });
  return { bitmap: c.transferToImageBitmap(), w, h };
}

self.onmessage = ({ data }) => {
  if (data.chart) {
    chart = data.chart;
    ctx = chart.getContext('2d', SOFT);
    land = { coast: data.coast, isles: data.isles, moorings: data.moorings, bound: data.bound };
  } else if (data.paint && ctx) {
    const s = data.paint;
    if (chart.width !== s.size) chart.width = chart.height = s.size;
    paintChart(ctx, { ...land, ...s });
  } else if (data.card != null) {
    const out = card(data.lines, data.dpr);
    self.postMessage({ card: data.card, ...out }, [out.bitmap]);
  }
};
