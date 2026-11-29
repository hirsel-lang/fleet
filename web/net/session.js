import { loadPrediction } from './prediction.js';

class Refused extends Error {
  constructor(status) {
    super(`Harbour request refused (HTTP ${status})`);
    this.status = status;
  }
}

async function post(url, link, packet, limit = 4096) {
  const body = JSON.stringify(packet);
  if (new TextEncoder().encode(body).length > limit) throw new RangeError(`Harbour packet exceeds ${limit} bytes`);
  const reply = await fetch(url, {
    method: 'POST', credentials: link.cookies, mode: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + link.token },
    body, signal: link.controller.signal,
  });
  if (!reply.ok) throw new Refused(reply.status);
  return reply.json();
}

export class HarbourSession {
  static async open({ url = '/harbour/session', credential, onError, onFrame, onRetired, cookies = 'same-origin' } = {}) {
    const endpoint = new URL(url, location.href);
    if (endpoint.origin !== location.origin) throw new Error('Harbour must share the page origin');
    if (typeof credential !== 'function') throw new TypeError('A captain credential is required');
    const session = new HarbourSession(endpoint, credential, await loadPrediction(), onError, onFrame, onRetired);
    session.cookies = cookies;
    await session.reconnect();
    return session;
  }

  constructor(url, credential, prediction, onError, onFrame, onRetired) {
    this.url = url;
    this.credential = credential;
    this.prediction = prediction;
    this.onError = onError;
    this.onFrame = onFrame;
    this.onRetired = onRetired;
    this.link = null;
  }

  detach() {
    const old = this.link;
    this.link = null;
    if (old) {
      clearTimeout(old.timer);
      old.controller.abort();
    }
    this.prediction.reset();
    return old;
  }

  async reconnect() {
    if (this.link?.opening) throw new Error('Already opening the harbour');
    this.detach();
    const link = { opening: true, cookies: this.cookies, controller: new AbortController(), sequence: 0n };
    this.link = link;
    try {
      link.token = await this.credential();
      const frame = await post(this.url, link, 'Open');
      if (this.link !== link) throw new Error('Harbour session closed');
      this.prediction.correct(frame);
      link.generation = frame.generation;
      link.sequence = BigInt(frame.accepted);
      link.opening = false;
      this.poll(link);
    } catch (error) {
      if (this.link === link) this.detach();
      throw error;
    }
  }

  poll(link) {
    link.timer = setTimeout(async () => {
      try {
        await this.request(link, { Snapshot: link.generation });
        if (this.link === link) this.poll(link);
      } catch (error) {
        if (this.link === link) {
          this.detach();
          this.onError?.(error);
        }
      }
    }, 100);
  }

  async request(link, packet, resync = false) {
    const frame = await post(this.url, link, packet);
    if (this.link !== link || frame.generation !== link.generation) {
      this.onRetired?.(frame);
      throw new Error('Retired harbour session');
    }
    const accepted = BigInt(frame.accepted);
    if (accepted > link.sequence) link.sequence = accepted;
    if (resync && BigInt(frame.tick) >= BigInt(this.prediction.current.tick)) this.prediction.reset();
    this.prediction.correct(frame);
    if (this.prediction.current === frame) this.onFrame?.(frame);
    return frame;
  }

  async intent(action) {
    const link = this.link;
    if (!link?.generation) throw new Error('Harbour disconnected');
    const previous = link.commands || Promise.resolve();
    let done;
    link.commands = new Promise(resolve => { done = resolve; });
    await previous;
    if (this.link !== link) { done(); throw new Error('Retired harbour session'); }
    const sequence = ++link.sequence;

    try {
      if (action.Steer) this.prediction.helm(sequence, action.Steer);
      return await this.request(link, { Intent: [link.generation, String(sequence), action] });
    } catch (error) {
      if (this.link === link) this.prediction.pending = this.prediction.pending.filter(input => input.sequence !== sequence);
      throw error;
    } finally {
      done();
    }
  }

  snapshot(at) { return this.prediction.frame(at); }

  async signal(value) {
    const link = this.link;
    if (!link?.generation) throw new Error('Harbour disconnected');
    if (link.signaling) throw new Error('Harbour signal outstanding');
    link.signaling = true;
    try {
      return await this.request(link, { Signal: [link.generation, value] }, value === 'resync');
    } finally {
      link.signaling = false;
    }
  }

  async media(admission, action) {
    const link = this.link;
    if (!link?.generation) throw new Error('Harbour disconnected');
    const reply = await post(new URL('media', this.url), link,
      { generation: link.generation, admission, action }, 40960);
    if (this.link !== link) throw new Error('Retired harbour session');
    return reply;
  }

  async boat(action) {
    const link = this.link;
    if (!link?.generation) throw new Error('Harbour disconnected');
    const reply = await post(new URL('boat-owner', this.url), link, action);
    if (this.link !== link) throw new Error('Retired harbour session');
    return reply;
  }

  async close() {
    const link = this.detach();
    if (link?.generation) {
      try {
        await post(this.url, { token: link.token, cookies: link.cookies, controller: new AbortController() }, { Close: link.generation });
      } catch (error) {
        if (error.status !== 409) throw error;
      }
    }
  }
}
