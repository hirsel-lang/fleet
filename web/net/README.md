# HarbourSession

The generated Place client exposes Room membership in plain browser JavaScript.
Fleet's native world peer still sends addressed snapshots because the native
Room client cannot publish current peer state. The browser posts to
`/ocean/session` on the page origin. Each POST uses the device credential and the configured origin. The site joins the captain's private Room.

```js
import { HarbourSession } from '/net/session.js';
import { createHarbourView } from '/game/harbour.js';

const session = await HarbourSession.open({ name: "Morgan", onError });
await session.intent({ Steer: { turn: 1, sheet: -1, anchored: false } });
const harbourView = createHarbourView(canvas, {sampleFrame: at => session.snapshot(at)});
await session.intent({ Moor: 3 });
await session.reconnect();
await session.close();
harbourView.dispose();
```

Returning browsers open with the stored device credential. A successful open supplies the
current image, ship and control generation. For an overlapping open, the
site requests a fresh Room grant with the newly verified credential while the
previous native membership is still open. The ocean fences the old generation
when it attaches the replacement. The ocean anchors a detached hull and retains
its authoritative pose for the ten-second attachment window. A later return
uses the Store's safe berth. The client schedules polls 100 ms apart from send time with one
snapshot request outstanding. Commands carry that generation and a strictly
increasing sequence. `intent` predicts the helm immediately and resolves to
the authoritative image on acceptance. Requests are limited to 4 KiB, with
eight queued calls per captain and one call taken per worker tick.
`signal('resync')` requests a current image. The service refuses other signals
until their game-side authorization exists.

For the two-captain check, build the harbour and ocean executables and prepare
a fresh ocean directory as described in `harbour/ocean/README.md`. Supply the
harbour a loopback listen grant for an ephemeral port and a connect grant for
port 18004. Run from the Fleet checkout with the normal web and VM directories:

```sh
python3 harbour/trial/check-session.py --harbour /absolute/path/to/harbour \
  --ocean /absolute/path/to/ocean --ocean-dir /absolute/path/to/harbour-directory \
  --chrome /absolute/path/to/chrome --chromedriver /absolute/path/to/chromedriver
```
