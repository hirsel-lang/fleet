// TRIAL ONLY. Stands in for the generated /ocean/wire Place client while the server lanes land.
// Each page runs its own ship with the real sailing compute and posts the hull to the trial
// server, which merges every live ship (and its public desktop status) into the world peer state.
import { load } from '../../sailing/index.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const limits = { bytes: 1048576n, steps: 1000000n };
let binding;

async function post(path, body) {
  const reply = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), cache: 'no-store' });
  return reply.json();
}

const option = value => value == null ? { tag: 'None' } : { tag: 'Some', value };

function captainRow(c) {
  const desk = c.desk ? option({ live: c.desk.live, controller: option(c.desk.controller),
    epoch: String(c.desk.epoch), releasing: c.desk.releasing }) : option(null);
  return { ship: c.ship, name: c.name, generation: BigInt(c.generation), attached: true, agent: false, desk };
}

function fleetRow(s) {
  return { hull: s.hull, helm: s.helm, following: option(null), berth: option(s.berth), revision: BigInt(s.revision ?? 0) };
}

class MockRoom {
  constructor(place, ticket, world, callbacks) {
    Object.assign(this, { place, ticket, callbacks });
    this.id = 'berths';
    this.self = 1;
    this.revision = 0;
    this.tick = 1000n;
    this.processed = 0n;
    this.accepted = 0n;
    this.own = { hull: world.hull, helm: { turn: 0, sheet: -1, anchored: true }, berth: null };
    this.world = world;
    this.publish(false);
    this.timer = setInterval(() => this.step(), 1000 / 30);
  }

  publish(notify = true) {
    const others = this.world.ships.filter(s => s.ship !== this.ticket.ship);
    const captains = this.world.captains.map(captainRow);
    if (!captains.some(c => c.ship === this.ticket.ship)) {
      captains.push(captainRow({ ship: this.ticket.ship, name: this.world.name, generation: this.ticket.generation }));
    }
    this.state = {
      ship: this.ticket.ship, generation: this.ticket.generation, seed: 7n, tick: this.tick,
      processed: this.processed, accepted: this.accepted, early: 0, captains,
      fleet: [fleetRow({ ...this.own, revision: this.tick }), ...others.map(fleetRow)],
    };
    this.revision++;
    if (notify) this.callbacks.onPeers?.();
  }

  step() {
    if (this.closed) return;
    this.tick++;
    const helm = this.own.berth == null ? this.own.helm : { ...this.own.helm, anchored: true };
    const neighbours = this.world.ships.filter(s => s.ship !== this.ticket.ship).map(s => s.hull);
    const outcome = binding.sailing.step(7n, this.tick, this.own.hull, helm, neighbours, limits);
    if (outcome.tag === 'Returned') this.own.hull = outcome.value;
    if (this.tick % 3n === 0n) void this.sync();
    this.publish();
  }

  async sync() {
    if (this.syncing || this.closed) return;
    this.syncing = true;
    try {
      const world = await post('/__mock/room/state', { credential: this.place.credential, ship: this.ticket.ship,
        generation: String(this.ticket.generation), hull: this.own.hull, helm: this.own.helm, berth: this.own.berth });
      if (this.closed) return;
      if (world.drop) { this.place.lost(); return; }
      if (world.ended) { this.place.ended(world.ended); return; }
      this.world = world;
    } catch {
      // A missed sync keeps the last world; the next one catches up.
    } finally {
      this.syncing = false;
    }
  }

  peers() {
    return [[7, { caller: { issuer: 2, subject: encoder.encode('fleet.world') }, state: this.state }]][Symbol.iterator]();
  }

  value() { return { tag: 'Ready', value: { tag: 'Granted' } }; }
  playout() {}
  sample() { return undefined; }

  send(message) {
    if (this.closed) return;
    const action = message.action;
    if (action.tag === 'Steer') this.own.helm = { ...action.value };
    else if (action.tag === 'Moor') {
      if (binding.sailing.can_moor(this.own.hull, action.value, limits).value) this.own.berth = action.value;
    } else if (action.tag === 'CastOff') this.own.berth = null;
    this.processed = this.accepted = BigInt(message.sequence);
    queueMicrotask(() => this.publish());
  }

  stop() {
    this.closed = true;
    clearInterval(this.timer);
  }

  leave() {
    this.stop();
    void post('/__mock/room/leave', { credential: this.place.credential, ship: this.ticket.ship });
  }
}

export async function openPlace(path, options) {
  if (path !== '/ocean/wire') throw new Error('trial place: unknown path ' + path);
  binding ??= (await load(await (await fetch('/net/sailing/compute.wasm')).arrayBuffer())).call;
  const credential = decoder.decode(await options.credential());
  let room = null;
  let stateListener;
  const place = {
    credential,
    observeState(listener) {
      stateListener = listener;
      return () => { stateListener = undefined; };
    },
    whenReady() { return Promise.resolve(); },
    lost() { room?.stop(); stateListener?.('Backoff', 1006); },
    ended(reason) { room?.stop(); options.onPublication?.({ tag: 'Ended', handle: 'berths', reason: { tag: reason } }); },
    call: { main: { async open(name) {
      const reply = await post('/__mock/room/open', { credential, name: name.tag === 'Some' ? name.value : null });
      if (reply.refused) return { tag: 'Refused', value: { tag: reply.refused } };
      if (reply.queued != null) return { tag: 'Returned', value: { tag: 'Error', value: { tag: 'Queued', value: reply.queued } } };
      if (reply.error) return { tag: 'Returned', value: { tag: 'Error', value: { tag: reply.error } } };
      place.world = reply;
      return { tag: 'Returned', value: { tag: 'Ok', value: { captain: BigInt(reply.captain), generation: BigInt(reply.generation),
        ship: reply.ship } } };
    } } },
    room: { berths: { admit(seat, callbacks) {
      room = new MockRoom(place, { ship: place.world.ship, generation: seat.generation }, place.world, callbacks);
      return room;
    } } },
    async close() { room?.leave(); room = null; },
  };
  return place;
}
