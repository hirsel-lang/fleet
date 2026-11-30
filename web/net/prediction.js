// The generated binding runs the same fixed-point step as the world task.
import { load } from './sailing/index.js';
import { makeCodec } from './sailing/codec.js';

const limits = { bytes: 1048576n, steps: 1000000n };
const tickMs = 1000 / 30;
const radians = Math.PI / 180;

function value(outcome) {
  if (outcome.tag !== 'Returned') throw new Error('Sailing compute returned ' + outcome.tag);
  return outcome.value;
}

function turnBetween(a, b) {
  return ((b - a + 540) % 360) - 180;
}

const clamp = (n, low, high) => Math.max(low, Math.min(high, n));

function blend(a, b, fraction) {
  return { x: a.x + (b.x - a.x) * fraction, z: a.z + (b.z - a.z) * fraction,
    heading: a.heading + turnBetween(a.heading, b.heading) * fraction };
}

export async function loadPrediction() {
  const response = await fetch(new URL('./sailing/compute.wasm', import.meta.url));
  if (!response.ok) throw new Error('Sailing module unavailable');
  const bytes = await response.arrayBuffer();
  const binding = await load(bytes);
  const module = await WebAssembly.compile(bytes);
  const [section] = WebAssembly.Module.customSections(module, 'hirsel.compute.v1');
  const { descriptor } = JSON.parse(new TextDecoder().decode(section));
  const entry = name => descriptor.entries.find(e => e.path.at(-1) === name);
  const listCodec = ({root, definitions}) => makeCodec([14, root], definitions);
  return new Prediction(binding.call, listCodec(entry('step').result), listCodec(entry('jitter_us').parameters[1]));
}

// Both cursors are in simulation ticks relative to the first image. Receipt
// changes their rate; reading a frame never advances either clock.
class Timeline {
  constructor(tick, at) {
    this.origin = tick;
    this.at = at;
    this.own = this.peer = this.latest = 0;
    this.ownRate = 1;
    this.peerRate = 0;
    this.arrivals = [];
  }

  ownAt(at) {
    return clamp(this.own + (at - this.at) * this.ownRate / tickMs, this.latest, this.latest + 30);
  }

  peerAt(at) {
    return Math.min(this.latest, this.peer + (at - this.at) * this.peerRate / tickMs);
  }

  receive(tick, at, jitter) {
    const newest = Number(tick - this.origin);
    const own = this.ownAt(at), peer = this.peerAt(at);
    this.arrivals.push({tick: BigInt(newest), micros: BigInt(Math.round(at * 1000))});
    if (this.arrivals.length > 32) this.arrivals.shift();
    const headroom = jitter(this.arrivals) / (1000 * tickMs);
    const phase = Math.max(...this.arrivals.map(s => Number(s.tick) + (at - Number(s.micros) / 1000) / tickMs));
    this.own = Math.max(newest, own);
    this.ownRate = clamp(1 + (phase + 2 - this.own) * .015, .97, 1.03);
    this.peer = peer;
    // Two world publications cover ordinary sampling and a missing image.
    // Change speed to replenish the buffer without skipping any peer motion.
    const target = phase - 6 - headroom;
    this.peerRate = target <= 0 && peer <= 0 ? 0 : clamp(1 + (target - peer) * .06, .85, 1.15);
    this.at = at;
    this.latest = newest;
  }
}

export class Prediction {
  constructor(compute, contacts, arrivals) {
    this.compute = compute;
    this.contactCodec = contacts;
    this.arrivalCodec = arrivals;
    this.reset();
  }

  reset() {
    this.current = this.clock = this.error = this.self = this.contacts = null;
    this.windTick = null;
    this.history = [];
    this.pending = [];
    this.steps = [];
  }

  correct(frame, at = performance.now(), resync = false) {
    const self = frame.fleet.find(ship => ship.hull.id === frame.ship);
    if (!self) throw new Error('Captain missing from the harbour snapshot');
    const tick = BigInt(frame.tick);
    const same = this.current && frame.ship === this.current.ship && frame.generation === this.current.generation;
    if (same && (tick < this.tick || (tick === this.tick && !resync && BigInt(frame.accepted) <= BigInt(this.current.accepted)))) return;
    if (!same) this.reset();
    const displayed = same ? this.displayed(at) : null;
    if (!this.clock) this.clock = new Timeline(tick, at);
    if (!same || tick > this.tick) {
      this.clock.receive(tick, at, samples => Number(value(this.compute.browser.jitter_us(
        this.arrivalCodec.encode(samples.slice(0, -1)), samples.at(-1), limits))));
    }
    this.pending = resync ? [] : this.pending.filter(input => input.sequence > BigInt(frame.accepted));
    this.contacts = this.contactCodec.encode(frame.fleet.map(ship => ship.hull));
    this.self = self;
    this.tick = tick;
    this.current = frame;
    this.steps = [self.hull];
    const peers = new Map(frame.fleet.map(ship => [ship.hull.id, ship.hull]));
    const captains = new Map(frame.captains.map(c => [c.ship, c]));
    const sample = { tick: this.clock.latest, peers, captains };
    if (this.history.at(-1)?.tick === sample.tick) this.history.pop();
    this.history.push(sample);
    // Keep a left interpolation endpoint, including after a delivery stall.
    while (this.history.length > 2 && this.history[1].tick < this.clock.peer - 3) this.history.shift();
    // A suspended tab can resume hours behind. Retain the current interpolation
    // endpoints and recent arrivals while bounding the queue during catch-up.
    if (this.history.length > 32) this.history.splice(16, 1);
    if (displayed) {
      const raw = this.raw(at);
      this.error = { at, x: displayed.x - raw.x, z: displayed.z - raw.z,
        heading: turnBetween(raw.heading, displayed.heading),
        vx: displayed.vx - raw.vx, vz: displayed.vz - raw.vz, yaw: displayed.yaw - raw.yaw };
    }
  }

  helm(sequence, helm, at = performance.now()) {
    if (!this.current) throw new Error('Waiting for a harbour snapshot');
    const tick = this.clock.origin + BigInt(Math.floor(this.clock.ownAt(at)));
    this.pending.push({ sequence: BigInt(sequence), helm: { ...helm }, tick });
    this.steps = [this.self.hull];
  }

  reject(sequence) {
    this.pending = this.pending.filter(input => input.sequence !== sequence);
    if (this.self) this.steps = [this.self.hull];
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

  raw(at) {
    const delta = this.clock.ownAt(at) - this.clock.latest;
    const n = Math.floor(delta);
    while (this.steps.length <= n + 1) {
      const i = this.steps.length - 1, pose = this.steps[i], tick = this.tick + BigInt(i);
      this.steps.push(value(this.compute.browser.step(BigInt(this.current.seed), tick, pose,
        this.controls(pose, tick), this.contacts, limits)));
    }
    const a = this.steps[n], b = this.steps[n + 1];
    const rate = delta >= 30 ? 0 : this.clock.ownRate / tickMs;
    return { ...blend(a, b, delta - n), vx: (b.x - a.x) * rate, vz: (b.z - a.z) * rate,
      yaw: turnBetween(a.heading, b.heading) * rate, tick: this.tick + BigInt(n), helm: this.controls(a, this.tick + BigInt(n)) };
  }

  displayed(at) {
    const pose = this.raw(at), error = this.error;
    if (!error) return pose;
    // Critically damp the difference, preserving position AND velocity when
    // several corrections arrive during the same recovery.
    const elapsed = Math.max(0, at - error.at), k = 1 / 90, decay = Math.exp(-k * elapsed);
    for (const [position, velocity] of [['x', 'vx'], ['z', 'vz'], ['heading', 'yaw']]) {
      const c = error[velocity] + k * error[position];
      const offset = error[position] + c * elapsed;
      pose[position] += offset * decay;
      pose[velocity] += (c - k * offset) * decay;
    }
    return pose;
  }

  frame(at = performance.now()) {
    const frame = this.current;
    if (!frame) return null;
    const own = this.displayed(at);
    if (own.tick !== this.windTick) {
      this.wind = value(this.compute.sailing.weather(BigInt(frame.seed), own.tick, limits));
      this.windTick = own.tick;
    }
    const wind = this.wind;
    const time = this.clock.peerAt(at);
    const right = this.history.find(s => s.tick >= time) ?? this.history.at(-1);
    const left = this.history.findLast(s => s.tick <= time) ?? right;
    const alpha = right === left ? 1 : clamp((time - left.tick) / (right.tick - left.tick), 0, 1);
    const latest = this.history.at(-1);
    const ships = frame.fleet.map(ship => {
      const id = ship.hull.id, mine = id === frame.ship;
      const captain = latest.captains.get(id);
      let pose = mine ? own : ship.hull;
      if (!mine) {
        if (left.captains.get(id)?.generation === captain.generation && left.peers.has(id) &&
            right.captains.get(id)?.generation === captain.generation && right.peers.has(id)) {
          pose = blend(left.peers.get(id), right.peers.get(id), alpha);
        } else {
          // A newly attached generation can precede the delayed cursor.
          // Hold its first pose until the cursor reaches that generation.
          const first = this.history.find(s => s.peers.has(id) && s.captains.get(id)?.generation === captain.generation);
          pose = first.peers.get(id);
        }
      }
      const controls = mine ? own.helm : ship.helm;
      // Model +z is north (port when facing east). WebGL north is -z.
      return { id, x: pose.x / 1000, z: -pose.z / 1000, heading: (90 + pose.heading) * radians,
        trim: controls.sheet < 0 ? Math.abs(turnBetween(pose.heading, wind.from)) / 180 : controls.sheet / 100,
        heel: 0, anchored: controls.anchored, moored: ship.berth != null, isSelf: mine,
        isAgent: captain.agent, owner: captain.name };
    });
    return { tick: Number(own.tick), timeOfDay: (1 - Math.cos(Number(own.tick % 54000n) * 2 * Math.PI / 54000)) / 2,
      wind: { dir: (270 + wind.from) * radians, speed: wind.strength / 100 }, ships };
  }
}
