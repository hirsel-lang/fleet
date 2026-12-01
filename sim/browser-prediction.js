// WebDriver async script, exercised by the two-captain session check on the harbour origin.
const { Prediction } = await import('/net/prediction.js');
const { load } = await import('/net/sailing/index.js');
const wasm = await (await fetch('/net/sailing/compute.wasm')).arrayBuffer();
const tickMs = 1000 / 30;
const straight = { turn: 0, sheet: -1, anchored: false };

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
// published. The hull sails due east into the wind: seed 0 keeps the wind within 20° of east,
// so sailing.step holds the paddling floor of 1500 mm/s, exactly 50 mm per tick. A command
// takes `up` ms to the world, which takes it on its next tick, holds it until the tick it aims
// at, and reports how early it came. An image takes `down` ms back, and the first one a
// further `stale` ms (a seat is admitted with the image already published). `hold(from, until)`
// withholds every image due in that window and delivers them together at its end.
function voyage(view, link) {
  const sent = [], x0 = 40000;
  let next = 0, sequence = 0, hold = null, last;
  const image = tick => {
    const done = sent.findLast(c => Math.max(c.aim, c.taken) <= tick);
    return { seed: '0', tick: String(tick), processed: String(done?.sequence ?? 0),
      accepted: String(done?.sequence ?? 0), early: done ? done.aim - done.taken : 0, generation: '1', ship: 1,
      captains: [{ ship: 1, name: 'First', generation: '1', agent: false }],
      fleet: [{ hull: { id: 1, x: x0 + 50 * tick, z: 40000, heading: 0, speed: 1500 },
        helm: straight, berth: null, following: null }] };
  };
  const due = tick => {
    const at = tick * tickMs + link.down + (tick ? 0 : link.stale ?? 0);
    return hold && at >= hold[0] && at < hold[1] ? hold[1] : at;
  };
  const voyage = {
    link,
    hold(from, until) { hold = [from, until]; },
    // Sends a command that leaves the helm as it is.
    steer(at, up = link.up) {
      const aim = Number(view.helm(BigInt(++sequence), straight, at));
      sent.push({ sequence, aim, taken: Math.ceil((at + up) / tickMs) });
    },
    // Delivers every image due by `at`, then renders one frame there.
    frame(at) {
      for (; due(next) <= at; next += 3) view.correct(image(next), due(next));
      const own = view.frame(at).ships[0], mm = own.x * 1000;
      // Ticks the own ship is drawn ahead of the world as on-time images show it.
      const lead = (mm - x0) / 50 - (at - link.down) / tickMs;
      const moved = last ? mm - last.mm : 0;
      return last = { at, mm, lead, moved, bend: last ? moved - last.moved : 0 };
    },
    // Renders 60 Hz frames from the first image up to `until`, steering every `every` ms when given.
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
  // The gap ends as the image of tick 1440 arrives, so the newest image released is on time.
  const end = 1440 * tickMs + trip;
  sea.hold(end - 1500, end);
  const frames = sea.run(end + 1000);
  // 50 mm per tick is 1.5 mm/ms.
  const speed = frames.map(f => f.moved / (1000 / 60));
  const seen = { lead: before.lead, slowest: Math.min(...speed), fastest: Math.max(...speed),
    correction: Math.max(...frames.map(f => Math.abs(f.bend))) };
  if (seen.slowest < 1.35 || seen.fastest > 1.65 || seen.correction > 4) throw Error(JSON.stringify(seen));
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
  // The images of ticks 153 to 216 arrive together as the last of them is due.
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
// simulating the time in between. That image is up to 3 ticks old when the frame comes.
laws['5 s between frames'] = async () => {
  const { view, stepped } = await predictor(), sea = voyage(view, { up: 10, down: 10 });
  const before = sea.run(5000, 500).at(-1);
  const from = stepped.length;
  const back = sea.frame(before.at + 5000), steps = stepped.length - from;
  const next = sea.frame(back.at + 1000 / 60);
  const seen = { steps, lead: [before.lead, back.lead], moved: next.moved };
  if (steps > before.lead + 5 || Math.abs(back.lead - before.lead) > 1 || Math.abs(next.moved - 25) > 2.5)
    throw Error(JSON.stringify(seen));
  return seen;
};

// The replay a burst or a command causes, for the allocation law check-session.py runs under
// the heap sampler: a warm predictor on the unwrapped binding re-steps its own ship from the
// newest image `times` times and returns how many steps each replay took.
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

// Port and starboard formation slots project to the matching sides of the screen.
const { view } = await predictor();
const ship = (id, x) => ({ hull: { id, x, z: 40000, heading: 0, speed: 6000 }, helm: straight,
  berth: null, following: null });
const first = { seed: '8004', tick: '10', processed: '0', accepted: '0', early: 0, generation: '1', ship: 1,
  fleet: [ship(1, 40000), ship(2, 80000)],
  captains: [{ ship: 1, name: 'north', generation: '1', agent: false },
    { ship: 2, name: 'south', generation: '1', agent: false }] };
for (const heading of [0, 90, 180, 270]) {
  const leader = { ...first.fleet[0].hull, heading };
  const limits = { bytes: 1048576n, steps: 1000000n };
  const followers = [0, 1].map(index => {
    const slot = view.compute.sailing.slot(leader, { tag: 'Vee' }, index, limits).value;
    return { ...ship(index + 2, slot.x), hull: { ...leader, ...slot, id: index + 2 } };
  });
  view.reset();
  view.correct({ ...first, fleet: [{ ...first.fleet[0], hull: leader }, ...followers],
    captains: [...first.captains, { ship: 3, name: 'third', generation: '1', agent: false }] }, 100);
  const [bow, port, starboard] = view.frame(100).ships;
  const screenX = p => -(p.x - bow.x) * Math.cos(bow.heading) + (p.z - bow.z) * Math.sin(bow.heading);
  if (!(screenX(port) < 0 && screenX(starboard) > 0))
    throw Error('Port projects to screen right at chart heading ' + heading);
}

// An anchor dropped locally holds from the tick its command aims at, through an image that
// has not processed it, and lifts when the world says it processed a different helm.
view.reset();
view.correct(first, 100);
view.helm(1n, { ...straight, anchored: true }, 100);
const held = view.frame(171).ships[0].x;
if (view.frame(195).ships[0].x !== held) throw Error('unacknowledged anchor drifted');
const next = { ...first, tick: '13', fleet: [ship(1, 41000), ship(2, 81000)] };
view.correct(next, 200);
if (view.frame(200).ships[0].x !== held) throw Error('correction snapped at receipt');
for (let i = 1; i <= 8; i++) view.correct({ ...next, tick: String(13 + 3 * i) }, 200 + 100 * i);
const settled = view.frame(1050).ships[0];
if (Math.abs(settled.x - 41) > .01 || !settled.anchored) throw Error('replay lost the predicted anchor');
view.correct({ ...next, tick: '40', processed: '1', accepted: '1' }, 1100);
const released = view.frame(1250).ships[0];
if (released.anchored || released.x <= 41) throw Error('acknowledged anchor was replayed');
return report;
