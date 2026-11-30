import { openPlace } from './sdk/ocean/place.js';
import { BrowserStorage } from './sdk/client/durable-browser.js';
import { loadPrediction } from './prediction.js';
import { Account } from '../play/account.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const refusalStatus = { NameTaken: 409, Stale: 409, Forbidden: 403, Occupied: 429, Invalid: 422, Storage: 503 };

class Refused extends Error {
  constructor(status, reason) {
    super(`Harbour request refused (${[status === undefined ? null : `HTTP ${status}`, reason]
      .filter(Boolean).join(' ')})`);
    this.status = status;
    this.reason = reason;
  }
}

// HTTP calls ride the first-party session cookie and its synchronizer token; no bearer.
async function post(url, link, packet) {
  const reply = await fetch(url, {
    method: 'POST', credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', 'X-Fleet-CSRF': link.csrf() },
    body: JSON.stringify(packet), signal: link.controller.signal,
  });
  if (!reply.ok) throw new Refused(reply.status, reply.headers.get('Fleet-Refusal'));
  return reply.json();
}

const storageName = principal => 'hirsel:/ocean/wire:' + principal;

// The device's guest proof. It identifies only this device's guest ship; sign-in never uses it.
export async function deviceProof() {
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
    if (!options.credential) {
      const account = new Account();
      await account.refresh();
      options = { principal: account.state.principal,
        credential: async () => account.placeCredential(await deviceProof()),
        csrf: () => account.state.csrf, ...options };
    }
    const session = new HarbourSession(options, await loadPrediction());
    await session.reconnect();
    return session;
  }

  // credential: async () => a fresh Fleet Place credential string, called on every Hello.
  // principal: the session's public principal key; SDK durable state is kept per principal.
  constructor({ name = null, credential, principal = 'guest', csrf = () => '',
    onQueue, onError, onFrame } = {}, prediction) {
    Object.assign(this, { name, credential, principal, csrf, onQueue, onError, onFrame, prediction });
    this.link = null;
  }

  // Forget the SDK work a principal left pending (sign-out, identity change).
  static async discard(principal) {
    await new Promise(resolve => {
      const request = indexedDB.deleteDatabase(storageName(principal));
      request.onsuccess = request.onerror = request.onblocked = () => resolve();
    });
  }

  detach() {
    const old = this.link;
    this.link = null;
    this.prediction.reset();
    if (!old) return;
    old.controller.abort();
    old.pending?.reject(new Refused(409));
    old.room?.leave();
    return old.place?.close();
  }

  async reconnect() {
    if (this.link?.opening) throw new Error('Already opening the harbour');
    await this.detach();
    const link = { opening: true, csrf: this.csrf, controller: new AbortController(), sequence: 0n,
      principal: this.principal };
    this.link = link;
    const signal = link.controller.signal;
    try {
      const place = await openPlace('/ocean/wire', {
        profile: location.protocol === 'http:' ? 'dev' : undefined,
        storage: new BrowserStorage(storageName(link.principal)),
        // Each Hello and refresh mints a fresh short-lived credential; it is never stored.
        credential: async () => {
          if (this.link !== link) throw new Refused(409, 'Identity changed');
          return encoder.encode(await this.credential());
        },
        socket: (address, protocol) => new WebSocket(address, protocol),
        onState: (state, closeCode) => {
          if (state === 'Backoff') {
            this.refuse(link, new Refused(undefined,
              closeCode === undefined ? 'Connection lost' : `WebSocket close ${closeCode}`));
          } else if (['ConnectDenied', 'Fenced', 'Unbound', 'Incompatible', 'StorageUnavailable'].includes(state)) {
            this.refuse(link, new Refused(undefined, state));
          }
        },
        onPublication: unit => {
          if (!link.room || unit.tag !== 'Ended' || unit.handle !== link.room.id) return;
          const reason = unit.reason;
          this.refuse(link, new Refused(undefined,
            reason?.tag === 'Refused' ? reason.value.tag : reason?.tag ?? reason ?? 'Room ended'));
        },
      });
      if (signal.aborted) {
        await place.close();
        signal.throwIfAborted();
      }
      link.place = place;
      if (link.refusal) throw link.refusal;
      let ticket;
      while (!signal.aborted) {
        const result = await place.call.main.open(this.name == null ? { tag: 'None' } :
          { tag: 'Some', value: this.name });
        if (result.tag !== 'Returned') {
          throw new Refused(undefined, result.tag === 'Refused' ? result.value.tag : result.tag);
        }
        if (result.value.tag === 'Ok') {
          ticket = result.value.value;
          break;
        }
        const problem = result.value.value;
        if (problem.tag !== 'Queued') throw new Refused(refusalStatus[problem.tag], problem.tag);
        this.onQueue?.(problem.value);
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
      signal.throwIfAborted();
      link.ticket = ticket;
      const opening = Promise.withResolvers();
      link.rejectOpening = opening.reject;
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      deadline.addEventListener('abort', () => opening.reject(new Refused(503)), { once: true });
      link.room = place.room.berths.admit({ captain: ticket.captain, generation: ticket.generation }, {
        onPeers: () => {
          if (this.readRoom(link)) opening.resolve();
        },
        onSeat: self => {
          if (self !== undefined) return;
          const grant = link.room.value();
          if (grant.tag === 'Ready' && grant.value.tag === 'Denied') {
            this.refuse(link, new Refused(409, 'Denied'));
          } else {
            link.peer = undefined;
            link.pending?.reject(new Refused(409));
          }
        },
        onFull: reason => this.refuse(link, new Refused(undefined, reason.tag)),
        onLost: () => link.pending?.reject(new Refused(undefined, 'Room messages lost')),
      });
      link.room.playout({ tick: s => s.tick, rate: 30, minDelayUs: 250_000 });
      if (this.readRoom(link)) opening.resolve();
      await opening.promise;
      if (link.refusal) throw link.refusal;
      link.rejectOpening = undefined;
      link.opening = false;
    } catch (error) {
      if (this.link === link) await this.detach();
      throw link.refusal ?? error;
    }
  }

  refuse(link, error) {
    if (this.link !== link || link.refusal) return;
    link.refusal = error;
    link.rejectOpening?.(error);
    link.pending?.reject(error);
    if (link.opening) void link.place?.close();
    else this.disconnected(link, error);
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

  snapshot(at) {
    const link = this.link;
    // Only the frame callback advances Room playout. Untimed reads serve the helm.
    const sample = at === undefined || link?.peer === undefined ? undefined :
      link.room.sample(link.peer, Math.floor(at * 1000));
    return this.prediction.frame(at, sample);
  }

  async media(admission, action, measure) {
    return this.request('/ocean/media', { generation: String(this.link?.ticket?.generation),
      admission, action, measure });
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
