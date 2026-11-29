// Helm input (keyboard, gamepad, touch), camera drag, and the focus-mode sail view.
// Everything leaves as intents through `emit`; nothing here talks to the network.

const CSS = `
.hv-root{--hv-ink:#0E1630;--hv-panel:rgba(14,22,48,.86);--hv-line:rgba(244,251,255,.22);--hv-text:#F4FBFF;
  --hv-dim:#B9C6E4;--hv-accent:#FFD84A;--hv-stale:#FFB84A;--hv-live:#5CFF8A;
  position:absolute;inset:0;pointer-events:none;font:500 14px/1.35 system-ui,-apple-system,"Segoe UI",sans-serif;color:var(--hv-text)}
.hv-root button,.hv-root input{pointer-events:auto;font:inherit}
.hv-overlay{position:absolute;inset:0;width:100%;height:100%;pointer-events:none}
.hv-focus{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:12px 16px;box-sizing:border-box}
.hv-focus[hidden]{display:none}
.hv-bar{pointer-events:auto;display:flex;align-items:center;gap:12px;flex-wrap:wrap;justify-content:center;background:var(--hv-panel);
  border:1px solid var(--hv-line);border-radius:12px;padding:6px 8px 6px 14px;max-width:100%}
.hv-captain{font-weight:650;letter-spacing:.01em}
.hv-captain b{color:var(--hv-accent);font-weight:700}
.hv-status{color:var(--hv-dim);font-variant-numeric:tabular-nums}
.hv-status.stale{color:var(--hv-stale)}
.hv-btn{border:1px solid var(--hv-line);background:#1B2A6B;color:var(--hv-text);border-radius:9px;padding:6px 12px;cursor:pointer;min-height:36px}
.hv-btn:hover{background:#26398A}
.hv-btn:focus-visible,.hv-screen:focus-visible{outline:3px solid var(--hv-accent);outline-offset:2px}
.hv-helm{background:var(--hv-accent);color:var(--hv-ink);font-weight:750;border-color:transparent}
.hv-helm:hover{background:#FFE37A}
.hv-helm kbd{font:600 11px/1 ui-monospace,monospace;opacity:.7;margin-left:6px}
.hv-stage{position:relative;pointer-events:auto;display:grid;place-items:center}
.hv-screen{display:block;background:#0E1630;image-rendering:auto;box-shadow:0 0 0 6px #E4CFA0,0 12px 40px rgba(0,0,0,.35);border-radius:2px;cursor:default}
.hv-screen.pixel{image-rendering:pixelated}
.hv-stage.stale .hv-screen{filter:saturate(.35) brightness(.8)}
.hv-empty{position:absolute;inset:0;display:grid;place-items:center;text-align:center;color:var(--hv-dim);padding:12px}
.hv-empty[hidden]{display:none}
.hv-keys{pointer-events:auto;display:flex;flex-wrap:wrap;gap:6px;justify-content:center;background:var(--hv-panel);border:1px solid var(--hv-line);border-radius:12px;padding:6px}
.hv-key{min-width:44px}
.hv-key[aria-pressed="true"]{background:var(--hv-accent);color:var(--hv-ink);border-color:transparent}
.hv-touch{position:absolute;right:16px;bottom:16px;display:flex;gap:8px;align-items:center;background:var(--hv-panel);border:1px solid var(--hv-line);border-radius:12px;padding:8px 10px}
.hv-touch[hidden]{display:none}
.hv-touch label{display:flex;gap:8px;align-items:center;pointer-events:auto}
.hv-touch input[type=range]{width:min(40vw,180px);accent-color:var(--hv-accent)}
.hv-note{position:absolute;left:50%;top:12px;transform:translateX(-50%);background:var(--hv-panel);border:1px solid var(--hv-line);border-radius:10px;padding:5px 12px;color:var(--hv-dim)}
.hv-note[hidden]{display:none}
@media (prefers-reduced-motion:no-preference){.hv-focus{animation:hv-in .18s ease-out}}
@keyframes hv-in{from{opacity:0}to{opacity:1}}
`;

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

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'text') e.textContent = v;
    else if (k === 'html') e.innerHTML = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

export function createControls({ canvas, root, emit, view, touch, reducedMotion }) {
  const style = el('style', { text: CSS });
  const hud = el('div', { class: 'hv-root' });
  const overlay = el('canvas', { class: 'hv-overlay', 'aria-hidden': 'true' });
  const note = el('div', { class: 'hv-note', role: 'status', hidden: '' });

  // Focus view.
  const captain = el('span', { class: 'hv-captain' });
  const status = el('span', { class: 'hv-status', 'aria-live': 'polite' });
  const helmBtn = el('button', { class: 'hv-btn hv-helm', type: 'button', html: 'Helm<kbd>⇧ ⇧</kbd>' });
  const screen = el('canvas', { class: 'hv-screen', tabindex: '0', role: 'application' });
  const empty = el('div', { class: 'hv-empty', hidden: '' });
  const stage = el('div', { class: 'hv-stage' }, [screen, empty]);
  const keys = el('div', { class: 'hv-keys', role: 'toolbar', 'aria-label': 'Key palette for the sail program' });
  const modBtns = new Map();
  for (const [label, code] of MODS) {
    const b = el('button', { class: 'hv-btn hv-key', type: 'button', 'aria-pressed': 'false', text: label, title: `Sticky ${label}: applies to the next key` });
    modBtns.set(code, b);
    keys.append(b);
  }
  const palBtns = [];
  for (const [label, code, key] of PALETTE_KEYS) {
    const b = el('button', { class: 'hv-btn hv-key', type: 'button', text: label, 'aria-label': `Send ${code}` });
    palBtns.push([b, code, key]);
    keys.append(b);
  }
  const focusBox = el('div', { class: 'hv-focus', hidden: '' }, [el('div', { class: 'hv-bar' }, [captain, status, helmBtn]), stage, keys]);

  // Touch helm.
  const trim = el('input', { type: 'range', min: '0', max: '1', step: '0.01', value: '0.5', 'aria-label': 'Sail trim' });
  const anchorBtn = el('button', { class: 'hv-btn', type: 'button', text: 'Anchor' });
  const sailBtn = el('button', { class: 'hv-btn', type: 'button', text: 'Sail screen' });
  const touchBox = el('div', { class: 'hv-touch' }, [el('label', {}, [document.createTextNode('Trim'), trim]), anchorBtn, sailBtn]);
  if (!touch) touchBox.hidden = true;

  hud.append(overlay, focusBox, touchBox, note);
  root.append(style, hud);
  const sctx = screen.getContext('2d', { alpha: false });

  // ---- helm state ----
  const held = new Set();
  let steer = 0, trimRate = 0;
  let spyglass = false;
  let orbitYaw = 0, orbitPitch = 0;
  let noteTimer = 0;
  const say = (msg) => {
    note.textContent = msg;
    note.hidden = false;
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => (note.hidden = true), 2600);
  };

  function helmFromKeys() {
    const s = (held.has('KeyD') || held.has('ArrowRight') ? 1 : 0) - (held.has('KeyA') || held.has('ArrowLeft') ? 1 : 0);
    const t = (held.has('KeyW') || held.has('ArrowUp') ? 1 : 0) - (held.has('KeyS') || held.has('ArrowDown') ? 1 : 0);
    if (s !== steer) { steer = s; emit({ kind: 'helm', steer: s }); }
    if (t !== trimRate) { trimRate = t; emit({ kind: 'trim', rate: t }); }
  }
  function releaseHelm() {
    held.clear();
    helmFromKeys();
  }

  // ---- focus state ----
  let focusId = null;
  const pressed = new Set();
  const latched = new Set();
  let stickyCarry = null;
  let lastShift = -1e9;

  function setLatched(code, on) {
    if (on) latched.add(code); else latched.delete(code);
    modBtns.get(code)?.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  function guestKey(code, key, down) {
    if (focusId == null) return;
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
    focusId = id;
    lastShift = -1e9;
    focusBox.hidden = false;
    screen.focus({ preventScroll: true });
  }
  function hideFocus() {
    if (focusId != null) releaseAll('focus-exit');
    focusId = null;
    focusBox.hidden = true;
  }

  // Each frame: copy the live source at native resolution into the focus screen.
  function drawFocus(info) {
    if (focusId == null || !info) return;
    captain.innerHTML = '';
    captain.append('Active captain: ', el('b', { text: info.isSelf ? 'you' : info.owner }));
    const src = info.source;
    const w = src ? src.videoWidth || src.width : 640, h = src ? src.videoHeight || src.height : 480;
    if (screen.width !== w || screen.height !== h) { screen.width = w; screen.height = h; }
    const availW = root.clientWidth - 32, availH = root.clientHeight - 150;
    const fit = Math.min(availW / w, availH / h);
    const s = fit >= 1 ? Math.floor(fit) : fit;
    screen.style.width = `${Math.round(w * s)}px`;
    screen.style.height = `${Math.round(h * s)}px`;
    screen.classList.toggle('pixel', s >= 2);
    screen.setAttribute('aria-label', `Sail screen of ${info.isSelf ? 'your ship' : info.owner}. Keys go to the program. Press Shift twice or use Helm to return.`);
    if (src && info.ready) {
      empty.hidden = true;
      sctx.drawImage(src, 0, 0, w, h);
    } else {
      sctx.fillStyle = '#0E1630';
      sctx.fillRect(0, 0, w, h);
      empty.hidden = false;
      empty.textContent = src ? 'Waiting for the first frame…' : 'No program on this sail. It is showing sailcloth.';
    }
    stage.classList.toggle('stale', !!info.stale);
    status.classList.toggle('stale', !!info.stale);
    status.textContent = info.stale ? `◐ Stale frame · ${Math.round(info.ageMs / 1000)} s old` : src ? '● Live' : '○ No program';
  }

  // ---- keyboard ----
  const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
  function onWinKeyDown(e) {
    if (e.target === screen || editable(e.target) || focusId != null) return;
    const c = e.code;
    if (['KeyA', 'KeyD', 'KeyW', 'KeyS', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(c)) {
      held.add(c);
      helmFromKeys();
      e.preventDefault();
    } else if (c === 'Space') {
      if (!e.repeat) emit({ kind: 'anchor' });
      e.preventDefault();
    } else if (c === 'Enter' && !e.repeat) {
      const self = view.self();
      if (self) view.enterFocus(self.id, 'enter');
      e.preventDefault();
    } else if (c === 'KeyZ' && !e.repeat) {
      setSpyglass(!spyglass);
    } else if (c === 'Escape' && spyglass) {
      setSpyglass(false);
    }
  }
  function onWinKeyUp(e) {
    if (held.delete(e.code)) helmFromKeys();
  }
  function setSpyglass(on) {
    spyglass = on;
    if (!on) emit({ kind: 'spyglass', shipId: null });
  }

  function onScreenKeyDown(e) {
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    if (e.code === 'ShiftLeft' || e.code === 'ShiftRight') {
      const now = performance.now();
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
    e.preventDefault();
    e.stopPropagation();
    sendUp(e.code, e.key);
  }

  // ---- focus screen pointer → normalized tablet coordinates ----
  function screenPointer(type) {
    return (e) => {
      if (focusId == null) return;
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
  screen.addEventListener('wheel', onSPWheel, { passive: false });
  screen.addEventListener('keydown', onScreenKeyDown);
  screen.addEventListener('keyup', onScreenKeyUp);
  screen.addEventListener('blur', () => { if (focusId != null && pressed.size) releaseAll('blur'); });
  screen.addEventListener('contextmenu', (e) => e.preventDefault());

  for (const [code, b] of modBtns) {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => { setLatched(code, !latched.has(code)); screen.focus({ preventScroll: true }); });
  }
  for (const [b, code, key] of palBtns) {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('click', () => { sendDown(code, key); sendUp(code, key); screen.focus({ preventScroll: true }); });
  }
  helmBtn.addEventListener('click', () => view.exitFocus('helm-button'));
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
    if (sea && self) emit({ kind: 'course', heading: Math.atan2(sea[0] - self.x, sea[1] - self.z) });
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

  trim.addEventListener('input', () => emit({ kind: 'trim-set', value: Number(trim.value) }));
  anchorBtn.addEventListener('click', () => emit({ kind: 'anchor' }));
  sailBtn.addEventListener('click', () => { const s = view.self(); if (s) view.enterFocus(s.id, 'touch'); });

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
  function pollPad() {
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
    if (a) emit({ kind: 'anchor' });
    if (y) { const s = view.self(); if (s) view.enterFocus(s.id, 'gamepad'); }
    if (b && spyglass) setSpyglass(false);
    if (Math.abs(p.axes[2] || 0) > 0.2) orbitYaw -= (p.axes[2] || 0) * 0.03;
  }

  return {
    overlay,
    get spyglass() { return spyglass; },
    get orbitYaw() { return orbitYaw; },
    get orbitPitch() { return orbitPitch; },
    relaxOrbit(k) { if (!down && !orbiting) { orbitYaw *= k; orbitPitch *= k; } },
    reducedMotion,
    update() { pollPad(); },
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
      hud.remove();
      style.remove();
    },
  };
}
