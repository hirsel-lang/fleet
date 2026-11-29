import { HarbourSession } from '../net/session.js';
import { SailMedia, sameSail } from '../net/media.js';
import { createHarbourView } from '../game/harbour.js';
import { SailVm } from '../vm/sail.js';

const el = id => document.getElementById(id);
const view = createHarbourView(el('water'), { hudRoot: el('harbour') });
const canvas = document.createElement('canvas');
let session, media, vm, ship, display = false, publishing = false;
let helm, sent, course, trimRate = 0, busy = false, timer;
const status = text => { el('status').textContent = text; };
const error = e => status(e.message);
function renderMedia(m) {
  if (m !== media) return;
  const select = el('nearby');
  const entries = m.sails.map(s => [JSON.stringify(s),
    session.prediction.current?.captains.find(c => c.ship === s.ship)?.name || String(s.ship)]);
  if (Array.from(select.options, o => o.value).join() !== entries.map(e => e[0]).join()) {
    const previous = select.value;
    select.replaceChildren(...entries.map(([id, owner]) => new Option(owner, id)));
    if (entries.some(([id]) => id === previous)) select.value = previous;
  }
  el('share').textContent = publishing && m.active ? 'Stop sharing' : 'Share my sail';
  el('share').disabled = !display;
  el('watch').disabled = !m.ready || !m.active || !select.value || Boolean(m.consent);
  el('hide').disabled = !m.consent;
  const text = !m.active ? m.reason || 'Media closed' : m.stale ? 'Stale publisher' :
    m.binding?.last ? 'Live · ' + m.tier : m.consent ? 'Waiting for pixels' :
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
el('hide').onclick = () => media.hide().catch(error);
el('watch').onclick = async () => {
  const selected = JSON.parse(el('nearby').value);
  try {
    const m = media.spent ? await openMedia(publishing) : media;
    if (!m?.sails.some(s => sameSail(s, selected))) throw Error('This publication has ended');
    await m.watch(selected);
  } catch (e) { error(e); }
};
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
  vm = await SailVm.boot({ canvas, workload, diskKey: 'ship/' + owner,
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
view.onIntent(it => {
  if (!session?.link || !helm) return;
  switch (it.kind) {
    case 'helm': course = null; helm.turn = -Math.sign(it.steer); break;
    case 'trim': trimRate = it.rate; break;
    case 'trim-set': helm.sheet = Math.round(it.value * 100); break;
    case 'anchor': helm.anchored = !helm.anchored; break;
    case 'lash': if (it.on) { helm.anchored = true; helm.turn = 0; course = null; } break;
    case 'course': course = it.heading; helm.anchored = false; break;
    case 'sail-key': if (display && it.shipId === ship) vm?.key(it.code, it.down); break;
    case 'sail-pointer': if (display && it.shipId === ship) vm?.pointer(it); break;
    case 'sail-release-all': vm?.releaseAll(); break;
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

el('join').onsubmit = async event => {
  event.preventDefault();
  el('join').querySelector('button').disabled = true;
  try {
    session = await HarbourSession.open({ credential: () => el('ticket').value.trim(),
      onError: e => {
        media?.close('Harbour disconnected'); clearInterval(timer); vm?.releaseAll();
        el('join').hidden = false; el('aboard').hidden = true; error(e);
      } });
    const initial = session.prediction.current;
    const prior = ship;
    ship = initial.ship;
    if (prior !== ship && vm) { await vm.close(); view.setSailSource(prior, null); vm = null; }
    helm = { ...initial.fleet.find(s => s.hull.id === ship).helm };
    sent = JSON.stringify(helm);
    el('join').hidden = true; el('aboard').hidden = false;
    status(initial.captains.find(c => c.ship === ship).name);
    await tick(); timer = setInterval(() => void tick().catch(error), 100);
    void openMedia(false).catch(error);
    await changeDisplay(() => runDisplay(el('sail-workload').value));
  } catch (e) { error(e); }
  finally { el('join').querySelector('button').disabled = false; }
};
window.addEventListener('pagehide', () => {
  clearInterval(timer); media?.close(); void vm?.close().catch(() => {});
  void session?.close().catch(() => {}); view.dispose();
}, { once: true });
