# Harbour renderer

Plain WebGL2 ES modules: no libraries, no bundler, no Node. Cel-shaded harbour (cobalt water,
turquoise shoals, cream foam, basalt islets, curved quay, teal-banded lighthouse with a copper
lantern), cogs captained by crested penguins, and live sail screens. The renderer only draws
and reports input; it never touches the network.

```js
import { createHarbourView } from './harbour.js';
const view = createHarbourView(canvas, { hudRoot, reducedMotion, touch, sailFps: 15, onFrame });
```

| opt | default | meaning |
|---|---|---|
| `hudRoot` | `canvas.parentElement` | element that receives the HUD, label overlay and focus view |
| `reducedMotion` | `prefers-reduced-motion` | instant focus cuts, quarter-strength bob and sway, no luff flutter, slow lighthouse beam |
| `touch` | `pointer: coarse` | shows the trim slider, Anchor and Sail-screen buttons |
| `sailFps` | `15` | max sail texture upload rate |
| `onFrame(cpuMs)` | — | per-frame CPU time callback (for perf capture) |

## API

| call | effect |
|---|---|
| `applyFrame(frame)` | new authoritative snapshot; ships interpolate from where they were drawn to it over the measured frame interval |
| `setSailSource(shipId, source \| null, {stale, ageMs})` | `source` is a canvas or video (any size; drawn 4:3, letterboxed in the 16:10 sail). `null` withdraws it and clears the texture layer. `stale` desaturates the sail, hatches it amber and shows the age |
| `focusSail(shipId \| null)` | enter focus mode on that sail; `null` returns to the helm |
| `onIntent(cb)` | input intents (below); returns an unsubscribe |
| `onFocusChange(cb)` | `cb({ shipId, focused, reason, previous? })`; returns an unsubscribe |
| `dispose()` | removes listeners, DOM and GL resources |

### Frame

```js
{ tick, timeOfDay,             // 0 day, 0.5 golden hour, 1 dusk (continuous)
  wind: { dir, speed },        // dir: radians the wind blows toward, same convention as heading
  ships: [{ id, x, z, heading, heel, trim, anchored, moored, isSelf, isAgent, owner,
            lod }] }           // lod: 'near' | 'mid' | 'far' | 'pennant'
```

World units are metres, y up. `heading` 0 points along +z and increases toward +x.
`trim` is 0 (sheeted in) to 1 (eased). Luff, billow, pennant and scarf follow the apparent
wind against the optimal trim.

LOD tiers: `near` full-detail ship (shrouds, rails) with the live sail at full resolution;
`mid` the same ship with the sail sampled one mip down; `far` the simplified ship with the sail
drawn as a 4×3 lantern grid from mip 6; `pennant` the simplified ship under authored sailcloth
(stripes, dot, chevron or check, chosen per owner) instead of the live texture, and no label.
A focused or spyglassed ship is always drawn `near`.

### Intents

| kind | fields | from |
|---|---|---|
| `helm` | `steer` (−1..1) | A/D, gamepad stick |
| `trim` | `rate` (−1..1) | W/S, gamepad triggers |
| `trim-set` | `value` (0..1) | touch trim slider |
| `anchor` | — | Space, gamepad A, touch button |
| `course` | `heading` | tap/click on the sea |
| `spyglass` | `shipId \| null` | Z |
| `lash` | `on` | entering/leaving focus on your own sail |
| `sail-key` | `shipId, code, key, down` | keys while focused (sticky palette modifiers wrap the next key) |
| `sail-pointer` | `shipId, type, x, y, buttons, dy` | pointer on the focused screen, normalized 0..1 |
| `sail-release-all` | `shipId, reason` | blur, hidden tab, pointer-lock loss, focus exit |

Focus mode: the tiller is lashed, the penguin moves to the desk, the sail flattens and the
camera settles in front of it; then a native-resolution, keyboard-focusable screen is shown
with the active-captain label, a live/stale status and a persistent Helm button. Exit with
Double-Shift, a click on the sea, gamepad B or the Helm/touch button. Enter with a tap on a
sail, Enter (own sail) or gamepad Y.

## Scene viewer

`scene/index.html` is a viewer driven by scripted 10 Hz frames, not a game session: 8 ships
around the lighthouse, one live animated canvas sail (yours), one stale sail (ike, agent).
Serve `web/` on loopback and open `/game/scene/?tod=day|golden|dusk|cycle` (`&t=8` freezes
time, `&focus=1` focuses your sail).

`scene/capture.sh` serves `web/` on 127.0.0.1:8712, drives Chromium through playwright-cli,
writes `shots/{day,golden,dusk,focus-transition,focus,helm-return}.png` and
`shots/capture.json`. The capture asserts that focus shows the keyboard-focused screen, that
keys reach the sail, and that Double-Shift exits with release-all and lash-off intents.

## Performance

Recorded by `capture.sh` (10 s, day scene, 1280×800 at DPR 1) on this host's headless
Chromium 151: rAF p50 116.7 ms / **p95 250.1 ms**, CPU p50 32.6 ms / p95 254.3 ms. The host
exposes no GPU to headless Chromium, so ANGLE ran on Mesa llvmpipe (software Vulkan); these
numbers measure the CPU rasterizer, not the renderer on real hardware.
