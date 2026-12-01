# HarbourSession

The generated Place client opens Fleet's Room WebSocket at `/ocean/wire` on
the page origin. The world peer publishes its current snapshot with
`room_client.set`. The browser reads it through `peers()` on admission and
whenever the peer updates it.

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

Runner calls the browser's credential source on Hello. The world issues a
fresh control generation when a captain opens a new attachment. Intents
carry that generation, a sequence and the world tick they aim at. The browser
predicts a helm change immediately, at that tick, and the world applies it at
the same tick, or at once when the tick has passed. The own ship runs on the
browser's clock: frame time advances it and no image holds it back, so it
keeps sailing while the world is silent. Each frame replays the newest image
once, at most 30 ticks; a longer gap starts again from that image. The clock
leads the world by the usual command trip, an allowance for a recent slow one
that fades in about a second, and a margin. A trip is the lead its command
would have needed: Room state reports how early the last processed command
arrived. Until the first command the lead is 3.5 ticks. Room state also carries the latest processed and accepted sequences so the browser
can distinguish an invalid command from one still in flight. A mooring or
cast-off is processed only when its Store commit returns.

The release generates the browser bindings from its ocean executable. For a
native development fixture, generate them into the served web directory:

```sh
hirsel sdk ts /path/to/ocean --output web/net/sdk/ocean
```

Run Chromium against the proxy at the origin the native processes take as
`--origin`. The native test runner starts that proxy using the
release's Nginx routes:

```sh
python3 harbour/trial/check-session.py --harbour /absolute/path/to/harbour \
  --ocean /absolute/path/to/ocean --ocean-dir /absolute/path/to/harbour-directory \
  --chrome /absolute/path/to/chrome --chromedriver /absolute/path/to/chromedriver
```
