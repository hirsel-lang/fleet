// WebDriver async script, exercised by the two-captain session check on the harbour origin.
const { Prediction } = await import('/net/prediction.js');
const { load } = await import('/net/sailing/index.js');
const wasm = await (await fetch('/net/sailing/compute.wasm')).arrayBuffer();
const tickMs = 1000 / 30;
const straight = { turn: 0, throttle: 1 };

// A predictor whose sailing steps are recorded by the world tick each one starts from.
async function predictor() {
  const binding = await load(wasm), sailing = binding.rawInto.sailing, step = sailing.step, stepped = [];
  sailing.step = (dest, frame, limits) => {
    stepped.push(Number(new DataView(frame.buffer, frame.byteOffset).getBigUint64(8, true)));
    return step.call(sailing, dest, frame, limits);
  };
  return { view: new Prediction(binding), stepped };
}

// A scripted world and link. World tick k happens at k * tickMs and every third tick is
// published. Under full throttle at top speed (9000 mm/s), the hull travels 300 mm per tick.
function voyage(view, link) {
  const sent = [], x0 = -350000;
  let next = 0, sequence = 0, hold = null, last;
  const image = tick => {
    const done = sent.findLast(c => Math.max(c.aim, c.taken) <= tick);
    return { seed: '0', tick: String(tick), processed: String(done?.sequence ?? 0),
      accepted: String(done?.sequence ?? 0), early: done ? done.aim - done.taken : 0, generation: '1', ship: 1,
      captains: [{ ship: 1, name: 'First', generation: '1', agent: false }],
      fleet: [{ hull: { id: 1, x: x0 + 300 * tick, z: 40000, heading: 0, speed: 9000 },
        helm: straight }] };
  };
  const due = tick => {
    const at = tick * tickMs + link.down + (tick ? 0 : link.stale ?? 0);
    return hold && at >= hold[0] && at < hold[1] ? hold[1] : at;
  };
  const voyage = {
    link,
    hold(from, until) { hold = [from, until]; },
    steer(at, up = link.up) {
      const aim = Number(view.helm(BigInt(++sequence), straight, at));
      sent.push({ sequence, aim, taken: Math.ceil((at + up) / tickMs) });
    },
    frame(at) {
      for (; due(next) <= at; next += 3) view.correct(image(next), due(next));
      const own = view.frame(at).ships[0], mm = own.x * 1000;
      const lead = (mm - x0) / 300 - (at - link.down) / tickMs;
      const moved = last ? mm - last.mm : 0;
      return last = { at, mm, lead, moved, bend: last ? moved - last.moved : 0 };
    },
    run(until, every) {
      const frames = [];
      for (let at = last ? last.at + 1000 / 60 : due(0); at <= until; at += 1000 / 60) {
        if (last && every && Math.floor(at / every) > Math.floor(last.at / every)) voyage.steer(at);
        frames.push(voyage.frame(at));
      }
      return frames;
    },
  };
  return voyage;
}

const report = {}, laws = {};

// A snapshot gap neither stops nor lurches the own ship, whatever its lead.
for (const [want, trip] of [[2, 0], [8, 100], [24, 370]]) laws['gap at lead ' + want] = async () => {
  const { view } = await predictor(), sea = voyage(view, { up: trip, down: trip });
  sea.run(40000, 500);
  const before = sea.run(45000).at(-1);
  if (Math.abs(before.lead - want) > 2) throw Error(`lead ${before.lead} is not near ${want}`);
  const end = 1440 * tickMs + trip;
  sea.hold(end - 1500, end);
  const frames = sea.run(end + 1000);
  // 300 mm per tick is 9.0 mm/ms.
  const speed = frames.map(f => f.moved / (1000 / 60));
  const seen = { lead: before.lead, slowest: Math.min(...speed), fastest: Math.max(...speed),
    correction: Math.max(...frames.map(f => Math.abs(f.bend))) };
  if (seen.slowest < 8.1 || seen.fastest > 9.9 || seen.correction > 12) throw Error(JSON.stringify(seen));
  return seen;
};

// The lead comes from command trips, not from how long the seat took to open.
laws['lead on a 20 ms link'] = async () => {
  const { view } = await predictor(), sea = voyage(view, { up: 10, down: 10 });
  const unsteered = sea.run(10000).at(-1).lead;
  if (unsteered > 4) throw Error('lead ' + unsteered + ' ticks without steering');
  const steady = sea.run(20000, 500).at(-1);
  sea.steer(steady.at, 310);
  const spike = sea.run(steady.at + 5000).map(f => f.lead);
  const seen = { unsteered, steady: steady.lead, peak: Math.max(...spike), after: spike.at(-1) };
  if (Math.abs(seen.after - seen.steady) > 1) throw Error('5 s after one 300 ms trip: ' + JSON.stringify(seen));
  return seen;
};

// A first image that was already old leaves the same lead as one that came on time.
laws['stale first image'] = async () => {
  const lead = async stale => voyage((await predictor()).view, { up: 10, down: 10, stale }).run(2000).at(-1).lead;
  const seen = { onTime: await lead(0), stale: await lead(90) };
  if (Math.abs(seen.stale - seen.onTime) > .5) throw Error(JSON.stringify(seen));
  return seen;
};

// A burst of images costs one replay, from the newest.
laws['22 images in one frame'] = async () => {
  const { view, stepped } = await predictor(), sea = voyage(view, { up: 10, down: 10 });
  const before = sea.run(5000, 500).at(-1);
  const end = 216 * tickMs + 10;
  sea.hold(end - 2190, end);
  sea.run(end - 1000 / 60);
  const from = stepped.length;
  sea.frame(end);
  const steps = stepped.slice(from);
  const rewinds = steps.flatMap((tick, i) => i > 0 && tick <= steps[i - 1] ? [i] : []);
  const seen = { lead: before.lead, replays: rewinds.length, from: steps[rewinds[0]],
    replayed: steps.length - rewinds[0] };
  if (rewinds.length !== 1 || seen.from !== 216 || seen.replayed > before.lead + 2) throw Error(JSON.stringify(seen));
  return seen;
};

// A frame gap of 5 s (a hidden tab) picks the ship up from the newest image without
// simulating the time in between.
laws['5 s between frames'] = async () => {
  const { view, stepped } = await predictor(), sea = voyage(view, { up: 10, down: 10 });
  const before = sea.run(5000, 500).at(-1);
  const from = stepped.length;
  const back = sea.frame(before.at + 5000), steps = stepped.length - from;
  const next = sea.frame(back.at + 1000 / 60);
  const seen = { steps, lead: [before.lead, back.lead], moved: next.moved };
  if (steps > before.lead + 5 || Math.abs(back.lead - before.lead) > 1 || Math.abs(next.moved - 150) > 15)
    throw Error(JSON.stringify(seen));
  return seen;
};

// Seeding lead from Hirsel's link-level room.roundTrip ensures the very first WASD/W+D steers
// on a 150 ms RTT link arrive on time (early >= 0) with 0 mm / 0 deg steady-state correction.
laws['room roundTrip seeds lead before first steer'] = async () => {
  const binding = await load(wasm);
  const view = new Prediction(binding);
  const serverStep = (tick, hull, helm) => binding.call.sailing.step(8004n, BigInt(tick), hull, helm, [], { bytes: 1048576n, steps: 1000000n }).value;
  let serverTick = 0, serverHull = { id: 1, x: -60000, z: 0, heading: 180, speed: 0 };
  let serverHelm = { turn: 0, throttle: 0 }, processed = 0n, accepted = 0n, lastEarly = 0;
  const held = [], snapshots = [];
  const up = 75, down = 75;
  const snap = () => ({
    seed: '8004', tick: String(serverTick), processed: String(processed), accepted: String(accepted),
    early: lastEarly, generation: '1', ship: 1,
    captains: [{ ship: 1, name: 'First', generation: '1', agent: false }],
    fleet: [{ hull: { ...serverHull }, helm: { ...serverHelm } }],
  });
  snapshots.push({ at: down, img: snap() });
  let seq = 0n, maxErrMm = 0, maxErrDeg = 0, minEarly = Infinity, seededLead = 0;
  const sendSteer = (at, helm) => {
    const s = ++seq;
    const aim = Number(view.helm(s, helm, at));
    held.push({ seq: s, helm, aim, arriveAt: at + up });
  };
  const stepServerTo = targetTick => {
    while (serverTick < targetTick) {
      const tickTime = serverTick * tickMs;
      while (held.length && held[0].arriveAt <= tickTime) {
        const cmd = held[0];
        if (cmd.aim > serverTick) break;
        held.shift();
        const early = cmd.aim - serverTick;
        if (early < minEarly) minEarly = early;
        lastEarly = early;
        processed = accepted = cmd.seq;
        serverHelm = cmd.helm;
      }
      serverHull = serverStep(serverTick, serverHull, serverHelm);
      serverTick++;
      if (serverTick % 3 === 0) snapshots.push({ at: serverTick * tickMs + down, img: snap() });
    }
  };
  let steered = false, turned = false, tapped = false;
  for (let at = down; at <= 6000; at += 1000 / 60) {
    stepServerTo(Math.floor(at / tickMs));
    while (snapshots.length && snapshots[0].at <= at) {
      const s = snapshots.shift();
      view.observeRoundTrip({ srttUs: 150000, rttvarUs: 10000, minUs: 140000, samples: 4 }, s.at);
      view.correct(s.img, s.at);
    }
    view.frame(at, undefined, true);
    if (view.error) {
      maxErrMm = Math.max(maxErrMm, Math.hypot(view.error.x, view.error.z));
      maxErrDeg = Math.max(maxErrDeg, Math.abs(view.error.heading));
    }
    if (!steered && at >= 500) {
      seededLead = view.lead.ticks(at);
      sendSteer(at, { turn: 0, throttle: 1 });
      steered = true;
    }
    if (!turned && at >= 2000) {
      sendSteer(at, { turn: -1, throttle: 1 });
      turned = true;
    }
    if (!tapped && at >= 3500) {
      sendSteer(at, { turn: 1, throttle: 1 });
      sendSteer(at + 120, { turn: 0, throttle: 1 });
      tapped = true;
    }
  }
  const seen = { seededLead: +seededLead.toFixed(2), minEarly, maxErrMm: +maxErrMm.toFixed(2), maxErrDeg: +maxErrDeg.toFixed(2) };
  if (seededLead < 5 || minEarly < 0 || maxErrMm > 5 || maxErrDeg > 0.1) throw Error(JSON.stringify(seen));
  return seen;
};

// Snapshot arrival jitter (+-20 ms) while sailing straight must never jump clock.own or inject
// fake rubber-band corrections.
laws['no clock jump on arrival jitter'] = async () => {
  const { view } = await predictor(), sea = voyage(view, { up: 30, down: 30 });
  const x0 = -350000;
  let next = 0, maxErrMm = 0;
  for (let at = 30; at <= 6000; at += 1000 / 60) {
    const jitter = ((next * 17) % 41) - 20;
    const dueAt = next * tickMs + 30 + jitter;
    while (next * tickMs + 30 + (((next * 17) % 41) - 20) <= at) {
      const arrival = next * tickMs + 30 + (((next * 17) % 41) - 20);
      view.correct({
        seed: '0', tick: String(next), processed: '0', accepted: '0', early: 0, generation: '1', ship: 1,
        captains: [{ ship: 1, name: 'First', generation: '1', agent: false }],
        fleet: [{ hull: { id: 1, x: x0 + 300 * next, z: 40000, heading: 0, speed: 9000 }, helm: straight }],
      }, arrival);
      next += 3;
    }
    void dueAt;
    view.frame(at, undefined, true);
    if (view.error) maxErrMm = Math.max(maxErrMm, Math.hypot(view.error.x, view.error.z));
  }
  const seen = { maxErrMm: +maxErrMm.toFixed(2) };
  if (maxErrMm > 1) throw Error(JSON.stringify(seen));
  return seen;
};

{
  const view = new Prediction(await load(wasm)), sea = voyage(view, { up: 10, down: 10 });
  sea.run(5000, 500);
  globalThis.fleetReplay = times => {
    for (let i = 0; i < times; i++) {
      view.replayFrom(view.base);
      view.raw(view.rawPose);
    }
    return view.count - 1;
  };
}

const failed = [];
for (const [name, law] of Object.entries(laws)) {
  try {
    report[name] = await law();
  } catch (error) {
    failed.push(name + ': ' + error.message);
  }
}
if (failed.length) throw Error(failed.join('\n'));

// Port and starboard ships project to the matching sides of the screen at every cardinal heading.
const { view } = await predictor();
const ship = (id, x, z = 40000, heading = 0, speed = 6000) => ({
  hull: { id, x, z, heading, speed }, helm: straight,
});
const first = { seed: '8004', tick: '10', processed: '0', accepted: '0', early: 0, generation: '1', ship: 1,
  fleet: [ship(1, 40000), ship(2, 80000)],
  captains: [{ ship: 1, name: 'north', generation: '1', agent: false },
    { ship: 2, name: 'south', generation: '1', agent: false }] };
for (const heading of [0, 90, 180, 270]) {
  const rad = heading * Math.PI / 180;
  // Port is +90 deg in model (cos, sin) -> (-sin, cos); starboard is (sin, -cos).
  const port = ship(2, Math.round(40000 - Math.sin(rad) * 20000), Math.round(40000 + Math.cos(rad) * 20000), heading);
  const starboard = ship(3, Math.round(40000 + Math.sin(rad) * 20000), Math.round(40000 - Math.cos(rad) * 20000), heading);
  view.reset();
  view.correct({ ...first, fleet: [ship(1, 40000, 40000, heading), port, starboard],
    captains: [...first.captains, { ship: 3, name: 'third', generation: '1', agent: false }] }, 100);
  const [bow, left, right] = view.frame(100).ships;
  const screenX = p => -(p.x - bow.x) * Math.cos(bow.heading) + (p.z - bow.z) * Math.sin(bow.heading);
  if (!(screenX(left) < 0 && screenX(right) > 0))
    throw Error('Port projects to screen right at chart heading ' + heading);
}

// A local turn command predicts immediately, survives an image that has not processed it,
// and reconciles once the world processes it with a different helm.
view.reset();
view.correct({ ...first, fleet: [ship(1, 40000, 40000, 0, 0), ship(2, 80000)] }, 100);
const beforeH = view.frame(100).ships[0].heading;
view.helm(1n, { turn: 1, throttle: 0 }, 100);
const turnedH = view.frame(260).ships[0].heading;
if (turnedH === beforeH) throw Error('unacknowledged turn was not predicted');
const next = { ...first, tick: '13', fleet: [ship(1, 40000, 40000, 0, 0), ship(2, 80000)] };
view.correct(next, 260);
if (Math.abs(view.frame(260).ships[0].heading - turnedH) > 0.01) throw Error('correction snapped at receipt');
view.correct({ ...next, tick: '20', processed: '1', accepted: '1',
  fleet: [{ hull: { id: 1, x: 40000, z: 40000, heading: 0, speed: 0 }, helm: { turn: 0, throttle: 0 } }, ship(2, 80000)] }, 400);
const settled = view.frame(1100).ships[0];
if (settled.turn !== 0) throw Error('acknowledged helm was replayed');
return report;
