import { domCodeToLinux } from '../vm/guest.js';

export class BoatControl {
  constructor(session, { ship, generation }, onError) {
    this.session = session;
    this.target = { ship, generation };
    this.onError = onError;
    this.queue = [];
    this.active = false;
  }

  focus(active) {
    if (active === this.active) return;
    clearInterval(this.heartbeat);
    this.active = active;
    if (active) {
      this.heartbeat = setInterval(() => void this.flush(true), 500);
    } else {
      this.queue.length = 0;
      this.queue.push('Release');
      void this.flush();
    }
  }

  input(intent) {
    if (!this.active) return;
    if (intent.kind === 'sail-key') {
      const code = domCodeToLinux(intent.code);
      if (code === undefined || code === 0 || code > 247) return;
      this.queue.push({ Key: [code, intent.down] });
    } else if (intent.kind === 'sail-pointer') {
      const point = value => Math.round(Math.max(0, Math.min(1, value)) * 65535);
      const pointer = [point(intent.x), point(intent.y), intent.buttons & 7];
      const last = this.queue.at(-1);
      if (last?.Pointer?.[2] === pointer[2]) this.queue.pop();
      this.queue.push({ Pointer: pointer });
    } else {
      this.queue.length = 0;
      this.queue.push('Release');
    }
    if (this.queue.length > 64) this.focus(false);
    void this.flush();
  }

  async flush(heartbeat = false) {
    if (this.sending || (!heartbeat && !this.queue.length)) return;
    this.sending = true;
    try {
      do {
        await this.session.boat({ Drive: [this.target, this.queue.splice(0, 16)] });
      } while (this.queue.length);
    } catch (error) {
      clearInterval(this.heartbeat);
      const active = this.active;
      this.active = false;
      this.queue.length = 0;
      if (active) this.onError(error);
    } finally {
      this.sending = false;
    }
  }
}
