import { HarbourSession, deviceProof } from '../net/session.js';
import { SailMedia } from '../net/media.js';
import { createHarbourView } from '../game/harbour.js';
import { Account } from './account.js';
import { BoatInput } from './boat.js';

const el = id => document.getElementById(id);
const view = createHarbourView(el('water'), { hudRoot: el('harbour'), sampleFrame });
const account = new Account();

// Ocean link.
let session = null, media = null, ship = null, generation = null, captain = '';
let principal = null, openedSignedIn = false, opening = null;
let helm, course = null, trimRate = 0, trimAt = 0, timer = 0;
// The anchor as it was before your own desktop lashed the helm; restored when you return.
let lashed = null;
// Whether your own desktop can open, and why not: { ok, reason }.
let desk = { ok: false, reason: 'Sign in with boat' };
let pendingName = null, retryTimer = 0, retryIn = 1000;
let build, wireChanged = false;
// Desktop authority.
let input = null, ownLive = false, takeBack = null, lastAction = null, options = null, optionsOrg = null;
// The session id whose end this page already acted on.
let endedSession = null;

const AOI_M = 250;
const MISSING = {
  'account.read': 'your account ID', 'sandbox.read': 'seeing your sandboxes', desktop: 'desktop streaming',
  exec: 'starting the capture helper', 'sandbox.create': 'creating sandboxes',
  'sandbox.delete-own': 'deleting sandboxes Fleet creates',
};

// ---------------------------------------------------------------- status

function status(text, tone = '') {
  const node = el('status');
  if (node.textContent !== text) node.textContent = text;
  node.className = 'deck-status' + (tone ? ' ' + tone : '');
}

function notice(text, tone = '') {
  el('notice-text').textContent = text;
  el('notice').className = 'notice' + (tone ? ' ' + tone : '');
  el('notice').hidden = !text;
}
el('notice-close').onclick = () => { el('notice').hidden = true; };

function sailingStatus() {
  status(account.state.signedIn ? 'Sailing as your boat captain' : 'Sailing as a guest');
}

// ---------------------------------------------------------------- ocean session

function stopSailing() {
  clearInterval(timer);
  timer = 0;
  dropInput(true);
  const oldMedia = media;
  media = null;
  oldMedia?.close();
  const old = session;
  session = null;
  return old?.close().catch(() => {});
}

async function enter(reconnecting = false) {
  if (opening) return;
  clearTimeout(retryTimer);
  const attempt = {};
  opening = attempt;
  let next, wanted;
  try {
    if (reconnecting) {
      const served = await servedBuild();
      if (wireChanged || served !== build) {
        opening = null;
        return reloadOnce(served);
      }
    }
    const st = account.state;
    const previous = principal;
    const signedOut = openedSignedIn && !st.signedIn;
    wanted = st.principal || 'guest';
    principal = wanted;
    openedSignedIn = st.signedIn;
    await stopSailing();
    if (signedOut && previous) {
      options = null;
      takeBack = null;
      await HarbourSession.discard(previous);
    }
    el('reconnect').hidden = true;
    el('reload').hidden = true;
    if (pendingName) status('Renaming…', 'wait');
    else if (!reconnecting) status('Joining the ocean…', 'wait');
    next = await HarbourSession.open({
      name: pendingName, principal: wanted, csrf: () => account.state.csrf,
      account: st.session,
      onAccount: (page, id) => { if (account.state.session === id) pushed(page); },
      credential: async (signal, id) => account.placeCredential(await deviceProof(), signal, id),
      onQueue: ahead => { if (opening === attempt) status(`Ocean full · ${ahead} ahead of you`, 'wait'); },
      onError: error => lost(error),
    });
  } catch (error) {
    if (opening !== attempt) return;
    opening = null;
    if (pendingName != null && ['NameTaken', 'Invalid'].includes(error.reason)) {
      renameError(error.reason === 'NameTaken' ? 'That name is taken. Choose another.' :
        'Choose a name with 1 to 24 characters.');
      pendingName = null;
      return enter();
    }
    return lost(error);
  }
  if (opening !== attempt || principal !== wanted) { await next.close().catch(() => {}); return; }
  opening = null;
  session = next;
  retryIn = 1000;
  if (pendingName != null) closeRename();
  pendingName = null;
  const initial = session.prediction.current;
  ship = initial.ship;
  generation = initial.generation;
  captain = initial.captains.find(c => c.ship === ship)?.name ?? '';
  el('captain').textContent = captain;
  el('name').value = captain;
  helm = { ...initial.fleet.find(s => s.hull.id === ship).helm };
  renderAccount();
  sailingStatus();
  await tick();
  if (session !== next) return;
  timer = setInterval(() => void tick().catch(() => sailingFailure('Could not update the helm.')), 100);
  await openMedia().catch(error => { el('media-state').textContent = error.message; });
}

async function servedBuild() {
  const reply = await fetch('/build', { cache: 'no-store', credentials: 'omit', mode: 'same-origin',
    redirect: 'error', signal: AbortSignal.timeout(3000) });
  const name = reply.ok ? await reply.text() : '';
  if (!/^[0-9a-f]{64}$/.test(name)) throw new Error('Fleet is unreachable');
  return name;
}

function reloadOnce(served) {
  const key = `fleet-reloaded:${served}`;
  try {
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1');
      location.reload();
      return;
    }
  } catch {
    // When storage is unavailable, the tab cannot remember an automatic reload.
  }
  status('Fleet has been updated. Reload to sail again.', 'bad');
  el('reconnect').hidden = true;
  el('reload').hidden = false;
}

function lost(error) {
  void stopSailing();
  el('media-state').textContent = '';
  wireChanged ||= error?.reason === 'Incompatible';
  status(error?.reason === 'Occupied' ? 'Ocean full. Waiting for a berth…' : 'Reconnecting…', 'wait');
  el('reconnect').hidden = false;
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void enter(true), retryIn);
  retryIn = 2000;
}
el('reconnect').onclick = () => { retryIn = 1000; void enter(true); };
el('reload').onclick = () => location.reload();

// ---------------------------------------------------------------- media (receive-only)

function renderMedia(m) {
  if (m !== media) return;
  const live = Array.from(m.watches.values()).filter(w => w.last && !w.stale).length;
  if (m.active && Array.from(m.watches.values()).some(w => w.stale)) {
    el('media-state').textContent = 'A nearby desktop stopped updating';
    return;
  }
  el('media-state').textContent = m.active ? (live ? `Nearby desktops · ${live} live` : 'No desktops nearby yet') :
    m.reason || 'Media closed';
}

async function openMedia() {
  media?.close();
  if (!session) return;
  const m = new SailMedia(session, view, renderMedia);
  media = m;
  renderMedia(m);
  try { await m.start(null, el('tcp').checked); }
  catch (error) { if (media === m) throw error; }
}
el('rejoin').onclick = () => openMedia().catch(error => { el('media-state').textContent = error.message; });

// ---------------------------------------------------------------- helm

function sailingFailure(message) {
  if (session?.link) status(message, 'bad');
}

async function moor() {
  try {
    const hull = session.prediction.current.fleet.find(s => s.hull.id === ship).hull;
    const ring = mooringRing(hull);
    if (ring == null) status('Reach a free lighthouse ring to moor.');
    else await session.intent({ Moor: ring });
  } catch { sailingFailure('Could not moor here.'); }
}
const LIMITS = { steps: 1000000n, bytes: 1048576n };
function mooringRing(hull) {
  for (let ring = 0; ring < 4; ring++)
    if (session.prediction.compute.sailing.can_moor(hull, ring, LIMITS).value) return ring;
  return null;
}

view.onIntent(it => {
  if (it.kind.startsWith('sail-')) {
    if (input && it.shipId === input.target.ship) input.input(it);
    return;
  }
  if (!session?.link || !helm) return;
  switch (it.kind) {
    case 'helm': course = null; helm.turn = -Math.sign(it.steer); break;
    case 'trim': trimRate = it.rate; break;
    case 'trim-auto': trimRate = 0; helm.sheet = -1; break;
    case 'anchor': helm.anchored = !helm.anchored; break;
    case 'moor': void moor(); break;
    case 'cast-off': session.intent('CastOff').catch(() => sailingFailure('Could not cast off.')); break;
    case 'course': course = it.heading; helm.anchored = false; break;
    case 'course-cancel': course = null; helm.turn = 0; break;
    // Your own desktop holds the ship still while you work; returning restores the anchor.
    case 'lash':
      if (it.on) { lashed = helm.anchored; helm.anchored = true; helm.turn = 0; course = null; trimRate = 0; }
      else if (lashed != null) { helm.anchored = lashed; lashed = null; }
      break;
  }
  steer();
});

// A changed helm reaches the prediction now and the wire within a frame.
function steer() {
  session?.steer(helm)?.catch(() => sailingFailure('Could not steer.'));
}

// Course keeping and trim run on the frame clock; trim moves 2% per 100 ms.
function driveHelm(frame, at) {
  let own = null;
  for (const s of frame.ships) if (s.isSelf) own = s;
  if (!own) return;
  if (course != null) {
    const delta = Math.atan2(Math.sin(course - own.heading), Math.cos(course - own.heading));
    helm.turn = Math.abs(delta) < .08 ? 0 : Math.sign(delta);
  }
  // The helm's sheet is a whole percent; the displayed trim is fractional.
  if (trimRate && at - trimAt >= 100) {
    trimAt = at;
    helm.sheet = Math.max(0, Math.min(100, Math.round(helm.sheet < 0 ? own.trim * 100 : helm.sheet) + Math.sign(trimRate) * 2));
  }
  steer();
}

// Buoys mark navigable water between the fixed basalt islands on the chart.
const routes = {
  home: [[-32, 8, 'Lighthouse approach'], [-24, 7, 'West mooring']],
  north: [[-45, 38, 'Basalt channel'], [-22, 105, 'North reach'], [66, 137, 'Outer islets']],
  east: [[-30, -34, 'Quay approach'], [48, -64, 'Copper passage'], [114, -34, 'East reach']],
};
// The charted route lives in the hotbar's overflow menu.
const route = document.createElement('select');
route.id = 'route';
route.append(new Option('Lighthouse berth', 'home'), new Option('Northern islets', 'north'), new Option('Eastern passage', 'east'));
const routeLabel = document.createElement('label');
routeLabel.append('Charted route', route);
view.hotbarMenu.append(routeLabel);
let leg = 0;
route.onchange = () => { leg = 0; };
function waypoint(own) {
  const legs = routes[route.value];
  const [x, north, name] = legs[leg];
  const z = -north;
  const distance = Math.hypot(x - own.x, z - own.z);
  if (distance < 5 && leg + 1 < legs.length) leg++;
  const bearing = Math.round((Math.atan2(x - own.x, own.z - z) * 180 / Math.PI + 360) % 360);
  return distance < 5 ? name + ' reached' : `${name} · ${bearing}° · ${Math.round(distance)} m`;
}

function sampleFrame(at) {
  const frame = session?.snapshot(at);
  if (frame && helm) driveHelm(frame, at);
  if (frame && media) media.frame(frame);
  return frame;
}

async function tick() {
  const frame = session?.snapshot();
  if (!frame) return;
  const own = frame.ships.find(s => s.isSelf);
  view.applyAuthority(session.prediction.current);
  authority(frame);
  const hull = session.prediction.current.fleet.find(s => s.hull.id === ship)?.hull;
  view.setHelm({
    anchored: helm.anchored, moored: own.moored, canMoor: !own.moored && !!hull && mooringRing(hull) != null,
    sheet: helm.sheet, course: course != null, desk, waypoint: waypoint(own),
    edge: !!hull && session.prediction.compute.sailing.edge_turn(hull, LIMITS).value !== 0,
  });
  fitDeck();
}

// The card stops above whichever HUD piece sits below it (minimap, hotbar), at any width.
function fitDeck() {
  const deck = el('deck');
  const box = deck.getBoundingClientRect();
  let floor = innerHeight - 16;
  for (const node of document.querySelectorAll('.mm-root, .hv-hotbar')) {
    if (node.hidden || node.closest('[hidden]')) continue;
    const r = node.getBoundingClientRect();
    if (r.height && r.left < box.right && r.right > box.left && r.top > box.top) floor = Math.min(floor, r.top - 12);
  }
  const height = `${Math.max(160, Math.floor(floor - box.top))}px`;
  if (deck.style.maxHeight !== height) deck.style.maxHeight = height;
}
addEventListener('resize', fitDeck);

// ---------------------------------------------------------------- desktop authority

const option = v => v && typeof v === 'object' && 'tag' in v ? (v.tag === 'Some' ? v.value : null) : (v ?? null);

// Public control status a captain row carries: whether its desktop is live, who holds its input,
// the control epoch and whether a taken-back controller's guest has not yet confirmed release.
function deskOf(row) {
  const live = media?.desktops?.find(d => d.ship === row?.ship &&
    String(d.generation) === String(row?.generation));
  if (live) return { live: true, controller: live.controller, epoch: String(live.input_epoch),
    publication: String(live.publish_epoch), releasing: !live.released };
  const d = option(row?.desk);
  if (!d) return { live: false, controller: null, epoch: '0', releasing: false };
  const controller = option(d.controller);
  return { live: !!d.live, controller: controller == null ? null : Number(controller), epoch: String(d.epoch ?? 0), publication: String(d.publish_epoch ?? 1),
    releasing: !!d.releasing };
}

function nameOf(rows, id) {
  return rows.get(id)?.name ?? `ship ${id}`;
}

function authority(frame) {
  const current = session?.prediction.current;
  if (!current) return;
  const st = account.state;
  const rows = new Map(current.captains.filter(c => c.attached).map(c => [c.ship, c]));
  const mine = deskOf(rows.get(ship));
  if (st.signedIn && mine.live !== ownLive) { ownLive = mine.live; renderAccount(); }
  const ownerLive = st.signedIn && mine.live;
  const ownerHolds = ownerLive && (mine.controller == null || mine.controller === ship);
  desk = !st.signedIn ? { ok: false, reason: 'Sign in with boat' } : ownerLive ? { ok: true } :
    { ok: false, reason: 'Attach or create a desktop from the ship’s desk' };
  view.setSailAccess(ship, { canType: ownerHolds, empty: !st.signedIn ?
    'Sign in with boat to bring a desktop onto this sail.' : ownerLive ? 'Waiting for your desktop’s first frame…' :
      'Attach or create a desktop from the ship’s desk.' });
  let driving = null;
  for (const [id, row] of rows) {
    if (id === ship) continue;
    const d = deskOf(row);
    const mineToDrive = d.live && d.controller === ship;
    view.setSailAccess(id, { canType: mineToDrive });
    if (mineToDrive) driving = { ship: id, generation: row.generation, epoch: d.epoch, publication: d.publication, name: row.name };
  }

  // Every desktop this page may type into right now, and the one it is focused on.
  const held = [];
  if (ownerHolds) held.push({ target: { ship, generation }, epochs: { publication: mine.publication, control: mine.epoch } });
  if (driving) held.push({ target: { ship: driving.ship, generation: driving.generation }, epochs: { publication: driving.publication, control: driving.epoch } });
  const focused = view.focused;
  const want = held.find(h => h.target.ship === focused) ?? null;
  if (input && (!want || !input.matches(want.target, want.epochs))) {
    // Still holding it (focus moved away): release what is down. Fenced: drop silently.
    dropInput(held.some(h => input.matches(h.target, h.epochs)));
  }
  if (want && !input) {
    input = new BoatInput(account, want.target, want.epochs, inputError);
    input.focus(true);
  }
  if (takeBack && !mine.releasing && mine.controller == null) {
    takeBack = null;
    status('You have your desktop’s input back.');
  }
  renderControl(rows, mine, ownerLive, driving, frame);
}

// release=false: a newer epoch or generation fenced this sender, so nothing more of it may leave.
function dropInput(release) {
  if (!input) return;
  const old = input;
  input = null;
  if (release) old.end();
  else old.close();
}

function inputError(error) {
  status(error.status === 403 ? 'You no longer control that desktop.' : error.status === 409 ?
    'Control changed. Keys stopped.' : error.message, 'bad');
}
view.onFocusChange(() => { const frame = session?.snapshot(); if (frame) authority(frame); });
window.addEventListener('blur', () => input?.focus(false));
window.addEventListener('focus', () => input?.focus(true));
document.addEventListener('visibilitychange', () => input?.focus(!document.hidden && document.hasFocus()));

// The focus bar and the desk show who holds input and give the owner grant and take-back.
const chip = document.createElement('span');
chip.className = 'hv-chip';
chip.setAttribute('role', 'status');
const chipTakeBack = document.createElement('button');
chipTakeBack.type = 'button';
chipTakeBack.className = 'hv-btn';
chipTakeBack.textContent = 'Take back';
chipTakeBack.onclick = () => void revoke();
view.focusExtra.append(chip, chipTakeBack);

function setText(node, html) {
  if (node.dataset.html !== html) { node.dataset.html = html; node.innerHTML = html; }
}
const esc = s => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function renderControl(rows, mine, ownerLive, driving, frame) {
  const focused = view.focused;
  // Focus bar.
  let line = '', pending = false, canTakeBack = false;
  if (focused === ship && ownerLive) {
    if (takeBack || mine.releasing) { line = `Taking back · waiting for <b>${esc(nameOf(rows, takeBack?.from ?? mine.controller))}</b> to release`; pending = true; }
    else if (mine.controller != null && mine.controller !== ship) { line = `Input: <b>${esc(nameOf(rows, mine.controller))}</b>`; canTakeBack = true; }
    else line = 'Input: <b>you</b>';
  } else if (focused != null && focused !== ship) {
    const d = deskOf(rows.get(focused));
    line = driving?.ship === focused ? 'Input: <b>you</b> · shared by the owner' :
      d.controller != null && d.controller !== focused ? `View only · input: <b>${esc(nameOf(rows, d.controller))}</b>` : 'View only';
  }
  setText(chip, line);
  chip.classList.toggle('pending', pending);
  chip.hidden = !line;
  chipTakeBack.hidden = !canTakeBack;

  // Desk.
  el('live').hidden = !ownerLive;
  if (ownerLive) {
    const state = el('control-state');
    if (takeBack || mine.releasing) {
      setText(state, `Input is back with you. Waiting for <b>${esc(nameOf(rows, takeBack?.from ?? mine.controller))}</b>’s desktop keys to release…`);
      state.classList.add('pending');
    } else if (mine.controller != null && mine.controller !== ship) {
      setText(state, `<b>${esc(nameOf(rows, mine.controller))}</b> has control of your desktop.`);
      state.classList.remove('pending');
    } else {
      setText(state, 'Only you can type into your desktop.');
      state.classList.remove('pending');
    }
    const shared = mine.controller != null && mine.controller !== ship && !takeBack;
    el('takeback').hidden = !shared;
    el('grant-row').hidden = shared || !account.state.capabilities.control;
    nearbyCaptains(rows, frame);
  }
  el('driving').hidden = !driving;
  if (driving) setText(el('driving-text'), `<b>${esc(driving.name)}</b> gave you control of their desktop.`);
  el('driving-open').onclick = () => driving && view.focusSail(driving.ship);
  nearbyDesktops(rows, frame, driving);
}

// Any captain can watch a nearby live desktop. Opening it grants no input.
function nearbyDesktops(rows, frame, driving) {
  const own = frame.ships.find(s => s.isSelf);
  const near = frame.ships.filter(s => !s.isSelf && deskOf(rows.get(s.id)).live &&
    Math.hypot(s.x - own.x, s.z - own.z) <= AOI_M).sort((a, b) => a.owner.localeCompare(b.owner));
  const key = near.map(s => `${s.id}:${s.owner}:${driving?.ship === s.id}`).join(',');
  const list = el('nearby-list');
  el('nearby').hidden = !near.length;
  if (list.dataset.key === key) return;
  list.dataset.key = key;
  list.replaceChildren(...near.map(s => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary nearby';
    button.dataset.ship = String(s.id);
    const name = document.createElement('span');
    name.textContent = `${s.owner}’s desktop`;
    const sub = document.createElement('span');
    sub.className = 'sub';
    sub.textContent = driving?.ship === s.id ? 'You have control' : 'View only';
    button.append(name, sub);
    button.onclick = () => view.focusSail(s.id);
    return button;
  }));
}

function nearbyCaptains(rows, frame) {
  const own = frame.ships.find(s => s.isSelf);
  const near = frame.ships.filter(s => !s.isSelf && !s.isAgent && rows.has(s.id) &&
    Math.hypot(s.x - own.x, s.z - own.z) <= AOI_M).sort((a, b) => a.owner.localeCompare(b.owner));
  const select = el('controller');
  const key = near.map(s => s.id + ':' + s.owner).join(',');
  if (select.dataset.key !== key) {
    const chosen = select.value;
    select.dataset.key = key;
    select.replaceChildren(...(near.length ? near.map(s => new Option(s.owner, String(s.id))) :
      [new Option('No captains nearby', '')]));
    if (near.some(s => String(s.id) === chosen)) select.value = chosen;
  }
  select.disabled = el('grant').disabled = !near.length;
}

el('grant').onclick = () => {
  const id = Number(el('controller').value);
  const row = session?.prediction.current?.captains.find(c => c.ship === id && c.attached);
  if (!row) return;
  void act(el('grant'), () => account.grant({ ship: id, generation: String(row.generation) }), () =>
    status(`${row.name} can now type into your desktop.`));
};

async function revoke() {
  if (takeBack) return;
  const current = session?.prediction.current;
  const mine = deskOf(current?.captains.find(c => c.ship === ship));
  if (mine.controller == null) return;
  takeBack = { from: mine.controller, epoch: mine.epoch };
  try {
    await account.revoke(mine.epoch);
  } catch (error) {
    takeBack = null;
    accountError(error);
  }
}
el('takeback').onclick = () => void revoke();
el('focus-desktop').onclick = () => view.focusSail(ship);

// ---------------------------------------------------------------- account and desktop desk

function phaseView(st) {
  const b = st.binding;
  const where = b.provenance === 'Owned' ? 'the desktop Fleet created' : 'your sandbox';
  switch (b.phase) {
    case 'none': return null;
    case 'attaching': return ['busy', 'Checking the sandbox you picked…'];
    case 'planned': case 'issued': case 'creating': return ['busy', 'Creating your desktop at boat…'];
    case 'provisioning': case 'starting': return ['busy', `Starting ${where}’s desktop stream…`];
    case 'live': return ['live', b.provenance === 'Owned' ? 'Your new desktop is live on your sail.' :
      'Your running sandbox is live on your sail.'];
    case 'retiring': case 'cleanup': return ['busy', `Cleaning up ${where}…`];
    case 'unresolved': return ['bad', 'Boat has not confirmed what happened to the requested sandbox. Fleet will not create another until it does. Check your sandboxes at boat.dev.'];
    case 'blocked': return ['bad', 'Boat consent changed, so Fleet stopped using your desktop. Sign in with boat again to grant it back.'];
    case 'unavailable': return ['bad', 'Your desktop is unreachable at boat right now. Fleet will retry on its own.'];
    default: return ['idle', b.phase];
  }
}

function missingText(st) {
  if (!st.missing.length) return '';
  const what = st.missing.map(s => MISSING[s] ?? s).join(', ');
  if (!st.capabilities.attach) return `Boat didn’t grant ${what}. Fleet can’t show a desktop until you allow it at boat.`;
  if (!st.capabilities.create) return `Boat didn’t grant ${what}. You can still attach a sandbox that’s already running.`;
  return `Boat didn’t grant ${what}.`;
}

function renderAccount() {
  const st = account.state;
  document.body.classList.toggle('signed-in', st.signedIn);
  el('signin').hidden = st.signedIn;
  el('signin-csrf').value = st.csrf;
  el('signin-button').disabled = !st.csrf;
  el('kind').textContent = st.signedIn ? 'Signed in with boat' : 'Guest · this device';
  el('desktop').hidden = el('account').hidden = !st.signedIn;

  const phase = phaseView(ownLive
    ? { ...st, binding: { ...st.binding, phase: 'live' } } : st);
  el('phase').hidden = !phase && !lastAction?.failed;
  if (lastAction?.failed) {
    el('phase').className = 'phase bad';
    el('phase-text').textContent = lastAction.failed;
    el('phase-retry').hidden = !lastAction.retry;
  } else if (phase) {
    el('phase').className = 'phase ' + phase[0];
    el('phase-text').textContent = phase[1];
    el('phase-retry').hidden = true;
  }
  const missing = missingText(st);
  el('missing').textContent = missing;
  el('missing').hidden = !st.signedIn || !missing;

  const idle = st.signedIn && st.binding.phase === 'none';
  el('attach').hidden = !idle || !st.capabilities.attach;
  const create = options?.create;
  el('create').hidden = !idle || !st.capabilities.create || !create?.allowed;
  if (idle && (st.capabilities.attach || st.capabilities.create) && !options) void loadOptions();
  if (!idle) options = null;
  renderCleanup(st);
  if (!st.signedIn) el('live').hidden = true;
}

function renderCleanup(st) {
  const c = st.cleanup;
  const ref = c?.reference ? ` (reference ${c.reference})` : '';
  const remote = !c ? '' : {
    pending: `Remote cleanup pending${ref}. Fleet is waiting for boat to confirm.`,
    deleted: 'The desktop Fleet created was permanently deleted at boat.',
    detached: 'Fleet stopped using your sandbox. It is still running at boat.',
    blocked: `Cleanup needs you${ref}: Fleet lost the authority to delete the desktop it created. Delete it at boat.dev.`,
    revoked: 'Fleet’s access to your boat account was revoked.',
  }[c.state] ?? '';
  const provider = c?.provider_revoked === true ? 'Boat confirmed Fleet’s access was revoked.' :
    c?.provider_revoked === false ? 'Boat has not yet confirmed revocation.' : '';
  const text = [remote, provider].filter(Boolean).join(' ');
  el('cleanup').textContent = text;
  el('cleanup').hidden = !text;
  if (!st.signedIn && text) notice(text, c.state === 'deleted' || c.state === 'detached' ? 'good' : '');
}

async function loadOptions(org = optionsOrg) {
  const token = {};
  loadOptions.token = token;
  try {
    const data = await account.options(org);
    if (loadOptions.token !== token) return;
    options = data;
    optionsOrg = data.org ?? org ?? null;
    renderOptions();
    renderAccount();
  } catch (error) {
    if (loadOptions.token === token) accountError(error);
  }
}

function renderOptions() {
  const select = el('org');
  const orgs = options.orgs ?? [];
  select.replaceChildren(...orgs.map(o => new Option(o.name ?? o.id, o.id)));
  if (optionsOrg) select.value = optionsOrg;
  select.disabled = orgs.length < 2;
  const list = el('target-list');
  const running = (options.sandboxes ?? []).filter(s => (s.state ?? s.status) === 'running');
  if (!running.length) {
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = 'No running sandboxes in this place. Start one at boat.dev, then refresh.';
    const refresh = document.createElement('button');
    refresh.type = 'button';
    refresh.className = 'ghost small';
    refresh.textContent = 'Refresh';
    refresh.onclick = () => void loadOptions();
    list.replaceChildren(empty, refresh);
  } else {
    list.replaceChildren(...running.map((s, i) => {
      const label = document.createElement('label');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'target';
      radio.value = s.id;
      radio.checked = running.length === 1 && i === 0;
      const text = document.createElement('span');
      text.textContent = s.name || s.id;
      const sub = document.createElement('span');
      sub.className = 'sub';
      sub.textContent = `${s.id} · running`;
      text.append(sub);
      label.append(radio, text);
      return label;
    }));
    if (options.more) {
      const more = document.createElement('p');
      more.className = 'empty';
      more.textContent = `Showing the first ${running.length}.`;
      list.append(more);
    }
  }
  el('attach-button').disabled = !el('target-list').querySelector('input:checked');
  const create = options.create ?? {};
  const orgName = orgs.find(o => o.id === optionsOrg)?.name ?? optionsOrg ?? 'your boat place';
  const hours = Math.round((create.ttlSeconds ?? 3600) / 360) / 10;
  el('terms').replaceChildren(...[
    `A new ${create.size ?? 'standard'} sandbox in ${orgName}`,
    `Boat bills its running time to ${orgName}`,
    `Stops automatically after ${hours} hour${hours === 1 ? '' : 's'}`,
    'Permanently deleted (machine, snapshots and files) when you disconnect or it expires',
  ].map(t => Object.assign(document.createElement('li'), { textContent: t })));
  el('terms').id = 'terms';
  el('create-button').setAttribute('aria-describedby', 'terms');
  el('env').hidden = el('env-label').hidden = !create.environmentRequired;
  el('env').required = !!create.environmentRequired;
}

el('org').onchange = () => { optionsOrg = el('org').value; void loadOptions(optionsOrg); };
el('target-list').onchange = () => { el('attach-button').disabled = !el('target-list').querySelector('input:checked'); };

el('attach').onsubmit = event => {
  event.preventDefault();
  const chosen = el('target-list').querySelector('input:checked')?.value;
  if (!chosen) return;
  void act(el('attach-button'), () => account.attach(optionsOrg, chosen));
};
el('create').onsubmit = event => {
  event.preventDefault();
  const env = el('env').hidden ? null : el('env').value.trim();
  if (!el('env').hidden && !env) { el('env').focus(); return; }
  void act(el('create-button'), () => account.create(optionsOrg, env));
};

el('disconnect').onclick = () => void act(el('disconnect'), () => account.disconnect(), () => {
  status('Disconnected from boat. Back on your guest ship.');
});

// Run one explicit account action. The button stays disabled until it settles, so a double
// click sends one request; a 503 offers a retry that only another click can trigger.
async function act(button, call, done) {
  if (button.disabled || act.busy) return;
  act.busy = true;
  button.disabled = true;
  lastAction = null;
  try {
    const reply = await call();
    done?.(reply);
    await applyAccount();
  } catch (error) {
    if (error.status === 503) lastAction = { failed: error.message + ' Try again in a moment.', retry: () => act(button, call, done) };
    accountError(error);
  } finally {
    act.busy = false;
    button.disabled = false;
    renderAccount();
  }
}
el('phase-retry').onclick = () => { const retry = lastAction?.retry; lastAction = null; retry?.(); };

function accountError(error) {
  if (error.status === 401) status('Your boat sign-in ended. You’re sailing as a guest.', 'wait');
  else if (error.status === 403) { status('Boat consent no longer allows that.', 'bad'); options = null; }
  else if (error.status === 409) status('That changed in another tab. Showing the current state.', 'wait');
  else if (error.status !== 503) status(error.message, 'bad');
  if (error.status === 401) void refreshAccount();
}

// The account view is pushed: the ocean link carries this session's `accounts.own`
// subscription. A page re-reads /auth/session only to start, after its session ended,
// or after an action said the session is gone.
function pushed(page) {
  if (page) {
    endedSession = null;
    account.apply(page);
    void applyAccount();
    return;
  }
  const ended = account.state.session;
  if (endedSession === ended) return;
  endedSession = ended;
  if (account.state.signedIn) status('Your boat sign-in ended. You’re sailing as a guest.', 'wait');
  account.ended();
  void stopSailing();
  renderAccount();
  void refreshAccount();
}

async function refreshAccount(wait = 1000) {
  try {
    await account.refresh(AbortSignal.timeout(5000));
  } catch (error) {
    status('Fleet is unreachable. Retrying…', 'wait');
    clearTimeout(refreshAccount.timer);
    refreshAccount.timer = setTimeout(() => void refreshAccount(2000), wait);
    return;
  }
  await applyAccount();
}

// Render the current account and move the ocean link to a changed principal or session.
// A page whose session ended has no link; it joins again as whoever it is now.
async function applyAccount() {
  renderAccount();
  const next = account.state.principal || 'guest';
  if ((next !== principal || !session) && opening == null) {
    options = null;
    takeBack = null;
    await enter();
  } else if (session && session.account !== account.state.session) {
    session.follow(account.state.session);
  }
}

// ---------------------------------------------------------------- name

function openRename() {
  el('rename').hidden = false;
  el('rename-open').setAttribute('aria-expanded', 'true');
  el('name').value = captain;
  el('name').focus();
  el('name').select();
}
function closeRename() {
  el('rename').hidden = true;
  el('rename-open').setAttribute('aria-expanded', 'false');
  el('rename-error').textContent = '';
}
function renameError(text) {
  el('rename').hidden = false;
  el('rename-open').setAttribute('aria-expanded', 'true');
  el('rename-error').textContent = text;
  el('name').setAttribute('aria-invalid', 'true');
}
el('rename-open').onclick = () => (el('rename').hidden ? openRename() : closeRename());
el('rename-cancel').onclick = closeRename;
el('rename').onsubmit = event => {
  event.preventDefault();
  const name = el('name').value;
  const scalars = [...name].length;
  el('name').removeAttribute('aria-invalid');
  if (!name.trim() || scalars > 24) { renameError('Choose a name with 1 to 24 characters.'); return; }
  if (name === captain) { closeRename(); return; }
  el('rename-error').textContent = '';
  pendingName = name;
  void enter();
};

el('desk-toggle').onclick = () => {
  const open = el('desk').hidden;
  el('desk').hidden = !open;
  el('desk-toggle').setAttribute('aria-expanded', String(open));
};

// ---------------------------------------------------------------- start

const NOTICES = {
  'signed-in': ['Signed in with boat.', 'good'],
  denied: ['Sign-in cancelled at boat. You’re still sailing as a guest.', ''],
  cancelled: ['Sign-in cancelled at boat. You’re still sailing as a guest.', ''],
  'missing-consent': ['Boat didn’t share your account ID, so Fleet kept you on your guest ship.', ''],
  expired: ['That sign-in took too long. Try again.', ''],
};

async function start() {
  status('Joining the ocean…', 'wait');
  for (let wait = 1000; ; wait = 2000) {
    try { build = await servedBuild(); await account.refresh(AbortSignal.timeout(5000)); break; }
    catch { status('Fleet is unreachable. Retrying…', 'wait'); await new Promise(r => setTimeout(r, wait)); }
  }
  const shown = NOTICES[account.state.notice];
  if (shown) notice(...shown);
  // The card itself says who is signed in; the welcome line only needs a moment.
  if (account.state.notice === 'signed-in')
    setTimeout(() => { if (el('notice-text').textContent === shown[0]) el('notice').hidden = true; }, 6000);
  if (account.state.signedIn) {
    el('desk').hidden = false;
    el('desk-toggle').setAttribute('aria-expanded', 'true');
  }
  renderAccount();
  await enter();
}
void start();

window.addEventListener('pagehide', () => {
  dropInput(true);
  clearInterval(timer);
  clearTimeout(refreshAccount.timer);
  clearTimeout(retryTimer);
  media?.close();
  void session?.close().catch(() => {});
  view.dispose();
}, { once: true });
