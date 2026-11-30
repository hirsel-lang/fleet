# Sailing coordinates

The world and the browser call `sailing.step(seed, tick, hull, helm, neighbours)` once per 30 Hz tick. Pass the previous tick's hulls to every call. Positions are millimetres, speed is millimetres per second, and heading is degrees from east toward positive z. A helm supplies a turn of -1, 0 or 1, a sheet of -1 for automatic trim or 0–100 for manual trim, and the anchor state. The world assigns formation slots and decides whether to grant a ring.

Run `sim/build-browser` with the pinned Hirsel installation on PATH. It generates the freestanding module, ES binding and `package.json` under `web/net/sailing/`. Use the extracted Hirsel host bundle, which supplies `PREFIX/compute`.

Run `sim/check` for the sailing law and `hirsel compute parity`. The fixture crosses a gust boundary, hits the lighthouse and drops anchor at a ring. The CLI passes each encoded input to both the native and Wasm32 exports and compares their results.

The two-captain session check runs `sim/browser-motion.js` in Chrome on the harbour origin. It samples the shipping Wasm predictor at 60 and 120 Hz, applies a 300 ms delivery stall and measures a 200 mm authority correction against an undisturbed second predictor.
