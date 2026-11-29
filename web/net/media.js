const layers = ['far', 'mid', 'near'];
const encoding = [
  { rid: 'q', scaleResolutionDownTo: { maxWidth: 160, maxHeight: 120 }, maxBitrate: 75000, maxFramerate: 5 },
  { rid: 'h', scaleResolutionDownTo: { maxWidth: 320, maxHeight: 240 }, maxBitrate: 300000, maxFramerate: 10 },
  { rid: 'f', scaleResolutionDownTo: { maxWidth: 640, maxHeight: 480 }, maxBitrate: 1000000, maxFramerate: 15 },
];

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

// One object owns one admission, peer connection and decoder. A retired receiver
// is never assigned a second sail, even if the SFU reuses its MID.
export class SailMedia {
  constructor(session, view, update) {
    this.session = session;
    this.view = view;
    this.update = update;
    this.admission = '0';
    this.queue = Promise.resolve();
    this.active = true;
    this.sails = [];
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
    this.spent = state.spent;
    this.applyWatch(state.watch);
    this.update(this);
    return state;
  }

  async start(canvas, tcpOnly) {
    return this.serial(async () => {
      const until = performance.now() + 15000;
      let state = await this.exchange({ Join: Boolean(canvas) });
      const wait = async predicate => {
        while (!predicate(state)) {
          if (performance.now() >= until) throw Error('SFU did not answer');
          await new Promise(resolve => setTimeout(resolve, 100));
          state = await this.exchange({ Pulse: this.consent ? this.view.requestedSailLayer(this.consent.ship) : 0 });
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
      vp8(pc.addTransceiver('video', { direction: 'recvonly' }));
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
      this.serial(() => this.exchange({ Pulse: this.consent ? this.view.requestedSailLayer(this.consent.ship) : 0 })).then(() => {
        if (this.active) this.pulse();
      }).catch(error => this.close(error.message));
    }, 200);
  }

  async watch(sail, stage = false) {
    this.consent = sail;
    this.muted = false;
    this.watchingStage = stage;
    this.update(this);
    try { await this.serial(() => this.exchange(stage ? { WatchStage: sail } : { WatchSail: sail })); }
    catch (error) {
      this.consent = null;
      this.clear();
      this.update(this);
      throw error;
    }
  }

  hide() {
    this.consent = null;
    this.clear();
    this.update(this);
    return this.serial(() => this.exchange('Hide'));
  }

  mute() {
    this.muted = !this.muted;
    if (this.muted) this.clear();
    this.update(this);
  }

  reconcile(policy) {
    if (!this.consent || !policy.restricted.includes(this.consent.ship) &&
        (!this.watchingStage || sameSail(policy.stage, this.consent))) return;
    this.consent = null;
    this.clear();
    this.update(this);
  }

  currentCaptain(sail) {
    const policy = this.session.prediction.current?.social;
    if (!sail || policy?.restricted.includes(sail.ship) ||
        this.watchingStage && !sameSail(policy?.stage, sail)) return false;
    return this.session.prediction.current?.captains.some(c =>
      c.ship === sail.ship && c.attached && c.generation === sail.generation);
  }

  applyWatch(watch) {
    if (!sameSail(watch?.sail, this.consent)) {
      this.clear();
      if (this.spent) this.consent = null;
      return;
    }
    if (!this.currentCaptain(watch.sail)) {
      this.consent = null;
      this.clear();
      return;
    }
    this.tier = layers[watch.tier];
    if (this.binding || this.muted) return;
    const receiver = this.pc.getTransceivers().find(t => t.mid === watch.mid)?.receiver;
    if (!receiver) throw Error('SFU admitted an unknown video section');
    const video = document.createElement('video');
    video.autoplay = true;
    video.muted = true;
    video.playsInline = true;
    video.srcObject = new MediaStream([receiver.track]);
    const bound = { ship: watch.sail.ship, video, frame: null, last: 0, started: performance.now() };
    this.binding = bound;
    const decoded = now => {
      if (this.binding !== bound || !this.active) return;
      if (!this.currentCaptain(watch.sail)) {
        this.consent = null;
        this.clear();
        this.update(this);
        return;
      }
      const first = !bound.last;
      bound.last = now;
      if (first || this.stale) {
        this.stale = false;
        this.view.setSailSource(bound.ship, video);
        this.update(this);
      }
      bound.frame = video.requestVideoFrameCallback(decoded);
    };
    bound.frame = video.requestVideoFrameCallback(decoded);
    video.play().catch(error => { if (this.binding === bound) this.close(error.message); });
  }

  frame(frame) {
    const bound = this.binding;
    if (bound) {
      if (!this.currentCaptain(this.consent)) {
        this.consent = null;
        this.clear();
        this.update(this);
      } else if (!this.stale && performance.now() - (bound.last || bound.started) >= 2000) {
        this.stale = true;
        if (bound.last) {
          this.view.setSailSource(bound.ship, bound.video, { stale: true, ageMs: performance.now() - bound.last });
        }
        this.update(this);
      }
    }
    for (const ship of frame.ships) {
      ship.lod = ship.isSelf ? 'near' : ship.id === this.binding?.ship ? this.tier : 'pennant';
    }
  }

  clear() {
    const old = this.binding;
    this.binding = null;
    this.stale = false;
    if (!old) return;
    old.video.cancelVideoFrameCallback(old.frame);
    old.video.pause();
    old.video.srcObject = null;
    this.view.setSailSource(old.ship, null);
  }

  close(reason = '') {
    if (!this.active) return;
    this.active = false;
    clearTimeout(this.timer);
    clearTimeout(this.lease);
    this.clear();
    this.capture?.getTracks().forEach(t => t.stop());
    this.pc?.close();
    this.sails = [];
    this.reason = reason;
    this.update(this);
    if (this.admission !== '0') void this.session.media(this.admission, 'Leave').catch(() => {});
  }
}
