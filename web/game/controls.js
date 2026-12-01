// Helm input (keyboard, gamepad, hotbar), camera drag, and the focus-mode sail view.
// Everything leaves as intents through `emit`; nothing here talks to the network.
import { createHotbar } from './hotbar.js';
import { icon } from './icons.js';

// One table for every key the helm owns. The hotbar's slots (in order, also on 1–9), the
// Settings key list and the canvas label all read it. `helm` slots do nothing at anchor or moored;
// `group` places a slot in the hotbar (paired steer and trim, the main action, the quiet tools).
export const BINDINGS = [
  { id: 'port', label: 'Port', group: 'steer', codes: ['KeyA', 'ArrowLeft'], does: 'Steer to port', slot: true, hold: true, helm: true },
  { id: 'stbd', label: 'Stbd', group: 'steer', codes: ['KeyD', 'ArrowRight'], does: 'Steer to starboard', slot: true, hold: true, helm: true },
  { id: 'ease', label: 'Ease', group: 'trim', codes: ['KeyS', 'ArrowDown'], does: 'Ease the sail (double tap: auto trim)', slot: true, hold: true, helm: true },
  { id: 'haul', label: 'Haul', group: 'trim', codes: ['KeyW', 'ArrowUp'], does: 'Haul in the sail (double tap: auto trim)', slot: true, hold: true, helm: true },
  { id: 'anchor', label: 'Anchor', group: 'main', codes: ['Space'], does: 'Drop or weigh anchor', slot: true },
  { id: 'moor', label: 'Moor', group: 'tool', codes: ['KeyF'], does: 'Moor at a lighthouse ring, or cast off', slot: true },
  { id: 'desk', label: 'Desk', group: 'tool', codes: ['Enter', 'NumpadEnter'], does: 'Open your desktop', slot: true },
  { id: 'glass', label: 'Spyglass', group: 'tool', codes: ['KeyZ'], does: 'Spyglass', slot: true },
  { id: 'horn', label: 'Horn', group: 'tool', codes: ['KeyH'], does: 'Sound the horn', slot: true },
  { id: 'slots', text: '1 – 9', codes: [], does: 'The hotbar slots in order' },
  { id: 'return', text: '⇧ ⇧ / hold Esc', codes: [], does: 'Back to the ship from a desktop' },
  { id: 'mute', codes: ['KeyM'], does: 'Mute' },
  { id: 'map', codes: ['KeyN'], does: 'Minimap' },
  { id: 'settings', codes: ['Escape'], does: 'Settings' },
];
const SLOTS = BINDINGS.filter((b) => b.slot);
const SPECIAL = {
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Space: 'Space', Enter: 'Enter', Escape: 'Esc',
  ShiftLeft: '⇧', ShiftRight: '⇧', Tab: 'Tab',
};
let layout = null;
// The key this keyboard layout prints for a physical code, else the code's own letter.
export function keyLabel(code) {
  if (SPECIAL[code]) return SPECIAL[code];
  const printed = layout?.get(code);
  if (printed) return printed.toUpperCase();
  return code.replace(/^(Key|Digit)/, '');
}
export function keyHint(b) {
  return b.text ?? b.codes.filter((c) => !c.startsWith('Numpad')).map(keyLabel).join(' ');
}
// Codes the helm answers to: the bindings plus the slot digits.
export const HELM_CODES = new Set([...BINDINGS.flatMap((b) => b.codes), ...SLOTS.map((_, i) => `Digit${i + 1}`)]);

const MODS = [
  ['Ctrl', 'ControlLeft'],
  ['Alt', 'AltLeft'],
  ['Shift', 'ShiftLeft'],
  ['Super', 'MetaLeft'],
];
const PALETTE_KEYS = [
  ['Esc', 'Escape', 'Escape'], ['Tab', 'Tab', 'Tab'], ['←', 'ArrowLeft', 'ArrowLeft'], ['↑', 'ArrowUp', 'ArrowUp'],
  ['↓', 'ArrowDown', 'ArrowDown'], ['→', 'ArrowRight', 'ArrowRight'],
];
const isModCode = (c) => /^(Control|Alt|Shift|Meta)(Left|Right)$/.test(c);
// Characters an on-screen keyboard inserts, as [code, shifted].
const SHIFTED = '!@#$%^&*()';
const PUNCT = { '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', '\\': 'Backslash', ';': 'Semicolon',
  "'": 'Quote', '`': 'Backquote', ',': 'Comma', '.': 'Period', '/': 'Slash', ' ': 'Space', '\n': 'Enter' };
const PUNCT_SHIFT = { _: '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '~': '`', '<': ',', '>': '.', '?': '/' };
function charKey(ch) {
  if (/^[a-z]$/.test(ch)) return ['Key' + ch.toUpperCase(), false];
  if (/^[A-Z]$/.test(ch)) return ['Key' + ch, true];
  if (/^[0-9]$/.test(ch)) return ['Digit' + ch, false];
  const s = SHIFTED.indexOf(ch);
  if (s >= 0) return ['Digit' + ((s + 1) % 10), true];
  if (PUNCT[ch]) return [PUNCT[ch], false];
  if (PUNCT_SHIFT[ch]) return [PUNCT[PUNCT_SHIFT[ch]], true];
  return null;
}

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

export function createControls({ canvas, root, emit, view, horn, reducedMotion }) {
  const style = el('link', { rel: 'stylesheet', href: new URL('./controls.css', import.meta.url).href });
  const hud = el('div', { class: 'hv-root' });
  const overlay = el('canvas', { class: 'hv-overlay', 'aria-hidden': 'true' });
  const note = el('div', { class: 'hv-note', role: 'status', hidden: '' });

  // Focus view: the desktop screen; its controls live in the hotbar's desktop row.
  const screen = el('canvas', { class: 'hv-screen', tabindex: '0', role: 'application' });
  const empty = el('div', { class: 'hv-empty', hidden: '' });
  const stage = el('div', { class: 'hv-stage' }, [screen, empty]);
  const focusBox = el('div', { class: 'hv-focus', hidden: '' }, [stage]);

  hud.append(overlay, focusBox, note);
  root.append(style, hud);
  const sctx = screen.getContext('2d', { alpha: false });

  const hotbar = createHotbar({ root: hud, bindings: SLOTS, hint: keyHint, press: (id, down, how) => slotPress(id, down, how) });

  // Desktop row: Return to ship │ sticky modifiers │ key palette │ on-screen keyboard │ input.
  const returnBtn = el('button', { class: 'hv-btn hb-return', type: 'button' },
    [icon('wheel'), el('span', { text: 'Return to ship' }), el('kbd', { text: '⇧⇧ / hold Esc' })]);
  const modBtns = new Map();
  const modGroup = el('span', { class: 'hb-group', role: 'group', 'aria-label': 'Sticky modifiers' });
  for (const [label, code] of MODS) {
    const b = el('button', { class: 'hv-btn hv-key', type: 'button', 'aria-pressed': 'false', text: label, title: `Sticky ${label}: applies to the next key` });
    modBtns.set(code, b);
    modGroup.append(b);
  }
  const palBtns = [];
  const palGroup = el('span', { class: 'hb-group', role: 'group', 'aria-label': 'Keys' });
  for (const [label, code, key] of PALETTE_KEYS) {
    const b = el('button', { class: 'hv-btn hv-key', type: 'button', text: label, 'aria-label': `Send ${code}` });
    palBtns.push([b, code, key]);
    palGroup.append(b);
  }
  const typeBtn = el('button', { class: 'hv-btn hv-key', type: 'button', 'aria-label': 'Open the on-screen keyboard', title: 'Keyboard' }, [icon('keyboard')]);
  const typer = el('textarea', { class: 'hb-type', 'aria-label': 'Type into the desktop', autocapitalize: 'off', autocomplete: 'off', spellcheck: 'false' });
  // The page puts who holds the desktop's input, and the owner's grant/take-back buttons, here.
  const extra = el('span', { class: 'hv-extra' });
  const sep = () => el('span', { class: 'hb-sep', 'aria-hidden': 'true' });
  hotbar.deskRow.append(returnBtn, sep(), modGroup, sep(), palGroup, sep(), typeBtn, typer, sep(), extra);
  // The focus view and the Settings popover keep clear of the bar at whatever height it wraps to.
  const sized = new ResizeObserver(() => root.style.setProperty('--hb-h', `${hotbar.el.offsetHeight}px`));
  sized.observe(hotbar.el);

  function labelCanvas() {
    canvas.setAttribute('aria-label', `The ocean. ${SLOTS.map((b) => `${keyHint(b)}: ${b.does}`).join('. ')}. ` +
      'Click the sea to set a course.');
  }
  labelCanvas();
  navigator.keyboard?.getLayoutMap?.().then((m) => { layout = m; hotbar.relabel(); labelCanvas(); }, () => {});

  // ---- helm state ----
  // Held helm inputs by source (a key code, or a pointer or click on a slot) → binding id.
  const held = new Map();
  let steer = 0, trimRate = 0;
  let spyglass = false;
  let orbitYaw = 0, orbitPitch = 0;
  let noteTimer = 0;
  // The page's helm state: { anchored, moored, canMoor, sheet, course, desk: { ok, reason }, waypoint }.
  let ship = {};
  const lastTap = {};
  const say = (msg) => {
    note.textContent = msg;
    note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => (note.hidden = true), 2600);
  };

  function helmFromHeld() {
    const on = new Set(held.values());
    const s = (on.has('stbd') ? 1 : 0) - (on.has('port') ? 1 : 0);
    const t = (on.has('ease') ? 1 : 0) - (on.has('haul') ? 1 : 0);
    for (const id of ['port', 'stbd', 'ease', 'haul']) hotbar.mark(id, 'held', on.has(id));
    if (s !== steer) { steer = s; emit({ kind: 'helm', steer: s }); }
    if (t !== trimRate) { trimRate = t; emit({ kind: 'trim', rate: t }); }
  }
  function releaseHelm() {
    held.clear();
    helmFromHeld();
  }
  const blockedBy = () => (ship.moored ? 'Cast off first' : ship.anchored ? 'Weigh anchor first' : '');
  function refuse(msg) {
    const moor = hotbar.el.querySelector('[data-slot="moor"]');
    hotbar.shake(ship.moored && moor?.offsetParent ? 'moor' : 'anchor');
    hotbar.toast(msg);
  }
  function holdDown(source, id) {
    const blocked = blockedBy();
    if (blocked) { refuse(blocked); return; }
    if (id === 'ease' || id === 'haul') {
      const now = performance.now();
      const double = now - (lastTap[id] ?? -1e9) < 320;
      lastTap[id] = double ? -1e9 : now;
      if (double) { emit({ kind: 'trim-auto' }); return; }
    }
    held.set(source, id);
    helmFromHeld();
  }
  function holdUp(source) {
    if (held.delete(source)) helmFromHeld();
  }

  // One action, from a key, a slot, the overflow menu or the gamepad.
  function act(id, how) {
    switch (id) {
      case 'anchor':
        if (ship.moored) { refuse('Cast off first'); return; }
        emit({ kind: 'anchor' });
        return;
      case 'moor':
        if (ship.moored) emit({ kind: 'cast-off' });
        else if (!ship.canMoor) { hotbar.shake('moor'); hotbar.toast('Reach a free lighthouse ring'); }
        else emit({ kind: 'moor' });
        return;
      case 'desk': {
        if (ship.desk && !ship.desk.ok) { hotbar.toast(ship.desk.reason); return; }
        const self = view.self();
        if (self) view.enterFocus(self.id, how === 'key' ? 'enter' : 'hotbar');
        return;
      }
      case 'glass': setSpyglass(!spyglass); return;
      case 'horn': if (how !== 'key') horn?.(); return;
      case 'course-cancel': emit({ kind: 'course-cancel' }); return;
    }
  }
  function slotPress(id, down, how) {
    const b = SLOTS.find((s) => s.id === id);
    if (b?.hold) { if (down) holdDown(`${how}:${id}`, id); else holdUp(`${how}:${id}`); return; }
    if (down) act(id, how);
  }

  // ---- focus state ----
  let focusId = null;
  const pressed = new Set();
  const latched = new Set();
  let stickyCarry = null;
  let lastShift = -1e9;
  let escTimer = 0;
  // Seeing a desktop grants no input: keys and pointer leave only while the page allows it.
  let canType = false;

  function setLatched(code, on) {
    if (on) latched.add(code); else latched.delete(code);
    modBtns.get(code)?.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function guestKey(code, key, down) {
    if (focusId == null || (down && !canType)) return;
    if (down) pressed.add(code); else pressed.delete(code);
    emit({ kind: 'sail-key', shipId: focusId, code, key, down });
  }
  function sendDown(code, key) {
    if (!isModCode(code) && latched.size) {
      stickyCarry = { code, mods: [...latched].filter((m) => !pressed.has(m)) };
      for (const m of stickyCarry.mods) guestKey(m, m.replace(/(Left|Right)$/, ''), true);
    }
    guestKey(code, key, true);
  }
  function sendUp(code, key) {
    if (!pressed.has(code)) return;
    guestKey(code, key, false);
    if (stickyCarry && stickyCarry.code === code) {
      for (const m of stickyCarry.mods) guestKey(m, m.replace(/(Left|Right)$/, ''), false);
      stickyCarry = null;
      for (const m of [...latched]) setLatched(m, false);
    }
  }
  function releaseAll(reason) {
    clearTimeout(escTimer);
    escTimer = 0;
    if (focusId != null) {
      for (const code of [...pressed]) guestKey(code, code, false);
      stickyCarry = null;
      for (const m of [...latched]) setLatched(m, false);
      emit({ kind: 'sail-release-all', shipId: focusId, reason });
    }
    releaseHelm();
    orbiting = false;
    if (document.pointerLockElement === canvas) document.exitPointerLock();
  }

  function showFocus(id) {
    releaseHelm();
    focusId = id;
    lastShift = -1e9;
    focusBox.hidden = false;
    hotbar.setMode('desk');
    screen.focus({ preventScroll: true });
  }
  function hideFocus() {
    if (focusId != null) releaseAll('focus-exit');
    focusId = null;
    focusBox.hidden = true;
    hotbar.setMode('helm');
  }

  // Each frame: copy the live source at native resolution into the focus screen.
  function drawFocus(info) {
    if (focusId == null || !info) return;
    const access = info.access || {};
    if (canType && !access.canType) releaseAll('control-lost');
    canType = !!access.canType;
    screen.classList.toggle('view-only', !canType);
    const src = info.source;
    const w = src ? src.videoWidth || src.width : 960, h = src ? src.videoHeight || src.height : 540;
    if (screen.width !== w || screen.height !== h) { screen.width = w; screen.height = h; }
    const availW = root.clientWidth - 32, availH = root.clientHeight - hotbar.el.offsetHeight - 44;
    const fit = Math.min(availW / w, availH / h);
    const s = fit >= 1 ? Math.floor(fit) : fit;
    screen.style.width = `${Math.round(w * s)}px`;
    screen.style.height = `${Math.round(h * s)}px`;
    screen.classList.toggle('pixel', s >= 2);
    screen.setAttribute('aria-label', `Desktop of ${info.isSelf ? 'your ship' : info.owner}. ${canType ?
      'Keys and pointer go to the desktop.' : 'View only: you do not hold its input.'} Press Shift twice or hold Escape to return to the ship.`);
    if (src && info.ready) {
      empty.hidden = true;
      sctx.drawImage(src, 0, 0, w, h);
    } else {
      sctx.fillStyle = '#0E1630';
      sctx.fillRect(0, 0, w, h);
      empty.hidden = false;
      empty.textContent = src ? 'Waiting for the first frame…' : (access.empty || 'No desktop on this sail. It is flying its pennant.');
    }
    stage.classList.toggle('stale', !!info.stale);
    hotbar.desk({
      who: info.isSelf ? 'Your desktop' : `Desktop of ${info.owner}`,
      live: info.stale ? `Stale frame · ${Math.round(info.ageMs / 1000)} s old` : src ? 'Live' : 'No desktop',
      stale: !!info.stale,
    });
  }

  // ---- keyboard ----
  const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  const slotOf = new Map();
  for (const b of SLOTS) for (const c of b.codes) slotOf.set(c, b);
  SLOTS.forEach((b, i) => slotOf.set(`Digit${i + 1}`, b));
  function stop(e) { e.preventDefault(); e.stopImmediatePropagation(); }

  function onWinKeyDown(e) {
    if (e.target === screen || e.target === typer || editable(e.target)) return;
    // With Ctrl or Cmd down the browser or OS owns the key; on macOS no keyup ever arrives.
    if (e.ctrlKey || e.metaKey) return;
    const c = e.code;
    if (focusId != null) {
      if (c === 'Escape' && !e.repeat) { stop(e); view.exitFocus('esc'); }
      return;
    }
    // Esc closes the spyglass or the overflow menu and goes no further (Settings also listens).
    if (c === 'Escape') {
      if (spyglass) { stop(e); setSpyglass(false); }
      else if (hotbar.closeMenu()) stop(e);
      return;
    }
    const b = slotOf.get(c);
    if (!b) return;
    // Enter and Space on a focused button or summary operate that control.
    if ((c === 'Enter' || c === 'NumpadEnter' || c === 'Space') && e.target?.closest?.('button, summary')) return;
    e.preventDefault();
    if (b.hold) {
      // No helm during the camera's move into a desktop: the keyup would land after the focus.
      if (view.entering() || held.has(c)) return;
      if (e.repeat) return;
      holdDown(c, b.id);
    } else if (!e.repeat && !view.entering()) {
      act(b.id, 'key');
    }
  }
  function onWinKeyUp(e) {
    holdUp(e.code);
  }
  function setSpyglass(on) {
    spyglass = on;
    hotbar.mark('glass', 'on', on);
    if (!on) emit({ kind: 'spyglass', shipId: null });
  }

  function onScreenKeyDown(e) {
    if (!e.code) return; // an on-screen keyboard: the input event carries the text
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (e.code === 'Escape') {
      // View only: Esc returns at once. With input: a short press goes to the desktop, holding
      // it for 600 ms returns to the ship.
      if (!canType) { view.exitFocus('esc'); return; }
      clearTimeout(escTimer);
      escTimer = setTimeout(() => { escTimer = 0; view.exitFocus('hold-esc'); }, 600);
      return;
    }
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
      // Time the gesture by when the keys were pressed, not when this busy page got to them.
      const now = e.timeStamp;
      if (now - lastShift < 380) {
        lastShift = -1e9;
        view.exitFocus('double-shift');
        return;
      }
      lastShift = now;
    } else {
      lastShift = -1e9;
    }
    sendDown(e.code, e.key);
  }
  function onScreenKeyUp(e) {
    if (!e.code) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.code === 'Escape') {
      if (escTimer) { clearTimeout(escTimer); escTimer = 0; sendDown('Escape', 'Escape'); sendUp('Escape', 'Escape'); }
      return;
    }
    sendUp(e.code, e.key);
  }
  function onType(e) {
    const tap = (code, key) => { sendDown(code, key); sendUp(code, key); };
    if (e.inputType === 'deleteContentBackward') tap('Backspace', 'Backspace');
    else if (e.inputType === 'insertLineBreak') tap('Enter', 'Enter');
    else for (const ch of e.data ?? '') {
      const k = charKey(ch);
      if (!k) continue;
      if (k[1]) { sendDown('ShiftLeft', 'Shift'); tap(k[0], ch); sendUp('ShiftLeft', 'Shift'); } else tap(k[0], ch);
    }
    typer.value = '';
  }

  // ---- focus screen pointer → normalized tablet coordinates ----
  function screenPointer(type) {
    return (e) => {
      if (focusId == null || !canType) return;
      const r = screen.getBoundingClientRect();
      const x = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
      const y = Math.min(1, Math.max(0, (e.clientY - r.top) / r.height));
      if (type === 'down') { screen.focus({ preventScroll: true }); screen.setPointerCapture?.(e.pointerId); }
      const it = { kind: 'sail-pointer', shipId: focusId, type, x, y, buttons: e.buttons };
      if (type === 'wheel') { it.dy = Math.sign(e.deltaY); e.preventDefault(); }
      emit(it);
    };
  }
  const onSPDown = screenPointer('down'), onSPMove = screenPointer('move'), onSPUp = screenPointer('up'), onSPWheel = screenPointer('wheel');
  screen.addEventListener('pointerdown', onSPDown);
  screen.addEventListener('pointermove', onSPMove);
  screen.addEventListener('pointerup', onSPUp);
  screen.addEventListener('pointercancel', () => releaseAll('drag cancelled'));
  screen.addEventListener('lostpointercapture', e => { if (e.buttons) releaseAll('drag cancelled'); });
  screen.addEventListener('wheel', onSPWheel, { passive: false });
  for (const target of [screen, typer]) {
    target.addEventListener('keydown', onScreenKeyDown);
    target.addEventListener('keyup', onScreenKeyUp);
  }
  typer.addEventListener('input', onType);
  screen.addEventListener('blur', () => { if (focusId != null) releaseAll('blur'); });
  screen.addEventListener('contextmenu', (e) => e.preventDefault());

  for (const [code, b] of modBtns) {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => { setLatched(code, !latched.has(code)); screen.focus({ preventScroll: true }); });
  }
  for (const [b, code, key] of palBtns) {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => { sendDown(code, key); sendUp(code, key); screen.focus({ preventScroll: true }); });
  }
  typeBtn.addEventListener('click', () => typer.focus({ preventScroll: true }));
  returnBtn.addEventListener('click', () => view.exitFocus('hotbar'));
  focusBox.addEventListener('pointerdown', (e) => { if (e.target === focusBox) view.exitFocus('sea'); });

  // ---- canvas: drag to look around, tap for course or to open a sail ----
  let down = null, orbiting = false;
  function onCanvasDown(e) {
    if (focusId != null) { view.exitFocus('sea'); return; }
    if (e.button === 2) {
      orbiting = true;
      canvas.requestPointerLock?.()?.catch?.(() => {});
      return;
    }
    down = { x: e.clientX, y: e.clientY, moved: false, id: e.pointerId };
    canvas.setPointerCapture?.(e.pointerId);
  }
  function onCanvasMove(e) {
    if (orbiting && document.pointerLockElement === canvas) {
      orbitYaw -= e.movementX * 0.005;
      orbitPitch = Math.max(-0.35, Math.min(0.6, orbitPitch + e.movementY * 0.003));
      return;
    }
    if (!down) return;
    const dx = e.clientX - down.x, dy = e.clientY - down.y;
    if (!down.moved && Math.hypot(dx, dy) > 8) down.moved = true;
    if (down.moved) {
      orbitYaw -= (e.movementX || 0) * 0.006;
      orbitPitch = Math.max(-0.35, Math.min(0.6, orbitPitch + (e.movementY || 0) * 0.003));
    }
  }
  function onCanvasUp(e) {
    if (e.button === 2) {
      orbiting = false;
      if (document.pointerLockElement === canvas) document.exitPointerLock();
      return;
    }
    const d = down;
    down = null;
    if (!d || d.moved) return;
    const r = canvas.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
    const hit = view.pick(x, y);
    if (hit) { view.enterFocus(hit, 'tap'); return; }
    const sea = view.seaPoint(x, y);
    const self = view.self();
    if (!sea || !self) return;
    if (ship.moored) { refuse('Cast off first'); return; }
    emit({ kind: 'course', heading: Math.atan2(sea[0] - self.x, sea[1] - self.z) });
  }
  function onLockChange() {
    if (document.pointerLockElement !== canvas && orbiting) {
      orbiting = false;
      say('Camera released');
    }
  }
  canvas.addEventListener('pointerdown', onCanvasDown);
  canvas.addEventListener('pointermove', onCanvasMove);
  canvas.addEventListener('pointerup', onCanvasUp);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  document.addEventListener('pointerlockchange', onLockChange);

  function onBlur() {
    if (focusId != null) { releaseAll('blur'); say('Keys released: the window lost focus'); }
    else releaseHelm();
  }
  function onVis() {
    if (document.hidden) {
      if (focusId != null) releaseAll('hidden'); else releaseHelm();
    }
  }
  window.addEventListener('keydown', onWinKeyDown);
  window.addEventListener('keyup', onWinKeyUp);
  window.addEventListener('blur', onBlur);
  document.addEventListener('visibilitychange', onVis);

  // ---- gamepad ----
  const padPrev = [];
  let padSteer = 0, padTrim = 0;
  function pollPad(dt) {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    const p = [...pads].find((x) => x && x.connected);
    if (!p) return;
    const pressedNow = (i) => !!p.buttons[i]?.pressed;
    const edge = (i) => { const v = pressedNow(i); const r = v && !padPrev[i]; padPrev[i] = v; return r; };
    const a = edge(0), b = edge(1), y = edge(3);
    if (focusId != null) {
      if (b) view.exitFocus('gamepad');
      return;
    }
    let sx = p.axes[0] || 0;
    if (Math.abs(sx) < 0.15) sx = 0;
    sx = Math.round(sx * 20) / 20;
    if (sx !== padSteer) { padSteer = sx; emit({ kind: 'helm', steer: sx }); }
    const tr = Math.round(((p.buttons[7]?.value || 0) - (p.buttons[6]?.value || 0)) * 10) / 10;
    if (tr !== padTrim) { padTrim = tr; emit({ kind: 'trim', rate: tr }); }
    if (a) act('anchor', 'pad');
    if (y) act('desk', 'pad');
    if (b && spyglass) setSpyglass(false);
    if (Math.abs(p.axes[2] || 0) > 0.2) orbitYaw -= (p.axes[2] || 0) * 1.8 * dt;
  }

  return {
    overlay,
    get spyglass() { return spyglass; },
    get orbitYaw() { return orbitYaw; },
    get orbitPitch() { return orbitPitch; },
    relaxOrbit(k) { if (!down && !orbiting) { orbitYaw *= k; orbitPitch *= k; } },
    reducedMotion,
    update: pollPad,
    focusExtra: extra,
    hotbarMenu: hotbar.menu,
    setHelm(state) { ship = state; hotbar.helm(state); },
    nav: hotbar.nav,
    releaseHelm,
    showFocus,
    hideFocus,
    drawFocus,
    dispose() {
      hideFocus();
      window.removeEventListener('keydown', onWinKeyDown);
      window.removeEventListener('keyup', onWinKeyUp);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('visibilitychange', onVis);
      document.removeEventListener('pointerlockchange', onLockChange);
      canvas.removeEventListener('pointerdown', onCanvasDown);
      canvas.removeEventListener('pointermove', onCanvasMove);
      canvas.removeEventListener('pointerup', onCanvasUp);
      sized.disconnect();
      hotbar.dispose();
      hud.remove();
      style.remove();
    },
  };
}
