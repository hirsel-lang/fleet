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

const ANSWER_MS = 5000;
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
    fleet: state.fleet.map(ship => ({ ...ship, revision: String(ship.revision) })),
  };
}

function actionValue(action) {
  const [[tag, value]] = Object.entries(action);
  return { tag, value };
}

export class HarbourSession {
  static async open(options = {}) {
    if (!options.credential) {
      const account = new Account();
      await account.refresh(AbortSignal.timeout(ANSWER_MS));
      options = { principal: account.state.principal, account: account.state.session,
        credential: async (signal, session) => account.placeCredential(await deviceProof(), signal, session),
        csrf: () => account.state.csrf, ...options };
    }
    const session = new HarbourSession(options, await loadPrediction());
    await session.reconnect();
    return session;
  }

  // credential: async (signal, account) => a fresh credential, called on every Hello.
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
    if (seen.tag === 'Ready' && seen.value.tag === 'Ok') return this.onAccount?.(seen.value.value, this.account);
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

  async detach() {
    const old = this.link;
    this.link = null;
    this.prediction.reset();
    if (!old) return;
    old.controller.abort();
    old.unobserve?.();
    old.rejectOpening?.(old.controller.signal.reason);
    this.fail(old, new Refused(409));
    old.room?.leave();
    return old.place?.close();
  }

  async reconnect() {
    if (this.link?.opening) throw new Error('Already opening the harbour');
    await this.detach();
    // `steers` are Steers not yet on the wire, at most two; `queue` holds other actions in order;
    // `inflight` maps each sent sequence to its command; `discrete` is the non-Steer action
    // on the wire, which holds back later sends so its own outcome stays exact. `sendTimes`
    // bounds sends to at most 4 per 33 ms world tick (server allows 8), so simultaneous W+D
    // leaves immediately without waiting for the next animation frame.
    const link = { opening: true, csrf: this.csrf, controller: new AbortController(), sequence: 0n,
      principal: this.principal, steers: [], queue: [], inflight: new Map(), discrete: undefined,
      flushTimer: 0, sendTimes: [], helm: undefined, pendingRoom: false, pendingArrival: 0,
      readRaf: 0, readTimer: 0 };
    this.link = link;
    const signal = link.controller.signal;
    const refusal = Promise.withResolvers();
    link.rejectOpening = refusal.reject;
    const answered = work => Promise.race([work, refusal.promise]);
    const noAnswer = () => this.refuse(link, new Refused(503));
    let deadline = setTimeout(noAnswer, ANSWER_MS);
    try {
      const place = await answered(openPlace('/ocean/wire', {
        profile: location.protocol === 'http:' ? 'dev' : undefined,
        storage: new BrowserStorage(storageName(link.principal)),
        credential: async () => {
          signal.throwIfAborted();
          try {
            const answer = AbortSignal.any([signal, AbortSignal.timeout(ANSWER_MS)]);
            return encoder.encode(await this.credential(answer, this.account));
          } catch (error) {
            this.refuse(link, error);
            throw error;
          }
        },
        onPublication: unit => {
          if (link.account && unit.tag === 'Batch' &&
            unit.content.some(change => change.handle === link.account.id)) return this.readAccount(link);
          if (!link.room || unit.tag !== 'Ended' || unit.handle !== link.room.id) return;
          const reason = unit.reason;
          this.refuse(link, new Refused(undefined,
            reason?.tag === 'Refused' ? reason.value.tag : reason?.tag ?? reason ?? 'Room ended'));
        },
      }).then(place => {
        // IndexedDB may finish opening after the attempt expired.
        if (signal.aborted) void place.close().catch(() => {});
        return place;
      }));
      signal.throwIfAborted();
      link.place = place;
      link.unobserve = place.observeState(state => this.placeState(link, state));
      await answered(place.whenReady());
      if (this.account) link.account = place.subscribeDecoded.accounts.own(this.account);
      let ticket;
      while (!signal.aborted) {
        const result = await answered(place.call.main.open(this.name == null ? { tag: 'None' } :
          { tag: 'Some', value: this.name }));
        clearTimeout(deadline);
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
        await answered(new Promise(resolve => setTimeout(resolve, 2000)));
        deadline = setTimeout(noAnswer, ANSWER_MS);
      }
      signal.throwIfAborted();
      link.ticket = ticket;
      const opening = Promise.withResolvers();
      deadline = setTimeout(noAnswer, ANSWER_MS);
      let stateArrival;
      link.room = place.room.berths.admit({ captain: ticket.captain, generation: ticket.generation }, {
        onPeerState: (_peer, _encoded, arrivalUs) => { stateArrival = arrivalUs / 1000; },
        onPeers: () => {
          // The SDK reports state arrival before it finishes applying the roster Part.
          const arrived = stateArrival;
          stateArrival = undefined;
          if (link.opening) {
            if (this.readRoom(link, arrived)) opening.resolve();
            return;
          }
          // Coalesce burst snapshots: keep the latest arrival timestamp and decode at most once
          // per animation frame (dropping stale burst states undecoded in the SDK).
          link.pendingRoom = true;
          link.pendingArrival = arrived ?? performance.now();
          this.scheduleRead(link);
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
      await answered(opening.promise);
      if (link.refusal) throw link.refusal;
      link.rejectOpening = undefined;
      link.helm = { ...this.prediction.self.helm };
      link.opening = false;
    } catch (error) {
      const reason = error?.code === 'Incompatible' ? new Refused(undefined, 'Incompatible') : error;
      if (this.link === link) await this.detach().catch(() => {});
      throw link.refusal ?? reason;
    } finally {
      clearTimeout(deadline);
    }
  }

  placeState(link, state) {
    if (state === 'BindingRevoked') return this.ended(link);
    if (['Backoff', 'ConnectDenied', 'Unbound', 'Incompatible', 'Fenced',
      'StorageUnavailable', 'SubjectTooLong', 'Closed'].includes(state)) {
      this.refuse(link, new Refused(undefined, state));
    }
  }

  ended(link) {
    if (this.link !== link) return;
    void this.detach().catch(() => {});
    this.onAccount?.(null, this.account);
  }

  refuse(link, error) {
    if (this.link !== link || link.refusal) return;
    link.refusal = error;
    link.rejectOpening?.(error);
    this.fail(link, error);
    if (!link.opening) this.disconnected(link, error);
  }

  disconnected(link, error) {
    if (this.link !== link || link.opening) return;
    void this.detach().catch(() => {});
    this.onError?.(error);
  }

  scheduleRead(link) {
    if (this.link !== link || link.readRaf || link.readTimer) return;
    const drain = () => {
      link.readRaf = 0;
      if (link.readTimer) { clearTimeout(link.readTimer); link.readTimer = 0; }
      if (this.link !== link || !link.pendingRoom) return;
      link.pendingRoom = false;
      this.readRoom(link, link.pendingArrival);
    };
    if (typeof document !== 'undefined' && document.hidden) {
      link.readTimer = setTimeout(drain, 0);
    } else {
      link.readRaf = requestAnimationFrame(drain);
      link.readTimer = setTimeout(drain, 50);
    }
  }

  readRoom(link, arrived = performance.now()) {
    if (this.link !== link || link.room?.self === undefined || link.room.revision === undefined) return false;
    link.pendingRoom = false;
    if (link.readRaf) { cancelAnimationFrame(link.readRaf); link.readRaf = 0; }
    if (link.readTimer) { clearTimeout(link.readTimer); link.readTimer = 0; }
    const rt = link.room.roundTrip;
    if (rt) this.prediction.observeRoundTrip(rt, arrived);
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

  // The UI helm: a changed helm reaches the prediction now and the wire immediately.
  steer(helm) {
    const link = this.link, last = link?.helm;
    if (!link || link.opening || link.peer === undefined) return;
    if (last && last.turn === helm.turn && last.throttle === helm.throttle) return;
    return this.intent({ Steer: helm });
  }

  intent(action) {
    const link = this.link;
    if (!link || link.peer === undefined) return Promise.reject(new Refused(409));
    if (action.Steer) {
      const helm = { turn: action.Steer.turn, throttle: action.Steer.throttle };
      link.helm = helm;
      // Up to 4 steers per 33 ms world tick go straight onto the wire (server allows 8), so
      // pressing W+D together or tapping A/D never waits for the next animation frame. Beyond
      // that, at most two unsent steers wait and a third replaces the second so backlog stays bounded.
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
    const now = performance.now();
    while (link.sendTimes.length && now - link.sendTimes[0] >= 34) link.sendTimes.shift();
    while (link.steers.length && link.sendTimes.length < 4) {
      const steer = link.steers.shift();
      // Re-stamp a deferred steer right before send so it never leaves with a stale tick.
      steer.tick = this.prediction.helm(steer.sequence, steer.action.value, now);
      this.send(link, steer);
      link.sendTimes.push(now);
    }
    if (link.steers.length) return this.nextFlush(link, now);
    if (link.queue.length && link.sendTimes.length < 4) {
      const next = link.queue.shift();
      next.sequence = ++link.sequence;
      next.tick = this.prediction.stamp(next.sequence, now);
      link.discrete = next;
      this.send(link, next);
      link.sendTimes.push(now);
    } else if (link.queue.length) {
      this.nextFlush(link, now);
    }
  }

  nextFlush(link, now) {
    if (link.flushTimer) return;
    const wait = link.sendTimes.length ? Math.max(4, Math.ceil(34 - (now - link.sendTimes[0]))) : 4;
    link.flushTimer = setTimeout(() => {
      link.flushTimer = 0;
      this.flush(link);
    }, wait);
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
    if (link.flushTimer) { clearTimeout(link.flushTimer); link.flushTimer = 0; }
    if (link.readRaf) { cancelAnimationFrame(link.readRaf); link.readRaf = 0; }
    if (link.readTimer) { clearTimeout(link.readTimer); link.readTimer = 0; }
    link.pendingRoom = false;
    const commands = [...link.inflight.values(), ...link.queue, ...link.steers];
    link.inflight.clear();
    link.queue = [];
    link.steers = [];
    link.discrete = undefined;
    link.sendTimes.length = 0;
    for (const command of commands) {
      clearTimeout(command.timer);
      command.reject(error);
    }
  }

  snapshot(at) {
    const link = this.link;
    if (link?.pendingRoom) {
      link.pendingRoom = false;
      this.readRoom(link, link.pendingArrival);
    }
    const rt = link?.room?.roundTrip;
    if (rt) this.prediction.observeRoundTrip(rt, at ?? performance.now());
    // Only the frame callback advances Room playout. Untimed reads serve the helm.
    const sample = at === undefined || link?.peer === undefined ? undefined :
      link.room.sample(link.peer, Math.floor(at * 1000));
    return this.prediction.frame(at, sample, at !== undefined);
  }

  async media(admission, action) {
    return this.request('/ocean/media', { generation: String(this.link?.ticket?.generation),
      admission, action });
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
