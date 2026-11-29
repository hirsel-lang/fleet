import { SailMedia } from '../net/media.js';

const canvas = document.querySelector('canvas');
const context = canvas.getContext('2d', { alpha: false });
const image = context.createImageData(canvas.width, canvas.height);

async function capture() {
  try {
    const reply = await fetch('/frame', { cache: 'no-store' });
    if (reply.status === 200) {
      const frame = await reply.arrayBuffer();
      if (frame.byteLength === image.data.byteLength) {
        image.data.set(new Uint8Array(frame));
        context.putImageData(image, 0, 0);
      }
    }
  } finally {
    setTimeout(capture, 1000 / 15);
  }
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

await capture();
const until = performance.now() + 45000;
while (performance.now() < until) {
  const media = new SailMedia(session, {}, () => {});
  try {
    await media.start(canvas, false, { publisherOnly: true });
    break;
  } catch (error) {
    if (error.message !== 'Guest media refused (404)') throw error;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}
