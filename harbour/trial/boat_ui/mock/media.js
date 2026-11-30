// TRIAL ONLY. Stands in for web/net/media.js (lane 8029) with the same SailMedia surface.
// Every live desktop is a synthetic desktop picture sent through a loopback RTCPeerConnection,
// so the texture the page sees for any sail, the owner's included, is a decoded remote frame.
export function deviceClass() { return 'desktop'; }
export function sameSail(a, b) { return a && b && a.ship === b.ship && a.generation === b.generation; }

const log = window.__media = { starts: [], sources: [], late: [], holdRetired: false };

function paint(ctx, ship, generation, frame) {
  const hue = (ship * 67 + Number(generation) * 151) % 360;
  ctx.fillStyle = `hsl(${hue} 60% 42%)`;
  ctx.fillRect(0, 0, 320, 200);
  ctx.fillStyle = '#0E1630';
  ctx.fillRect(0, 0, 320, 22);
  ctx.fillStyle = '#F4FBFF';
  ctx.font = '600 13px system-ui, sans-serif';
  ctx.fillText(`desktop · ship ${ship} · gen ${generation}`, 8, 15);
  ctx.fillStyle = '#FFD84A';
  ctx.fillRect((frame * 6) % 320, 40, 36, 120);
  ctx.fillStyle = '#F4FBFF';
  ctx.fillText(`frame ${frame}`, 8, 190);
}

async function loopback(ship, generation) {
  const source = document.createElement('canvas');
  source.width = 320;
  source.height = 200;
  const ctx = source.getContext('2d', { alpha: false });
  let frame = 0;
  paint(ctx, ship, generation, frame);
  const painter = setInterval(() => paint(ctx, ship, generation, ++frame), 66);
  const stream = source.captureStream(15);
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = e => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
  b.onicecandidate = e => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
  const track = new Promise(resolve => { b.ontrack = e => resolve(e); });
  a.addTrack(stream.getVideoTracks()[0], stream);
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(await b.createAnswer());
  await a.setRemoteDescription(b.localDescription);
  const event = await track;
  return { receiver: event.receiver, track: event.track,
    close() { clearInterval(painter); stream.getTracks().forEach(t => t.stop()); a.close(); b.close(); } };
}

export class SailMedia {
  constructor(session, view, update) {
    Object.assign(this, { session, view, update });
    this.watches = new Map();
    this.limit = 4;
    this.active = true;
    this.reason = '';
    window.__mediaNow = this;
  }

  async start(canvas) {
    log.starts.push({ publishing: Boolean(canvas) });
    if (canvas) throw new Error('trial: the play page must not publish a desktop');
    this.view.reserveSailLayers(this.limit + 1);
    this.timer = setInterval(() => this.sync(), 150);
    this.update(this);
  }

  live() {
    const current = this.session.prediction.current;
    const rows = new Map();
    for (const c of current?.captains ?? []) {
      const desk = c.desk?.tag === 'Some' ? c.desk.value : null;
      if (c.attached && desk?.live) rows.set(c.ship, String(c.generation));
    }
    return rows;
  }

  currentCaptain(sail) { return this.live().get(sail.ship) === sail.generation; }

  sync() {
    if (!this.active) return;
    const live = this.live();
    for (const w of [...this.watches.values()]) if (live.get(w.sail.ship) !== w.sail.generation) this.clear(w);
    for (const [ship, generation] of live) {
      if (this.watches.has(ship) || this.watches.size >= this.limit) continue;
      const w = { sail: { ship, generation }, last: 0, started: performance.now(), tier: 'near' };
      this.watches.set(ship, w);
      void this.bind(w);
    }
  }

  async bind(w) {
    const link = await loopback(w.sail.ship, w.sail.generation);
    if (this.watches.get(w.sail.ship) !== w) { link.close(); return; }
    w.link = link;
    const video = document.createElement('video');
    Object.assign(video, { autoplay: true, muted: true, playsInline: true });
    video.srcObject = new MediaStream([link.track]);
    w.video = video;
    w.canvas = document.createElement('canvas');
    w.canvas.dataset.ship = w.sail.ship;
    w.canvas.dataset.generation = w.sail.generation;
    const ctx = w.canvas.getContext('2d', { alpha: false });
    const decoded = now => {
      const retired = this.watches.get(w.sail.ship) !== w || w.video !== video;
      // A callback already queued for a retired watch can still fire; it must not paint anyone's sail.
      if (retired) { log.late.push({ ship: w.sail.ship, generation: w.sail.generation }); return; }
      if (!this.currentCaptain(w.sail)) {
        this.clear(w);
        this.update(this);
        // A held decoder keeps calling back whichever of this callback or sync() retired it first.
        if (log.holdRetired) w.frame = video.requestVideoFrameCallback(decoded);
        return;
      }
      if (w.canvas.width !== video.videoWidth) { w.canvas.width = video.videoWidth; w.canvas.height = video.videoHeight; }
      ctx.drawImage(video, 0, 0);
      const first = !w.last;
      w.last = now;
      if (first) {
        log.sources.push({ ship: w.sail.ship, generation: w.sail.generation,
          remote: video.srcObject.getVideoTracks()[0] === link.receiver.track });
        this.view.setSailSource(w.sail.ship, w.canvas);
        this.update(this);
      }
      w.frame = video.requestVideoFrameCallback(decoded);
    };
    w.frame = video.requestVideoFrameCallback(decoded);
    video.play().catch(() => {});
  }

  async decodedFrames(ship) {
    const w = this.watches.get(ship);
    if (!w?.link) return 0;
    const stats = await w.link.receiver.getStats();
    return [...stats.values()].find(s => s.type === 'inbound-rtp')?.framesDecoded ?? 0;
  }

  frame(frame) {
    window.__lastFrame = frame.ships.map(s => ({ id: s.id, owner: s.owner, self: s.isSelf, x: s.x, z: s.z }));
    for (const ship of frame.ships) ship.lod = ship.isSelf || this.watches.get(ship.id)?.last ? 'near' : 'pennant';
  }

  clear(w) {
    if (this.watches.get(w.sail.ship) !== w) return;
    this.watches.delete(w.sail.ship);
    if (!log.holdRetired) {
      if (w.video) { w.video.cancelVideoFrameCallback(w.frame); w.video.pause(); }
      w.link?.close();
    }
    // With holdRetired the old decoder keeps calling back late, as a slow SFU teardown would.
    this.view.setSailSource(w.sail.ship, null);
  }

  close(reason = '') {
    if (!this.active) return;
    this.active = false;
    clearInterval(this.timer);
    for (const w of [...this.watches.values()]) this.clear(w);
    this.reason = reason;
    this.update(this);
  }
}
