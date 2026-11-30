import { openPlace } from './sdk/ocean/place.js';
import { loadPrediction } from './prediction.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const refusalStatus = { NameTaken: 409, Stale: 409, Forbidden: 403, Occupied: 429, Invalid: 422, Storage: 503 };

class Refused extends Error {
  constructor(status) {
    super(`Harbour request refused (HTTP ${status})`);
    this.status = status;
  }
}

async function post(url, link, packet) {
  const reply = await fetch(url, {
    method: 'POST', credentials: link.cookies, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + link.token },
    body: JSON.stringify(packet), signal: link.controller.signal,
  });
  if (!reply.ok) throw new Refused(reply.status);
  return reply.json();
}

async function deviceCredential() {
  return navigator.locks.request('fleet-device', () => {
    let secret = localStorage.getItem('fleet-device');
    if (!secret) {
      secret = Array.from(crypto.getRandomValues(new Uint8Array(32)), b => b.toString(16).padStart(2, '0')).join('');
      localStorage.setItem('fleet-device', secret);
    }
    return secret;
  });
}

// Keep the same image shape used by prediction, display and the HTTP media API.
function snapshot(state) {
  return { ...state, seed: String(state.seed), tick: String(state.tick),
    generation: String(state.generation), processed: String(state.processed),
    accepted: String(state.accepted),
    captains: state.captains.map(c => ({ ...c, generation: String(c.generation) })),
    fleet: state.fleet.map(ship => ({ ...ship, following: ship.following.value ?? null,
      berth: ship.berth.value ?? null, revision: String(ship.revision) })),
  };
}

function actionValue(action) {
  if (action === 'CastOff') return { tag: action };
  const [[tag, value]] = Object.entries(action);
  if (tag === 'Follow') return { tag, values: [value[0], { tag: value[1] }] };
  return { tag, value };
}

export class HarbourSession {
  static async open(options = {}) {
    const session = new HarbourSession(options, await loadPrediction());
    await session.reconnect();
    return session;
  }

  constructor({ name = null, credential = deviceCredential, cookies = 'same-origin',
    onQueue, onError, onFrame } = {}, prediction) {
    Object.assign(this, { name, credential, cookies, onQueue, onError, onFrame, prediction });
    this.link = null;
  }

  detach() {
    const old = this.link;
    this.link = null;
    this.prediction.reset();
    if (!old) return;
    old.controller.abort();
    old.pending?.reject(new Refused(409));
    old.unobserve?.();
    old.room?.leave();
    return old.place?.close();
  }

  async reconnect() {
    if (this.link?.opening) throw new Error('Already opening the harbour');
    await this.detach();
    const link = { opening: true, cookies: this.cookies, controller: new AbortController(), sequence: 0n };
    this.link = link;
    const signal = link.controller.signal;
    try {
      link.token = await this.credential();
      const place = await openPlace('/ocean/wire', {
        profile: location.protocol === 'http:' ? 'dev' : 'production',
        credential: async () => encoder.encode(link.token),
        onState: state => {
          if (['Fenced', 'Unbound', 'Incompatible', 'StorageUnavailable'].includes(state)) {
            this.disconnected(link, new Refused(state === 'Unbound' ? 401 : 503));
          }
        },
      });
      if (signal.aborted) {
        await place.close();
        throw new Error('Harbour session closed');
      }
      link.place = place;
      let ticket;
      while (!signal.aborted) {
        const result = await place.call.main.open(this.name == null ? { tag: 'None' } :
          { tag: 'Some', value: this.name });
        if (result.tag !== 'Returned') throw new Refused(result.tag === 'Refused' ? 429 : 503);
        if (result.value.tag === 'Ok') {
          ticket = result.value.value;
          break;
        }
        const problem = result.value.value;
        if (problem.tag !== 'Queued') throw new Refused(refusalStatus[problem.tag] ?? 503);
        this.onQueue?.(problem.value);
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      signal.throwIfAborted();
      link.ticket = ticket;
      const opening = Promise.withResolvers();
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      deadline.addEventListener('abort', () => opening.reject(new Refused(503)), { once: true });
      link.room = place.room.berths.admit({ captain: ticket.captain, generation: ticket.generation }, {
        onPeers: () => {
          if (this.readRoom(link)) opening.resolve();
        },
        onSeat: self => {
          if (self === undefined) {
            link.peer = undefined;
            link.pending?.reject(new Refused(409));
          }
        },
        onFull: () => {
          opening.reject(new Refused(429));
          this.disconnected(link, new Refused(429));
        },
        onLost: () => link.pending?.reject(new Refused(429)),
      });
      link.unobserve = place.observe(unit => {
        let status;
        if (unit.tag === 'Batch' && unit.content.some(change => change.handle === link.room.id)) {
          const grant = link.room.value();
          if (grant.tag === 'Ready' && grant.value.tag === 'Denied') status = 409;
        } else if (unit.tag === 'Ended' && unit.handle === link.room.id) {
          const reason = unit.reason;
          const overloaded = reason?.tag === 'Refused' && ['Budget', 'Overloaded'].includes(reason.value.tag);
          status = overloaded ? 429 : 409;
        }
        if (status === undefined) return;
        const error = new Refused(status);
        opening.reject(error);
        this.disconnected(link, error);
      });
      if (this.readRoom(link)) opening.resolve();
      await opening.promise;
      link.opening = false;
    } catch (error) {
      if (this.link === link) await this.detach();
      throw error;
    }
  }

  disconnected(link, error) {
    if (this.link !== link || link.opening) return;
    void this.detach();
    this.onError?.(error);
  }

  readRoom(link) {
    const arrived = performance.now();
    if (this.link !== link || link.room?.self === undefined || link.room.revision === undefined) return false;
    for (const [id, peer] of link.room.peers()) {
      if (peer.caller.issuer !== 2 || decoder.decode(peer.caller.subject) !== 'fleet.world') continue;
      const state = peer.state;
      if (!state || state.ship !== link.ticket.ship || state.generation !== link.ticket.generation) continue;
      link.peer = id;
      const frame = snapshot(state);
      if (state.processed > link.sequence) link.sequence = state.processed;
      this.prediction.correct(frame, arrived);
      const pending = link.pending;
      if (pending?.sequence === state.accepted) pending.resolve(frame);
      else if (pending && state.processed >= pending.sequence) {
        pending.reject(new Refused(422));
      }
      if (this.prediction.current === frame) this.onFrame?.(frame);
      return true;
    }
    if (link.peer !== undefined) this.disconnected(link, new Refused(409));
    return false;
  }

  async intent(action) {
    const link = this.link;
    if (!link) throw new Refused(409);
    const next = link.commands ? link.commands.then(() => this.sendIntent(link, action)) :
      this.sendIntent(link, action);
    const settled = next.catch(() => {});
    link.commands = settled;
    void settled.then(() => {
      if (link.commands === settled) link.commands = undefined;
    });
    return next;
  }

  async sendIntent(link, action) {
    if (!link || this.link !== link || link.peer === undefined) throw new Refused(409);
    const { promise, resolve, reject } = Promise.withResolvers();
    const sequence = ++link.sequence;
    link.pending = { sequence, resolve, reject };
    const timer = setTimeout(() => reject(new Refused(422)), 3000);
    try {
      if (action.Steer) this.prediction.helm(sequence, action.Steer);
      link.room.send({ captain: link.ticket.captain, ship: link.ticket.ship,
        generation: link.ticket.generation, sequence, action: actionValue(action) }, link.peer);
      return await promise;
    } catch (error) {
      // Remove a prediction whose intent did not reach an accepted snapshot.
      if (this.link === link) this.prediction.reject(sequence);
      throw error;
    } finally {
      clearTimeout(timer);
      link.pending = undefined;
    }
  }

  snapshot(at) { return this.prediction.frame(at); }

  async media(admission, action) {
    return this.request('/ocean/media', { generation: String(this.link?.ticket?.generation),
      admission, action });
  }

  async boat(action) {
    return this.request('/ocean/boat-owner', action);
  }

  async request(path, packet) {
    const link = this.link;
    if (!link?.ticket || link.opening) throw new Error('Harbour disconnected');
    const reply = await post(path, link, packet);
    if (this.link !== link) throw new Refused(409);
    return reply;
  }

  async close() { await this.detach(); }
}
