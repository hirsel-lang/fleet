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

let sailingBytes;
export async function loadPrediction() {
  sailingBytes ??= fetch(new URL('./sailing/compute.wasm', import.meta.url), {
    signal: AbortSignal.timeout(5000),
  }).then(response => {
    if (!response.ok) throw new Error('Sailing module unavailable');
    return response.arrayBuffer();
  }).catch(error => {
    sailingBytes = undefined;
    throw error;
  });
  return new Prediction(await load(await sailingBytes));
}

// sailing.step's argument frame in its codec order: seed u64, tick u64, hull, helm, contacts.
// Every integer is little-endian; a hull is u32 id then i32 x, z, heading, speed; a helm is
// i32 turn, i32 throttle; a list is a u32 count then its items. The seed and the contacts
// change only with a snapshot, so they are encoded once per snapshot and each step rewrites
// the tick, hull and helm. The encoded result, one hull, lands in a buffer kept for it, so a
// step allocates nothing.
const hullBytes = 20, prefixBytes = 8 + 8 + hullBytes + 8;

const newHull = () => ({ id: 0, x: 0, z: 0, heading: 0, speed: 0 });

function copyHull(to, from) {
  to.id = from.id;
  to.x = from.x;
  to.z = from.z;
  to.heading = from.heading;
  to.speed = from.speed;
  return to;
}

class StepFrame {
  constructor(rawInto) {
    this.rawInto = rawInto;
    this.result = new Uint8Array(hullBytes);
    this.out = new DataView(this.result.buffer);
    this.resize(prefixBytes + 4 + hullBytes * 16);
  }

  resize(size) {
    this.bytes = new Uint8Array(size);
    this.view = new DataView(this.bytes.buffer);
  }

  contacts(seed, fleet) {
    const size = prefixBytes + 4 + hullBytes * fleet.length;
    if (size > this.bytes.length) this.resize(size * 2);
    this.frame = this.bytes.subarray(0, size);
    this.view.setUint32(prefixBytes, fleet.length, true);
    for (let i = 0; i < fleet.length; i++) this.hull(prefixBytes + 4 + hullBytes * i, fleet[i].hull);
    this.view.setBigUint64(0, seed, true);
  }

  hull(at, hull) {
    const view = this.view;
    view.setUint32(at, hull.id, true);
    view.setInt32(at + 4, hull.x, true);
    view.setInt32(at + 8, hull.z, true);
    view.setInt32(at + 12, hull.heading, true);
    view.setInt32(at + 16, hull.speed, true);
  }

  // Steps `hull` under `helm` from world tick `tick` (a number) and writes the hull into `next`.
  step(tick, hull, helm, next) {
    const view = this.view;
    view.setUint32(8, tick >>> 0, true);
    view.setUint32(12, Math.floor(tick / 4294967296), true);
    this.hull(16, hull);
    view.setInt32(36, helm.turn, true);
    view.setInt32(40, helm.throttle, true);
    const n = this.rawInto.sailing.step(this.result, this.frame, limits);
    if (n !== hullBytes) throw new Error('Sailing step returned ' + (typeof n === 'number' ? n + ' bytes' : n.tag));
    const out = this.out;
    next.id = out.getUint32(0, true);
    next.x = out.getInt32(4, true);
    next.z = out.getInt32(8, true);
    next.heading = out.getInt32(12, true);
    next.speed = out.getInt32(16, true);
    return next;
  }
}

// Own-ship time is local. The clock is fed by frame time alone and never waits for the world:
// an image corrects where the ship is, not when. The clock runs `lead` ticks ahead of the
// world's tick as on-time images show it, so a command aimed at the clock's tick reaches the
// world before that tick and applies exactly there.
const leadMargin = 1.5, leadFloor = 2;
// One world tick and one Room pump interval, until a command's trip has been measured.
const leadStart = 2;
// The most ticks one frame replays or steps. A lead leaves room for the frame after an image.
const replayLimit = 30, leadCeiling = replayLimit - 2;
// How long the allowance for one slow trip lasts.
const jitterMs = 1000;
// A changed lead moves the clock by at most this share of its rate.
const trim = 0.05;
// Past this frame gap a correction is shown at once instead of eased.
const easeLimitMs = 100;
// Images too old to replay are passed over for this long before the clock gives in to them.
const staleMs = 1000;
// Steps kept behind the own tick once no image has rebased them, for a late helm change.
const historyTicks = 8;

// The lead a command needs: the usual trip plus an allowance for a slow one that fades with
// time. A trip is the lead a command would have needed to arrive exactly on its tick.
// Before any helm command has returned (or after a quiet spell), Hirsel's link-level
// `room.roundTrip` seeds the baseline so the first keypress on a high-RTT link arrives on time.
class Lead {
  constructor() {
    this.trips = [];
    this.usual = leadStart;
    this.link = null;
    this.slow = 0;
    this.at = 0;
  }

  observeRoundTrip(rt, at) {
    if (!rt || !rt.samples) return;
    const trip = clamp((rt.srttUs + 2 * rt.rttvarUs) / 1000 / tickMs + 1.0, 0, leadCeiling - leadMargin);
    this.link = trip;
    if (!this.trips.length) {
      this.usual = Math.max(leadStart, trip);
    } else if (at - this.at > 3000) {
      const target = Math.max(leadStart, trip);
      this.usual += (target - this.usual) * 0.2;
    }
  }

  heard(trip, at) {
    const bounded = clamp(trip, 0, leadCeiling - leadMargin);
    const trips = this.trips, slow = this.allowance(at);
    trips.push(bounded);
    if (trips.length > 5) trips.shift();
    this.usual = trips.toSorted((a, b) => a - b)[(trips.length - 1) >> 1];
    this.slow = Math.max(slow, bounded - this.usual);
    this.at = at;
  }

  allowance(at) {
    return this.slow * Math.exp(-Math.max(0, at - this.at) / jitterMs);
  }

  ticks(at) {
    const base = Math.max(this.usual + this.allowance(at), this.link ?? 0);
    return clamp(base + leadMargin, leadFloor, leadCeiling);
  }
}

// `own` is the own ship's world tick, with its fraction, at local time `at`. `ahead` is the
// lead the clock was set with plus what it has been trimmed by since.
class Clock {
  constructor(own, at, ahead) {
    this.own = own;
    this.at = at;
    this.ahead = ahead;
    this.rate = 1;
  }

  // Own time shortly after the last frame, without moving the clock.
  read(at) {
    return this.own + clamp(at - this.at, 0, 500) * this.rate / tickMs;
  }

  run(at, lead) {
    const ticks = Math.max(0, at - this.at) / tickMs, short = lead - this.ahead;
    const gain = Math.sign(short) * Math.min(Math.abs(short), ticks * trim * Math.min(1, Math.abs(short)));
    if (ticks > 0) this.rate = 1 + gain / ticks;
    this.own += ticks + gain;
    this.ahead += gain;
    this.at = Math.max(at, this.at);
  }
}

const pose = () => ({ x: 0, z: 0, heading: 0, speed: 0, vx: 0, vz: 0, yaw: 0, tick: 0, helm: null });

// Hull velocity in model units per tick, as sailing.step integrates it.
const velocityX = hull => hull.speed * Math.cos(hull.heading * radians) / 30;
const velocityZ = hull => hull.speed * Math.sin(hull.heading * radians) / 30;

export class Prediction {
  constructor(binding) {
    this.compute = binding.call;
    this.args = new StepFrame(binding.rawInto);
    // The render loop's frame and ship objects are rewritten in place on every timed read.
    this.out = { tick: 0, timeOfDay: 0, wind: { dir: 0, speed: 0, swell: 0 }, ships: [] };
    this.shown = pose();
    this.rawPose = pose();
    this.errorBuf = { at: 0, x: 0, z: 0, heading: 0, vx: 0, vz: 0, yaw: 0 };
    this.reset();
  }

  observeRoundTrip(rt, at = performance.now()) {
    this.lead.observeRoundTrip(rt, at);
  }

  reset() {
    this.current = this.clock = this.error = this.self = null;
    this.lead = new Lead();
    this.windTick = null;
    this.pending = [];
    // The lead each sent sequence was aimed with, until the world has processed it.
    this.stamps = new Map();
    // steps[i] is the own hull at world tick base + i, from the image the frame last took, for
    // i below `count`. The hull objects past `count` are kept for the next replay to rewrite.
    this.base = 0;
    this.steps = [];
    this.count = 0;
    this.helms = [];
    // The newest image has not reached the steps yet; it arrived at `arrived`.
    this.fresh = false;
    this.arrived = 0;
    this.stale = null;
    this.captains = new Map();
    this.indexed = new Map();
    this.ships = new Map();
    this.remote = new Map();
  }

  // Takes an image as it arrives. It is the authority at once; the frame replays the newest.
  correct(frame, at = performance.now()) {
    const self = frame.fleet.find(ship => ship.hull.id === frame.ship);
    if (!self) throw new Error('Captain missing from the harbour snapshot');
    const tick = BigInt(frame.tick), processed = BigInt(frame.processed);
    const same = this.current && frame.ship === this.current.ship && frame.generation === this.current.generation;
    if (same && (tick < this.tick || (tick === this.tick && processed <= BigInt(this.current.processed)))) return;
    if (!same) this.reset();
    // The image says how early its last processed command reached the world.
    const stamp = this.stamps.get(processed);
    if (stamp) this.lead.heard(stamp.lead - frame.early, at);
    for (const sequence of this.stamps.keys()) if (sequence <= processed) this.stamps.delete(sequence);
    // A processed sequence is already in this image, accepted or not.
    this.pending = this.pending.filter(input => input.sequence > processed);
    this.self = self;
    this.tick = tick;
    this.tickNumber = Number(tick);
    this.seed = BigInt(frame.seed);
    this.current = frame;
    this.captains.clear();
    for (const c of frame.captains) this.captains.set(c.ship, c);
    this.indexed.clear();
    this.fresh = true;
    this.arrived = at;
  }

  // Starts the steps again from the newest image.
  rebase() {
    this.args.contacts(this.seed, this.current.fleet);
    this.base = this.tickNumber;
    copyHull(this.steps[0] ??= newHull(), this.self.hull);
    this.count = 1;
    this.fresh = false;
    this.stale = null;
  }

  // Moves the clock to `at` and takes the newest image, if one came since the last frame.
  advance(at) {
    const clock = this.clock, lead = this.lead.ticks(at);
    let set = !clock || at - clock.at > replayLimit * tickMs;
    if (!set) {
      const gap = at - clock.at;
      clock.run(at, lead);
      if (!this.fresh) return;
      // An on-time image arrives when the clock is `ahead` of its tick. One that arrives with
      // the clock closer than that came sooner than any before it (e.g. after a stale first
      // image): lower `clock.ahead` so `Clock.run` trims smoothly back up at ±5% without ever
      // jumping `clock.own` or injecting a fake position correction.
      const since = Math.max(0, at - this.arrived) * clock.rate / tickMs;
      const actualAhead = clock.own - since - this.tickNumber;
      const past = clock.own - this.tickNumber;
      if (past < 0) set = true;
      else if (past > replayLimit) {
        this.stale ??= this.arrived;
        set = at - this.stale > staleMs;
      } else {
        if (actualAhead < clock.ahead) clock.ahead = Math.max(0, actualAhead);
        const shown = gap <= 500 ? this.displayed(this.shown) : null;
        this.rebase();
        if (shown) {
          const raw = this.raw(this.rawPose);
          const dx = shown.x - raw.x, dz = shown.z - raw.z;
          const dh = turnBetween(raw.heading, shown.heading);
          const dvx = shown.vx - raw.vx, dvz = shown.vz - raw.vz, dyaw = shown.yaw - raw.yaw;
          if (Math.hypot(dx, dz) < 0.05 && Math.abs(dh) < 0.005 &&
              Math.hypot(dvx, dvz) < 0.01 && Math.abs(dyaw) < 0.001) {
            this.error = null;
          } else {
            const err = this.errorBuf;
            err.at = clock.at; err.x = dx; err.z = dz; err.heading = dh;
            err.vx = dvx; err.vz = dvz; err.yaw = dyaw;
            this.error = err;
          }
        } else this.error = null;
      }
    }
    if (set) {
      // The clock starts, or lost more time than a frame may make up, or is out of the world's
      // reach: place it `lead` ahead of the newest image, plus the time since that came.
      const age = Math.max(0, at - this.arrived) / tickMs;
      this.clock = new Clock(this.tickNumber + Math.min(lead + age, replayLimit), at, lead);
      this.rebase();
      this.error = null;
    }
  }

  // A read with a time is a frame and moves the clock. One without reads the last frame, and
  // moves the clock itself only when no frame has (a page that is not rendering).
  settle(at, now = at ?? performance.now()) {
    if (at !== undefined || !this.clock || now - this.clock.at > 500) this.advance(now);
  }

  // Steps before the input's tick keep their poses; later ones are replayed.
  replayFrom(tick) {
    const keep = Math.max(0, Number(tick) - this.base);
    if (this.count > keep + 1) this.count = keep + 1;
  }

  // The world tick a command stamped now aims at: the tick the own ship is drawn in, or
  // later by what the clock is still short of the lead.
  stamp(sequence, at = performance.now()) {
    if (!this.current) throw new Error('Waiting for a harbour snapshot');
    this.settle(undefined, at);
    const clock = this.clock, own = clock.read(at);
    const tick = Math.floor(own) + Math.ceil(Math.max(0, this.lead.ticks(at) - clock.ahead - .5));
    this.stamps.set(BigInt(sequence), { lead: clock.ahead + tick - own });
    return BigInt(tick);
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

  // The helm for the step from world tick `tick` (a number).
  controls(pose, tick) {
    let input = null;
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i].tick <= tick) {
        input = this.pending[i];
        break;
      }
    }
    return input?.helm ?? this.self.helm;
  }

  // The predicted pose at the clock's time.
  raw(out) {
    const clock = this.clock, steps = this.steps, helms = this.helms;
    const delta = clock.own - this.base, n = Math.floor(delta);
    while (this.count <= n + 1) {
      const i = this.count - 1, tick = this.base + i;
      const helm = helms[i] = this.controls(steps[i], tick);
      this.args.step(tick, steps[i], helm, steps[i + 1] ??= newHull());
      this.count++;
    }
    const a = steps[n], b = steps[n + 1], fraction = delta - n;
    const turn = turnBetween(a.heading, b.heading), rate = clock.rate / tickMs;
    out.x = a.x + (b.x - a.x) * fraction;
    out.z = a.z + (b.z - a.z) * fraction;
    out.heading = a.heading + turn * fraction;
    out.speed = a.speed + (b.speed - a.speed) * fraction;
    out.vx = (b.x - a.x) * rate;
    out.vz = (b.z - a.z) * rate;
    out.yaw = turn * rate;
    out.tick = this.base + n;
    out.helm = helms[n];
    // With the world silent nothing rebases the steps, so the oldest are dropped.
    if (n > replayLimit + historyTicks) {
      const cut = n - historyTicks;
      for (let i = cut; i < this.count; i++) copyHull(steps[i - cut], steps[i]);
      helms.copyWithin(0, cut, this.count - 1);
      this.count -= cut;
      this.base += cut;
    }
    return out;
  }

  displayed(out) {
    const pose = this.raw(out), error = this.error;
    if (!error) return pose;
    // Critically damp the difference, preserving position AND velocity when
    // several corrections arrive during the same recovery.
    const elapsed = Math.max(0, this.clock.at - error.at), k = 1 / 90, decay = Math.exp(-k * elapsed);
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
  // positions and their velocities, at the Room's media time (which never runs backwards).
  // Past the newest image, by the sample's pastUs, it keeps its course until the sample is
  // stale (extrapolateMs), then holds; a course error revealed by the next image closes over
  // rejoinMs.
  place(id, sample, at, out, fallback) {
    if (!sample) {
      // An untimed read shows the newest image and leaves the playout track alone.
      out.x = fallback.hull.x;
      out.z = fallback.hull.z;
      out.heading = fallback.hull.heading;
      return out;
    }
    let track = this.remote.get(id);
    if (!track) this.remote.set(id, track = { dry: null, dryTick: 0, ox: 0, oz: 0, oh: 0, offsetAt: 0 });
    const before = this.index(sample.before), after = this.index(sample.after);
    const left = before?.hulls.get(id), right = after?.hulls.get(id);
    const span = left && right && left !== right ? after.tick - before.tick : 0;
    const past = (sample.stale ? extrapolateMs * 1000 : sample.pastUs) / 1000 / tickMs;
    const media = (before ? before.tick + (span > 0 ? sample.fraction * span : 0) : 0) + past;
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
      heading = hull.heading + clamp(ship.helm.turn, -1, 1) * 3 * ticks;
    }
    let decay = track.offsetAt ? Math.exp(-(at - track.offsetAt) / rejoinMs) : 0;
    if (track.dry && track.dry !== dry) {
      // The course this ship was extrapolated on, evaluated now, against where it really is.
      const ship = track.dry, hull = ship.hull;
      const ticks = clamp(media - track.dryTick, 0, extrapolateMs / tickMs);
      const was = hull.heading + clamp(ship.helm.turn, -1, 1) * 3 * ticks;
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
  frame(at, sample, reuse = false) {
    const frame = this.current;
    if (!frame) return null;
    this.settle(at);
    const own = this.displayed(this.shown), tick = own.tick;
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
    out.wind.swell = (270 + Number(this.seed % 360n)) * radians;
    out.ships.length = 0;
    const scratch = this.rawPose;
    for (const ship of frame.fleet) {
      const id = ship.hull.id, mine = id === frame.ship;
      let target = reuse ? this.ships.get(id) : undefined;
      if (!target) {
        target = { id, x: 0, z: 0, heading: 0, trim: 0, heel: 0, speed: 0, throttle: 0, turn: 0,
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
      target.trim = Math.abs(turnBetween(pose.heading, wind.from)) / 180;
      target.speed = mine ? own.speed : ship.hull.speed;
      target.throttle = controls.throttle;
      target.turn = controls.turn;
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
