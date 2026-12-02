// Settings: the gear button in the HUD's top-right corner and the one panel it opens
// (a bottom sheet on phones). Audio, graphics quality and the controls reference.
// Every change applies at once and is saved per browser.
//
// createSettings({ root, audio, graphics, minimap, captain, blocked })
//   audio     audio.controls from createAudio
//   minimap   minimap.controls from createMinimap
//   graphics  { apply(level) } — the renderer's quality hook; level is 'low' | 'medium' | 'high'
//   captain   () => the captain's name, or null before joining
//   blocked   () => true while Esc belongs to something else (spyglass, a focused sail)

import { TRACKS } from './audio.js';
import { BINDINGS, HELM_CODES, keyHint } from './controls.js';
import { icon } from './icons.js';

const STORE = 'fleet.graphics';
export const QUALITIES = [['low', 'Low'], ['medium', 'Medium'], ['high', 'High']];
const QUALITY_NOTE = {
  low: 'Standard resolution, nearby wakes only, simple outlines, coarse water.',
  medium: 'Sharper picture, more wakes and outlines, finer water.',
  high: 'Full resolution, every wake and outline, finest water.',
};
const TOUCH = [
  ['Hold ← ↑ ↓ →', 'Sail and steer'], ['Drag', 'Look around'], ['Tap the sea', 'Sail that way'],
  ['Tap a sail', 'Open its desktop'], ['Tap the minimap', 'Name a ship'],
];

// Low on small-memory or few-core devices, medium on touch, high elsewhere.
export function deviceQuality(nav = navigator, coarse = matchMedia('(pointer: coarse)').matches) {
  if ((nav.deviceMemory && nav.deviceMemory <= 2) || (nav.hardwareConcurrency && nav.hardwareConcurrency <= 2)) return 'low';
  return coarse ? 'medium' : 'high';
}

function loadQuality() {
  try {
    const saved = localStorage.getItem(STORE);
    if (QUALITIES.some(([k]) => k === saved)) return saved;
  } catch {}
  return deviceQuality();
}
function saveQuality(level) {
  try { localStorage.setItem(STORE, level); } catch {}
}

let serial = 0;
function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') e.textContent = v;
    else if (v !== false && v != null) e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) e.append(c);
  return e;
}
const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function createSettings({ root, audio, graphics, minimap, captain = () => null, blocked = () => false }) {
  const id = `fs-${++serial}`;
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./settings.css', import.meta.url).href });

  const quickMute = el('button', {
    class: 'fs-mute', type: 'button', title: 'Mute sound (M)', 'aria-label': 'Mute sound',
    'aria-pressed': 'false', 'aria-keyshortcuts': 'M',
  }, [icon('sound')]);
  const gear = el('button', {
    class: 'fs-gear', type: 'button', title: 'Settings (Esc)', 'aria-label': 'Settings',
    'aria-expanded': 'false', 'aria-controls': `${id}-panel`, 'aria-keyshortcuts': 'Escape',
  }, [icon('gear')]);
  const bar = el('div', { class: 'fs-bar' }, [quickMute, gear]);

  // ---- audio ----
  const mute = el('button', { class: 'fs-switch', type: 'button', role: 'switch', 'aria-keyshortcuts': 'M' });
  const slider = (bus, label) => {
    const input = el('input', { id: `${id}-${bus}`, type: 'range', min: '0', max: '1', step: '0.05' });
    const out = el('output', { for: `${id}-${bus}`, class: 'fs-num' });
    input.addEventListener('input', () => audio.setLevel(bus, input.value));
    return { input, out, row: el('div', { class: 'fs-row' }, [el('label', { for: `${id}-${bus}`, text: label }), input, out]) };
  };
  const music = slider('music', 'Music');
  const effects = slider('effects', 'Effects');
  const pick = el('select', { id: `${id}-track` }, TRACKS.map(([k, label]) => el('option', { value: k, text: label })));
  pick.addEventListener('change', () => audio.setTrack(pick.value));
  const next = el('button', { class: 'fs-btn', type: 'button', text: 'Next track' });
  next.addEventListener('click', () => audio.next());
  const playing = el('p', { class: 'fs-note', 'aria-live': 'polite' });

  // ---- graphics ----
  let quality = loadQuality();
  const qualityName = `${id}-quality`;
  const qualityNote = el('p', { class: 'fs-note' });
  const qualityInputs = QUALITIES.map(([k, label]) => {
    const input = el('input', { type: 'radio', name: qualityName, value: k, id: `${id}-q-${k}` });
    input.addEventListener('change', () => { if (input.checked) setQuality(k); });
    return [input, el('label', { for: `${id}-q-${k}`, text: label })];
  });
  const qualityGroup = el('div', { class: 'fs-seg', role: 'radiogroup', 'aria-label': 'Graphics quality' }, qualityInputs.flat());

  // ---- map ----
  const mapShow = el('button', { class: 'fs-switch', type: 'button', role: 'switch', 'aria-keyshortcuts': 'N' });
  const mapUp = el('button', { class: 'fs-switch', type: 'button', role: 'switch' });
  const mapRow = (label, sw) => el('div', { class: 'fs-row' }, [el('span', { text: label }), sw]);

  // ---- controls ----
  const captainName = el('dd', {});
  const list = (rows) => el('dl', { class: 'fs-keys' }, rows.flatMap(([k, v]) => [el('dt', {}, [el('kbd', { text: k })]), el('dd', { text: v })]));
  // Rebuilt on open: key hints follow the keyboard layout once the browser reports it.
  const keyList = () => list(BINDINGS.map((b) => [keyHint(b), b.does]));
  let keys = keyList();

  const title = el('h2', { id: `${id}-title`, text: 'Settings' });
  const close = el('button', { class: 'fs-close', type: 'button', 'aria-label': 'Close settings', title: 'Close (Esc)' }, [icon('close')]);
  const section = (name, children) => el('section', { 'aria-labelledby': `${id}-${name}` }, [
    el('h3', { id: `${id}-${name}`, text: name[0].toUpperCase() + name.slice(1) }), ...children]);
  const panel = el('div', {
    class: 'fs-panel', id: `${id}-panel`, role: 'dialog', 'aria-labelledby': `${id}-title`, hidden: true,
  }, [
    el('header', {}, [title, close]),
    el('div', { class: 'fs-body' }, [
      section('audio', [
        el('div', { class: 'fs-row' }, [el('span', { text: 'Sound' }), mute]),
        music.row, effects.row,
        el('div', { class: 'fs-row' }, [el('label', { for: `${id}-track`, text: 'Track' }), pick]),
        el('div', { class: 'fs-row fs-now' }, [playing, next]),
      ]),
      section('graphics', [qualityGroup, qualityNote]),
      section('map', [mapRow('Minimap', mapShow), mapRow('Heading', mapUp)]),
      section('controls', [
        el('dl', { class: 'fs-keys fs-captain' }, [el('dt', { text: 'Captain' }), captainName]),
        el('h4', { text: 'Keyboard' }), keys,
        el('h4', { text: 'Touch' }), list(TOUCH),
      ]),
    ]),
  ]);
  const box = el('div', { class: 'fs-root' }, [bar, panel]);
  root.append(sheet, box);

  const trackName = (k) => TRACKS.find(([t]) => t === k)?.[1] ?? '—';
  function paintAudio(s = audio.settings, current = audio.current) {
    quickMute.replaceChildren(icon(s.muted ? 'muted' : 'sound'));
    quickMute.setAttribute('aria-pressed', String(s.muted));
    quickMute.setAttribute('aria-label', s.muted ? 'Unmute sound (M)' : 'Mute sound (M)');
    quickMute.title = s.muted ? 'Unmute sound (M)' : 'Mute sound (M)';
    quickMute.classList.toggle('muted', s.muted);
    mute.textContent = s.muted ? 'Off' : 'On';
    mute.setAttribute('aria-checked', s.muted ? 'false' : 'true');
    mute.setAttribute('aria-label', s.muted ? 'Sound is off (M)' : 'Sound is on (M)');
    for (const [bus, row] of [['music', music], ['effects', effects]]) {
      row.input.value = String(s[bus]);
      row.out.textContent = `${Math.round(s[bus] * 100)}%`;
    }
    pick.value = s.track;
    playing.textContent = current
      ? `Playing: ${trackName(current)}${s.track === 'auto' ? ' (auto)' : ''}`
      : 'Music starts on your first click or key.';
  }
  function paintMap(m = minimap.settings) {
    mapShow.textContent = m.show ? 'On' : 'Off';
    mapShow.setAttribute('aria-checked', String(m.show));
    mapShow.setAttribute('aria-label', m.show ? 'Minimap is on (N)' : 'Minimap is off (N)');
    mapUp.textContent = m.headingUp ? 'Heading up' : 'North up';
    mapUp.setAttribute('aria-checked', String(m.headingUp));
    mapUp.setAttribute('aria-label', m.headingUp ? 'Minimap turns with your heading' : 'Minimap keeps north up');
  }
  function paintQuality() {
    for (const [input] of qualityInputs) input.checked = input.value === quality;
    qualityNote.textContent = QUALITY_NOTE[quality];
  }
  function setQuality(level) {
    quality = level;
    graphics.apply(level);
    saveQuality(level);
    paintQuality();
  }
  const unlisten = audio.onChange(paintAudio);
  const unlistenMap = minimap.onChange(paintMap);
  mapShow.addEventListener('click', () => minimap.set({ show: !minimap.settings.show }));
  mapUp.addEventListener('click', () => minimap.set({ headingUp: !minimap.settings.headingUp }));
  mute.addEventListener('click', () => audio.setMuted(!audio.settings.muted));
  quickMute.addEventListener('click', () => audio.setMuted(!audio.settings.muted));
  graphics.apply(quality);
  paintAudio();
  paintQuality();
  paintMap();

  function open() {
    if (!panel.hidden) return;
    captainName.textContent = captain() || 'Not aboard yet';
    const fresh = keyList();
    keys.replaceWith(fresh);
    keys = fresh;
    paintAudio();
    panel.hidden = false;
    gear.setAttribute('aria-expanded', 'true');
    box.classList.add('open');
    close.focus({ preventScroll: true });
  }
  function shut(refocus = true) {
    if (panel.hidden) return;
    panel.hidden = true;
    gear.setAttribute('aria-expanded', 'false');
    box.classList.remove('open');
    if (refocus) gear.focus({ preventScroll: true });
  }
  gear.addEventListener('click', () => (panel.hidden ? open() : shut()));
  close.addEventListener('click', () => shut());

  function onKey(e) {
    if (e.code !== 'Escape' || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    if (!panel.hidden) { e.preventDefault(); shut(); return; }
    if (blocked() || editable(e.target)) return;
    e.preventDefault();
    open();
  }
  window.addEventListener('keydown', onKey);
  // Keys pressed on the gear or inside the panel operate them, never the helm; Esc still reaches
  // onKey on window so it closes the panel from inside.
  box.addEventListener('keydown', (e) => { if (HELM_CODES.has(e.code) && e.code !== 'Escape') e.stopPropagation(); });
  // A press outside closes the panel and stops there: it never also sets a course or presses a slot.
  function onOutside(e) {
    if (panel.hidden || (e.target !== box && box.contains(e.target))) return;
    shut(false);
    e.stopPropagation();
    e.preventDefault();
  }
  window.addEventListener('pointerdown', onOutside, true);

  const hook = { get open() { return !panel.hidden; }, get quality() { return quality; } };
  window.__fleetSettings = hook;

  return {
    open,
    close: shut,
    get isOpen() { return !panel.hidden; },
    dispose() {
      unlisten();
      unlistenMap();
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('pointerdown', onOutside, true);
      box.remove();
      sheet.remove();
      if (window.__fleetSettings === hook) delete window.__fleetSettings;
    },
  };
}
