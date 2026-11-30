// The hotbar: the one ship-control surface, bottom centre, on every device. A status strip over a
// row of slots. At the helm the slots are the BINDINGS slots (controls.js); at a desktop the row
// becomes Return to ship, the sticky modifiers, the key palette, the on-screen keyboard and the
// input chip. The bar only draws and reports presses; controls.js decides what a press does.
//
// createHotbar({ root, bindings, hint, press })
//   bindings  the BINDINGS slots in order
//   hint      (binding) => its key hint text
//   press     (id, down, how) => called on slot press and release; how is 'pointer' | 'click'
//   returns   { el, deskRow, menu, toast(msg), shake(id), mark(id, cls, on), helm(state), nav(nav), desk(info),
//               relabel(), setMode('helm' | 'desk'), closeMenu() }

const COMPASS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
const point = deg => COMPASS[Math.round(deg / 22.5) % 16];
// Heading 0 points along +z (chart south) and grows toward +x (east); compass bearings grow
// clockwise from north.
const bearing = rad => ((180 - rad * 180 / Math.PI) % 360 + 360) % 360;
const KNOTS = 1.943844;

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

  // ---- status strip ----
  const state = el('span', { class: 'hb-state' });
  const heading = el('span', { class: 'hb-num' });
  const speed = el('span', { class: 'hb-num' });
  const wind = el('span', { class: 'hb-num hb-wind' });
  const waypoint = el('span', { class: 'hb-way' });
  const courseX = el('button', { class: 'hb-x', type: 'button', 'aria-label': 'Cancel course', title: 'Cancel course', text: '✕' });
  const course = el('span', { class: 'hb-course', hidden: true }, [el('span', { text: '⟶ course' }), courseX]);
  const deskWho = el('span', { class: 'hb-who' });
  const deskLive = el('span', { class: 'hb-num' });
  const strip = el('div', { class: 'hb-strip', role: 'status', 'aria-live': 'off' },
    [state, heading, speed, wind, waypoint, course, deskWho, deskLive]);

  // ---- helm slots ----
  const slots = new Map();
  const row = el('div', { class: 'hb-row', role: 'toolbar', 'aria-label': 'Ship controls' });
  bindings.forEach((b, i) => {
    const meter = b.meter ? el('span', { class: 'hb-meter', 'aria-hidden': 'true' }, [el('i')]) : null;
    const node = el('button', {
      class: `hb-slot${b.wide ? ' hb-wide' : ''}${b.gap ? ' hb-gap' : ''}`, type: 'button', 'data-slot': b.id,
      'aria-keyshortcuts': b.codes.join(' '),
    }, [el('span', { class: 'hb-icon', 'aria-hidden': 'true', text: b.icon }), el('span', { class: 'hb-label', text: b.label }),
      el('kbd', { class: 'hb-key' }), ...(meter ? [meter] : [])]);
    node.dataset.n = String(i + 1);
    slots.set(b.id, { b, node, label: node.querySelector('.hb-label'), key: node.querySelector('kbd'), meter });
    row.append(node);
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

  // ---- overflow ----
  const more = el('button', { class: 'hb-slot hb-more', type: 'button', 'aria-haspopup': 'true', 'aria-expanded': 'false',
    'aria-label': 'More controls', title: 'More' }, [el('span', { class: 'hb-icon', 'aria-hidden': 'true', text: '⋯' }),
    el('span', { class: 'hb-label', text: 'More' })]);
  const narrow = el('div', { class: 'hb-narrow' });
  for (const b of bindings.filter(b => b.wide)) {
    const item = el('button', { class: 'hv-btn', type: 'button', 'data-menu': b.id }, [`${b.icon} `, el('span', { text: b.label })]);
    item.addEventListener('click', () => { closeMenu(); press(b.id, true, 'click'); });
    narrow.append(item);
  }
  const menu = el('div', { class: 'hb-menu', role: 'group', 'aria-label': 'More controls', hidden: true }, [narrow]);
  row.append(more);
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

  // ---- desktop row (filled by controls.js) ----
  const deskRow = el('div', { class: 'hb-row hb-desk', role: 'toolbar', 'aria-label': 'Desktop keys', hidden: true });

  const toastNode = el('div', { class: 'hb-toast', role: 'status', hidden: true });
  const bar = el('div', { class: 'hv-hotbar' }, [toastNode, menu, el('div', { class: 'hb-card' }, [strip, row, deskRow])]);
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
    s.node.title = tip || `${s.b.label} (${hint(s.b)})`;
  }

  // Page state: { anchored, moored, canMoor, sheet, course, desk: { ok, reason }, waypoint }
  function helm(st) {
    helmState = st;
    const blocked = st.moored ? 'Cast off first' : st.anchored ? 'Weigh anchor first' : '';
    for (const s of slots.values()) {
      if (s.b.helm) {
        s.node.classList.toggle('blocked', !!blocked);
        setTip(s, blocked ? `${s.b.label}: ${blocked}` : null);
      }
    }
    const anchor = slots.get('anchor');
    if (anchor) {
      anchor.node.classList.toggle('on', !!st.anchored && !st.moored);
      anchor.node.setAttribute('aria-pressed', String(!!st.anchored && !st.moored));
      anchor.node.classList.toggle('blocked', !!st.moored);
      setText(anchor.label, st.anchored && !st.moored ? 'Weigh' : 'Anchor');
      setTip(anchor, st.moored ? 'Anchor: Cast off first' : st.anchored ? 'Weigh anchor' : 'Drop anchor');
    }
    const moor = slots.get('moor');
    if (moor) {
      setText(moor.label, st.moored ? 'Cast off' : 'Moor');
      const off = !st.moored && !st.canMoor;
      moor.node.classList.toggle('blocked', off);
      moor.node.setAttribute('aria-disabled', String(off));
      setTip(moor, off ? 'Reach a free lighthouse ring' : st.moored ? 'Cast off' : 'Moor at this ring');
    }
    const desk = slots.get('desk');
    if (desk) {
      const off = st.desk && !st.desk.ok;
      desk.node.classList.toggle('blocked', !!off);
      desk.node.setAttribute('aria-disabled', String(!!off));
      setTip(desk, off ? st.desk.reason : 'Open your desktop');
    }
    for (const id of ['ease', 'haul']) {
      const s = slots.get(id);
      if (!s?.meter) continue;
      const auto = !(st.sheet >= 0);
      s.meter.classList.toggle('auto', auto);
      s.meter.firstChild.style.width = auto ? '' : `${st.sheet}%`;
      s.meter.dataset.text = auto ? 'AUTO' : `${Math.round(st.sheet)}%`;
    }
    course.hidden = mode === 'desk' || !st.course;
    setText(waypoint, st.waypoint ?? '');
    waypoint.hidden = mode === 'desk' || !st.waypoint;
    paintState();
  }
  function paintState() {
    const st = helmState;
    const text = mode === 'desk' ? 'AT DESK' : st.moored ? 'MOORED' : st.anchored ? 'ANCHORED' : 'UNDER SAIL';
    setText(state, `● ${text}`);
    state.dataset.state = text.toLowerCase().replace(' ', '-');
  }

  // Renderer state, every frame: { heading, vx, vz, wind: { dir, speed } }
  function nav(n) {
    if (mode !== 'helm' || !n) return;
    const h = Math.round(bearing(n.heading));
    setText(heading, `${String(h).padStart(3, '0')}° ${point(h)}`);
    setText(speed, `${(Math.hypot(n.vx, n.vz) * KNOTS).toFixed(1)} kn`);
    if (n.wind) {
      const from = (bearing(n.wind.dir) + 180) % 360;
      setText(wind, `wind ${point(from)} ${Math.round(n.wind.speed)}`);
      wind.title = `Wind from ${Math.round(from)}° at ${n.wind.speed.toFixed(1)} m/s`;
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
    for (const n of [heading, speed, wind]) n.hidden = m === 'desk';
    waypoint.hidden = m === 'desk' || !helmState.waypoint;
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
