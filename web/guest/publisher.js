import { SailMedia } from '../net/media.js';

const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d', { alpha: false });
const desktop = document.createElement('canvas');
const pixels = desktop.getContext('2d', { alpha: false });
const cursor = document.createElement('canvas');
const cursorPixels = cursor.getContext('2d');
let cursorPosition;
let capture;
let frameTimer;
let lastFrame = 0;

function paint(track, buffer, full) {
  const offsetView = new DataView(buffer);
  const length = offsetView.getUint32(0);
  const [[width, height], rectangles, pointer] = JSON.parse(
    new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  let offset = 4 + length;
  const resized = desktop.width !== width || desktop.height !== height;
  if (resized) {
    desktop.width = width;
    desktop.height = height;
  }
  const previous = cursorPosition;
  for (const [x, y, w, h] of rectangles) {
    const rgba = new Uint8ClampedArray(buffer, offset, w * h * 4);
    pixels.putImageData(new ImageData(rgba, w, h), x, y);
    offset += rgba.byteLength;
  }
  if (pointer) {
    cursorPosition = pointer.slice(0, 2);
    if (pointer.length === 4) {
      cursor.width = pointer[2];
      cursor.height = pointer[3];
      if (cursor.width && cursor.height) {
        const rgba = new Uint8ClampedArray(buffer, offset, cursor.width * cursor.height * 4);
        cursorPixels.putImageData(new ImageData(rgba, cursor.width, cursor.height), 0, 0);
        offset += rgba.byteLength;
      }
    }
  }
  if (offset !== buffer.byteLength) throw Error('Invalid desktop damage payload');
  const w = Math.max(1, Math.min(canvas.width, Math.floor(canvas.height * width / height)));
  const h = Math.max(1, Math.min(canvas.height, Math.floor(canvas.width * height / width)));
  const left = Math.floor((canvas.width - w) / 2);
  const top = Math.floor((canvas.height - h) / 2);
  if (full || resized) context.clearRect(0, 0, canvas.width, canvas.height);

  // Round clips outward to retain the resampling edge of every damaged rectangle.
  const fallout = rectangles.slice();
  if (previous && pointer) fallout.push([...previous, cursor.width, cursor.height]);
  if (cursorPosition && pointer) fallout.push([...cursorPosition, cursor.width, cursor.height]);
  context.save();
  context.beginPath();
  for (const [x, y, rw, rh] of fallout) {
    const x0 = Math.max(left, left + Math.floor(x * w / width) - 1);
    const y0 = Math.max(top, top + Math.floor(y * h / height) - 1);
    const x1 = Math.min(left + w, left + Math.ceil((x + rw) * w / width) + 1);
    const y1 = Math.min(top + h, top + Math.ceil((y + rh) * h / height) + 1);
    if (x1 > x0 && y1 > y0) context.rect(x0, y0, x1 - x0, y1 - y0);
  }
  context.clip();
  context.drawImage(desktop, left, top, w, h);
  if (cursorPosition && cursor.width && cursor.height) {
    context.drawImage(cursor, left + cursorPosition[0] * w / width, top + cursorPosition[1] * h / height,
      cursor.width * w / width, cursor.height * h / height);
  }
  context.restore();
  track.requestFrame();
  lastFrame = performance.now();
}

// The desktop is read once at load, so the first viewer's frame goes out as
// soon as it is wanted and does not wait for a capture round trip.
let primed = fetch('/damage?full=1')
  .then(reply => reply.ok && reply.status !== 204 ? reply.arrayBuffer() : null).catch(() => null);

async function readDamage(track, signal) {
  let full = true;
  const first = await primed;
  primed = null;
  if (first && !signal.aborted) {
    paint(track, first, true);
    full = false;
  }
  while (!signal.aborted) {
    const response = await fetch(full ? '/damage?full=1' : '/damage', { signal });
    if (response.status === 204) continue;
    if (!response.ok) throw Error('Desktop capture unavailable');
    const body = await response.arrayBuffer();
    if (signal.aborted) break;
    paint(track, body, full);
    full = false;
  }
}

function demand(mask, track) {
  if (!mask) {
    capture?.abort();
    capture = null;
    clearInterval(frameTimer);
    return;
  }
  if (capture) return;
  const abort = new AbortController();
  capture = abort;
  lastFrame = 0;
  readDamage(track, abort.signal).catch(error => {
    if (!abort.signal.aborted) media.close(error.message);
  });
  frameTimer = setInterval(() => {
    if (lastFrame && performance.now() - lastFrame >= 1000) {
      // Canvas capture needs a paint to emit even a manually requested frame.
      context.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
      track.requestFrame();
      lastFrame = performance.now();
    }
  }, 1000);
}

const session = {
  async media(admission, action) {
    const reply = await fetch('/media', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ admission, action }),
    });
    if (!reply.ok) throw Error('Guest media refused (' + reply.status + ')');
    return reply.json();
  },
};

let media;
const until = performance.now() + 45000;
while (performance.now() < until) {
  media = new SailMedia(session, {}, () => {});
  try {
    await media.start(canvas, false, { publisherOnly: true, onDemand: demand });
    break;
  } catch (error) {
    if (error.message !== 'Guest media refused (404)') throw error;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
