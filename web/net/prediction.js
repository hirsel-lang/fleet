// The generated binding runs the same fixed-point step as the world task.
import { load } from './sailing/index.js';

const limits = { bytes: 1048576n, steps: 1000000n };
const tickMs = 1000 / 30;
const radians = Math.PI / 180;
// A remote hull keeps its last course this long after the playout buffer runs dry, then holds.
const extrapolateMs = 250;
// The visible gap left when playout resumes after extrapolation closes with this time constant.
const rejoinMs = 120;

function value(outcome) {
  if (outcome.tag !== 'Returned') throw new Error('Sailing compute returned ' + outcome.tag);
  return outcome.value;
}

function turnBetween(a, b) {
  return ((b - a + 540) % 360) - 180;
}

const clamp = (n, low, high) => Math.max(low, Math.min(high, n));

export async function loadPrediction() {
  const response = await fetch(new URL('./sailing/compute.wasm', import.meta.url));
  if (!response.ok) throw new Error('Sailing module unavailable');
  return new Prediction(await load(await response.arrayBuffer()));
}

// sailing.step's argument frame in its codec order: seed u64, tick u64, hull, helm, contacts.
// Every integer is little-endian; a hull is u32 id then i32 x, z, heading, speed; a helm is
// i32 turn, i32 sheet, bool anchored; a list is a u32 count then its items. The contacts change
// only with a snapshot, so they are encoded once per snapshot and each step rewrites the prefix.
const hullBytes = 20, prefixBytes = 8 + 8 + hullBytes + 9;

class StepFrame {
  constructor(raw) {
    this.raw = raw;
    this.resize(prefixBytes + 4 + hullBytes * 16);
  }

  resize(size) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  contacts(fleet) {
    const size = prefixBytes + 4 + hullBytes * fleet.length;
    if (size > this.bytes.length) this.resize(size * 2);
    this.frame = this.bytes.subarray(0, size);
    this.view.setUint32(prefixBytes, fleet.length, true);
    for (let i = 0; i < fleet.length; i++) this.hull(prefixBytes + 4 + hullBytes * i, fleet[i].hull);
  }

  hull(at, hull) {
    const view = this.view;
    view.setUint32(at, hull.id, true);
    view.setInt32(at + 4, hull.x, true);
    view.setInt32(at + 8, hull.z, true);
    view.setInt32(at + 12, hull.heading, true);
    view.setInt32(at + 16, hull.speed, true);
  }

  step(seed, tick, hull, helm) {
    const view = this.view;
    view.setBigUint64(0, seed, true);
    view.setBigUint64(8, tick, true);
    this.hull(16, hull);
    view.setInt32(36, helm.turn, true);
    view.setInt32(40, helm.sheet, true);
    view.setUint8(44, helm.anchored ? 1 : 0);
    const bytes = value(this.raw.sailing.step(this.frame, limits));
    if (bytes.length !== hullBytes) throw new Error('Sailing step returned ' + bytes.length + ' bytes');
    const out = new DataView(bytes.buffer, bytes.byteOffset, hullBytes);
    return { id: out.getUint32(0, true), x: out.getInt32(4, true), z: out.getInt32(8, true),
      heading: out.getInt32(12, true), speed: out.getInt32(16, true) };
  }
}

// The own clock leads the world's tick, as arriving images show it, by `lead` ticks: the trip
// a command takes from its stamp to the world, plus this margin. A command aimed at the
// clock's tick then reaches the world before that tick and applies exactly there.
const leadMargin = 1.5, leadFloor = 2, leadCeiling = 24;
// One world tick and one Room pump interval pass before a command is taken, on top of the wire.
const leadLocal = 2;

// The local prediction clock uses ticks relative to the first image.
class Timeline {
  constructor(tick, at, roundTripMs) {
    this.origin = tick;
    this.at = at;
    this.trips = [];
    this.lead = clamp(roundTripMs / tickMs + leadLocal + leadMargin, leadFloor, leadCeiling);
    this.latest = 0;
    this.own = this.lead;
    this.ownRate = 1;
    this.arrivals = [];
  }

  ownAt(at) {
    return clamp(this.own + (at - this.at) * this.ownRate / tickMs, this.latest, this.latest + 30);
  }

  // The world tick whose image would arrive at `at`.
  phaseAt(at) {
    let phase = -Infinity;
    for (const s of this.arrivals) phase = Math.max(phase, s.tick + (at - s.at) / tickMs);
    return phase;
  }

  receive(tick, at) {
    const newest = Number(tick - this.origin);
    const own = this.ownAt(at);
    this.arrivals.push({tick: newest, at: Math.round(at * 1000) / 1000});
    if (this.arrivals.length > 32) this.arrivals.shift();
    this.own = Math.max(newest, own);
    this.ownRate = clamp(1 + (this.phaseAt(at) + this.lead - this.own) * .015, .97, 1.03);
    this.at = at;
    this.latest = newest;
  }

  // A command stamped at world phase `phase` was taken by the world at tick `arrival`.
  // The lead covers the longest of the last eight trips.
  heard(arrival, phase) {
    this.trips.push(arrival - phase);
    if (this.trips.length > 8) this.trips.shift();
    this.lead = clamp(Math.max(...this.trips) + leadMargin, leadFloor, leadCeiling);
  }
}

const pose = () => ({ x: 0, z: 0, heading: 0, vx: 0, vz: 0, yaw: 0, step: 0, helm: null });

// Hull velocity in model units per tick, as sailing.step integrates it.
const velocityX = hull => hull.speed * Math.cos(hull.heading * radians) / 30;
const velocityZ = hull => hull.speed * Math.sin(hull.heading * radians) / 30;

export class Prediction {
  constructor(binding) {
    this.compute = binding.call;
    this.args = new StepFrame(binding.raw);
    // The render loop's frame and ship objects are rewritten in place on every timed read.
    this.out = { tick: 0, timeOfDay: 0, wind: { dir: 0, speed: 0 }, ships: [] };
    this.shown = pose();
    this.rawPose = pose();
    // Milliseconds a call to the world and its answer took, measured when the seat opened.
    this.roundTripMs = 0;
    this.reset();
  }

  reset() {
    this.current = this.clock = this.error = this.self = null;
    this.windTick = null;
    this.pending = [];
    // Each sent sequence's aimed tick and the world phase at its stamp, until it is processed.
    this.stamps = new Map();
    this.steps = [];
    this.helms = [];
    this.captains = new Map();
    this.indexed = new Map();
    this.ships = new Map();
    this.remote = new Map();
  }

  correct(frame, at = performance.now(), resync = false) {
    const self = frame.fleet.find(ship => ship.hull.id === frame.ship);
    if (!self) throw new Error('Captain missing from the harbour snapshot');
    const tick = BigInt(frame.tick), processed = BigInt(frame.processed);
    const same = this.current && frame.ship === this.current.ship && frame.generation === this.current.generation;
    if (same && (tick < this.tick || (tick === this.tick && !resync && processed <= BigInt(this.current.processed)))) return;
    if (!same) this.reset();
    const displayed = same ? this.displayed(at, this.shown) : null;
    if (!this.clock) this.clock = new Timeline(tick, at, this.roundTripMs);
    // The image says how early its last processed command reached the world.
    const stamp = this.stamps.get(processed);
    if (stamp) this.clock.heard(stamp.tick - frame.early, stamp.phase);
    for (const sequence of this.stamps.keys()) if (sequence <= processed) this.stamps.delete(sequence);
    if (!same || tick > this.tick) this.clock.receive(tick, at);
    // A processed sequence is already in this image, accepted or not.
    this.pending = resync ? [] : this.pending.filter(input => input.sequence > processed);
    this.args.contacts(frame.fleet);
    this.self = self;
    this.tick = tick;
    this.tickNumber = Number(tick);
    this.seed = BigInt(frame.seed);
    this.current = frame;
    this.steps = [self.hull];
    this.helms = [];
    this.captains = new Map(frame.captains.map(c => [c.ship, c]));
    this.indexed.clear();
    if (displayed) {
      const raw = this.raw(at, this.rawPose);
      this.error = { at, x: displayed.x - raw.x, z: displayed.z - raw.z,
        heading: turnBetween(raw.heading, displayed.heading),
        vx: displayed.vx - raw.vx, vz: displayed.vz - raw.vz, yaw: displayed.yaw - raw.yaw };
    }
  }

  // Steps before the input's tick keep their poses; later ones are replayed.
  replayFrom(tick) {
    const keep = Math.max(0, Number(tick - this.tick));
    if (this.steps.length > keep + 1) this.steps.length = keep + 1;
    if (this.helms.length > keep) this.helms.length = keep;
  }

  // The world tick a command stamped now aims at: the tick the own ship is drawn in.
  stamp(sequence, at = performance.now()) {
    if (!this.current) throw new Error('Waiting for a harbour snapshot');
    const clock = this.clock, own = Math.floor(clock.ownAt(at));
    this.stamps.set(BigInt(sequence), { tick: own, phase: clock.phaseAt(at) });
    return clock.origin + BigInt(own);
  }

  // Predicts a helm from now and returns the tick its command must carry.
  helm(sequence, helm, at = performance.now()) {
    const last = this.pending.at(-1);
    // A helm changed again before its sequence left keeps its first tick.
    if (last?.sequence === BigInt(sequence)) {
      last.helm = { ...helm };
      this.replayFrom(last.tick);
      return last.tick;
    }
    const input = { sequence: BigInt(sequence), helm: { ...helm }, tick: this.stamp(sequence, at) };
    this.pending.push(input);
    this.replayFrom(input.tick);
    return input.tick;
  }

  reject(sequence) {
    this.stamps.delete(BigInt(sequence));
    const input = this.pending.find(input => input.sequence === BigInt(sequence));
    if (!input) return;
    this.pending = this.pending.filter(other => other !== input);
    this.replayFrom(input.tick);
  }

  controls(pose, tick) {
    const input = this.pending.findLast(command => command.tick <= tick);
    let helm = input?.helm ?? this.self.helm;
    const following = this.self.following;
    if (!input && following) {
      const leader = this.current.fleet.find(ship => ship.hull.id === following.leader);
      if (leader) {
        const slot = value(this.compute.sailing.slot(leader.hull, following.shape, following.index, limits));
        helm = value(this.compute.sailing.steer_to(pose, slot, helm.sheet, limits));
      }
    }
    return this.self.berth == null ? helm : { ...helm, anchored: true };
  }

  raw(at, out) {
    const delta = this.clock.ownAt(at) - this.clock.latest;
    const n = Math.floor(delta), steps = this.steps;
    while (steps.length <= n + 1) {
      const i = steps.length - 1, tick = this.tick + BigInt(i);
      const helm = this.helms[i] = this.controls(steps[i], tick);
      steps.push(this.args.step(this.seed, tick, steps[i], helm));
    }
    const a = steps[n], b = steps[n + 1], fraction = delta - n;
    const turn = turnBetween(a.heading, b.heading);
    const rate = delta >= 30 ? 0 : this.clock.ownRate / tickMs;
    out.x = a.x + (b.x - a.x) * fraction;
    out.z = a.z + (b.z - a.z) * fraction;
    out.heading = a.heading + turn * fraction;
    out.vx = (b.x - a.x) * rate;
    out.vz = (b.z - a.z) * rate;
    out.yaw = turn * rate;
    out.step = n;
    out.helm = this.helms[n];
    return out;
  }

  displayed(at, out) {
    const pose = this.raw(at, out), error = this.error;
    if (!error) return pose;
    // Critically damp the difference, preserving position AND velocity when
    // several corrections arrive during the same recovery.
    const elapsed = Math.max(0, at - error.at), k = 1 / 90, decay = Math.exp(-k * elapsed);
    let c = error.vx + k * error.x, offset = error.x + c * elapsed;
    pose.x += offset * decay;
    pose.vx += (c - k * offset) * decay;
    c = error.vz + k * error.z;
    offset = error.z + c * elapsed;
    pose.z += offset * decay;
    pose.vz += (c - k * offset) * decay;
    c = error.yaw + k * error.heading;
    offset = error.heading + c * elapsed;
    pose.heading += offset * decay;
    pose.yaw += (c - k * offset) * decay;
    return pose;
  }

  // Current-generation hulls of one Room image, by id. A reattachment can reuse a hull id.
  index(state) {
    let entry = this.indexed.get(state);
    if (entry) return entry;
    const hulls = new Map();
    for (const c of state.captains) {
      if (String(c.generation) !== this.captains.get(c.ship)?.generation) continue;
      const ship = state.fleet.find(s => s.hull.id === c.ship);
      if (ship) hulls.set(c.ship, ship);
    }
    entry = { tick: Number(state.tick), hulls };
    if (this.indexed.size >= 8) this.indexed.delete(this.indexed.keys().next().value);
    this.indexed.set(state, entry);
    return entry;
  }

  // A remote hull between two buffered images follows the cubic Hermite curve through both
  // positions and their velocities, on a media clock that never runs backwards. Past the
  // newest image it keeps its course for up to extrapolateMs, then holds. When the Room's
  // cursor falls behind that clock, the clock runs 10% slow until they meet; a course error
  // revealed by the next image closes over rejoinMs.
  place(id, sample, at, out, fallback) {
    if (!sample) {
      // An untimed read shows the newest image and leaves the playout track alone.
      out.x = fallback.hull.x;
      out.z = fallback.hull.z;
      out.heading = fallback.hull.heading;
      return out;
    }
    let track = this.remote.get(id);
    if (!track) this.remote.set(id, track = { media: 0, at: 0, dry: null, ox: 0, oz: 0, oh: 0, offsetAt: 0 });
    const before = this.index(sample.before), after = this.index(sample.after);
    const left = before?.hulls.get(id), right = after?.hulls.get(id);
    const span = left && right && left !== right ? after.tick - before.tick : 0;
    const room = before ? before.tick + (span > 0 ? sample.fraction * span : 0) : 0;
    let media = room;
    if (track.at && at > track.at) {
      const ran = track.media + (at - track.at) / tickMs * (track.media > room ? 0.9 : 1);
      if (ran > room) media = ran;
    }
    track.media = media;
    track.at = at;
    let x, z, heading, dry = null;
    if (span > 0 && media <= after.tick) {
      const s = Math.max(0, media - before.tick) / span, h = span, a = left.hull, b = right.hull;
      const s2 = s * s, s3 = s2 * s;
      const h00 = 2 * s3 - 3 * s2 + 1, h10 = (s3 - 2 * s2 + s) * h, h01 = 3 * s2 - 2 * s3, h11 = (s3 - s2) * h;
      x = h00 * a.x + h10 * velocityX(a) + h01 * b.x + h11 * velocityX(b);
      z = h00 * a.z + h10 * velocityZ(a) + h01 * b.z + h11 * velocityZ(b);
      heading = a.heading + turnBetween(a.heading, b.heading) * s;
    } else {
      const newest = span > 0 ? right : left ?? right;
      const ship = newest ?? fallback, hull = ship.hull;
      const tick = span > 0 ? after.tick : before?.tick ?? 0;
      // Only the newest image runs dry; an older one is the start of the buffer.
      if (newest && tick >= this.tickNumber) dry = ship;
      const ticks = dry ? clamp(media - tick, 0, extrapolateMs / tickMs) : 0;
      x = hull.x + velocityX(hull) * ticks;
      z = hull.z + velocityZ(hull) * ticks;
      heading = hull.heading;
      if (!ship.helm.anchored) heading += clamp(ship.helm.turn, -1, 1) * (hull.speed < 1500 ? 1 : 2) * ticks;
    }
    let decay = track.offsetAt ? Math.exp(-(at - track.offsetAt) / rejoinMs) : 0;
    if (track.dry && track.dry !== dry) {
      // The course this ship was extrapolated on, evaluated now, against where it really is.
      const ship = track.dry, hull = ship.hull;
      const ticks = clamp(media - track.dryTick, 0, extrapolateMs / tickMs);
      let was = hull.heading;
      if (!ship.helm.anchored) was += clamp(ship.helm.turn, -1, 1) * (hull.speed < 1500 ? 1 : 2) * ticks;
      track.ox = hull.x + velocityX(hull) * ticks - x + track.ox * decay;
      track.oz = hull.z + velocityZ(hull) * ticks - z + track.oz * decay;
      track.oh = turnBetween(heading, was) + track.oh * decay;
      track.offsetAt = at;
      decay = 1;
    }
    if (dry && track.dry !== dry) track.dryTick = span > 0 ? after.tick : before.tick;
    track.dry = dry;
    if (decay < 1e-3) track.ox = track.oz = track.oh = track.offsetAt = decay = 0;
    out.x = x + track.ox * decay;
    out.z = z + track.oz * decay;
    out.heading = heading + track.oh * decay;
    return out;
  }

  // A timed read (`reuse`) rewrites one frame object and one object per ship id in place.
  frame(at = performance.now(), sample, reuse = false) {
    const frame = this.current;
    if (!frame) return null;
    const own = this.displayed(at, this.shown);
    const tick = this.tickNumber + own.step;
    if (tick !== this.windTick) {
      this.wind = value(this.compute.sailing.weather(this.seed, BigInt(tick), limits));
      this.windTick = tick;
    }
    const wind = this.wind;
    const out = reuse ? this.out : { tick: 0, timeOfDay: 0, wind: {}, ships: [] };
    out.tick = tick;
    out.timeOfDay = (1 - Math.cos((tick % 54000) * 2 * Math.PI / 54000)) / 2;
    out.wind.dir = (270 + wind.from) * radians;
    out.wind.speed = wind.strength / 100;
    out.ships.length = 0;
    const scratch = this.rawPose;
    for (const ship of frame.fleet) {
      const id = ship.hull.id, mine = id === frame.ship;
      let target = reuse ? this.ships.get(id) : undefined;
      if (!target) {
        target = { id, x: 0, z: 0, heading: 0, trim: 0, heel: 0, anchored: false, moored: false,
          isSelf: false, isAgent: false, owner: null };
        if (reuse) this.ships.set(id, target);
      }
      const pose = mine ? own : this.place(id, sample, at, scratch, ship);
      const controls = mine ? own.helm : ship.helm;
      const captain = this.captains.get(id);
      // Model +z is north (port when facing east). WebGL north is -z.
      target.x = pose.x / 1000;
      target.z = -pose.z / 1000;
      target.heading = (90 + pose.heading) * radians;
      target.trim = controls.sheet < 0 ? Math.abs(turnBetween(pose.heading, wind.from)) / 180 : controls.sheet / 100;
      target.anchored = controls.anchored;
      target.moored = ship.berth != null;
      target.isSelf = mine;
      target.isAgent = captain.agent;
      target.owner = captain.name;
      out.ships.push(target);
    }
    if (reuse && this.ships.size > out.ships.length) {
      for (const id of this.ships.keys()) if (!this.captains.has(id)) {
        this.ships.delete(id);
        this.remote.delete(id);
      }
    }
    return out;
  }
}
