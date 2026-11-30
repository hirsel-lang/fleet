// Minimap: a small 2D chart in the HUD's bottom-left corner. It shows the islands and the
// lighthouse harbour, every ship the scene knows (your own as a yellow arrow), the captain's
// name on hover or tap, and the wind. It reads the renderer's smoothed ship state and draws at
// most 15 times a second into one 2D canvas.
//
// World frame (the renderer's): metres, y up, heading 0 along +z and increasing toward +x.
// The chart is a top-down view of that frame: +x to the right and -z up (north). Heading-up
// centres the chart on your ship and turns it so your heading points up.
//
// createMinimap({ root, isles, moorings, bound, ships, wind, hidden, touch })
//   isles     [{ x, z, r }] — the first is the lighthouse island
//   moorings  [[x, z]] — the lighthouse berths
//   bound     half-width of the square ocean in metres
//   ships     () => iterable of { x, z, heading, hue: [r, g, b], data: { isSelf, owner, id } }
//   wind      () => { dir, speed } (dir: radians the wind blows toward)
//   hidden    () => true while the chart should stay out of the way (focus mode)
//   touch     the touch controls are showing

const STORE = 'fleet.minimap';
const MIN_MS = 1000 / 15;
// Half the chart's width in metres: north up frames every island; heading up is a closer look.
const SPAN = { north: 360, heading: 240 };
const INK = '#0E1630';
const COLORS = {
  deep: '#0B4FA8', mid: '#1877D6', shoal: '#2EC4C6', foam: '#F4FBFF', rock: '#3C4566',
  rockLit: '#5A6690', sand: '#E4CFA0', copper: '#C8763A', teal: '#2EC4C6', self: '#FFD84A',
};

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (s && typeof s.show === 'boolean' && typeof s.headingUp === 'boolean') return s;
  } catch {}
  return { show: true, headingUp: false };
}

const rgb = ([r, g, b]) => `rgb(${Math.round(r * 255)},${Math.round(g * 255)},${Math.round(b * 255)})`;
const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function createMinimap({ root, isles, moorings = [], bound, ships, wind, hidden = () => false, touch = false }) {
  const settings = load();
  const listeners = new Set();
  const sheet = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: new URL('./minimap.css', import.meta.url).href });
  const box = document.createElement('div');
  box.className = 'mm-root';
  const canvas = document.createElement('canvas');
  canvas.className = 'mm-chart';
  canvas.setAttribute('role', 'img');
  const tip = document.createElement('div');
  tip.className = 'mm-tip';
  tip.hidden = true;
  box.append(canvas, tip);
  root.append(sheet, box);
  const ctx = canvas.getContext('2d');

  // Sit above the touch bar whenever the two would share a column (it wraps on phones).
  const BASE = 16, GAP = 10;
  function dodge() {
    const bar = touch ? root.querySelector('.hv-touch:not([hidden])') : null;
    box.style.bottom = '';
    if (!bar) return;
    const a = bar.getBoundingClientRect(), m = box.getBoundingClientRect();
    if (a.left < m.right && m.left < a.right) box.style.bottom = `${BASE + a.height + GAP}px`;
  }
  const watch = new ResizeObserver(dodge);
  watch.observe(root);
  const bar0 = root.querySelector('.hv-touch');
  if (bar0) watch.observe(bar0);

  let last = -Infinity, size = 0, dpr = 1, shown = null, marks = [], tipTimer = 0, pointer = null;

  // Chart pixels for a world point under the current view.
  let view = { cx: 0, cz: 0, rot: 0, scale: 1, half: 0 };
  function toChart(x, z) {
    const dx = x - view.cx, dy = z - view.cz; // screen y down = +z
    const c = Math.cos(view.rot), s = Math.sin(view.rot);
    return [view.half + (dx * c - dy * s) * view.scale, view.half + (dx * s + dy * c) * view.scale];
  }

  function save() { try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch {} }
  function changed() {
    save();
    last = -Infinity;
    for (const cb of listeners) cb({ ...settings });
  }

  function paintCoast() {
    ctx.save();
    // Ocean, the world edge as a foam line, then shoals, rock and the lighthouse.
    ctx.fillStyle = COLORS.deep;
    ctx.fillRect(0, 0, size, size);
    const [ax, ay] = toChart(-bound, -bound), [bx, by] = toChart(bound, -bound);
    const [cx2, cy2] = toChart(bound, bound), [dx, dy] = toChart(-bound, bound);
    ctx.beginPath();
    ctx.moveTo(ax, ay); ctx.lineTo(bx, by); ctx.lineTo(cx2, cy2); ctx.lineTo(dx, dy); ctx.closePath();
    ctx.fillStyle = COLORS.mid;
    ctx.fill();
    ctx.lineWidth = 1.5 * dpr;
    ctx.setLineDash([4 * dpr, 3 * dpr]);
    ctx.strokeStyle = 'rgba(244,251,255,.55)';
    ctx.stroke();
    ctx.setLineDash([]);
    for (const isle of isles) {
      const [px, py] = toChart(isle.x, isle.z);
      ctx.beginPath();
      ctx.arc(px, py, (isle.r + 7) * view.scale + 1.5 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.shoal;
      ctx.fill();
    }
    isles.forEach((isle, i) => {
      const [px, py] = toChart(isle.x, isle.z);
      const r = Math.max(isle.r * view.scale, 2 * dpr);
      ctx.beginPath();
      ctx.arc(px, py, r, 0, Math.PI * 2);
      ctx.fillStyle = i === 0 ? COLORS.sand : COLORS.rock;
      ctx.fill();
      ctx.lineWidth = 1.2 * dpr;
      ctx.strokeStyle = INK;
      ctx.stroke();
      if (i === 0) {
        ctx.beginPath();
        ctx.arc(px, py, Math.max(2.2 * dpr, r * 0.38), 0, Math.PI * 2);
        ctx.fillStyle = COLORS.teal;
        ctx.fill();
        ctx.beginPath();
        ctx.arc(px, py, Math.max(1.2 * dpr, r * 0.18), 0, Math.PI * 2);
        ctx.fillStyle = COLORS.copper;
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(px - r * 0.25, py - r * 0.25, r * 0.45, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.rockLit;
        ctx.fill();
      }
    });
    for (const [x, z] of moorings) {
      const [px, py] = toChart(x, z);
      ctx.beginPath();
      ctx.arc(px, py, 1.6 * dpr, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.foam;
      ctx.fill();
    }
    ctx.restore();
  }

  // A hull-shaped arrow pointing along `heading` (the renderer's convention). Turning the chart by
  // `view.rot` turns a heading h into the chart direction (sin(h - rot), cos(h - rot)).
  function paintShip(px, py, heading, fill, len, edge) {
    const a = heading - view.rot;
    const fx = Math.sin(a), fy = Math.cos(a); // chart vector of the heading (y down = +z)
    const sx = -fy, sy = fx;
    ctx.beginPath();
    ctx.moveTo(px + fx * len, py + fy * len);
    ctx.lineTo(px - fx * len * 0.7 + sx * len * 0.62, py - fy * len * 0.7 + sy * len * 0.62);
    ctx.lineTo(px - fx * len * 0.35, py - fy * len * 0.35);
    ctx.lineTo(px - fx * len * 0.7 - sx * len * 0.62, py - fy * len * 0.7 - sy * len * 0.62);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.lineJoin = 'round';
    ctx.lineWidth = (edge ? 2 : 1.4) * dpr;
    ctx.strokeStyle = INK;
    ctx.stroke();
  }

  function paintWind(w) {
    // A small vane in the top-left corner: the arrow points where the wind blows.
    const r = 11 * dpr, px = 6 * dpr + r, py = 6 * dpr + r;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(14,22,48,.72)';
    ctx.fill();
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
      ctx.fillStyle = INK;
      ctx.beginPath();
      ctx.arc(nx, ny, 6.5 * dpr, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = COLORS.foam;
      ctx.fillText('N', nx, ny + 0.5 * dpr);
    }
  }

  function draw() {
    const css = canvas.clientWidth;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.max(1, Math.round(css * dpr));
    if (canvas.width !== px) { canvas.width = canvas.height = px; }
    size = px;
    const list = [...ships()];
    const self = list.find((s) => s.data.isSelf);
    view.half = size / 2;
    if (settings.headingUp && self) {
      view.cx = self.x; view.cz = self.z;
      view.rot = self.heading - Math.PI; // turns the heading to point up (-y)
    } else {
      view.cx = 0; view.cz = 0; view.rot = 0;
    }
    view.scale = size / (2 * (settings.headingUp && self ? SPAN.heading : SPAN.north));
    paintCoast();
    marks = [];
    const len = Math.max(4.5 * dpr, size * 0.03);
    const inset = len + 2 * dpr;
    for (const st of list) {
      if (st === self) continue;
      let [x, y] = toChart(st.x, st.z);
      x = Math.min(size - inset, Math.max(inset, x));
      y = Math.min(size - inset, Math.max(inset, y));
      paintShip(x, y, st.heading, rgb(st.hue), len, false);
      marks.push({ x: x / dpr, y: y / dpr, name: st.data.owner ?? String(st.data.id), self: false });
    }
    if (self) {
      let [x, y] = toChart(self.x, self.z);
      x = Math.min(size - inset, Math.max(inset, x));
      y = Math.min(size - inset, Math.max(inset, y));
      paintShip(x, y, self.heading, COLORS.self, len * 1.45, true);
      marks.push({ x: x / dpr, y: y / dpr, name: self.data.owner ?? 'You', self: true });
    }
    paintWind(wind());
    canvas.setAttribute('aria-label', `Minimap, ${settings.headingUp ? 'heading up' : 'north up'}: ${list.length} ship${list.length === 1 ? '' : 's'}`);
    if (pointer) showTip(pointer.x, pointer.y, false);
  }

  function nearest(x, y, reach) {
    let best = null, bd = reach;
    for (const m of marks) {
      const d = Math.hypot(m.x - x, m.y - y);
      if (d < bd) { bd = d; best = m; }
    }
    return best;
  }
  function showTip(x, y, sticky) {
    const m = nearest(x, y, sticky ? 18 : 12);
    if (!m) { if (!sticky && !tipTimer) tip.hidden = true; return; }
    tip.textContent = m.self ? `${m.name} (you)` : m.name;
    tip.hidden = false;
    // Keep the tag on screen when the ship sits near the chart's left edge.
    tip.style.left = `${canvas.clientLeft + Math.max(m.x, tip.offsetWidth / 2 - 12)}px`;
    tip.style.top = `${canvas.clientTop + m.y}px`;
    if (sticky) {
      clearTimeout(tipTimer);
      tipTimer = setTimeout(() => { tipTimer = 0; tip.hidden = true; }, 2500);
    }
  }
  // Pointer position in the chart's content box (inside the border), in CSS pixels.
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left - canvas.clientLeft, y: e.clientY - r.top - canvas.clientTop };
  };
  canvas.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') { pointer = local(e); showTip(pointer.x, pointer.y, false); } });
  canvas.addEventListener('pointerleave', () => { pointer = null; if (!tipTimer) tip.hidden = true; });
  canvas.addEventListener('pointerdown', (e) => { const p = local(e); showTip(p.x, p.y, true); e.stopPropagation(); });

  function onKey(e) {
    if (e.code !== 'KeyN' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || editable(e.target) || hidden()) return;
    settings.show = !settings.show;
    changed();
  }
  window.addEventListener('keydown', onKey);

  return {
    // Called from the render loop; draws only when due.
    tick(now) {
      const want = settings.show && !hidden();
      if (want !== shown) { shown = want; box.hidden = !want; last = -Infinity; if (want) dodge(); else tip.hidden = true; }
      if (!want || now - last < MIN_MS) return;
      last = now;
      draw();
    },
    controls: {
      get settings() { return { ...settings }; },
      set(patch) { Object.assign(settings, patch); changed(); },
      onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    },
    dispose() {
      window.removeEventListener('keydown', onKey);
      watch.disconnect();
      clearTimeout(tipTimer);
      listeners.clear();
      box.remove();
      sheet.remove();
    },
  };
}
