// Minimap: a small 2D chart in the HUD's bottom-left corner. It shows the islands at their real
// footprint, the lighthouse harbour with its quay and berths, every ship the scene knows (yours
// white, on top, with a cone where the camera looks), the captain's name on hover or tap, and the
// wind. On its own timer, outside the render frame, it reads the renderer's smoothed ship state and
// camera at most 15 times a second and hands the paint to the HUD worker, which draws the chart on
// the canvas's OffscreenCanvas (chart.js).
//
// World frame (the renderer's): metres, y up, heading 0 along +z and increasing toward +x.
// The chart is a top-down view of that frame centred on your ship: +x to the right and -z up
// (north). Heading-up turns it so your heading points up.
//
// createMinimap({ root, worker, isles, moorings, land, bound, ships, wind, camera, hidden })
//   worker    the HUD worker (hud-worker.js)
//   isles     [{ x, z, r }] — the first is the lighthouse island; r is the radius the water
//             shader rings its shallows from
//   moorings  [[x, z]] — the lighthouse berths
//   land      the harbour mesh the renderer draws (CEL_STRIDE floats per vertex, triangles); the
//             coastlines are baked from it once
//   bound     half-width of the square ocean in metres
//   ships     () => iterable of { x, z, heading, hue: [r, g, b], data: { isSelf, owner, id } }
//   wind      () => { dir, speed } (dir: radians the wind blows toward)
//   camera    () => { eye, at, fov, aspect } — the renderer's camera
//   hidden    () => true while the chart should stay out of the way (focus mode)
import { bakeCoast, chartView, toChart, shipLen, hex } from './chart.js';

const STORE = 'fleet.minimap';
const MIN_MS = 100;

function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (s && typeof s.show === 'boolean' && typeof s.headingUp === 'boolean') return s;
  } catch {}
  return { show: true, headingUp: false };
}

const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function createMinimap({ root, worker, isles, land, bound, ships, wind, camera = () => null, hidden = () => false }) {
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
  const offscreen = canvas.transferControlToOffscreen();
  worker.postMessage({ chart: offscreen, coast: bakeCoast(land, isles), isles, bound }, [offscreen]);
  // Sit above the hotbar whenever the two would share a column (it spans phones).
  const BASE = 16, GAP = 10;
  function dodge() {
    const bar = root.querySelector('.hv-hotbar');
    box.style.bottom = '';
    if (!bar) return;
    const a = bar.getBoundingClientRect(), m = box.getBoundingClientRect();
    if (a.left < m.right && m.left < a.right) box.style.bottom = `${innerHeight - a.top + GAP}px`;
  }
  const watch = new ResizeObserver(dodge);
  watch.observe(root);
  const bar0 = root.querySelector('.hv-hotbar');
  if (bar0) watch.observe(bar0);

  // The chart's CSS width, kept by an observer so painting never reads layout.
  let css = 0;
  const sized = new ResizeObserver(([e]) => { css = e.contentRect.width; post(); });
  sized.observe(canvas);

  let shown = null, marks = [], pointer = null, pinned = null, label = '', painted = '';

  function save() { try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch {} }
  function changed() {
    save();
    for (const cb of listeners) cb({ ...settings });
    tick();
  }

  // Work out the view and where each ship sits, then hand the paint to the worker.
  function post() {
    if (!shown || !css) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const size = Math.max(1, Math.round(css * dpr));
    const list = [...ships()];
    const me = list.find((s) => s.data.isSelf);
    const view = chartView(size, me, settings.headingUp);
    const len = shipLen(size, dpr);
    const inset = len + 2 * dpr;
    const clampChart = ([x, y]) => [Math.min(size - inset, Math.max(inset, x)), Math.min(size - inset, Math.max(inset, y))];
    const others = [];
    marks = [];
    for (const st of list) {
      if (st === me) continue;
      const [x, y] = clampChart(toChart(view, st.x, st.z));
      others.push({ x, y, heading: st.heading, fill: hex(st.hue) });
      marks.push({ x: x / dpr, y: y / dpr, key: st.data.id, name: st.data.owner ?? String(st.data.id), self: false });
    }
    let self = null;
    if (me) {
      const [x, y] = clampChart(toChart(view, me.x, me.z));
      self = { x, y, heading: me.heading };
      marks.push({ x: x / dpr, y: y / dpr, key: me.data.id, name: me.data.owner ?? 'You', self: true });
    }
    const c = camera();
    const w = wind();
    const camYaw = c && c.eye ? Math.round(Math.atan2(c.at[0] - c.eye[0], c.at[2] - c.eye[2]) * 100) : 0;
    let key = `${size}|${dpr}|${settings.headingUp ? 1 : 0}|${Math.round(view.cx * 10)},${Math.round(view.cz * 10)},${Math.round(view.rot * 100)}|${camYaw}|${Math.round(w.dir * 100)}|${others.length}`;
    if (self) key += `|S${Math.round(self.x)},${Math.round(self.y)},${Math.round(self.heading * 100)}`;
    for (let i = 0; i < others.length; i++) {
      const p = others[i];
      key += `|${Math.round(p.x)},${Math.round(p.y)},${Math.round(p.heading * 50)}`;
    }
    // The chart is repainted only when what it shows has changed.
    if (key !== painted) {
      painted = key;
      const paint = { size, dpr, view, ships: others, self, headingUp: settings.headingUp,
        cam: c && c.eye ? { eye: c.eye.slice(), at: c.at.slice(), fov: c.fov, aspect: c.aspect } : null,
        wind: { dir: w.dir, speed: w.speed } };
      worker.postMessage({ paint });
    }
    const next = `Minimap, ${settings.headingUp ? 'heading up' : 'north up'}: ${list.length} ship${list.length === 1 ? '' : 's'}`;
    if (next !== label) canvas.setAttribute('aria-label', label = next);
    refreshTip();
  }

  function tick() {
    const want = settings.show && !hidden();
    if (want !== shown) {
      shown = want;
      if (box.hidden !== !want) box.hidden = !want;
      if (want) dodge(); else { pinned = null; pointer = null; if (!tip.hidden) tip.hidden = true; }
    }
    post();
  }
  const timer = setInterval(tick, MIN_MS);
  tick();

  function nearest(x, y, reach) {
    let best = null, bd = reach;
    for (const m of marks) {
      const d = Math.hypot(m.x - x, m.y - y);
      // Your own ship wins ties so it stays easy to name when others crowd it.
      if (d < bd || (m.self && d <= bd + 2)) { bd = d; best = m; }
    }
    return best;
  }
  // A tapped ship keeps its name until the next tap elsewhere; otherwise the mouse names the
  // ship under it. The tag follows the ship as the chart redraws.
  function refreshTip() {
    let m = pinned != null ? marks.find((k) => k.key === pinned) : null;
    if (!m && pointer) m = nearest(pointer.x, pointer.y, 12);
    if (!m) { if (!tip.hidden) tip.hidden = true; return; }
    const text = m.self ? `${m.name} (you)` : m.name;
    if (tip.textContent !== text) tip.textContent = text;
    if (tip.hidden) tip.hidden = false;
    // Keep the tag on screen when the ship sits near the chart's left edge.
    const left = `${canvas.clientLeft + Math.max(m.x, tip.offsetWidth / 2 - 12)}px`;
    const top = `${canvas.clientTop + m.y}px`;
    if (tip.style.left !== left) tip.style.left = left;
    if (tip.style.top !== top) tip.style.top = top;
  }
  // Pointer position in the chart's content box (inside the border), in CSS pixels.
  const local = (e) => {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left - canvas.clientLeft, y: e.clientY - r.top - canvas.clientTop };
  };
  canvas.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') { pointer = local(e); refreshTip(); } });
  canvas.addEventListener('pointerleave', () => { pointer = null; refreshTip(); });
  canvas.addEventListener('pointerdown', (e) => {
    const p = local(e);
    pinned = nearest(p.x, p.y, 18)?.key ?? null;
    refreshTip();
    e.stopPropagation();
  });
  // The press that clears a pinned name stops there: it never also sets a course.
  function onOutside(e) {
    if (pinned == null || canvas.contains(e.target)) return;
    pinned = null;
    refreshTip();
    e.stopPropagation();
    e.preventDefault();
  }
  document.addEventListener('pointerdown', onOutside, true);

  function onKey(e) {
    if (e.code !== 'KeyN' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || editable(e.target) || hidden()) return;
    settings.show = !settings.show;
    changed();
  }
  window.addEventListener('keydown', onKey);

  return {
    controls: {
      get settings() { return { ...settings }; },
      set(patch) { Object.assign(settings, patch); changed(); },
      onChange(cb) { listeners.add(cb); return () => listeners.delete(cb); },
    },
    dispose() {
      clearInterval(timer);
      sized.disconnect();
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onOutside, true);
      watch.disconnect();
      listeners.clear();
      box.remove();
      sheet.remove();
    },
  };
}
