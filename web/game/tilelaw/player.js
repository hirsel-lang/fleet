// Dev-only: plays a pre-encoded fixture desktop stream (typing, scrolling, a moving cursor)
// onto sails of a harbour view through sail painters, at the guest's 15 Hz tick.
// Used by the scene viewer's `?tiles=N`; not a product path.
import { createSailPainter } from '../sailtiles.js';
import { TierEncoder, tierImage, cursorMessage, seatState } from './encoder.js';
import { createDesktop, arrowCursor } from './desktop.js';

const TICK_MS = 1000 / 15;

export async function playTiles(view, shipIds, { frames = 90 } = {}) {
  const d = createDesktop(), enc = new TierEncoder();
  const first = tierImage(d.frame(), 960, 540, 0);
  const refresh = await enc.encode(first, 0, { all: true });
  const loop = [];
  for (let i = 1; i <= frames; i++) {
    d.edit('type');
    if (i % 6 === 0) d.edit('scroll');
    if (i % 15 === 0) d.edit('tick');
    if (i % 45 === 0) d.edit('chart');
    loop.push(await enc.encode(tierImage(d.frame(), 960, 540, 0), 0));
  }
  const cur = arrowCursor();
  const cursor = await cursorMessage(cur.xhot, cur.yhot, cur.w, cur.h, 1, cur.px);
  const painters = shipIds.map((id) => {
    const p = createSailPainter({ tier: 0 });
    p.apply(cursor);
    view.setSailTiles(id, p);
    return p;
  });
  // Frame serials continue across loop passes; each pass opens with the full refresh.
  let serial = 0, step = 0;
  const deliver = (msgs) => {
    if (!msgs.length) return;
    for (const m of msgs) {
      m[4] = serial & 255; m[5] = (serial >>> 8) & 255; m[6] = (serial >>> 16) & 255; m[7] = (serial >>> 24) & 255;
      for (const p of painters) p.apply(m);
    }
    serial = (serial + 1) >>> 0;
  };
  const tick = () => {
    deliver(step === 0 ? refresh : loop[step - 1]);
    step = (step + 1) % (loop.length + 1);
    const a = performance.now() / 1400;
    const state = seatState({ RW: 960, RH: 540, x: Math.round(480 + Math.cos(a) * 300), y: Math.round(270 + Math.sin(a * 1.3) * 180), shape: 1, s: 1, visible: true });
    for (const p of painters) p.setState(state);
  };
  tick();
  const timer = setInterval(tick, TICK_MS);
  return { painters, stop: () => clearInterval(timer) };
}
