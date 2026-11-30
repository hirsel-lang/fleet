// Scene viewer for web/game: drives createHarbourView with a scripted frame
// sequence and one live animated canvas sail. Not a product path: no network.
// Query: ?tod=day|golden|dusk|cycle  &t=<script seconds to freeze at>  &focus=1  &tiles=<sails>
import { createHarbourView } from '../harbour.js';

const q = new URLSearchParams(location.search);
const TOD = { day: 0, golden: 0.5, dusk: 1 };
const todParam = q.get('tod') || 'day';
const freeze = q.has('t') ? Number(q.get('t')) : null;

const view = createHarbourView(document.getElementById('view'), {
  sampleFrame: now => frameAt(freeze ?? (now - t0) / 1000),
  onFrame: (ms) => perf.cpu.push(ms),
});
const perf = { cpu: [], raf: [] };
window.__harbour = { view, perf, intents: [] };
view.onIntent((it) => window.__harbour.intents.push(it));

// ---- the live sail program: an original animated 640x480 canvas ----
const prog = document.createElement('canvas');
prog.width = 640; prog.height = 480;
const p = prog.getContext('2d');
const LOG = [
  'hoist main ........ ok', 'tide table loaded', 'reef 1 shaken out', 'bearing 112° true', 'gust 7.4 m/s from NNE',
  'lamp check ....... ok', 'chart: basalt reef 0.4 nm', 'log line paid out', 'heading for the light', 'moorings: 3 free',
];
function drawProgram(t) {
  p.fillStyle = '#101A33'; p.fillRect(0, 0, 640, 480);
  p.fillStyle = '#1B2A6B'; p.fillRect(0, 0, 640, 44);
  p.fillStyle = '#FFD84A'; p.font = '700 22px ui-monospace, monospace'; p.textBaseline = 'middle';
  p.fillText('~/logbook  tide.sh', 18, 23);
  const clock = new Date(Date.UTC(2026, 10, 29, 17, 0, 0) + t * 1000).toISOString().slice(11, 19);
  p.fillStyle = '#F4FBFF'; p.textAlign = 'right'; p.fillText(clock, 622, 23); p.textAlign = 'left';
  p.font = '500 20px ui-monospace, monospace';
  const shift = Math.floor(t * 1.5);
  for (let i = 0; i < 12; i++) {
    const line = LOG[(i + shift) % LOG.length];
    p.fillStyle = i === 11 ? '#5CFF8A' : '#CFE3FF';
    p.fillText(`${String(100 + i + shift).padStart(4, '0')}  ${line}`, 18, 76 + i * 30);
  }
  // compass rose spinning on the right
  const cx = 520, cy = 230, r = 78;
  p.strokeStyle = '#2EC4C6'; p.lineWidth = 4;
  p.beginPath(); p.arc(cx, cy, r, 0, Math.PI * 2); p.stroke();
  const a = t * 0.9;
  p.fillStyle = '#E8553B';
  p.beginPath(); p.moveTo(cx + Math.sin(a) * r * 0.9, cy - Math.cos(a) * r * 0.9);
  p.lineTo(cx + Math.sin(a + 2.6) * 18, cy - Math.cos(a + 2.6) * 18); p.lineTo(cx + Math.sin(a - 2.6) * 18, cy - Math.cos(a - 2.6) * 18); p.fill();
  p.fillStyle = '#F4FBFF'; p.font = '700 20px ui-monospace, monospace'; p.textAlign = 'center';
  p.fillText('N', cx, cy - r - 16); p.textAlign = 'left';
  // progress bar
  const f = (t * 0.12) % 1;
  p.fillStyle = '#26345E'; p.fillRect(18, 440, 604, 18);
  p.fillStyle = '#4DBA6C'; p.fillRect(18, 440, 604 * f, 18);
}

// A frozen frame for the stale sail.
const still = document.createElement('canvas');
still.width = 640; still.height = 480;
{
  const s = still.getContext('2d');
  s.fillStyle = '#F4FBFF'; s.fillRect(0, 0, 640, 480);
  s.fillStyle = '#1B2A6B'; s.font = '700 34px system-ui, sans-serif'; s.fillText('Harbour chart', 30, 60);
  const bars = [120, 210, 160, 290, 240, 330];
  bars.forEach((h, i) => { s.fillStyle = ['#22A6B3', '#E8553B', '#F2B134', '#4DBA6C', '#8E5BD6', '#5468D4'][i]; s.fillRect(50 + i * 95, 440 - h, 64, h); });
}

// ---- scripted ships around the lighthouse ----
const WIND = { dir: 0.7, speed: 7 };
const circ = (id, owner, r, phase, speed, extra = {}) => (t) => {
  const w = speed / r, a = phase + w * t;
  return { id, owner, x: Math.sin(a) * r, z: Math.cos(a) * r, heading: a + Math.PI / 2, heel: 0.07, trim: 0.55, ...extra };
};
const fixed = (id, owner, x, z, heading, extra = {}) => () => ({ id, owner, x, z, heading, heel: 0, trim: 0.3, ...extra });
const quay = (a, r = 23.6) => [Math.sin(a) * r, -Math.cos(a) * r, 3 * Math.PI / 2 - a];
const [q1x, q1z, q1h] = quay(Math.PI * 1.12);
const [q2x, q2z, q2h] = quay(Math.PI * 1.42);
// The captain's ship runs a straight leg past the light, so the chase view frames the harbour.
const leg = (id, owner, extra) => (t) => {
  const s = (t % 36) * 6.5;
  return { id, owner, x: -30 + s * 0.12, z: -120 + s, heading: Math.atan2(0.12, 1), heel: 0.08, trim: 0.6, ...extra };
};
const SHIPS = [
  leg('s1', 'you', { isSelf: true }),
  circ('s2', 'mara', 34, -2.2, 5.0, { trim: 0.35 }),
  circ('s3', 'ike', 40, 3.0, 5.5, { isAgent: true, trim: 0.8 }),
  fixed('s4', 'tove', q1x, q1z, q1h, { moored: true }),
  fixed('s5', 'bram', q2x, q2z, q2h, { moored: true }),
  fixed('s6', 'odile', 46, 24, 2.2, { anchored: true }),
  circ('s7', 'pell', 78, 4.3, 6.0, { trim: 0.5 }),
  circ('s8', 'quin', 95, 0.2, 7.0, { trim: 0.5 }),
];
function lod(d) { return d < 45 ? 'near' : d < 95 ? 'mid' : d < 170 ? 'far' : 'pennant'; }

let tick = 0;
const t0 = performance.now();
function frameAt(t) {
  const ships = SHIPS.map((f) => f(t));
  const self = ships.find((s) => s.isSelf);
  for (const s of ships) s.lod = s.isSelf ? 'near' : lod(Math.hypot(s.x - self.x, s.z - self.z));
  const tod = todParam === 'cycle' ? (Math.sin(t * 0.05) * 0.5 + 0.5) : (TOD[todParam] ?? 0);
  return { tick: tick++, timeOfDay: tod, wind: WIND, ships };
}

// `&tiles=N`: the N nearest scripted ships paint a fixture desktop through sail painters.
const tiles = Number(q.get('tiles') || 0);
if (tiles) {
  const { playTiles } = await import('../tilelaw/player.js');
  window.__harbour.tiles = await playTiles(view, ['s1', 's2', 's6', 's4', 's5', 's3', 's7', 's8'].slice(0, tiles));
} else {
  view.setSailSource('s1', prog);
  view.setSailSource('s3', still, { stale: true, ageMs: 12000 });
}

let lastRaf = 0;
function loop(now) {
  if (lastRaf) perf.raf.push(now - lastRaf);
  lastRaf = now;
  drawProgram(now / 1000);
  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

if (q.get('focus') === '1') setTimeout(() => view.focusSail('s1'), 800);
window.__harbour.focus = (id = 's1') => view.focusSail(id);
window.__harbour.helm = () => view.focusSail(null);
window.__harbour.p95 = (arr) => { const a = [...arr].sort((x, y) => x - y); return a[Math.floor(a.length * 0.95)] ?? null; };
