# Harbour renderer

Plain WebGL2 ES modules: no libraries, no bundler, no Node. Cel-shaded harbour (cobalt water,
turquoise shoals, cream foam, basalt islets, curved quay, teal-banded lighthouse with a copper
lantern), cogs captained by crested penguins, and live sail screens. The renderer only draws
and reports input; it never touches the network.

```js
import { createHarbourView } from './harbour.js';
const view = createHarbourView(canvas, { hudRoot, reducedMotion, sailFps: 15, onFrame });
```

| opt | default | meaning |
|---|---|---|
| `hudRoot` | `canvas.parentElement` | element that receives the HUD, label overlay and focus view |
| `reducedMotion` | `prefers-reduced-motion` | instant focus cuts, quarter-strength bob and sway, no luff flutter, slow lighthouse beam |
| `sailFps` | `15` | max sail texture upload rate |
| `onFrame(cpuMs)` | — | per-frame CPU time callback (for perf capture) |

## API

| call | effect |
|---|---|
| `applyFrame(frame)` | display a sampled pose, in metres and radians. Supply `sampleFrame(rafTimestamp)` in the view options for continuous motion |
| `setSailSource(shipId, source \| null, {stale, ageMs})` | `source` is a canvas or video (any size; drawn 4:3, letterboxed in the 16:10 sail). `null` withdraws it and clears the texture layer. `stale` desaturates the sail, hatches it amber and shows the age |
| `setSailTiles(shipId, painter \| null)` | `painter` is a `createSailPainter` from `sailtiles.js` fed with the ship's desktop tile messages; its changed tiles go into the ship's layer within one shared 1 MiB upload budget per frame, nearest sail first, and the sail shows cloth until `painter.live`. `null` behaves like `setSailSource(null)` |
| `focusSail(shipId \| null)` | enter focus mode on that sail; `null` returns to the helm |
| `setHelm({ anchored, moored, canMoor, sheet, course, desk, waypoint })` | the page's helm state for the hotbar: `sheet` −1 is auto, `course` whether a click-to-course is active, `desk` `{ ok, reason }` for your own desktop, `waypoint` a line of text |
| `hotbarMenu` | the hotbar's overflow menu element; the page adds its own rows |
| `onIntent(cb)` | input intents (below); returns an unsubscribe |
| `onFocusChange(cb)` | `cb({ shipId, focused, reason, previous? })`; returns an unsubscribe |
| `dispose()` | removes listeners, DOM and GL resources |

### Frame

```js
{ tick, timeOfDay,             // 0 day, 0.5 golden hour, 1 dusk (continuous)
  wind: { dir, speed },        // dir: radians the wind blows toward, same convention as heading
  ships: [{ id, x, z, heading, heel, trim, anchored, moored, isSelf, isAgent, owner }] }
```

World units are metres, y up. `heading` 0 points along +z and increases toward +x.
Chart east maps to +x and chart north to −z. A positive sailing helm turns to port.
`trim` is 0 (sheeted in) to 1 (eased). Luff, billow, pennant and scarf follow the apparent
wind against the optimal trim.

LOD tiers follow only a ship's distance from the viewer (the own ship, or the camera when there
is none), in the stream-tier bands of `sailtiles.js` (`detailTier`): `near` (≤ 70 m) full-detail
ship (shrouds, rails) with the live sail at full resolution; `mid` (≤ 160 m) the same ship with
the sail softened; `far` (< 280 m) the simplified ship with the sail drawn as a 4×3 lantern grid;
`pennant` (beyond) the simplified ship under authored sailcloth (stripes, dot, chevron or check,
chosen per owner) and no name tag. Every ship nearer than `pennant` has a name tag, with or
without a desktop on either side; a sail with no desktop flies its sailcloth at any tier. The own,
a focused and a spyglassed ship are always drawn `near`.

The spyglass looks from the edge of the own ship's reach (`SHIP_REACH`: its farthest point under
any yard swing, heel or billow) out along the look direction, so the own ship is never in it, and
names the other ship under its reticle.

### Intents

| kind | fields | from |
|---|---|---|
| `helm` | `steer` (−1..1) | Port/Stbd (A/D), gamepad stick |
| `trim` | `rate` (−1..1, + eases) | Ease/Haul (S/W), gamepad triggers |
| `trim-auto` | — | double tap on Ease or Haul |
| `anchor` | — | Anchor (Space), gamepad A |
| `moor` / `cast-off` | — | Moor (F) when `canMoor` / while moored |
| `course` | `heading` | tap/click on the sea |
| `course-cancel` | — | ✕ on the course chip |
| `spyglass` | `shipId \| null` | Z |
| `lash` | `on` | entering/leaving focus on your own sail |
| `sail-key` | `shipId, code, key, down` | keys while focused (sticky palette modifiers wrap the next key) |
| `sail-pointer` | `shipId, type, x, y, buttons, dy` | pointer on the focused screen, normalized 0..1 |
| `sail-release-all` | `shipId, reason` | blur, hidden tab, pointer-lock loss, focus exit |

### Hotbar

`hotbar.js` is the one ship-control surface, bottom centre on every device: a status strip
(UNDER SAIL / ANCHORED / MOORED / AT DESK, heading, speed, wind, waypoint, course chip) over
the slots Port, Stbd, Ease, Haul │ Anchor, Moor, Desk, Glass, Horn and ⋯. `BINDINGS` in
`controls.js` is the one key table: it drives the slots (also on 1–9), the Settings key list
and the canvas label; key hints follow `navigator.keyboard.getLayoutMap()` where it exists.
Port, Stbd, Ease and Haul are press-and-hold; at anchor or moored they refuse with a shake of
the Anchor slot and "Weigh anchor first" / "Cast off first". At 480 px or less Moor, Glass and
Horn move into ⋯. Keys with Ctrl or Meta held never reach the helm, held keys clear on blur,
hidden tab and entering a desktop, and Enter or Space on a focused button operate that button.

Focus mode: the tiller is lashed, the penguin moves to the desk, the sail flattens and the
camera settles in front of it; then a native-resolution, keyboard-focusable screen is shown and
the hotbar becomes Return to ship │ sticky Ctrl Alt Shift Super │ Esc Tab ← ↑ ↓ → │ ⌨ (opens
the on-screen keyboard) │ who holds input. Exit with Double-Shift, holding Esc for 600 ms (a
short press goes to the desktop; view only, Esc returns at once), a click on the sea, gamepad B
or Return to ship. Enter with a tap on a sail, Desk (Enter) or gamepad Y. The page restores the
anchor it had before the lash when you return.

## Audio

`audio.js` owns the music and foley. It creates nothing and fetches nothing until the first
click, key or touch. Under **Auto** (the default) the sailing theme and crew variant alternate,
and while your ship is moored the dusk loop plays, with a 2.5 s crossfade each way. A fixed
choice (Sailing theme, Crew shanty, Harbour dusk, Open sea) loops that one track until the
choice changes. Each track is one `<audio>` element feeding one `AudioContext`. One-shots are
decoded once into `AudioBuffer`s.

| call | effect |
|---|---|
| `applyAuthority(sessionFrame)` | the authoritative session snapshot (`session.prediction.current`): wind gain follows own `hull.speed` (0 at anchor, 1 at 10 m/s), the bell rings when own `berth` becomes set |

`applyFrame` also drives the sail flap (heading crosses the wind) and the moored music state.
`M` toggles mute and `H` sounds the horn (local only). HUD buttons click. Mute, Music,
Effects and the music choice are saved in `localStorage` under `fleet.audio`.
`window.__fleetAudio` exposes `gains()`, `tracks()`, `counts`, `current` and `settings` for
checks. `harbour/trial/check-audio.py` runs the Chromium ending check against a local harbour
and ocean.

## Settings

`settings.js` puts a gear button in the HUD's top-right corner (also `Esc`, except while the
spyglass is up or a sail screen has focus; the press that closes the panel goes no further). It opens one panel, a bottom sheet below 560 px:

- **Audio:** Sound on/off (`M`), Music and Effects volume, the music choice (Auto or a fixed
  track) and Next track. Under Auto, Next plays the following track until the scene next
  changes mood; under a fixed choice it moves the choice on.
- **Graphics:** Low, Medium or High. Saved under `fleet.graphics`; the first visit picks Low on
  devices with ≤2 GB or ≤2 cores, Medium on touch and High elsewhere.

  | level | pixel ratio cap | ships with water shadow and wake | outline pass | water grid |
  |---|---|---|---|---|
  | Low | 1 | 8 nearest | harbour and near ships | 64² |
  | Medium | 1.5 | 24 nearest | all ships | 112² |
  | High | 2 | 48 nearest | ships and clouds | 160² |

- **Map:** Minimap on/off (`N`) and North up / Heading up. Saved under `fleet.minimap`.
- **Controls:** the captain's name and the keyboard (from `BINDINGS`) and touch reference.

Every change applies at once. `window.__fleetSettings` exposes `open` and `quality`.

## Minimap

`minimap.js` draws a chart in the HUD's bottom-left corner (lifted above the hotbar whenever
they would share a column), hidden while a sail screen has focus. The chart is a top-down view of
the world frame (+x right, −z up) 160 m across, centred on your ship; Heading up turns it so your
heading points up and adds an N marker on the rim.

- **Islands** are drawn at their real footprint. When the page loads, the minimap bakes each
  island's outline from the harbour mesh the renderer draws: the parts above the waterline, seen
  from above, as a ray-cast outline from the island's centre. Land, the island's top and the quay
  are separate outlines. The shallows are the same 10 m and 22 m rings the water shader draws.
- **The harbour** shows the quay, a foam ring at each berth (the `sim/sailing.hirsel` moorings)
  and an anchor badge just outside them, at a fixed pixel size.
- **Ships** are arrows in their owner's colour. Yours is white, drawn on top, with a translucent
  cone from the renderer's camera showing where the view looks. Ships off the chart are clamped
  to its rim.
- **Names:** hover a ship with the mouse, or tap it, to see its captain. A tapped name follows
  the ship until the next tap elsewhere.
- A wind vane in the top-left corner points where the wind blows.

It reads the scene's smoothed ship state and camera and draws into one 2D canvas at most 15 times
a second, inside the frame (so `onFrame` includes it).

## Scene viewer

`scene/index.html` is a viewer driven by scripted 10 Hz frames, not a game session: 8 ships
around the lighthouse, one live animated canvas sail (yours), one stale sail (ike, agent).
Serve `web/` on loopback and open `/game/scene/?tod=day|golden|dusk|cycle` (`&t=8` freezes
time, `&focus=1` focuses your sail). `&tiles=N` instead paints N sails (yours first) from a
pre-encoded fixture desktop tile stream through `tilelaw/player.js`.

`sailtiles.js` is the tile painter (GUEST-SPEC §1 and §6): `createSailPainter({tier, onGap,
onBroken})` with `apply(bytes)`, `setState(bytes)`, `lost(n)`, `setTier(t)` and `upload(up, tex,
layer, budget)`; `createTierChooser()` is the §2.5 distance chooser. Its law is
`tilelaw/law.html`, driven by `harbour/trial/check-tiles.py` (law, the `guest/tiles/fixtures`
cross-check, timings, and scene frame times with a shot).

`scene/capture.sh` serves `web/` on 127.0.0.1:8712, drives Chromium through playwright-cli,
writes `shots/{day,golden,dusk,focus-transition,focus,helm-return}.png` and
`shots/capture.json`. The capture asserts that focus shows the keyboard-focused screen, that
keys reach the sail, and that Double-Shift exits with release-all and lash-off intents.

## Performance

Recorded by `capture.sh` (10 s, day scene, 1280×800 at DPR 1) on this host's headless
Chromium 151: rAF p50 116.7 ms / **p95 250.1 ms**, CPU p50 32.6 ms / p95 254.3 ms. The host
exposes no GPU to headless Chromium, so ANGLE ran on Mesa llvmpipe (software Vulkan); these
numbers measure the CPU rasterizer, not the renderer on real hardware.
