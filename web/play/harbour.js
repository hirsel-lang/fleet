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
let helm, course = null, mediaRetry = 0;
let desk = { ok: false, reason: 'Sign in with Boat to open your desktop' };
let pendingName = null, retryTimer = 0, retryIn = 1000;
let build, wireChanged = false;
// Desktop authority & instant Boat connect.
let input = null, ownLive = false, takeBack = null;
let autoConnectSession = null, connectingBoat = false, connectError = null;
let endedSession = null;
let lastHelmKey = '', lastEdge = false;

const AOI_M = 250;
const LIMITS = { steps: 1000000n, bytes: 1048576n };

function setHidden(node, hidden) {
  if (node.hidden !== hidden) node.hidden = hidden;
}
function setDisabled(node, disabled) {
  if (node.disabled !== disabled) node.disabled = disabled;
}
function setClass(node, name) {
  if (node.className !== name) node.className = name;
}
function setClassFlag(node, cls, on) {
  if (node.classList.contains(cls) !== !!on) node.classList.toggle(cls, !!on);
}

// ---------------------------------------------------------------- banners & notices

function offline(text, showReload = false) {
  const next = text || '';
  if (el('offline-text').textContent !== next) el('offline-text').textContent = next;
  setHidden(el('reload'), !showReload);
  setHidden(el('offline'), !text);
}

function notice(text, tone = '') {
  if (el('notice-text').textContent !== text) el('notice-text').textContent = text;
  setClass(el('notice'), 'notice' + (tone ? ' ' + tone : ''));
  setHidden(el('notice'), !text);
}
el('notice-close').onclick = () => { setHidden(el('notice'), true); };

// ---------------------------------------------------------------- ocean session

function stopSailing() {
  clearTimeout(mediaRetry);
  mediaRetry = 0;
  dropInput(true);
  const oldMedia = media;
  media = null;
  oldMedia?.close();
  const old = session;
  session = null;
  lastHelmKey = '';
  lastEdge = false;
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
      takeBack = null;
      autoConnectSession = null;
      connectError = null;
      await HarbourSession.discard(previous);
    }
    if (reconnecting) offline('Reconnecting…');
    next = await HarbourSession.open({
      name: pendingName, principal: wanted, csrf: () => account.state.csrf,
      account: st.session,
      onAccount: (page, id) => { if (account.state.session === id) pushed(page); },
      credential: async (signal, id) => account.placeCredential(await deviceProof(), signal, id),
      onQueue: ahead => { if (opening === attempt) offline(`Ocean full · ${ahead} ahead of you`); },
      onError: error => lost(error),
      onFrame: frame => { if (session === next) onOceanFrame(frame); },
    });
  } catch (error) {
    if (opening !== attempt) return;
    opening = null;
    if (pendingName != null && ['NameTaken', 'Invalid'].includes(error.reason)) {
      renameError(error.reason === 'NameTaken' ? 'That name is taken.' : 'Use 1 to 24 characters.');
      pendingName = null;
      return enter();
    }
    return lost(error);
  }
  if (opening !== attempt || principal !== wanted) { await next.close().catch(() => {}); return; }
  opening = null;
  session = next;
  retryIn = 1000;
  offline('');
  if (pendingName != null) closeRename();
  pendingName = null;
  const initial = session.prediction.current;
  ship = initial.ship;
  generation = initial.generation;
  captain = initial.captains.find(c => c.ship === ship)?.name ?? '';
  el('captain').textContent = captain;
  if (el('rename').hidden) el('name').value = captain;
  helm = { ...initial.fleet.find(s => s.hull.id === ship).helm };
  renderAccount();
  maybeAutoConnect();
  onOceanFrame(initial);
  if (session !== next) return;
  void openMedia();
}

async function servedBuild() {
  const reply = await fetch('/build', { cache: 'no-store', credentials: 'omit', mode: 'same-origin',
    redirect: 'error', signal: AbortSignal.timeout(3000) });
  const name = reply.ok ? await reply.text() : '';
  if (!/^[0-9a-f]{64}$/.test(name)) throw new Error('Offline');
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
  } catch {}
  offline('Update ready', true);
}

function lost(error) {
  void stopSailing();
  wireChanged ||= error?.reason === 'Incompatible';
  offline(error?.reason === 'Occupied' ? 'Ocean full · waiting…' : 'Reconnecting…');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => void enter(true), retryIn);
  retryIn = Math.min(4000, retryIn + 1000);
}
el('reload').onclick = () => location.reload();

// ---------------------------------------------------------------- media (silent background receive)

function openMedia(backoff = 3000) {
  clearTimeout(mediaRetry);
  mediaRetry = 0;
  media?.close();
  const current = session;
  if (!current) return;
  const m = new SailMedia(current, view, updated => {
    if (updated === media && session === current) {
      if (!updated.active) {
        clearTimeout(mediaRetry);
        mediaRetry = setTimeout(() => void openMedia(Math.min(10000, backoff * 2)), backoff);
      } else if (session.prediction.current) {
        onOceanFrame(session.prediction.current);
      }
    }
  });
  media = m;
  return m.start(null, false).catch(() => {
    if (media === m && session === current) {
      clearTimeout(mediaRetry);
      mediaRetry = setTimeout(() => void openMedia(Math.min(10000, backoff * 2)), backoff);
    }
  });
}

// ---------------------------------------------------------------- helm (pure WASD / Arrows)

view.onIntent(it => {
  if (it.kind.startsWith('sail-')) {
    if (input && it.shipId === input.target.ship) input.input(it);
    return;
  }
  if (!session?.link || !helm) return;
  switch (it.kind) {
    case 'helm':
      course = null;
      helm.turn = -Math.sign(it.steer || 0);
      helm.throttle = Math.sign(it.throttle || 0);
      break;
    case 'course':
      course = it.heading;
      helm.throttle = 1;
      break;
    case 'course-cancel':
      course = null;
      helm.turn = 0;
      helm.throttle = 0;
      break;
    case 'stop':
      if (it.on) {
        course = null;
        helm.turn = 0;
        helm.throttle = 0;
      }
      break;
  }
  syncHelm();
  steer();
});

function steer() {
  session?.steer(helm)?.catch(() => {});
}

function driveHelm(frame) {
  let own = null;
  for (const s of frame.ships) if (s.isSelf) own = s;
  if (!own) return;
  if (course != null) {
    const delta = Math.atan2(Math.sin(course - own.heading), Math.cos(course - own.heading));
    helm.turn = Math.abs(delta) < .08 ? 0 : Math.sign(delta);
    helm.throttle = 1;
    steer();
  }
}

function sampleFrame(at) {
  const frame = session?.snapshot(at);
  if (frame && helm) driveHelm(frame);
  if (frame && media) media.frame(frame);
  return frame;
}

function syncHelm(edge = lastEdge) {
  lastEdge = edge;
  const key = `${course != null}|${edge}|${desk.ok}|${desk.reason || ''}`;
  if (key === lastHelmKey) return;
  lastHelmKey = key;
  view.setHelm({ course: course != null, desk, edge });
}

function onOceanFrame(current) {
  if (!session || !current) return;
  view.applyAuthority(current);
  authority(current);
  const hull = current.fleet.find(s => s.hull.id === ship)?.hull;
  const edge = !!hull && (Math.abs(hull.x) >= 395000 || Math.abs(hull.z) >= 395000) &&
    session.prediction.compute.sailing.edge_turn(hull, LIMITS).value !== 0;
  syncHelm(edge);
}

function fitDeck() {
  const deck = el('deck');
  const box = deck.getBoundingClientRect();
  let floor = innerHeight - 16;
  for (const node of document.querySelectorAll('.mm-root, .hv-hotbar')) {
    if (node.hidden || node.closest('[hidden]')) continue;
    const r = node.getBoundingClientRect();
    if (r.height && r.left < box.right && r.right > box.left && r.top > box.top) floor = Math.min(floor, r.top - 12);
  }
  const height = `${Math.max(140, Math.floor(floor - box.top))}px`;
  if (deck.style.maxHeight !== height) deck.style.maxHeight = height;
}
// Layout size changes only trigger fitDeck via ResizeObserver (never polled on a timer).
const deckObserver = new ResizeObserver(fitDeck);
deckObserver.observe(el('harbour'));
for (const node of document.querySelectorAll('.mm-root, .hv-hotbar')) deckObserver.observe(node);
addEventListener('resize', fitDeck);

// ---------------------------------------------------------------- desktop authority

const option = v => v && typeof v === 'object' && 'tag' in v ? (v.tag === 'Some' ? v.value : null) : (v ?? null);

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

function authority(current = session?.prediction.current) {
  if (!current) return;
  const st = account.state;
  const rows = new Map(current.captains.filter(c => c.attached).map(c => [c.ship, c]));
  const mine = deskOf(rows.get(ship));
  if (st.signedIn && mine.live !== ownLive) {
    const dropped = ownLive && !mine.live;
    ownLive = mine.live;
    renderAccount();
    if (dropped) void refreshAccount();
  }
  const ownerLive = st.signedIn && mine.live;
  const ownerHolds = ownerLive && (mine.controller == null || mine.controller === ship);
  desk = !st.signedIn ? { ok: false, reason: 'Sign in with Boat to open your desktop' } :
    ownerLive ? { ok: true } : { ok: false, reason: 'Starting your desktop…' };
  view.setSailAccess(ship, { canType: ownerHolds, empty: !st.signedIn ?
    'Sign in with Boat to put your desktop on your sail.' : ownerLive ? 'Waiting for your desktop…' :
      'Starting your desktop…' });
  let driving = null;
  for (const [id, row] of rows) {
    if (id === ship) continue;
    const d = deskOf(row);
    const mineToDrive = d.live && d.controller === ship;
    view.setSailAccess(id, { canType: mineToDrive });
    if (mineToDrive) driving = { ship: id, generation: row.generation, epoch: d.epoch, publication: d.publication, name: row.name };
  }

  const held = [];
  if (ownerHolds) held.push({ target: { ship, generation }, epochs: { publication: mine.publication, control: mine.epoch } });
  if (driving) held.push({ target: { ship: driving.ship, generation: driving.generation }, epochs: { publication: driving.publication, control: driving.epoch } });
  const focused = view.focused;
  const want = held.find(h => h.target.ship === focused) ?? null;
  if (input && (!want || !input.matches(want.target, want.epochs))) {
    dropInput(held.some(h => input.matches(h.target, h.epochs)));
  }
  if (want && !input) {
    input = new BoatInput(account, want.target, want.epochs, inputError);
    input.focus(true);
  }
  if (takeBack && !mine.releasing && mine.controller == null) {
    takeBack = null;
  }
  renderControl(rows, mine, ownerLive, driving, current);
}

function dropInput(release) {
  if (!input) return;
  const old = input;
  input = null;
  if (release) old.end();
  else old.close();
}

function inputError(error) {
  if (error.status === 403) notice('You no longer have control of that desktop.');
}
view.onFocusChange(() => { if (session?.prediction.current) authority(session.prediction.current); });
window.addEventListener('blur', () => input?.focus(false));
window.addEventListener('focus', () => input?.focus(true));
document.addEventListener('visibilitychange', () => {
  input?.focus(!document.hidden && document.hasFocus());
  if (!document.hidden && !account.state.signedIn && account.state.cleanup?.state === 'pending') {
    void refreshAccount();
  }
});

// Focus bar ownership chip + take-back button.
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

function renderControl(rows, mine, ownerLive, driving, current) {
  const focused = view.focused;
  let line = '', pending = false, canTakeBack = false;
  if (focused === ship && ownerLive) {
    if (takeBack || mine.releasing) { line = `Taking back from <b>${esc(nameOf(rows, takeBack?.from ?? mine.controller))}</b>…`; pending = true; }
    else if (mine.controller != null && mine.controller !== ship) { line = `Control: <b>${esc(nameOf(rows, mine.controller))}</b>`; canTakeBack = true; }
    else line = 'Control: <b>you</b>';
  } else if (focused != null && focused !== ship) {
    const d = deskOf(rows.get(focused));
    line = driving?.ship === focused ? 'Control: <b>you</b>' :
      d.controller != null && d.controller !== focused ? `View only · <b>${esc(nameOf(rows, d.controller))}</b>` : 'View only';
  }
  setText(chip, line);
  setClassFlag(chip, 'pending', pending);
  setHidden(chip, !line);
  setHidden(chipTakeBack, !canTakeBack);

  setHidden(el('focus-desktop'), !ownerLive);
  const ctrlBox = el('control');
  if (ownerLive) {
    const nearCount = nearbyCaptains(rows, current);
    const shared = mine.controller != null && mine.controller !== ship && !takeBack;
    const releasing = !!(takeBack || mine.releasing);
    const canGrant = !shared && !releasing && account.state.capabilities.control && nearCount > 0;
    setHidden(ctrlBox, !(shared || releasing || canGrant));
    const state = el('control-state');
    if (releasing) {
      setText(state, `Taking back control from <b>${esc(nameOf(rows, takeBack?.from ?? mine.controller))}</b>…`);
      setClassFlag(state, 'pending', true);
      setHidden(state, false);
    } else if (shared) {
      setText(state, `<b>${esc(nameOf(rows, mine.controller))}</b> has control.`);
      setClassFlag(state, 'pending', false);
      setHidden(state, false);
    } else {
      setHidden(state, true);
    }
    setHidden(el('takeback'), !shared);
    setHidden(el('grant-row'), !canGrant);
  } else {
    setHidden(ctrlBox, true);
  }

  setHidden(el('driving'), !driving);
  if (driving) setText(el('driving-text'), `<b>${esc(driving.name)}</b> shared their desktop with you.`);
  el('driving-open').onclick = () => driving && view.focusSail(driving.ship);
  nearbyDesktops(rows, current, driving);
}

function nearbyDesktops(rows, current, driving) {
  const own = current.fleet.find(s => s.hull.id === ship)?.hull;
  if (!own) return;
  const maxMm = AOI_M * 1000;
  const near = current.fleet.filter(s => s.hull.id !== ship && deskOf(rows.get(s.hull.id)).live &&
    Math.hypot(s.hull.x - own.x, s.hull.z - own.z) <= maxMm)
    .map(s => ({ id: s.hull.id, owner: nameOf(rows, s.hull.id) }))
    .sort((a, b) => a.owner.localeCompare(b.owner));
  const key = near.map(s => `${s.id}:${s.owner}:${driving?.ship === s.id}`).join(',');
  const list = el('nearby-list');
  setHidden(el('nearby'), !near.length);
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
    sub.textContent = driving?.ship === s.id ? 'You have control' : 'Watch';
    button.append(name, sub);
    button.onclick = () => view.focusSail(s.id);
    return button;
  }));
}

function nearbyCaptains(rows, current) {
  const own = current.fleet.find(s => s.hull.id === ship)?.hull;
  if (!own) return 0;
  const maxMm = AOI_M * 1000;
  const near = current.fleet.filter(s => {
    if (s.hull.id === ship) return false;
    const row = rows.get(s.hull.id);
    return row && !row.agent && Math.hypot(s.hull.x - own.x, s.hull.z - own.z) <= maxMm;
  }).map(s => ({ id: s.hull.id, owner: nameOf(rows, s.hull.id) }))
    .sort((a, b) => a.owner.localeCompare(b.owner));
  const select = el('controller');
  const key = near.map(s => s.id + ':' + s.owner).join(',');
  if (select.dataset.key !== key) {
    const chosen = select.value;
    select.dataset.key = key;
    select.replaceChildren(...near.map(s => new Option(s.owner, String(s.id))));
    if (near.some(s => String(s.id) === chosen)) select.value = chosen;
  }
  setDisabled(select, !near.length);
  setDisabled(el('grant'), !near.length);
  return near.length;
}

el('grant').onclick = () => {
  const id = Number(el('controller').value);
  const row = session?.prediction.current?.captains.find(c => c.ship === id && c.attached);
  if (!row) return;
  void act(el('grant'), () => account.grant({ ship: id, generation: String(row.generation) }));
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

// ---------------------------------------------------------------- account & instant Boat-to-sail

function phaseView(st) {
  if (connectingBoat) return ['busy', 'Starting your desktop…'];
  if (connectError) return ['bad', connectError, true];
  const b = st.binding;
  if (b.phase === 'retry') return ['bad', 'Could not start your desktop.', true];
  if (ownLive) return ['live', 'Desktop on your sail'];
  switch (b.phase) {
    case 'none':
      if (!st.capabilities.attach && !st.capabilities.create) {
        return ['bad', 'Boat permissions are needed to show a desktop.'];
      }
      return ['busy', 'Starting your desktop…'];
    case 'attaching':
    case 'planned':
    case 'issued':
    case 'creating':
    case 'provisioning':
    case 'starting':
      return ['busy', 'Starting your desktop…'];
    case 'live':
      return ['live', 'Desktop on your sail'];
    case 'retiring':
    case 'cleanup':
      return ['busy', 'Cleaning up desktop…'];
    case 'unresolved':
      return ['bad', 'Check your desktops at boat.dev before starting another.'];
    case 'blocked':
      return ['bad', 'Boat access changed. Sign in again to reconnect.'];
    case 'unavailable':
      return ['bad', 'Boat is busy right now. Retrying…'];
    default:
      return ['busy', 'Starting your desktop…'];
  }
}

function maybeAutoConnect(force = false) {
  const st = account.state;
  if (!st.signedIn || connectingBoat) return;
  const retryBinding = force && st.binding.phase === 'retry';
  if (!retryBinding && (ownLive || st.binding.phase !== 'none')) {
    connectError = null;
    return;
  }
  if (!st.capabilities.attach && !st.capabilities.create) return;
  if (!force && autoConnectSession === st.session) return;
  autoConnectSession = st.session;
  connectingBoat = true;
  connectError = null;
  renderAccount();
  void account.connect(force).then(async () => {
    connectingBoat = false;
    connectError = null;
    await applyAccount();
  }).catch(error => {
    connectingBoat = false;
    if (error.status === 401) {
      void refreshAccount();
      return;
    }
    connectError = error.status === 403
      ? 'Could not start a desktop with your current Boat permissions.'
      : 'Could not reach Boat right now.';
    renderAccount();
  });
}

function renderAccount() {
  const st = account.state;
  document.body.classList.toggle('signed-in', st.signedIn);
  el('signin').hidden = st.signedIn;
  el('signin-csrf').value = st.csrf;
  el('signin-button').disabled = !st.csrf;
  el('kind').textContent = st.signedIn ? 'Boat' : 'Guest';
  el('boat-panel').hidden = !st.signedIn;

  if (st.signedIn) {
    const viewPhase = phaseView(st);
    el('phase').hidden = !viewPhase;
    if (viewPhase) {
      el('phase').className = 'phase ' + viewPhase[0];
      el('phase-text').textContent = viewPhase[1];
      el('phase-retry').hidden = !viewPhase[2];
    }
    const missing = !st.capabilities.attach && !st.capabilities.create && st.missing.length
      ? 'Sign in with Boat again to allow desktop streaming.' : '';
    el('missing').textContent = missing;
    el('missing').hidden = !missing;
  } else {
    el('focus-desktop').hidden = true;
    el('control').hidden = true;
    el('missing').hidden = true;
  }
  renderCleanup(st);
  fitDeck();
}

function renderCleanup(st) {
  const c = st.cleanup;
  const text = !c ? '' : {
    pending: 'Finishing desktop cleanup…',
    deleted: 'Your temporary desktop was deleted.',
    detached: 'Disconnected from your desktop. It is still running on Boat.',
    blocked: 'Could not delete your temporary desktop automatically. Remove it at boat.dev.',
    revoked: 'Signed out of Boat.',
  }[c.state] ?? '';
  el('cleanup').textContent = text;
  el('cleanup').hidden = !st.signedIn || !text;
  if (!st.signedIn && text) notice(text, c.state === 'deleted' || c.state === 'detached' ? 'good' : '');
  clearTimeout(renderCleanup.timer);
  if (!st.signedIn && c?.state === 'pending') {
    renderCleanup.timer = setTimeout(() => void refreshAccount(), 1500);
  }
}

el('phase-retry').onclick = () => maybeAutoConnect(true);

el('disconnect').onclick = () => void act(el('disconnect'), () => account.disconnect(), () => {
  autoConnectSession = null;
  connectError = null;
  ownLive = false;
});

async function act(button, call, done) {
  if (button.disabled || act.busy) return;
  act.busy = true;
  button.disabled = true;
  try {
    const reply = await call();
    done?.(reply);
    await applyAccount();
  } catch (error) {
    accountError(error);
  } finally {
    act.busy = false;
    button.disabled = false;
    renderAccount();
  }
}

function accountError(error) {
  if (error.status === 401) {
    notice('Signed out of Boat.');
    void refreshAccount();
  } else if (error.status === 403) {
    notice('Boat permissions do not allow that.');
  } else if (error.status !== 409) {
    notice(error.message || 'Something went wrong.');
  }
}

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
  if (account.state.signedIn) notice('Signed out of Boat.');
  account.ended();
  autoConnectSession = null;
  connectError = null;
  ownLive = false;
  void stopSailing();
  renderAccount();
  void refreshAccount();
}

async function refreshAccount(wait = 1000) {
  try {
    await account.refresh(AbortSignal.timeout(5000));
  } catch {
    offline('Reconnecting…');
    clearTimeout(refreshAccount.timer);
    refreshAccount.timer = setTimeout(() => void refreshAccount(2000), wait);
    return;
  }
  await applyAccount();
}

async function applyAccount() {
  renderAccount();
  maybeAutoConnect();
  const next = account.state.principal || 'guest';
  if ((next !== principal || !session) && opening == null) {
    takeBack = null;
    await enter();
  } else if (session && session.account !== account.state.session) {
    session.follow(account.state.session);
  }
}

// ---------------------------------------------------------------- rename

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
  if (!name.trim() || scalars > 24) { renameError('Use 1 to 24 characters.'); return; }
  if (name === captain) { closeRename(); return; }
  el('rename-error').textContent = '';
  pendingName = name;
  void enter();
};

// ---------------------------------------------------------------- start

const NOTICES = {
  denied: ['Sign-in cancelled. You’re sailing as a guest.', ''],
  cancelled: ['Sign-in cancelled. You’re sailing as a guest.', ''],
  failed: ['Could not complete Boat sign-in. Try again.', ''],
  session: ['Sign-in expired. Try again.', ''],
  'missing-consent': ['Boat didn’t share your account ID.', ''],
  expired: ['Sign-in expired. Try again.', ''],
};

async function start() {
  const params = new URLSearchParams(location.search);
  const queryNotice = params.get('boat');
  if (queryNotice) {
    params.delete('boat');
    const clean = params.toString();
    history.replaceState(null, '', location.pathname + (clean ? '?' + clean : ''));
  }
  for (let wait = 1000; ; wait = 2000) {
    try { build = await servedBuild(); await account.refresh(AbortSignal.timeout(5000)); break; }
    catch { offline('Reconnecting…'); await new Promise(r => setTimeout(r, wait)); }
  }
  const shown = NOTICES[account.state.notice] || NOTICES[queryNotice];
  if (shown) notice(...shown);
  renderAccount();
  await enter();
}
void start();

window.addEventListener('pagehide', () => {
  dropInput(true);
  deckObserver.disconnect();
  clearTimeout(mediaRetry);
  clearTimeout(refreshAccount.timer);
  clearTimeout(renderCleanup.timer);
  clearTimeout(retryTimer);
  media?.close();
  void session?.close().catch(() => {});
  view.dispose();
}, { once: true });
