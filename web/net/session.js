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
// Hirsel gap: the generated client refuses another version's database with an untyped Error,
// so only its message tells this refusal apart.
const storageRefused = error => error?.message === 'Unsupported browser client storage version';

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
      options = { principal: account.state.principal, account: account.state.session,
        credential: async () => account.placeCredential(await deviceProof()),
        csrf: () => account.state.csrf, ...options };
    }
    const session = new HarbourSession(options, await loadPrediction());
    await session.reconnect();
    return session;
  }

  // credential: async () => a fresh Fleet Place credential string, called on every Hello.
  // principal: the session's public principal key; SDK durable state is kept per principal.
  // account: the browser session id. The link subscribes to its `accounts.own` view and hands
  // each value to onAccount (a Page, or null once the session is no longer live). A captain's
  // link is bound to that session and to nothing else, so the Place closes it with 4402
  // (BindingRevoked) when the session is retired or fenced, and with 4401 when the session's
  // own expiry passes or a probe goes unanswered; on 4401 the SDK binds again with a fresh
  // credential, which the gateway refuses once the session has ended. On 4402 the SDK asks for
  // no credential, the link leaves its Room and onAccount(null) reports the end, without a
  // request.
  constructor({ name = null, credential, principal = 'guest', csrf = () => '', account = null,
    onAccount, onQueue, onError, onFrame } = {}, prediction) {
    Object.assign(this, { name, credential, principal, csrf, account, onAccount, onQueue, onError,
      onFrame, prediction });
    this.link = null;
  }

  // Watch another session id on the open link (a new visitor session after sign-out).
  follow(account) {
    this.account = account;
    const link = this.link;
    if (!link?.place) return;
    link.account?.unsubscribe();
    link.account = account ? link.place.subscribeDecoded.accounts.own(account) : undefined;
  }

  readAccount(link) {
    if (this.link !== link || !link.account) return;
    const seen = link.account.value();
    if (seen.tag === 'Pending') return;
    if (seen.tag === 'Ready' && seen.value.tag === 'Ok') return this.onAccount?.(seen.value.value);
    // Only a session that is no longer live ends the view. `Ended` means this subscription
    // stopped (link closed, fenced, Store unavailable); the next link subscribes again.
    if (seen.tag === 'Ready' && seen.value.value.tag === 'Unauthorized') this.ended(link);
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
    this.fail(old, new Refused(409));
    old.room?.leave();
    return old.place?.close();
  }

  async reconnect() {
    if (this.link?.opening) throw new Error('Already opening the harbour');
    await this.detach();
    // `steers` are Steers not yet on the wire, at most two; `queue` holds other actions in order;
    // `inflight` maps each sent sequence to its command; `discrete` is the non-Steer action
    // on the wire, which holds back later sends so its own outcome stays exact. `frame` is the
    // pending animation frame and `sent` says a command already left during this one.
    const link = { opening: true, csrf: this.csrf, controller: new AbortController(), sequence: 0n,
      principal: this.principal, steers: [], queue: [], inflight: new Map(), discrete: undefined,
      frame: 0, sent: false, helm: undefined };
    this.link = link;
    const signal = link.controller.signal;
    try {
      const open = () => openPlace('/ocean/wire', {
        profile: location.protocol === 'http:' ? 'dev' : undefined,
        storage: new BrowserStorage(storageName(link.principal)),
        // Each Hello and refresh mints a fresh short-lived credential; it is never stored.
        credential: async () => {
          if (this.link !== link) throw new Refused(409, 'Identity changed');
          try {
            return encoder.encode(await this.credential());
          } catch (error) {
            // The gateway mints nothing for a session that has ended; the SDK is then unbound.
            this.refuse(link, new Refused(undefined, 'Unbound'));
            throw error;
          }
        },
        // The generated Place has no connection-state listener at this pin, so the link reads
        // each socket's Close code itself, by the SDK's own rule for it.
        socket: (address, protocol) => {
          const socket = new WebSocket(address, protocol);
          socket.addEventListener('close', event => this.closed(link, event.code));
          return socket;
        },
        onPublication: unit => {
          if (link.account && unit.handle === link.account.id) return this.readAccount(link);
          if (!link.room || unit.tag !== 'Ended' || unit.handle !== link.room.id) return;
          const reason = unit.reason;
          this.refuse(link, new Refused(undefined,
            reason?.tag === 'Refused' ? reason.value.tag : reason?.tag ?? reason ?? 'Room ended'));
        },
      });
      let place;
      try {
        place = await open();
      } catch (error) {
        if (!storageRefused(error)) throw error;
        // Client state another client version wrote is refused, never moved: drop this
        // principal's stored state and open once more. Its pending intents are void either way.
        await HarbourSession.discard(link.principal);
        signal.throwIfAborted();
        try {
          place = await open();
        } catch (again) {
          throw storageRefused(again) ? new Refused(undefined, 'StorageVersion') : again;
        }
      }
      if (signal.aborted) {
        await place.close();
        signal.throwIfAborted();
      }
      link.place = place;
      if (link.refusal) throw link.refusal;
      if (this.account) link.account = place.subscribeDecoded.accounts.own(this.account);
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
            this.fail(link, new Refused(409));
          }
        },
        onFull: reason => this.refuse(link, new Refused(undefined, reason.tag)),
        onLost: () => this.fail(link, new Refused(undefined, 'Room messages lost')),
      });
      // The floor covers one 10 Hz snapshot interval plus a little; the jitter estimate adds the rest.
      link.room.playout({ tick: s => s.tick, rate: 30, minDelayUs: 120_000 });
      if (this.readRoom(link)) opening.resolve();
      await opening.promise;
      if (link.refusal) throw link.refusal;
      link.rejectOpening = undefined;
      link.helm = { ...this.prediction.self.helm };
      link.opening = false;
    } catch (error) {
      if (this.link === link) await this.detach();
      throw link.refusal ?? error;
    }
  }

  // A socket of `link` closed with `code`. 4402: the Place revoked the binding and the SDK
  // stays down. 4401, and 1008 before Welcome: the SDK asks for a fresh credential and binds
  // again by itself. Anything else ends this link, and the page opens another.
  closed(link, code) {
    if (code === 4402) return this.ended(link);
    if (code === 4401 || code === 1008 && link.opening) return;
    const reason = code === 4403 ? 'ConnectDenied' :
      [1007, 1008, 1009, 4404].includes(code) ? 'Incompatible' :
      [0, 1005, 1006, 1015].includes(code) ? 'Connection lost' : `WebSocket close ${code}`;
    this.refuse(link, new Refused(undefined, reason));
  }

  ended(link) {
    if (this.link !== link) return;
    void this.detach();
    this.onAccount?.(null);
  }

  refuse(link, error) {
    if (this.link !== link || link.refusal) return;
    link.refusal = error;
    link.rejectOpening?.(error);
    this.fail(link, error);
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
      // The prediction keeps the image; the next frame replays the newest one, once.
      this.prediction.correct(frame, arrived);
      this.settle(link, state, frame);
      if (this.prediction.current === frame) this.onFrame?.(frame);
      return true;
    }
    if (link.peer !== undefined) this.disconnected(link, new Refused(409));
    return false;
  }

  // The UI helm: a changed helm reaches the prediction now and the wire within a frame.
  steer(helm) {
    const link = this.link, last = link?.helm;
    if (!link || link.opening || link.peer === undefined || this.prediction.self?.berth != null) return;
    if (last && last.turn === helm.turn && last.sheet === helm.sheet && last.anchored === helm.anchored) return;
    return this.intent({ Steer: helm });
  }

  intent(action) {
    const link = this.link;
    if (!link || link.peer === undefined) return Promise.reject(new Refused(409));
    if (action.Steer) {
      const helm = { turn: action.Steer.turn, sheet: action.Steer.sheet, anchored: action.Steer.anchored };
      link.helm = helm;
      // One send per animation frame. The first change waits behind nothing; a later one in the
      // same frame goes out on the next. A third unsent change replaces the second, so a tap
      // shorter than a frame still reaches the wire and the backlog never grows.
      let command = link.steers.length === 2 ? link.steers[1] : undefined;
      if (command) command.action.value = helm;
      else {
        command = this.command(++link.sequence, { tag: 'Steer', value: helm });
        link.steers.push(command);
      }
      command.tick = this.prediction.helm(command.sequence, helm);
      this.flush(link);
      return command.promise;
    }
    const command = this.command(undefined, actionValue(action));
    link.queue.push(command);
    this.flush(link);
    return command.promise;
  }

  // `tick` is the world tick the command aims at, set when the prediction stamps it.
  command(sequence, action) {
    return { sequence, action, tick: 0n, timer: 0, ...Promise.withResolvers() };
  }

  flush(link) {
    if (this.link !== link || link.peer === undefined || link.discrete) return;
    if (link.sent) return this.nextFrame(link);
    // Steers hold lower sequences than any queued action, so they leave first.
    const steer = link.steers.shift();
    if (steer) this.send(link, steer);
    else {
      const next = link.queue.shift();
      if (!next) return;
      next.sequence = ++link.sequence;
      next.tick = this.prediction.stamp(next.sequence);
      link.discrete = next;
      this.send(link, next);
    }
    link.sent = true;
    this.nextFrame(link);
  }

  nextFrame(link) {
    link.frame ||= requestAnimationFrame(() => {
      link.frame = 0;
      link.sent = false;
      this.flush(link);
    });
  }

  send(link, command) {
    link.inflight.set(command.sequence, command);
    command.timer = setTimeout(() => {
      if (link.inflight.get(command.sequence) !== command) return;
      link.inflight.delete(command.sequence);
      this.prediction.reject(command.sequence);
      command.reject(new Refused(422));
      if (link.discrete === command) {
        link.discrete = undefined;
        this.flush(link);
      }
    }, 3000);
    link.room.send({ captain: link.ticket.captain, ship: link.ticket.ship,
      generation: link.ticket.generation, sequence: command.sequence, tick: command.tick,
      action: command.action }, link.peer);
  }

  // A processed sequence is accepted when the accepted mark reaches it. A Steer under the mark
  // was accepted or superseded; a discrete action is never sent behind another, so its answer is exact.
  settle(link, state, frame) {
    let released = false;
    for (const [sequence, command] of link.inflight) {
      if (sequence > state.processed) continue;
      link.inflight.delete(sequence);
      clearTimeout(command.timer);
      if (sequence <= state.accepted) command.resolve(frame);
      else command.reject(new Refused(422));
      if (link.discrete === command) {
        link.discrete = undefined;
        released = true;
      }
    }
    if (released) this.flush(link);
  }

  fail(link, error) {
    cancelAnimationFrame(link.frame);
    link.frame = 0;
    const commands = [...link.inflight.values(), ...link.queue, ...link.steers];
    link.inflight.clear();
    link.queue = [];
    link.steers = [];
    link.discrete = undefined;
    link.sent = false;
    for (const command of commands) {
      clearTimeout(command.timer);
      command.reject(error);
    }
  }

  snapshot(at) {
    const link = this.link;
    // Only the frame callback advances Room playout. Untimed reads serve the helm.
    const sample = at === undefined || link?.peer === undefined ? undefined :
      link.room.sample(link.peer, Math.floor(at * 1000));
    return this.prediction.frame(at, sample, at !== undefined);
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
