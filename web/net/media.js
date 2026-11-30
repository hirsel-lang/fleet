const layers = ['far', 'mid', 'near'];
const encoding = [
  { rid: 'q', scaleResolutionDownTo: { maxWidth: 160, maxHeight: 120 }, maxBitrate: 75000, maxFramerate: 5 },
  { rid: 'h', scaleResolutionDownTo: { maxWidth: 320, maxHeight: 240 }, maxBitrate: 300000, maxFramerate: 10 },
  { rid: 'f', scaleResolutionDownTo: { maxWidth: 640, maxHeight: 480 }, maxBitrate: 1000000, maxFramerate: 15 },
];

export function deviceClass() {
  return (navigator.userAgentData?.mobile ?? /Android.*Mobile|iPhone|iPod|Mobile.*Firefox/i.test(navigator.userAgent))
    ? 'phone' : 'desktop';
}

export function sameSail(a, b) {
  return a && b && a.ship === b.ship && a.generation === b.generation &&
    a.admission === b.admission && a.publication === b.publication;
}

function vp8(transceiver) {
  const codecs = RTCRtpReceiver.getCapabilities('video').codecs.filter(
    c => ['video/vp8', 'video/rtx'].includes(c.mimeType.toLowerCase()));
  if (!codecs.some(c => c.mimeType.toLowerCase() === 'video/vp8')) throw Error('VP8 unavailable');
  transceiver.setCodecPreferences(codecs);
}

function originVersion(description) {
  const origin = /^o=\S+ \d+ (\d+) /m.exec(description?.sdp ?? '');
  return origin ? BigInt(origin[1]) : -1n;
}

export class SailMedia {
  constructor(session, view, update) {
    this.session = session;
    this.view = view;
    this.update = update;
    this.admission = '0';
    this.queue = Promise.resolve();
    this.active = true;
    this.sails = [];
    this.watches = new Map();
    this.clientVersion = 0n;
    this.serverAnswered = 0n;
    this.slots = 0;
  }

  serial(work) {
    const result = this.queue.then(() => {
      if (!this.active) throw Error('Media closed');
      return work();
    });
    this.queue = result.catch(() => {});
    return result;
  }

  async exchange(action) {
    const state = await this.session.media(this.admission, action);
    if (!this.active) {
      if (typeof action === 'object' && 'Join' in action) {
        void this.session.media(state.admission, 'Leave').catch(() => {});
      }
      throw Error('Media closed');
    }
    clearTimeout(this.lease);
    this.lease = setTimeout(() => this.close('Media admission expired'), 5000);
    this.admission = state.admission;
    this.sails = state.sails;
    this.own = state.own;
    for (const {publication, stop} of state.releases) {
      for (const w of this.watches.values()) {
        if (w.sail.publication !== publication) continue;
        const source = w.binding?.source;
        if (stop && source && (stop.primary.ssrc !== source.primary ||
            (stop.rtx?.ssrc ?? null) !== (source.rtx ?? null))) {
          throw Error('SFU stopped a different video source');
        }
        this.clear(w);
      }
    }
    for (const w of this.watches.values()) {
      if (!this.currentCaptain(w.sail) || !state.watches.some(row => sameSail(row.sail, w.sail))) {
        this.clear(w);
      }
    }
    for (const row of state.watches) {
      if (!this.currentCaptain(row.sail)) continue;
      let watch = this.watches.get(row.sail.ship);
      if (!watch) {
        watch = { sail: row.sail, last: 0, started: performance.now() };
        this.watches.set(row.sail.ship, watch);
      }
      watch.tier = layers[row.tier];
      watch.binding = row.binding;
    }
    this.limit = this.publisherOnly ? 0 : state.limit;
    this.update(this);
    return state;
  }

  async negotiate(state) {
    const pc = this.pc;
    if (state.result?.Refused) {
      const [code, version] = state.result.Refused;
      throw Error(`SFU refused client offer ${version} (code ${code})`);
    }
    if (state.result?.Accepted) {
      const [version, sdp] = state.result.Accepted;
      if (version !== this.pending?.version) throw Error('Unexpected SFU answer version');
      await pc.setRemoteDescription({ type: 'answer', sdp });
      this.slots = this.pending.slots;
      this.pending = null;
      this.glare = null;
      this.offerDeadline = null;
    } else if (state.result?.Glare) {
      this.glare = BigInt(state.result.Glare);
      await pc.setLocalDescription({ type: 'rollback' });
      this.pending = null;
    }
    if (!this.pending && state.offer) {
      const {version, sdp} = state.offer;
      await pc.setRemoteDescription({ type: 'offer', sdp });
      await pc.setLocalDescription(await pc.createAnswer());
      await this.exchange({ Answer: [version, pc.localDescription.sdp] });
      this.serverAnswered = BigInt(version);
      return;
    }
    if (this.offerDeadline && performance.now() >= this.offerDeadline) {
      throw Error('SFU did not settle negotiation');
    }
    if (this.pending || this.glare > this.serverAnswered) return;

    const needed = Math.min(this.limit, state.needed);
    if (!this.glare && needed <= this.slots && (pc.currentRemoteDescription || !this.capture)) return;
    let slots = pc.getTransceivers().filter(t => t.direction === 'recvonly').length;
    for (; slots < needed; slots++) vp8(pc.addTransceiver('video', { direction: 'recvonly' }));
    await pc.setLocalDescription(await pc.createOffer());
    const version = String(++this.clientVersion);
    this.pending = {version, slots};
    this.offerDeadline ??= performance.now() + 15000;
    await this.exchange({ Offer: [version, pc.localDescription.sdp] });
  }

  async bindReadyWatches() {
    const version = originVersion(this.pc.currentRemoteDescription);
    for (const w of this.watches.values()) {
      if (!w.binding || w.video || version < BigInt(w.binding.source.version)) continue;
      const receiver = this.pc.getTransceivers().find(t => t.mid === w.binding.mid)?.receiver;
      if (!receiver) throw Error('SFU admitted an unknown video section');
      // A reused receiver can still hold decoded frames from the retired SSRC.
      const stats = await receiver.getStats();
      const inbound = Array.from(stats.values()).find(s =>
        s.type === 'inbound-rtp' && s.ssrc === w.binding.source.primary);
      if (inbound?.framesDecoded > 0 && this.watches.get(w.sail.ship) === w) this.bind(w, receiver);
    }
  }

  async start(canvas, tcpOnly, {publisherOnly = false, measure = false} = {}) {
    return this.serial(async () => {
      this.publisherOnly = publisherOnly;
      const until = performance.now() + 15000;
      const device = measure ? 'Measurement' : deviceClass() === 'phone' ? 'Phone' : 'Desktop';
      let state = await this.exchange({ Join: [Boolean(canvas), device] });
      if (!canvas && !this.limit) {
        this.close('Device cap reached');
        return;
      }
      const wait = async predicate => {
        while (!predicate(state)) {
          if (performance.now() >= until) throw Error('SFU did not answer');
          await new Promise(resolve => setTimeout(resolve, 100));
          state = await this.exchange({ Pulse: this.requests() });
        }
      };
      await wait(s => s.ice);
      const ice = state.ice;
      const transports = tcpOnly ? ['tcp'] : ['udp', 'tcp'];
      const pc = new RTCPeerConnection({
        iceServers: [{ urls: transports.map(t => ice.url + '?transport=' + t),
          username: ice.username, credential: ice.password }],
        iceTransportPolicy: tcpOnly ? 'relay' : 'all', bundlePolicy: 'max-bundle',
      });
      this.pc = pc;
      pc.addEventListener('connectionstatechange', () => {
        if (pc.connectionState === 'failed') this.close('SFU connection failed');
      });
      if (canvas) {
        this.capture = canvas.captureStream(15);
        const track = this.capture.getVideoTracks()[0];
        track.contentHint = 'detail';
        vp8(pc.addTransceiver(track,
          { direction: 'sendonly', sendEncodings: encoding }));
      }
      if (canvas || state.needed) {
        await this.negotiate(state);
        while (this.pending || this.glare) {
          if (performance.now() >= until) throw Error('SFU did not answer');
          await new Promise(resolve => setTimeout(resolve, 100));
          state = await this.exchange({ Pulse: this.requests() });
          await this.negotiate(state);
        }
      }
      this.ready = true;
      this.update(this);
      this.pulse();
    }).catch(error => { this.close(error.message); throw error; });
  }

  pulse() {
    this.timer = setTimeout(() => {
      this.serial(async () => {
        const state = await this.exchange({ Pulse: this.requests() });
        await this.negotiate(state);
        await this.bindReadyWatches();
      }).then(() => {
        if (this.active) this.pulse();
      }).catch(error => this.close(error.message));
    }, 200);
  }

  requests() {
    return Array.from(this.watches.values(), w =>
      ({publication: w.sail.publication, layer: this.view.requestedSailLayer(w.sail.ship),
        ceiling: this.view.sailLayerCeiling?.(w.sail.ship) ?? 2}));
  }

  currentCaptain(sail) {
    return this.session.prediction.current?.captains.some(c =>
      c.ship === sail.ship && c.attached && c.generation === sail.generation);
  }

  bind(w, receiver) {
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([receiver.track]);
    w.video = video;
    w.canvas = document.createElement('canvas');
    const ctx = w.canvas.getContext('2d', { alpha: false });
    const decoded = now => {
      if (this.watches.get(w.sail.ship) !== w || w.video !== video) return;
      if (!this.currentCaptain(w.sail)) {
        this.clear(w);
        this.update(this);
        return;
      }
      if (w.canvas.width !== video.videoWidth || w.canvas.height !== video.videoHeight) {
        w.canvas.width = video.videoWidth;
        w.canvas.height = video.videoHeight;
      }
      ctx.drawImage(video, 0, 0);
      const publish = !w.last || w.stale;
      w.last = now;
      if (publish) {
        w.stale = false;
        this.view.setSailSource(w.sail.ship, w.canvas);
        this.update(this);
      }
      w.frame = video.requestVideoFrameCallback(decoded);
    };
    w.frame = video.requestVideoFrameCallback(decoded);
    video.play().catch(() => {
      if (this.watches.get(w.sail.ship) === w && w.video === video) this.close('Video playback failed');
    });
  }

  frame(frame) {
    for (const w of this.watches.values()) {
      if (!this.currentCaptain(w.sail)) {
        this.clear(w);
        this.update(this);
      } else if (!w.stale && performance.now() - (w.last || w.started) >= 2000) {
        w.stale = true;
        if (w.last) this.view.setSailSource(w.sail.ship, w.canvas, { stale: true, ageMs: performance.now() - w.last });
        this.update(this);
      }
    }
    for (const ship of frame.ships) {
      const w = this.watches.get(ship.id);
      ship.lod = ship.isSelf ? 'near' : w?.last ? w.tier : 'pennant';
    }
  }

  clear(w) {
    if (this.watches.get(w.sail.ship) !== w) return;
    this.watches.delete(w.sail.ship);
    this.detach(w);
  }

  detach(w) {
    if (!w.video) return;
    w.video.cancelVideoFrameCallback(w.frame);
    w.video.pause();
    w.video.srcObject = null;
    w.video = null;
    w.last = 0;
    w.stale = false;
    w.started = performance.now();
    this.view.setSailSource(w.sail.ship, null);
  }

  close(reason = '') {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.timer);
    clearTimeout(this.lease);
    for (const w of this.watches.values()) this.clear(w);
    this.capture?.getTracks().forEach(t => t.stop());
    this.pc?.close();
    this.sails = [];
    this.reason = reason;
    this.update(this);
    if (this.admission !== '0') void this.session.media(this.admission, 'Leave').catch(() => {});
  }
}
