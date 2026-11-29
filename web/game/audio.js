// Harbour audio: music, foley and the HUD sound controls. Web Audio only, no libraries.
// Nothing is created or fetched until the first click, key or touch.
//
// view(frame)       renderer frame: tack/gybe detection and the moored music state
// authority(frame)  authoritative session snapshot: wind gain from hull speed, berth bell,
//                   hull creak on hard helm turns
//
// window.__fleetAudio exposes the graph's gain values and one-shot counts for checks.

const AUDIO = new URL('./audio/', import.meta.url);
const MUSIC = { sail: 'fleet-shanty-instrumental.mp3', crew: 'fleet-shanty-wordless-crew.mp3', dusk: 'fleet-theme-harbour-dusk.mp3' };
const LOOPS = { ocean: 'sfx-ocean-bed.mp3', wind: 'sfx-wind-loop.mp3' };
const SHOTS = { flap: 'sfx-sail-flap.mp3', creak: 'sfx-hull-creak.mp3', bell: 'sfx-ship-bell.mp3', horn: 'sfx-ship-horn.mp3', click: 'sfx-ui-click.mp3' };
const STORE = 'fleet.audio';
const FADE_S = 2.5;
const OCEAN_GAIN = 0.25;
const TOP_SPEED = 10000; // mm/s, the sailing model's ceiling
const HARD_TURN_SPEED = 1500; // mm/s, above this the helm turns at double rate
const CREAK_GAP_MS = 6000;
const FLAP_GAP_MS = 1500;

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || 'null');
    if (saved && typeof saved === 'object') {
      const level = (v) => (typeof v === 'number' && v >= 0 && v <= 1 ? v : 0.8);
      return { muted: saved.muted === true, music: level(saved.music), effects: level(saved.effects) };
    }
  } catch {}
  return { muted: false, music: 0.8, effects: 0.8 };
}

function save(settings) {
  try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch {}
}

function el(tag, attrs = {}, children = []) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'text') e.textContent = v;
    else e.setAttribute(k, v);
  }
  for (const c of children) e.append(c);
  return e;
}

const editable = (t) => t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));

export function createAudio({ root }) {
  const settings = load();
  const sheet = el('link', { rel: 'stylesheet', href: new URL('./audio.css', import.meta.url).href });
  const mute = el('button', { class: 'fa-btn', type: 'button', 'aria-pressed': 'false', title: 'Mute (M)' });
  const musicIn = el('input', { type: 'range', min: '0', max: '1', step: '0.05', 'aria-label': 'Music volume' });
  const fxIn = el('input', { type: 'range', min: '0', max: '1', step: '0.05', 'aria-label': 'Effects volume' });
  const box = el('div', { class: 'fa-box', role: 'group', 'aria-label': 'Sound' }, [
    mute,
    el('label', {}, [document.createTextNode('Music'), musicIn]),
    el('label', {}, [document.createTextNode('Effects'), fxIn]),
  ]);
  root.append(sheet, box);

  let ctx = null, master, musicBus, fxBus;
  const tracks = {}, loops = {}, voices = {}, buffers = {};
  const counts = Object.fromEntries(Object.keys(SHOTS).map((k) => [k, 0]));
  let mood = 'sail', current = null, nextSail = 'crew';
  let speed = 0, wantMoored = false;
  let lastBerth, lastSide = 0, lastFlap = -1e9, lastCreak = -1e9;

  function paint() {
    mute.textContent = settings.muted ? 'Sound off' : 'Sound on';
    mute.setAttribute('aria-pressed', settings.muted ? 'true' : 'false');
    musicIn.value = String(settings.music);
    fxIn.value = String(settings.effects);
  }
  function applyLevels() {
    if (!ctx) return;
    const t = ctx.currentTime;
    master.gain.setTargetAtTime(settings.muted ? 0 : 1, t, 0.02);
    musicBus.gain.setTargetAtTime(settings.music, t, 0.02);
    fxBus.gain.setTargetAtTime(settings.effects, t, 0.02);
  }
  function changed() { paint(); applyLevels(); save(settings); }

  function track(key) {
    const media = new Audio();
    media.preload = 'auto';
    media.src = new URL(MUSIC[key], AUDIO).href;
    media.loop = key === 'dusk';
    const gain = ctx.createGain();
    gain.gain.value = 0;
    ctx.createMediaElementSource(media).connect(gain).connect(musicBus);
    media.addEventListener('ended', () => {
      if (current === key && mood === 'sail') play(nextSail);
    });
    return { key, media, gain, fadeTimer: 0 };
  }

  function fadeOut(t) {
    const now = ctx.currentTime;
    t.gain.gain.cancelScheduledValues(now);
    t.gain.gain.setValueAtTime(t.gain.gain.value, now);
    t.gain.gain.linearRampToValueAtTime(0, now + FADE_S);
    clearTimeout(t.fadeTimer);
    t.fadeTimer = setTimeout(() => t.media.pause(), FADE_S * 1000 + 100);
  }
  function play(key) {
    if (key === 'sail' || key === 'crew') nextSail = key === 'sail' ? 'crew' : 'sail';
    for (const t of Object.values(tracks)) if (t.key !== key && !t.media.paused) fadeOut(t);
    const t = tracks[key];
    clearTimeout(t.fadeTimer);
    if (t.media.ended) t.media.currentTime = 0;
    const now = ctx.currentTime;
    t.gain.gain.cancelScheduledValues(now);
    t.gain.gain.setValueAtTime(t.gain.gain.value, now);
    t.gain.gain.linearRampToValueAtTime(1, now + (current ? FADE_S : 0.05));
    current = key;
    t.media.play().catch(() => {});
  }
  function setMood(moored) {
    const next = moored ? 'dusk' : 'sail';
    if (next === mood && current) return;
    mood = next;
    if (ctx) play(moored ? 'dusk' : nextSail);
  }

  async function decode(name) {
    const reply = await fetch(new URL(name, AUDIO));
    if (!reply.ok) throw new Error(`audio: ${name} unavailable`);
    return ctx.decodeAudioData(await reply.arrayBuffer());
  }
  function voice(key, level) {
    const gain = ctx.createGain();
    gain.gain.value = 0;
    gain.connect(fxBus);
    voices[key] = { gain, level, ends: 0 };
    return gain;
  }
  function shot(key) {
    if (!ctx) return;
    counts[key]++;
    const buffer = buffers[key];
    const v = voices[key];
    if (!buffer || !v) return;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(v.gain);
    const now = ctx.currentTime;
    v.gain.gain.cancelScheduledValues(now);
    v.gain.gain.setValueAtTime(v.level, now);
    v.gain.gain.setValueAtTime(0, now + buffer.duration);
    v.ends = now + buffer.duration;
    src.start(now);
  }

  async function start() {
    if (ctx) return;
    ctx = new AudioContext();
    master = ctx.createGain();
    musicBus = ctx.createGain();
    fxBus = ctx.createGain();
    musicBus.connect(master);
    fxBus.connect(master);
    master.connect(ctx.destination);
    applyLevels();
    for (const key of Object.keys(MUSIC)) tracks[key] = track(key);
    voice('flap', 0.7); voice('creak', 0.6); voice('bell', 0.9); voice('horn', 0.9); voice('click', 0.5);
    play(mood === 'dusk' ? 'dusk' : 'sail');
    const all = { ...LOOPS, ...SHOTS };
    const decoded = await Promise.all(Object.entries(all).map(async ([k, name]) => [k, await decode(name).catch(() => null)]));
    for (const [k, b] of decoded) buffers[k] = b;
    for (const key of Object.keys(LOOPS)) {
      const gain = ctx.createGain();
      gain.gain.value = key === 'ocean' ? OCEAN_GAIN : windLevel();
      gain.connect(fxBus);
      loops[key] = gain;
      if (!buffers[key]) continue;
      const src = ctx.createBufferSource();
      src.buffer = buffers[key];
      src.loop = true;
      src.connect(gain);
      src.start();
    }
  }

  function windLevel() { return Math.min(1, Math.max(0, speed / TOP_SPEED)); }

  function gesture(e) {
    if (e.type === 'keydown' && editable(e.target)) return;
    for (const type of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(type, gesture, true);
    void start();
  }
  for (const type of ['pointerdown', 'keydown', 'touchstart']) window.addEventListener(type, gesture, true);

  function onKey(e) {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey || editable(e.target)) return;
    if (e.code === 'KeyM') { settings.muted = !settings.muted; changed(); }
    else if (e.code === 'KeyH') shot('horn');
  }
  window.addEventListener('keydown', onKey);
  function onClick(e) { if (e.target.closest?.('button')) shot('click'); }
  root.addEventListener('click', onClick, true);
  mute.addEventListener('click', () => { settings.muted = !settings.muted; changed(); });
  musicIn.addEventListener('input', () => { settings.music = Number(musicIn.value); changed(); });
  fxIn.addEventListener('input', () => { settings.effects = Number(fxIn.value); changed(); });
  paint();

  function view(frame) {
    const self = frame?.ships?.find((s) => s.isSelf);
    if (!self) return;
    setMood(!!self.moored);
    // Bow through the wind (tack) or stern through it (gybe) flips the side the wind is on.
    const side = Math.sign(Math.sin(self.heading - (frame.wind?.dir ?? 0)));
    const now = performance.now();
    if (side && lastSide && side !== lastSide && !self.anchored && !self.moored && now - lastFlap > FLAP_GAP_MS) {
      lastFlap = now;
      shot('flap');
    }
    if (side) lastSide = side;
  }

  function authority(frame) {
    const own = frame?.fleet?.find((s) => s.hull.id === frame.ship);
    if (!own) return;
    speed = own.helm.anchored ? 0 : Math.max(0, own.hull.speed);
    if (ctx && loops.wind) loops.wind.gain.setTargetAtTime(windLevel(), ctx.currentTime, 0.3);
    const berth = own.berth ?? null;
    if (lastBerth !== undefined && berth != null && berth !== lastBerth) shot('bell');
    lastBerth = berth;
    wantMoored = berth != null;
    setMood(wantMoored);
    const now = performance.now();
    if (own.helm.turn && own.hull.speed >= HARD_TURN_SPEED && now - lastCreak >= CREAK_GAP_MS) {
      lastCreak = now;
      shot('creak');
    }
  }

  const hook = {
    get started() { return !!ctx; },
    get state() { return ctx ? ctx.state : 'none'; },
    get current() { return current; },
    get settings() { return { ...settings }; },
    counts,
    tracks() {
      return Object.fromEntries(Object.values(tracks).map((t) => [t.key, {
        paused: t.media.paused, time: t.media.currentTime, duration: t.media.duration, ended: t.media.ended,
      }]));
    },
    media(key) { return tracks[key]?.media || null; },
    gains() {
      if (!ctx) return null;
      const g = { master: master.gain.value, music: musicBus.gain.value, effects: fxBus.gain.value };
      for (const [k, t] of Object.entries(tracks)) g[k] = t.gain.gain.value;
      for (const [k, n] of Object.entries(loops)) g[k] = n.gain.value;
      for (const [k, v] of Object.entries(voices)) g[k] = v.gain.gain.value;
      return g;
    },
    ready() { return !!ctx && Object.keys(loops).length === 2; },
  };
  window.__fleetAudio = hook;

  return {
    view,
    authority,
    hide(hidden) { box.hidden = hidden; },
    dispose() {
      for (const type of ['pointerdown', 'keydown', 'touchstart']) window.removeEventListener(type, gesture, true);
      window.removeEventListener('keydown', onKey);
      root.removeEventListener('click', onClick, true);
      for (const t of Object.values(tracks)) { clearTimeout(t.fadeTimer); t.media.pause(); t.media.removeAttribute('src'); t.media.load(); }
      void ctx?.close();
      ctx = null;
      box.remove();
      sheet.remove();
      if (window.__fleetAudio === hook) delete window.__fleetAudio;
    },
  };
}
