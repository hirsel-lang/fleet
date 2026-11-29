import { HarbourSession } from '../net/session.js';
import { SailMedia, sameSail } from '../net/media.js';
import { createHarbourView } from '../game/harbour.js';
import { RaftControl } from './raft.js';
import { BoatControl } from './boat.js';
import { SailVm } from '../vm/sail.js';

const el = id => document.getElementById(id);
const view = createHarbourView(el('water'), { hudRoot: el('harbour') });
const canvas = document.createElement('canvas');
let session, media, vm, ship, display = false, publishing = false;
let raft, boat, registered = null;
let helm, sent, course, trimRate = 0, busy = false, timer;
const status = text => { el('status').textContent = text; };
const error = e => status(e.message);
function selectedWatch() {
  const value = el('nearby').value;
  if (!value) return null;
  const sail = JSON.parse(value);
  const watch = media?.watches.get(sail.ship);
  return sameSail(sail, watch?.sail) ? watch : null;
}

function socialState() {
  const image = session?.prediction.current;
  if (!image || !raft) return;
  const policy = image.social;
  const crew = el('crew');
  const members = image.captains.filter(c => c.ship !== ship && c.attached && !policy.restricted.includes(c.ship));
  if (crew.length !== members.length || members.some((c, i) => crew.options[i]?.value !== String(c.ship))) {
    const old = crew.value;
    crew.replaceChildren(...members.map(c => new Option(c.name, c.ship)));
    if (members.some(c => String(c.ship) === old)) crew.value = old;
  }
  const g = raft.active;
  const watch = selectedWatch();
  const name = id => image.captains.find(c => c.ship === id)?.name || String(id);
  el('control-state').textContent = g
    ? `${name(g.controller.ship)} controls ${name(g.sail.ship)}'s guest until ${new Date(Number(g.expires)).toLocaleTimeString()}${raft.ready ? '' : ' · awaiting publisher'}`
    : policy.grant ? 'Revocation pending' : 'Owner controls the guest';
  el('block').disabled = !crew.value;
  el('raft').disabled = !watch?.last || !!g;
  el('give').disabled = !!g || !vm?.disposable || !registered || !policy.requests.some(m => m.ship === Number(crew.value));
  el('release').disabled = !g;
  el('focus-guest').disabled = !g || raft.publisher || !raft.ready;
  el('mute').disabled = !watch;
  el('mute').textContent = watch?.muted ? 'Unmute sail' : 'Mute sail';
  el('report').disabled = !watch;
  el('stage').disabled = !policy.vetted || !registered || image.fleet.find(s => s.hull.id === ship)?.berth !== 3;
  el('stage').textContent = sameSail(policy.stage, registered) ? 'Leave stage' : 'Show on stage';
  el('watch-stage').disabled = !media?.active || !media.ready || media.watches.size >= media.limit || !media.stage || media.watches.has(media.stage.ship) ||
    media.stage.ship === ship || !sameSail(policy.stage, media.stage);
}
el('crew').onchange = socialState;
el('give').onclick = () => {
  const who = session.prediction.current.social.requests.find(m => m.ship === Number(el('crew').value));
  if (who) raft.handover(who).catch(error);
};
el('raft').onclick = () => raft.send({ RequestRaft: selectedWatch().sail }).catch(error);
el('release').onclick = () => raft.release('local takeover');
el('focus-guest').onclick = () => { if (raft.live()) view.focusSail(raft.active.sail.ship); };
el('stage').onclick = () => raft.send({ Stage: !sameSail(session.prediction.current.social.stage, registered) }).catch(error);
el('watch-stage').onclick = async () => {
  const stage = media.stage;
  try {
    await media.watch(stage, true);
    el('nearby').value = JSON.stringify(stage);
    renderMedia(media);
  } catch (e) { error(e); }
};
el('block').onclick = () => {
  const target = session.prediction.current.captains.find(c => c.ship === Number(el('crew').value));
  if (target) raft.send({ BlockShip: { ship: target.ship, generation: target.generation } }).catch(error);
};
el('report').onclick = () => raft.send({ ReportSail: [selectedWatch().sail, 'Abuse'] })
  .then(() => status('Report received')).catch(error);
el('mute').onclick = () => media.mute(selectedWatch());

function renderMedia(m) {
  if (m !== media) return;
  const current = m.active && m.own || null;
  if (current && !sameSail(current, registered) || !current && registered) {
    void raft?.release('publication retired');
    registered = current;
    if (raft) raft.send({ Display: [current, !!vm?.disposable] }).catch(error);
  }
  if (m.limit) view.reserveSailLayers(m.limit + 1);
  const select = el('nearby');
  const choices = [...m.sails];
  for (const w of m.watches.values()) {
    if (!choices.some(s => sameSail(s, w.sail))) choices.push(w.sail);
  }
  const entries = choices.map(s => [JSON.stringify(s),
    session.prediction.current?.captains.find(c => c.ship === s.ship)?.name || String(s.ship)]);
  if (Array.from(select.options, o => o.value).join() !== entries.map(e => e[0]).join()) {
    const previous = select.value;
    select.replaceChildren(...entries.map(([id, owner]) => new Option(owner, id)));
    if (entries.some(([id]) => id === previous)) select.value = previous;
  }
  el('share').textContent = publishing && m.active ? 'Stop sharing' : 'Share my sail';
  el('share').disabled = !display;
  const selected = select.value && JSON.parse(select.value);
  const w = selectedWatch();
  socialState();
  el('watch').disabled = !m.ready || !m.active || !selected || Boolean(w) || m.watches.size >= m.limit;
  el('hide').disabled = !w;
  const text = !m.active ? m.reason || 'Media closed' : w?.muted ? 'Muted' : w?.stale ? 'Stale publisher' :
    w?.last ? 'Live · ' + w.tier : w ? 'Waiting for pixels' :
    m.ready ? 'Sailcloth' : 'Connecting to SFU';
  el('media-state').textContent = text;
}
async function openMedia(share) {
  media?.close();
  publishing = Boolean(share && display);
  const m = new SailMedia(session, view, renderMedia);
  media = m;
  renderMedia(m);
  try {
    await m.start(publishing ? canvas : null, el('tcp').checked);
    return m;
  } catch (e) {
    if (media === m) throw e;
  }
}
el('rejoin').onclick = () => openMedia(publishing).catch(error);
el('share').onclick = () => openMedia(!(publishing && media?.active)).catch(error);
el('nearby').onchange = () => renderMedia(media);
el('hide').onclick = () => media.hide(selectedWatch().sail).catch(error);
el('watch').onclick = () => media.watch(JSON.parse(el('nearby').value)).catch(error);
async function changeDisplay(action) {
  const run = el('run-vm'), close = el('close-vm');
  run.disabled = close.disabled = true;
  try { await action(); }
  finally { run.disabled = false; close.disabled = !vm; }
}
async function runDisplay(workload) {
  if (vm) {
    await vm.start(workload);
    return;
  }
  const owner = ship;
  vm = await SailVm.boot({ canvas, workload, disposable: el('disk').value === 'disposable', diskKey: 'ship/' + owner,
    report(topic, text) { if (['boot', 'disk'].includes(topic)) el('guest').textContent = text; },
    onDisplay(on) {
      display = on; view.setSailSource(owner, on ? canvas : null); el('share').disabled = !on;
      if (!on && publishing) { publishing = false; media?.close('Display closed'); }
    } });
}
el('run-vm').onclick = () => changeDisplay(() => runDisplay(el('sail-workload').value)).catch(error);
el('close-vm').onclick = () => changeDisplay(async () => {
  const current = vm;
  vm = null;
  await current?.close();
}).catch(error);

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
el('boat-focus').onclick = async () => {
  try {
    if (!(await session.boat('Status')).paired) throw Error('Your Boat desktop is offline');
    view.focusSail(ship);
    boat?.focus(true);
  } catch (e) { error(e); }
};
view.onFocusChange(({ shipId, focused }) => {
  if (shipId === ship) boat?.focus(focused);
});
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
      if (it.shipId !== ship) { raft?.input(it); break; }
      if (boat) { boat.input(it); break; }
      if (raft?.publisher && raft.active) void raft.release('local takeover');
      if (it.kind === 'sail-key' && display && it.shipId === ship) vm?.key(it.code, it.down);
      if (it.kind === 'sail-pointer' && display) vm?.pointer(it);
      if (it.kind === 'sail-release-all') vm?.releaseAll();
      break;
  }
});

async function tick() {
  const frame = session?.snapshot();
  if (!frame) return;
  const own = frame.ships.find(s => s.isSelf);
  if (course != null) {
    const delta = Math.atan2(Math.sin(course - own.heading), Math.cos(course - own.heading));
    helm.turn = Math.abs(delta) < .08 ? 0 : -Math.sign(delta);
  }
  if (trimRate) helm.sheet = Math.max(0, Math.min(100, (helm.sheet < 0 ? own.trim * 100 : helm.sheet) + Math.sign(trimRate) * 2));
  for (const s of frame.ships) s.lod = s.isSelf ? 'near' : 'pennant';
  media?.frame(frame);
  view.applyFrame(frame);
  el('anchor').textContent = helm.anchored ? 'Weigh anchor' : 'Drop anchor';
  el('position').textContent = own.moored ? 'Moored' : (own.anchored ? 'Anchored' : 'Under sail') +
    ' · ' + own.x.toFixed(0) + ', ' + own.z.toFixed(0) + ' m';
  const next = JSON.stringify(helm);
  if (!busy && !own.moored && next !== sent) {
    busy = true;
    try { await session.intent({ Steer: JSON.parse(next) }); sent = next; }
    catch (e) { error(e); } finally { busy = false; }
  }
}

el('reconnect').onclick = () => {
  clearInterval(timer);
  raft?.stop('generation changed');
  boat?.focus(false);
  media?.close('Harbour reconnecting');
  session?.detach();
  el('join').requestSubmit();
};
el('join').onsubmit = async event => {
  event.preventDefault();
  el('join').querySelector('button').disabled = true;
  try {
    raft?.stop('generation changed');
    registered = null;
    session = await HarbourSession.open({ credential: () => el('ticket').value.trim(),
      onRetired: frame => {
        if (frame.ship === ship && frame.social.events.length)
          el('control-receipt').textContent = 'Refused delayed input from a retired generation';
      },
      onFrame: frame => { media?.reconcile(frame.social); raft?.receive(frame); socialState(); },
      onError: e => {
        raft?.stop('disconnected');
        boat?.focus(false);
        media?.close('Harbour disconnected'); clearInterval(timer); vm?.releaseAll();
        el('join').hidden = false; el('aboard').hidden = true; error(e);
      } });
    raft = new RaftControl(session, () => vm, () => media?.active && display && registered,
      text => { el('control-receipt').textContent = text; }, socialState);
    const initial = session.prediction.current;
    const prior = ship;
    ship = initial.ship;
    const backend = el('disk').value;
    const local = backend === 'persistent' || backend === 'disposable';
    boat = backend === 'boat' ? new BoatControl(session, initial, error) : null;
    el('boat-focus').hidden = !boat;
    el('rejoin').disabled = Boolean(boat);
    el('run-vm').disabled = !local;

    if ((prior !== ship || !local || vm?.disposable !== (el('disk').value === 'disposable')) && vm) { await vm.close(); view.setSailSource(prior, null); vm = null; }
    helm = { ...initial.fleet.find(s => s.hull.id === ship).helm };
    sent = JSON.stringify(helm);
    el('join').hidden = true; el('aboard').hidden = false;
    status(initial.captains.find(c => c.ship === ship).name);
    await tick(); timer = setInterval(() => void tick().catch(error), 100);
    if (!boat) void openMedia(false).catch(error);
    if (local) await changeDisplay(() => runDisplay(el('sail-workload').value));
  } catch (e) { error(e); }
  finally { el('join').querySelector('button').disabled = false; }
};
window.addEventListener('blur', () => {
  boat?.focus(false);
  void raft?.release('window blurred');
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    boat?.focus(false);
    void raft?.release('page hidden');
  }
});
window.addEventListener('pagehide', () => {
  raft?.stop('page closed');
  boat?.focus(false);
  clearInterval(timer); media?.close(); void vm?.close().catch(() => {});
  void session?.close().catch(() => {}); view.dispose();
}, { once: true });
