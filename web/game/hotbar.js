// The hotbar: the one ship-control surface, bottom centre, on every device. One light card in the
// sail's canvas colour: a status line (what the ship is doing, heading, speed, wind), then the helm
// in three weights: steering and trim as paired controls, the anchor (or mooring) as the one main
// action, and the occasional tools (moor, desk, spyglass, horn) as quiet icons. Whatever the
// ship's state makes the next move (weigh anchor, moor here, cast off) is filled in the accent.
// At a desktop the row becomes Return to ship, the sticky modifiers, the key palette, the
// on-screen keyboard and the input chip. The bar only draws and reports presses; controls.js
// decides what a press does.
//
// createHotbar({ root, bindings, hint, press })
//   bindings  the BINDINGS slots in order; `group` is 'steer' | 'trim' | 'main' | 'tool'
//   hint      (binding) => its key hint text
//   press     (id, down, how) => called on slot press and release; how is 'pointer' | 'click'
//   returns   { el, deskRow, menu, toast(msg), shake(id), mark(id, cls, on), helm(state), nav(nav), desk(info),
//               relabel(), setMode('helm' | 'desk'), closeMenu() }
import { icon } from './icons.js';

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const point = deg => COMPASS[Math.round(deg / 22.5) % 16];
// Heading 0 points along +z (chart south) and grows toward +x (east); compass bearings grow
// clockwise from north.
const bearing = rad => ((180 - rad * 180 / Math.PI) % 360 + 360) % 360;
const KNOTS = 1.943844;
const STATE_TEXT = { 'under-sail': 'Under sail', anchored: 'At anchor', moored: 'Moored', 'at-desk': 'At desk' };

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) e.append(c);
  return e;
}

export function createHotbar({ root, bindings, hint, press }) {
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./hotbar.css', import.meta.url).href });

  // ---- status line ----
  const stateText = el('span', { class: 'hb-state-text' });
  const state = el('span', { class: 'hb-state' }, [el('i', { class: 'hb-dot', 'aria-hidden': 'true' }), stateText]);
  const headingN = el('b');
  const headingP = el('span', { class: 'hb-unit' });
  const heading = el('span', { class: 'hb-read hb-heading' }, [headingN, headingP]);
  const speedN = el('b');
  const speed = el('span', { class: 'hb-read hb-speed' }, [speedN, el('span', { class: 'hb-unit', text: 'kn' })]);
  const windArrow = icon('wind', 'ic hb-wind-arrow');
  const windN = el('b');
  const windP = el('span', { class: 'hb-unit' });
  const wind = el('span', { class: 'hb-read hb-wind' }, [windArrow, windP, windN]);
  const waypoint = el('span', { class: 'hb-way' });
  const courseX = el('button', { class: 'hb-x', type: 'button', 'aria-label': 'Cancel course', title: 'Cancel course' }, [icon('close')]);
  const course = el('span', { class: 'hb-course', hidden: true }, [icon('course'), el('span', { text: 'Holding course' }), courseX]);
  const deskWho = el('span', { class: 'hb-who' });
  const deskLive = el('span', { class: 'hb-live' });
  const readings = el('span', { class: 'hb-readings' }, [heading, speed, wind]);
  const strip = el('div', { class: 'hb-strip', role: 'status', 'aria-live': 'off' },
    [state, readings, course, waypoint, deskWho, deskLive]);

  // ---- helm row ----
  const slots = new Map();
  const groups = {
    steer: el('div', { class: 'hb-pair hb-steer-pair', role: 'group', 'aria-label': 'Steer' }),
    trim: el('div', { class: 'hb-pair hb-trim-pair', role: 'group', 'aria-label': 'Sail trim' }),
    main: el('div', { class: 'hb-main' }),
    tool: el('div', { class: 'hb-tools', role: 'group', 'aria-label': 'Tools' }),
  };
  const gaugeText = el('span', { class: 'hb-gauge-text' });
  const gaugeFill = el('i');
  const gauge = el('span', { class: 'hb-gauge', title: 'Sail trim. Double-tap Ease or Haul for automatic trim.' },
    [gaugeText, el('span', { class: 'hb-gauge-bar', 'aria-hidden': 'true' }, [gaugeFill])]);
  bindings.forEach((b, i) => {
    const label = el('span', { class: 'hb-label', text: b.label });
    const node = el('button', {
      class: `hb-slot hb-${b.group}`, type: 'button', 'data-slot': b.id, 'aria-keyshortcuts': b.codes.join(' '),
    }, [icon(b.id), label, el('kbd', { class: 'hb-key' })]);
    if (b.group === 'tool') node.setAttribute('aria-label', b.label);
    node.dataset.n = String(i + 1);
    slots.set(b.id, { b, node, label, key: node.querySelector('kbd') });
    if (b.id === 'haul') groups.trim.append(gauge);
    groups[b.group].append(node);
    if (b.hold) {
      node.addEventListener('pointerdown', e => {
        if (e.button) return;
        e.preventDefault();
        node.setPointerCapture?.(e.pointerId);
        node.classList.add('down');
        press(b.id, true, 'pointer');
      });
      const up = () => { if (node.classList.contains('down')) { node.classList.remove('down'); press(b.id, false, 'pointer'); } };
      node.addEventListener('pointerup', up);
      node.addEventListener('pointercancel', up);
      node.addEventListener('lostpointercapture', up);
      // Keyboard activation of a focused hold slot is one short press.
      node.addEventListener('click', e => { if (e.detail === 0) { press(b.id, true, 'click'); setTimeout(() => press(b.id, false, 'click'), 250); } });
    } else {
      node.addEventListener('click', () => press(b.id, true, 'click'));
    }
  });
  // The anchor's label names the next move: "Anchor", or "Weigh anchor" while it holds.
  const anchorVerb = el('span', { class: 'hb-verb' });
  const anchorNoun = el('span', { class: 'hb-noun', text: 'anchor' });
  slots.get('anchor')?.label.replaceChildren(anchorVerb, anchorNoun);

  // ---- overflow ----
  const more = el('button', { class: 'hb-slot hb-tool hb-more', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false',
    'aria-label': 'More controls', title: 'More' }, [icon('more'), el('span', { class: 'hb-label', text: 'More' })]);
  groups.tool.append(more);
  // On phones the tools (and, when mooring takes its place, the anchor) live in this menu.
  const narrow = el('div', { class: 'hb-narrow' });
  for (const b of bindings.filter(b => b.group === 'tool' || b.group === 'main')) {
    const item = el('button', { class: 'hb-item', type: 'button', 'data-menu': b.id },
      [icon(b.id), el('span', { text: b.label })]);
    item.addEventListener('click', () => { closeMenu(); press(b.id, true, 'click'); });
    narrow.append(item);
  }
  const menu = el('div', { class: 'hb-menu', role: 'group', 'aria-label': 'More controls', hidden: true }, [narrow]);
  function closeMenu() {
    if (menu.hidden) return false;
    menu.hidden = true;
    more.setAttribute('aria-expanded', 'false');
    return true;
  }
  more.addEventListener('click', () => {
    menu.hidden = !menu.hidden;
    more.setAttribute('aria-expanded', String(!menu.hidden));
  });
  // The press that closes the menu stops there, so it never also steers or sets a course.
  function onOutside(e) {
    if (menu.hidden || menu.contains(e.target) || more.contains(e.target)) return;
    closeMenu();
    e.stopPropagation();
    e.preventDefault();
  }
  window.addEventListener('pointerdown', onOutside, true);

  const row = el('div', { class: 'hb-row', role: 'toolbar', 'aria-label': 'Ship controls' },
    [groups.steer, groups.trim, groups.main, groups.tool]);
  // ---- desktop row (filled by controls.js) ----
  const deskRow = el('div', { class: 'hb-row hb-desk', role: 'toolbar', 'aria-label': 'Desktop keys', hidden: true });

  const toastNode = el('div', { class: 'hb-toast', role: 'status', hidden: true });
  const card = el('div', { class: 'hb-card' }, [strip, row, deskRow]);
  const bar = el('div', { class: 'hv-hotbar' }, [toastNode, menu, card]);
  root.append(sheet, bar);

  let toastTimer = 0;
  function toast(msg) {
    toastNode.textContent = msg;
    toastNode.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastNode.hidden = true; }, 2200);
  }
  function shake(id) {
    const node = slots.get(id)?.node;
    if (!node) return;
    node.classList.remove('shake');
    void node.offsetWidth;
    node.classList.add('shake');
  }
  function mark(id, cls, on) {
    const node = slots.get(id)?.node;
    if (!node) return;
    node.classList.toggle(cls, on);
    if (cls === 'on') node.setAttribute('aria-pressed', String(on));
  }
  function relabel() {
    for (const s of slots.values()) {
      s.key.textContent = hint(s.b);
      setTip(s, s.node.dataset.tip || null);
    }
  }

  let mode = 'helm';
  let helmState = {};
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
  function setTip(s, tip) {
    s.node.dataset.tip = tip ?? '';
    s.node.title = `${tip || s.b.does} (${hint(s.b)})`;
  }
  function setOff(s, off) {
    s.node.classList.toggle('blocked', off);
    s.node.setAttribute('aria-disabled', String(off));
  }

  // Page state: { anchored, moored, canMoor, sheet, course, desk: { ok, reason }, waypoint }
  function helm(st) {
    helmState = st;
    const blocked = st.moored ? 'Cast off first' : st.anchored ? 'Weigh anchor first' : '';
    for (const s of slots.values()) {
      if (s.b.helm) {
        setOff(s, !!blocked);
        setTip(s, blocked ? `${s.b.label}: ${blocked}` : null);
      }
    }
    const holding = !!st.anchored && !st.moored;
    const anchor = slots.get('anchor');
    if (anchor) {
      anchor.node.classList.toggle('on', holding);
      anchor.node.setAttribute('aria-pressed', String(holding));
      setOff(anchor, !!st.moored);
      setText(anchorVerb, holding ? 'Weigh' : 'Anchor');
      anchorNoun.hidden = !holding;
      setTip(anchor, st.moored ? 'Anchor: Cast off first' : holding ? 'Weigh anchor' : 'Drop anchor');
    }
    const moor = slots.get('moor');
    if (moor) {
      setText(moor.label, st.moored ? 'Cast off' : 'Moor here');
      const off = !st.moored && !st.canMoor;
      setOff(moor, off);
      moor.node.setAttribute('aria-label', st.moored ? 'Cast off' : 'Moor');
      setTip(moor, off ? 'Moor: reach a free lighthouse ring' : st.moored ? 'Cast off' : 'Moor at this ring');
    }
    // Mooring is the next move at a free ring and while moored: it steps forward in the accent.
    bar.dataset.moor = st.moored || st.canMoor ? 'lit' : '';
    moor?.node.classList.toggle('lit', !!(st.moored || st.canMoor));
    for (const item of narrow.children) {
      if (item.dataset.menu === 'moor') item.lastChild.textContent = st.moored ? 'Cast off' : 'Moor';
      if (item.dataset.menu === 'anchor') item.lastChild.textContent = holding ? 'Weigh anchor' : 'Anchor';
    }
    const desk = slots.get('desk');
    if (desk) {
      const off = !!(st.desk && !st.desk.ok);
      setOff(desk, off);
      setTip(desk, off ? `Desk: ${st.desk.reason}` : 'Open your desktop');
    }
    const auto = !(st.sheet >= 0);
    gauge.classList.toggle('auto', auto);
    gaugeFill.style.width = auto ? '' : `${st.sheet}%`;
    // Phones draw the same reading as a bar under the pair.
    groups.trim.style.setProperty('--trim-bar', auto ? 'repeating-linear-gradient(90deg,var(--hud-sea) 0 4px,transparent 4px 6px)'
      : `linear-gradient(90deg,var(--hud-ink-2) ${st.sheet}%,rgba(42,36,64,.12) ${st.sheet}%)`);
    setText(gaugeText, auto ? 'Auto' : `${Math.round(st.sheet)}%`);
    gauge.setAttribute('aria-label', auto ? 'Sail trim: automatic' : `Sail trim: ${Math.round(st.sheet)}%`);
    course.hidden = mode === 'desk' || !st.course;
    setText(waypoint, st.waypoint ?? '');
    waypoint.hidden = mode === 'desk' || !st.waypoint || !!st.course;
    paintState();
  }
  function paintState() {
    const st = helmState;
    const key = mode === 'desk' ? 'at-desk' : st.moored ? 'moored' : st.anchored ? 'anchored' : 'under-sail';
    // The chart's edge is turning the ship (sailing.edge_turn): say so in place of the state.
    setText(stateText, key === 'under-sail' && st.edge ? 'Edge of the chart — turning back' : STATE_TEXT[key]);
    state.dataset.state = key;
    card.dataset.state = key;
  }

  // Renderer state, every frame: { heading, vx, vz, wind: { dir, speed } }. Text and the arrow
  // change only when their rounded value does.
  let windTurn = null;
  function nav(n) {
    if (mode !== 'helm' || !n) return;
    const h = Math.round(bearing(n.heading));
    setText(headingN, `${String(h % 360).padStart(3, '0')}°`);
    setText(headingP, point(h));
    setText(speedN, (Math.hypot(n.vx, n.vz) * KNOTS).toFixed(1));
    if (n.wind) {
      const from = (bearing(n.wind.dir) + 180) % 360;
      setText(windP, point(from));
      setText(windN, String(Math.round(n.wind.speed)));
      // The arrow shows where the wind blows relative to the bow, which is up on screen.
      const turn = Math.round((bearing(n.wind.dir) - h + 360) % 360);
      if (turn !== windTurn) {
        windTurn = turn;
        windArrow.style.transform = `rotate(${turn}deg)`;
        wind.title = `Wind from ${point(from)} (${Math.round(from)}°) at ${n.wind.speed.toFixed(1)} m/s. The arrow shows it against your bow.`;
      }
    }
  }
  // Focused desktop: { who, live }
  function desk(info) {
    setText(deskWho, info.who);
    setText(deskLive, info.live);
    deskLive.classList.toggle('stale', !!info.stale);
  }
  function setMode(m) {
    mode = m;
    closeMenu();
    bar.classList.toggle('desk', m === 'desk');
    row.hidden = m === 'desk';
    deskRow.hidden = m !== 'desk';
    readings.hidden = m === 'desk';
    waypoint.hidden = m === 'desk' || !helmState.waypoint || !!helmState.course;
    course.hidden = m === 'desk' || !helmState.course;
    deskWho.hidden = deskLive.hidden = m !== 'desk';
    paintState();
  }

  courseX.addEventListener('click', () => press('course-cancel', true, 'click'));
  relabel();
  setMode('helm');
  helm({});

  return {
    el: bar, deskRow, menu, toast, shake, mark, helm, nav, desk, relabel, setMode, closeMenu,
    dispose() {
      window.removeEventListener('pointerdown', onOutside, true);
      clearTimeout(toastTimer);
      bar.remove();
      sheet.remove();
    },
  };
}
