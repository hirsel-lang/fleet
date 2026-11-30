import { HarbourSession } from '../net/session.js';
import { SailMedia } from '../net/media.js';
import { createHarbourView } from '../game/harbour.js';
import { BoatControl } from './boat.js';
import { populateWorkloadSelect, SailVm } from '../vm/sail.js';

const el = id => document.getElementById(id);
populateWorkloadSelect(el('sail-workload'));
const view = createHarbourView(el('water'), { hudRoot: el('harbour'), sampleFrame });
const canvas = document.createElement('canvas');
let boat, session, media, vm, ship, display = false;
let helm, sent, course, trimRate = 0, busy = false, timer;
const status = text => { el('status').textContent = text; };
const error = e => status(e.message);
function renderMedia(m) {
  if (m !== media) return;
  if (m.limit) view.reserveSailLayers(m.limit + 1);
  const live = Array.from(m.watches.values()).filter(w => w.last && !w.stale).length;
  if (m.active && Array.from(m.watches.values()).some(w => w.stale)) {
    el('media-state').textContent = 'Stale publisher';
    return;
  }
  el('media-state').textContent = m.active ? (live ? `Nearby screens · ${live} live` : 'Waiting for nearby screens') :
    m.reason || 'Media closed';
}

async function openMedia() {
  media?.close();
  const m = new SailMedia(session, view, renderMedia);
  media = m;
  renderMedia(m);
  try { await m.start(display ? canvas : null, el('tcp').checked); }
  catch (e) { if (media === m) throw e; }
}
el('rejoin').onclick = () => openMedia().catch(error);
async function changeDisplay(action) {
  const run = el('run-vm'), close = el('close-vm');
  run.disabled = close.disabled = el('backend').disabled = true;
  try { await action(); }
  finally { el('backend').disabled = false; run.disabled = Boolean(boat); close.disabled = !vm; }
}
async function runDisplay(workload) {
  if (vm) {
    await vm.start(workload);
    return;
  }
  const owner = ship;
  vm = await SailVm.boot({ canvas, workload, disposable: false, diskKey: 'ship/' + owner,
    report(topic, text) { if (['boot', 'disk'].includes(topic)) el('guest').textContent = text; },
    onDisplay(on) {
      display = on;
      view.setSailSource(owner, on ? canvas : null);
      if (session?.link && !boat) void openMedia().catch(error);
    } });
}
el('run-vm').onclick = () => changeDisplay(() => runDisplay(el('sail-workload').value)).catch(error);
el('close-vm').onclick = () => changeDisplay(async () => {
  const current = vm;
  vm = null;
  await current?.close();
}).catch(error);

function boatControls() {
  const active = el('backend').value === 'boat';
  boat?.focus(false);
  boat = active ? new BoatControl(session, session.prediction.current, error) : null;
  el('boat-tools').hidden = !active;
  for (const id of ['close-vm', 'run-vm', 'sail-workload']) el(id).disabled = active;
}
el('backend').onchange = async () => {
  const picker = el('backend');
  picker.disabled = true;
  try {
    boatControls();
    localStorage.setItem('fleet-backend', picker.value);
    if (boat) {
      const old = vm;
      vm = null;
      await old?.close();
      await openMedia();
    } else {
      await changeDisplay(() => runDisplay(el('sail-workload').value));
    }
  } catch (e) { error(e); }
  finally { picker.disabled = false; }
};
el('boat-save').onclick = () => {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([localStorage.getItem('fleet-device')], {type: 'text/plain'}));
  link.download = 'owner-0.device';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
};
el('boat-focus').onclick = async () => {
  try {
    if (!(await session.boat('Status')).paired) throw Error('Your Boat desktop is offline');
    view.focusSail(ship);
    boat?.focus(true);
  } catch (e) { error(e); }
};
view.onFocusChange(({shipId, focused}) => { if (shipId === ship) boat?.focus(focused); });
window.addEventListener('blur', () => boat?.focus(false));
document.addEventListener('visibilitychange', () => { if (document.hidden) boat?.focus(false); });

el('moor').onclick = async () => {
  try {
    const hull = session.prediction.current.fleet.find(s => s.hull.id === ship).hull;
    const limits = { steps: 1000000n, bytes: 1048576n };
    for (let ring = 0; ring < 4; ring++) {
      if (session.prediction.compute.sailing.can_moor(hull, ring, limits).value) {
        await session.intent({ Moor: ring });
        return;
      }
    }
    status('Approach a free lighthouse ring and drop anchor to moor.');
  } catch (e) { error(e); }
};
el('cast').onclick = () => session.intent('CastOff').catch(error);
el('anchor').onclick = () => { helm.anchored = !helm.anchored; };
view.onIntent(it => {
  if (!session?.link || !helm) return;
  switch (it.kind) {
    case 'helm': course = null; helm.turn = -Math.sign(it.steer); break;
    case 'trim': trimRate = it.rate; break;
    case 'trim-set': helm.sheet = Math.round(it.value * 100); break;
    case 'anchor': helm.anchored = !helm.anchored; break;
    case 'lash': if (it.on) { helm.anchored = true; helm.turn = 0; course = null; } break;
    case 'course': course = it.heading; helm.anchored = false; break;
    case 'sail-key':
    case 'sail-pointer':
    case 'sail-release-all':
      if (it.shipId !== ship) break;
      if (boat) { boat.input(it); break; }
      if (it.kind === 'sail-key' && display && it.shipId === ship) vm?.key(it.code, it.down);
      if (it.kind === 'sail-pointer' && display) vm?.pointer(it);
      if (it.kind === 'sail-release-all') vm?.releaseAll();
      break;
  }
});

// Buoys mark navigable water between the fixed basalt islands on the chart.
const routes = {
  home: [[-32, 8, 'Lighthouse approach'], [-24, 7, 'West mooring']],
  north: [[-45, 38, 'Basalt channel'], [-22, 105, 'North reach'], [66, 137, 'Outer islets']],
  east: [[-30, -34, 'Quay approach'], [48, -64, 'Copper passage'], [114, -34, 'East reach']],
};
let leg = 0;
el('route').onchange = () => { leg = 0; };
function showWaypoint(own) {
  const route = routes[el('route').value];
  const [x, north, name] = route[leg];
  const z = -north;
  const distance = Math.hypot(x - own.x, z - own.z);
  if (distance < 5 && leg + 1 < route.length) leg++;
  const bearing = Math.round((Math.atan2(x - own.x, own.z - z) * 180 / Math.PI + 360) % 360);
  el('waypoint').textContent = distance < 5 ? name + ' reached' : `${name} · ${bearing}° · ${Math.round(distance)} m`;
}

function sampleFrame(at) {
  const frame = session?.snapshot(at);
  if (frame) {
    if (media) media.frame(frame);
    else for (const ship of frame.ships) ship.lod = ship.isSelf ? 'near' : 'pennant';
  }
  return frame;
}

async function tick() {
  const frame = session?.snapshot();
  if (!frame) return;
  const own = frame.ships.find(s => s.isSelf);
  showWaypoint(own);
  if (course != null) {
    const delta = Math.atan2(Math.sin(course - own.heading), Math.cos(course - own.heading));
    helm.turn = Math.abs(delta) < .08 ? 0 : Math.sign(delta);
  }
  if (trimRate) helm.sheet = Math.max(0, Math.min(100, (helm.sheet < 0 ? own.trim * 100 : helm.sheet) + Math.sign(trimRate) * 2));
  view.applyAuthority(session.prediction.current);
  el('anchor').textContent = helm.anchored ? 'Weigh anchor' : 'Drop anchor';
  el('position').textContent = own.moored ? 'Moored' : (own.anchored ? 'Anchored' : 'Under sail') +
    ' · ' + own.x.toFixed(0) + ', ' + (-own.z).toFixed(0) + ' m';
  const next = JSON.stringify(helm);
  if (!busy && !own.moored && next !== sent) {
    busy = true;
    try { await session.intent({ Steer: JSON.parse(next) }); sent = next; }
    catch (e) { error(e); } finally { busy = false; }
  }
}

async function enter(name) {
  clearInterval(timer);
  boat?.focus(false);
  media?.close();
  await session?.close();
  el('join').querySelector('button').disabled = true;
  el('reconnect').hidden = true;
  try {
    session = await HarbourSession.open({ name,
      onQueue: ahead => status(`Ocean full, ${ahead} ahead`),
      onError: e => {
        boat?.focus(false); media?.close('Ocean disconnected'); clearInterval(timer); vm?.releaseAll();
        el('aboard').hidden = true; el('reconnect').hidden = false; error(e);
      } });
    const initial = session.prediction.current;
    ship = initial.ship;
    el('backend').value = localStorage.getItem('fleet-backend') === 'boat' ? 'boat' : 'browser';
    boatControls();
    const captain = initial.captains.find(c => c.ship === ship).name;
    localStorage.setItem('fleet-captain', captain);
    helm = { ...initial.fleet.find(s => s.hull.id === ship).helm };
    sent = JSON.stringify(helm);
    el('join').hidden = true; el('aboard').hidden = false; el('reconnect').hidden = false;
    status(captain);
    await tick(); timer = setInterval(() => void tick().catch(error), 100);
    if (boat || vm || display) await openMedia();
    else {
      try { await changeDisplay(() => runDisplay(el('sail-workload').value)); }
      catch (e) { el('guest').textContent = e.message; await openMedia(); }
    }
  } catch (e) {
    el('join').hidden = false;
    status(e.reason === 'NameTaken' ? 'That name is taken. Choose another.' :
      e.reason === 'Invalid' ? 'Choose a name with 1 to 24 characters.' : e.message);
  } finally { el('join').querySelector('button').disabled = false; }
}
el('reconnect').onclick = () => enter(null);
el('join').onsubmit = event => { event.preventDefault(); void enter(el('name').value); };
if (localStorage.getItem('fleet-captain')) void enter(null);
window.addEventListener('pagehide', () => {
  boat?.focus(false); clearInterval(timer); media?.close(); void vm?.close().catch(() => {});
  void session?.close().catch(() => {}); view.dispose();
}, { once: true });
