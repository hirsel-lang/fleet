// Minimal bottom bar: a quiet sailing hint on desktop, touch directional controls on touch
// devices, an Open desktop button when your desktop is live, and the focus-mode desktop bar.
import { icon } from './icons.js';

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

const PAD_DIRS = [
  ['left', 'left', 'Turn left'],
  ['forward', 'up', 'Sail forward'],
  ['back', 'down', 'Slow down or reverse'],
  ['right', 'right', 'Turn right'],
];

export function createHotbar({ root, press }) {
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./hotbar.css', import.meta.url).href });

  // ---- focus-mode status strip (only shown while focused on a desktop) ----
  const deskWho = el('span', { class: 'hb-who' });
  const deskLive = el('span', { class: 'hb-live' });
  const strip = el('div', { class: 'hb-strip', role: 'status', 'aria-live': 'off', hidden: true },
    [deskWho, deskLive]);

  // ---- helm bar ----
  const hint = el('span', { class: 'hb-hint' }, [
    el('span', { class: 'hb-keys', 'aria-hidden': 'true' },
      ['W', 'A', 'S', 'D'].map(k => el('kbd', { text: k }))),
    el('span', { text: '/ Arrows to sail' }),
  ]);
  const edge = el('span', { class: 'hb-edge', hidden: true, text: 'Edge of the sea — turning back' });
  const courseX = el('button', { class: 'hb-x', type: 'button', 'aria-label': 'Stop autopilot', title: 'Stop' }, [icon('close')]);
  const course = el('span', { class: 'hb-course', hidden: true }, [el('span', { text: 'Sailing to point' }), courseX]);

  // Touch directional pad (shown on touch / small screens).
  const slots = new Map();
  const pad = el('div', { class: 'hb-pad', role: 'group', 'aria-label': 'Sail controls' });
  for (const [id, glyph, label] of PAD_DIRS) {
    const node = el('button', {
      class: 'hb-dir', type: 'button', 'data-slot': id, 'aria-label': label, title: label,
    }, [icon(glyph)]);
    slots.set(id, node);
    node.addEventListener('pointerdown', e => {
      if (e.button) return;
      e.preventDefault();
      node.setPointerCapture?.(e.pointerId);
      node.classList.add('down');
      press(id, true, 'pointer');
    });
    const up = () => {
      if (node.classList.contains('down')) {
        node.classList.remove('down');
        press(id, false, 'pointer');
      }
    };
    node.addEventListener('pointerup', up);
    node.addEventListener('pointercancel', up);
    node.addEventListener('lostpointercapture', up);
    node.addEventListener('click', e => {
      if (e.detail === 0) {
        press(id, true, 'click');
        setTimeout(() => press(id, false, 'click'), 250);
      }
    });
    pad.append(node);
  }

  const deskBtn = el('button', {
    class: 'hb-desk-open', type: 'button', 'data-slot': 'desk', hidden: true,
    title: 'Open your desktop (Enter)',
  }, [icon('desk'), el('span', { text: 'Open desktop' })]);
  deskBtn.addEventListener('click', () => press('desk', true, 'click'));
  slots.set('desk', deskBtn);

  const hornBtn = el('button', {
    class: 'hb-horn', type: 'button', 'data-slot': 'horn', 'aria-label': 'Sound the horn', title: 'Horn (H)',
  }, [icon('horn')]);
  hornBtn.addEventListener('click', () => press('horn', true, 'click'));
  slots.set('horn', hornBtn);

  const row = el('div', { class: 'hb-row', role: 'toolbar', 'aria-label': 'Ship controls' },
    [hint, edge, course, pad, deskBtn, hornBtn]);

  // ---- desktop row (filled by controls.js) ----
  const deskRow = el('div', { class: 'hb-row hb-desk', role: 'toolbar', 'aria-label': 'Desktop controls', hidden: true });

  const toastNode = el('div', { class: 'hb-toast', role: 'status', hidden: true });
  const card = el('div', { class: 'hb-card' }, [strip, row, deskRow]);
  const bar = el('div', { class: 'hv-hotbar' }, [toastNode, card]);
  root.append(sheet, bar);

  let toastTimer = 0;
  function toast(msg) {
    toastNode.textContent = msg;
    toastNode.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastNode.hidden = true; }, 2200);
  }
  function mark(id, cls, on) {
    const node = slots.get(id);
    if (!node) return;
    if (node.classList.contains(cls) !== !!on) node.classList.toggle(cls, !!on);
    if (cls === 'on') {
      const val = String(!!on);
      if (node.getAttribute('aria-pressed') !== val) node.setAttribute('aria-pressed', val);
    }
  }

  let mode = 'helm';
  let helmState = {};
  function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
  function setHidden(node, hidden) { if (node.hidden !== hidden) node.hidden = hidden; }

  function helm(st) {
    helmState = st || {};
    const inDesk = mode === 'desk';
    const hasCourse = !!helmState.course;
    const atEdge = !!helmState.edge;
    setHidden(deskBtn, inDesk || !helmState.desk?.ok);
    setHidden(course, inDesk || !hasCourse);
    setHidden(edge, inDesk || hasCourse || !atEdge);
    setHidden(hint, inDesk || hasCourse || atEdge);
  }

  function desk(info) {
    setText(deskWho, info.who);
    setText(deskLive, info.live);
    const stale = !!info.stale;
    if (deskLive.classList.contains('stale') !== stale) deskLive.classList.toggle('stale', stale);
  }

  function setMode(m) {
    mode = m;
    const inDesk = m === 'desk';
    bar.classList.toggle('desk', inDesk);
    strip.hidden = !inDesk;
    row.hidden = inDesk;
    deskRow.hidden = !inDesk;
    helm(helmState);
  }

  courseX.addEventListener('click', () => press('course-cancel', true, 'click'));
  setMode('helm');

  return {
    el: bar, deskRow, toast, mark, helm, desk, setMode,
    dispose() {
      clearTimeout(toastTimer);
      bar.remove();
      sheet.remove();
    },
  };
}
