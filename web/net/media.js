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

// The SFU announces the primary and repair SSRCs together on each subscribed MID.
function sources(sdp) {
  const result = new Map();
  for (const section of sdp.split(/\r?\nm=/).slice(1)) {
    const mid = /^a=mid:(\S+)/m.exec(section)?.[1];
    const pair = /^a=ssrc-group:FID (\d+) (\d+)/m.exec(section);
    if (mid && pair) result.set(mid, Number(pair[1]));
  }
  return result;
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
    this.sources = new Map();
    this.version = 0n;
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
    this.stage = state.stage;
    this.limit = this.publisherOnly ? 0 : state.limit;
    if (this.ready && state.offer) {
      const {version, sdp} = state.offer;
      await this.pc.setRemoteDescription({ type: 'offer', sdp });
      await this.pc.setLocalDescription(await this.pc.createAnswer());
      this.version = BigInt(version);
      this.sources = sources(sdp);
      return this.exchange({ Answer: [version, this.pc.localDescription.sdp] });
    }
    for (const w of this.watches.values()) {
      const watch = state.watches.find(row => sameSail(row.sail, w.sail));
      if (!watch || !this.currentCaptain(w.sail)) this.clear(w);
      else {
        w.tier = layers[watch.tier];
        const source = this.sources.get(watch.mid);
        // A recycled MID can still have its old SSRC in the last agreement.
        // This publication needs an offer newer than its SFU subscription receipt.
        if (source && this.version > BigInt(watch.after) && source !== w.previous.get(watch.mid)) {
          w.source = source;
          if (!w.muted && !w.video) this.bind(w, watch.mid);
        }
      }
    }
    this.update(this);
    return state;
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
      for (let i = 0; i < this.limit; i++) {
        vp8(pc.addTransceiver('video', { direction: 'recvonly' }));
      }
      await pc.setLocalDescription(await pc.createOffer());
      state = await this.exchange({ Offer: pc.localDescription.sdp });
      await wait(s => s.answer);
      await pc.setRemoteDescription({ type: 'answer', sdp: state.answer });
      this.ready = true;
      this.update(this);
      this.pulse();
    }).catch(error => { this.close(error.message); throw error; });
  }

  pulse() {
    this.timer = setTimeout(() => {
      this.serial(() => this.exchange({ Pulse: this.requests() })).then(() => {
        if (this.active) this.pulse();
      }).catch(error => this.close(error.message));
    }, 200);
  }

  requests() {
    return Array.from(this.watches.values(), w =>
      ({publication: w.sail.publication, layer: this.view.requestedSailLayer(w.sail.ship),
        ceiling: this.view.sailLayerCeiling?.(w.sail.ship) ?? 2}));
  }

  watch(sail, stage = false) {
    return this.serial(async () => {
      if (!this.sails.some(s => sameSail(s, sail))) throw Error('This publication has ended');
      if (this.watches.has(sail.ship) || this.watches.size >= this.limit) throw Error('Watch limit reached');
      const w = { sail, stage, previous: new Map(this.sources), last: 0, started: performance.now() };
      this.watches.set(sail.ship, w);
      try {
        await this.exchange(stage ? { WatchStage: sail } : { WatchSail: sail });
      } catch (error) {
        this.clear(w);
        this.update(this);
        throw error;
      }
    });
  }

  hide(sail) {
    const w = this.watches.get(sail.ship);
    if (w && sameSail(w.sail, sail)) {
      this.clear(w);
      this.update(this);
    }
    return this.serial(() => this.exchange({ Hide: sail }));
  }

  mute(w) {
    if (!w || this.watches.get(w.sail.ship) !== w) return;
    w.muted = !w.muted;
    if (w.muted) this.detach(w);
    this.update(this);
  }

  reconcile(policy) {
    for (const w of this.watches.values()) {
      if (policy.restricted.includes(w.sail.ship) || w.stage && !sameSail(policy.stage, w.sail)) {
        this.clear(w);
        this.update(this);
      }
    }
  }

  currentCaptain(sail) {
    const policy = this.session.prediction.current?.social;
    if (!sail || policy?.restricted.includes(sail.ship) ||
        this.watches.get(sail.ship)?.stage && !sameSail(policy?.stage, sail)) return false;
    return this.session.prediction.current?.captains.some(c =>
      c.ship === sail.ship && c.attached && c.generation === sail.generation);
  }

  bind(w, mid) {
    const receiver = this.pc.getTransceivers().find(t => t.mid === mid)?.receiver;
    if (!receiver) throw Error('SFU admitted an unknown video section');
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([receiver.track]);
    w.video = video;
    w.canvas = document.createElement('canvas');
    const ctx = w.canvas.getContext('2d', { alpha: false });
    const decoded = (now, metadata) => {
      if (this.watches.get(w.sail.ship) !== w || w.video !== video) return;
      if (!this.currentCaptain(w.sail)) {
        this.clear(w);
        this.update(this);
        return;
      }
      // A reused receiver can deliver an old decoded frame after subscription.
      // Only copy the frame whose RTP timestamp belongs to the negotiated source.
      const matching = receiver.getSynchronizationSources().filter(s => s.rtpTimestamp === metadata.rtpTimestamp);
      if (matching.length === 1 && matching[0].source === w.source) {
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
      }
      w.frame = video.requestVideoFrameCallback(decoded);
    };
    w.frame = video.requestVideoFrameCallback(decoded);
    video.play().catch(() => {
      if (this.watches.get(w.sail.ship) === w && w.video === video) void this.hide(w.sail).catch(() => {});
    });
  }

  frame(frame) {
    for (const w of this.watches.values()) {
      if (!this.currentCaptain(w.sail)) {
        this.clear(w);
        this.update(this);
      } else if (!w.muted && !w.stale && performance.now() - (w.last || w.started) >= 2000) {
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
