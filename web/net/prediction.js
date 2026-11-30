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

export async function loadPrediction() {
  const response = await fetch(new URL('./sailing/compute.wasm', import.meta.url));
  if (!response.ok) throw new Error('Sailing module unavailable');
  const bytes = await response.arrayBuffer();
  const binding = await load(bytes);
  const module = await WebAssembly.compile(bytes);
  const [section] = WebAssembly.Module.customSections(module, 'hirsel.compute.v1');
  const { descriptor } = JSON.parse(new TextDecoder().decode(section));
  const { root, definitions } = descriptor.entries.find(e => e.path.at(-1) === 'step').result;
  const contacts = makeCodec([14, root], definitions);
  return new Prediction(binding.call, contacts);
}

export class Prediction {
  constructor(compute, contacts) {
    this.compute = compute;
    this.contactCodec = contacts;
    this.reset();
  }

  reset() {
    this.current = null;
    this.previous = null;
    this.contacts = null;
    this.pending = [];
    this.receivedAt = 0;
  }

  correct(frame, at = performance.now()) {
    if (!frame.fleet.some(ship => ship.hull.id === frame.ship)) {
      throw new Error('Captain missing from the harbour snapshot');
    }
    const same = this.current && frame.ship === this.current.ship &&
      frame.generation === this.current.generation;
    if (same && BigInt(frame.tick) <= BigInt(this.current.tick)) return;
    this.previous = same ? this.current : null;
    this.pending = same ? this.pending.filter(input => input.sequence > BigInt(frame.accepted)) : [];
    // All unacknowledged inputs before the corrected pose take effect on its first tick.
    const firstTick = BigInt(frame.tick);
    const earlier = this.pending.filter(input => input.tick <= firstTick).at(-1);
    this.pending = this.pending.filter(input => input.tick > firstTick);
    if (earlier) this.pending.unshift({ ...earlier, tick: firstTick });
    this.contacts = this.contactCodec.encode(frame.fleet.map(ship => ship.hull));
    this.current = frame;
    this.receivedAt = at;
  }

  helm(sequence, helm, at = performance.now()) {
    if (!this.current) throw new Error('Waiting for a harbour snapshot');
    const tick = this.targetTick(at);
    const input = { sequence: BigInt(sequence), helm: { ...helm }, tick };
    if (this.pending.at(-1)?.tick === tick) this.pending[this.pending.length - 1] = input;
    else this.pending.push(input);
  }

  targetTick(at) {
    // Stop predicting on a stalled connection. The server sends an image every three ticks.
    return BigInt(this.current.tick) + BigInt(Math.min(6,
      Math.floor(Math.max(0, at - this.receivedAt) / tickMs)));
  }

  frame(at = performance.now()) {
    const frame = this.current;
    if (!frame) return null;
    const seed = BigInt(frame.seed);
    const end = this.targetTick(at);
    const self = frame.fleet.find(ship => ship.hull.id === frame.ship);
    let pose = self.hull, helm = self.helm;
    const hulls = frame.fleet.map(ship => ship.hull);
    let pending = 0;
    for (let tick = BigInt(frame.tick); tick < end; tick++) {
      while (pending < this.pending.length && this.pending[pending].tick <= tick) {
        helm = this.pending[pending++].helm;
      }
      // A formation or berth change takes effect with the server's acceptance.
      if (!pending && self.following) {
        const leader = hulls.find(hull => hull.id === self.following.leader);
        if (leader) {
          const slot = value(this.compute.sailing.slot(leader, self.following.shape,
            self.following.index, limits));
          helm = value(this.compute.sailing.steer_to(pose, slot, helm.sheet, limits));
        }
      }
      if (self.berth != null) helm = { ...helm, anchored: true };
      pose = value(this.compute.browser.step(seed, tick, pose, helm, this.contacts, limits));
    }
    const wind = value(this.compute.sailing.weather(seed, end, limits));
    const previous = this.previous;
    const duration = previous ? Number(BigInt(frame.tick) - BigInt(previous.tick)) * tickMs : 0;
    const alpha = duration ? Math.min(1, Math.max(0, (at - this.receivedAt) / duration)) : 1;
    const ships = frame.fleet.map(ship => {
      const mine = ship.hull.id === frame.ship;
      let { x, z, heading } = mine ? pose : ship.hull;
      if (!mine && previous) {
        const old = previous.fleet.find(peer => peer.hull.id === ship.hull.id)?.hull;
        if (old) {
          x = old.x + (x - old.x) * alpha;
          z = old.z + (z - old.z) * alpha;
          heading = old.heading + turnBetween(old.heading, heading) * alpha;
        }
      }
      const captain = frame.captains.find(captain => captain.ship === ship.hull.id);
      const controls = mine ? helm : ship.helm;
      // Model +z is north (port when facing east). WebGL north is -z.
      return { id: ship.hull.id, x: x / 1000, z: -z / 1000, heading: (90 + heading) * radians,
        trim: controls.sheet < 0 ? Math.abs(turnBetween(heading, wind.from)) / 180 : controls.sheet / 100,
        heel: 0, anchored: controls.anchored, moored: ship.berth != null, isSelf: mine,
        isAgent: captain.agent, owner: captain.name };
    });
    return { tick: Number(end), timeOfDay: (1 - Math.cos(Number(end % 54000n) * 2 * Math.PI / 54000)) / 2,
      wind: { dir: (270 + wind.from) * radians, speed: wind.strength / 100 }, ships };
  }
}
