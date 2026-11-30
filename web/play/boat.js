import { domCodeToLinux, pointerButtons } from './keys.js';

// Sends one viewer's keys and pointer to a Boat desktop it is authorized to drive. Every batch
// names the target ship/generation and the grant and control epochs it was produced under, with
// a sequence that only grows. A newer epoch (take-back, re-grant, re-consent) drops everything
// queued or produced under the old one before it can leave the page.
export class BoatInput {
  constructor(account, target, epochs, onError) {
    this.account = account;
    this.target = { ship: target.ship, generation: String(target.generation) };
    this.epochs = { publication: String(epochs.publication ?? '0'), control: String(epochs.control ?? '0') };
    this.onError = onError;
    this.queue = [];
    this.sequence = 0;
    this.active = false;
    this.closed = false;
  }

  matches(target, epochs) {
    return this.target.ship === target.ship && this.target.generation === String(target.generation) &&
      this.epochs.publication === String(epochs.publication ?? '0') && this.epochs.control === String(epochs.control ?? '0');
  }

  focus(active) {
    if (this.closed || this.ending || active === this.active) return;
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
    if (!this.active || this.closed || this.ending) return;
    if (intent.kind === 'sail-key') {
      const code = domCodeToLinux(intent.code);
      if (code === undefined) return;
      this.queue.push({ Key: [code, intent.down] });
    } else if (intent.kind === 'sail-pointer') {
      const point = value => Math.round(Math.max(0, Math.min(1, value)) * 65535);
      const pointer = [point(intent.x), point(intent.y), pointerButtons(intent.buttons)];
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

  // Leave while still holding input (focus moved away): send one final Release, then stop.
  end() {
    if (this.closed || this.ending) return;
    this.ending = true;
    this.active = false;
    clearInterval(this.heartbeat);
    this.queue.length = 0;
    this.queue.push('Release');
    void this.flush();
  }

  // Stop at once: nothing produced under this sender leaves after close() returns. Used when a
  // newer epoch or generation fenced it, so even a Release would be stale.
  close() {
    if (this.closed) return;
    this.closed = true;
    this.active = false;
    clearInterval(this.heartbeat);
    this.queue.length = 0;
  }

  async flush(heartbeat = false) {
    if (this.sending || this.closed || (!heartbeat && !this.queue.length)) return;
    this.sending = true;
    try {
      do {
        if (this.closed) return;
        const events = this.queue.splice(0, 16);
        await this.account.input({ target: this.target, publish_epoch: this.epochs.publication,
          input_epoch: this.epochs.control, sequence: String(++this.sequence),
          events });
      } while (this.queue.length && !this.closed);
      if (this.ending && !this.queue.length) this.closed = true;
    } catch (error) {
      const report = this.active && !this.ending;
      this.close();
      if (report) this.onError(error);
    } finally {
      this.sending = false;
    }
  }
}
