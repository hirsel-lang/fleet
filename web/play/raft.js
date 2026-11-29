import { sameSail } from '../net/media.js';

const lifetime = 15000;
const memberIs = (a, b) => a && b && a.ship === b.ship && a.generation === b.generation;
const sameGrant = (a, b) => sameSail(a?.sail, b?.sail) && memberIs(a.controller, b.controller) && a.epoch === b.epoch;

// The publisher is the last authority before evdev. Only its own outstanding
// handover can install a grant. A repeated snapshot cannot reinstall one.
export class RaftControl {
  constructor(session, guest, ownSail, receipt, update) {
    Object.assign(this, { session, guest, ownSail, receipt, update });
    this.keys = new Set();
    this.pending = [];
    this.sequence = 0;
  }

  send(command) {
    return this.session.intent({ Social: command });
  }

  async handover(controller) {
    const sail = this.ownSail();
    if (!sail || !this.guest()?.disposable || this.active || this.offer) return;
    const offer = { controller, sail, until: performance.now() + lifetime };
    this.offer = offer;
    try { await this.send({ Handover: controller }); }
    finally { if (this.offer === offer) this.offer = null; }
  }

  stop(reason) {
    this.offer = null;
    clearTimeout(this.deadline);
    clearTimeout(this.silence);
    clearInterval(this.heartbeat);
    this.pending.length = 0;
    const grant = this.active;
    this.active = null;
    if (!grant) return;
    this.retired = grant;
    if (this.publisher) {
      this.guest()?.releaseAll();
      this.receipt(`Released ${this.keys.size} keys and ${this.buttons || 0} button mask · ${reason}`);
    }
    this.keys.clear();
    this.buttons = 0;
    this.sequence = 0;
    this.update();
  }

  release(reason) {
    const grant = this.active;
    this.stop(reason);
    if (grant) return this.send({ Release: grant }).catch(() => {});
  }

  receive(frame) {
    const { grant, ready, events } = frame.social;
    if (grant && (grant.sail.ship === frame.ship && grant.sail.generation !== frame.generation ||
        grant.controller.ship === frame.ship && grant.controller.generation !== frame.generation)) {
      if (events.length) this.receipt('Refused delayed input from a retired generation');
      return;
    }
    if (this.active && !sameGrant(this.active, grant)) this.stop('authority revoked control');
    if (!grant || sameGrant(this.retired, grant)) return;
    if (!this.active) {
      const publisher = grant.sail.ship === frame.ship;
      const remaining = Number(grant.expires) - Date.now();
      if (remaining <= 0 || document.hidden) return;
      if (publisher) {
        if (!this.guest()?.disposable || !sameSail(grant.sail, this.ownSail()) ||
            !sameSail(grant.sail, this.offer?.sail) || !memberIs(grant.controller, this.offer.controller)) return;
        this.until = Math.min(this.offer.until, performance.now() + remaining);
        this.offer = null;
        this.guest().releaseAll();
      } else {
        if (!memberIs(grant.controller, frame)) return;
        this.until = performance.now() + Math.min(lifetime, remaining);
      }
      this.publisher = publisher;
      this.active = grant;
      this.sequence = 0;
      this.deadline = setTimeout(() => this.stop('lease expired'), Math.max(0, this.until - performance.now()));
      if (publisher) {
        this.send({ Ready: grant }).catch(() => {
          if (sameGrant(this.active, grant)) this.stop('publisher acknowledgement refused');
        });
      } else {
        let outstanding = false;
        this.heartbeat = setInterval(async () => {
          if (outstanding) return;
          outstanding = true;
          try { await this.send({ Heartbeat: grant }); }
          catch { if (sameGrant(this.active, grant)) this.stop('heartbeat refused'); }
          finally { outstanding = false; }
        }, 1100);
      }
    }
    clearTimeout(this.silence);
    this.silence = setTimeout(() => this.stop('game heartbeat lost'), 4000);
    this.ready = ready;
    if (!this.publisher || !ready) return;
    for (const { sequence, event } of events) {
      if (Number(sequence) <= this.sequence) continue;
      if (!this.live() || !sameSail(grant.sail, this.ownSail()) || Number(sequence) !== this.sequence + 1) {
        void this.release('input gap or expired grant');
        return;
      }
      this.sequence++;
      if (event.Key) {
        const [code, down] = event.Key;
        if (this.guest().key(code, down)) {
          if (down) this.keys.add(code); else this.keys.delete(code);
        }
      } else if (event.Pointer) {
        const [x, y, buttons] = event.Pointer;
        this.buttons = this.guest().pointer({ x: x / 65535, y: y / 65535, buttons });
      }
      this.receipt(`Input ${this.sequence} · ${this.keys.size} keys and ${this.buttons || 0} button mask held`);
    }
  }

  live() {
    return this.active && performance.now() < this.until && Date.now() < Number(this.active.expires) && !document.hidden;
  }

  input(it) {
    if (!this.live() || !this.ready || this.publisher || this.active.sail.ship !== it.shipId) return;
    if (it.kind === 'sail-release-all') { void this.release(it.reason); return; }
    const event = it.kind === 'sail-key' ? { Key: [it.code, it.down] } :
      { Pointer: [it.x, it.y].map(n => Math.round(Math.max(0, Math.min(1, n)) * 65535)).concat(it.buttons & 7) };
    const last = this.pending.at(-1);
    if (event.Pointer && last?.Pointer?.[2] === event.Pointer[2]) this.pending.pop();
    if (this.pending.length >= 16) { void this.release('input queue full'); return; }
    this.pending.push(event);
    void this.flush();
  }

  async flush() {
    if (this.sending) return;
    this.sending = true;
    const grant = this.active;
    try {
      while (this.pending.length && sameGrant(this.active, grant) && this.live()) {
        const batch = this.pending.splice(0);
        const first = this.sequence + 1;
        this.sequence += batch.length;
        await this.send({ InputBatch: [grant, String(first), batch] });
      }
    } catch {
      if (sameGrant(this.active, grant)) void this.release('input refused');
    } finally {
      this.sending = false;
      if (this.pending.length && this.live()) void this.flush();
    }
  }
}
