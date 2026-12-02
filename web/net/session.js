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
    // on the wire, which holds back later sends so its own outcome stays exact. `frame` is the
    // pending animation frame and `sent` says a command already left during this one.
    const link = { opening: true, csrf: this.csrf, controller: new AbortController(), sequence: 0n,
      principal: this.principal, steers: [], queue: [], inflight: new Map(), discrete: undefined,
      frame: 0, sent: false, helm: undefined };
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
          if (link.account && unit.handle === link.account.id) return this.readAccount(link);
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
          if (this.readRoom(link, arrived)) opening.resolve();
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

  readRoom(link, arrived = performance.now()) {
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
