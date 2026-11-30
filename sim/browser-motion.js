// Run on the harbour origin with the production sailing Wasm module.
async page => page.evaluate(async () => {
  const { loadPrediction } = await import('/net/prediction.js');
  const corrected = await loadPrediction();
  const reference = await loadPrediction();
  const helm = { turn: 0, sheet: -1, anchored: false };
  // At the paddling floor, these unobstructed hulls travel exactly 50 mm per world tick.
  function image(tick, correction) {
    return {
      seed: '0', tick: String(tick), accepted: '0', generation: '1', ship: 1,
      captains: [{ ship: 1, name: 'First', generation: '1' }, { ship: 2, name: 'Second', generation: '1' }],
      fleet: [1, 2].map(id => ({
        hull: { id, x: 40000 * id + 50 * tick + (id === 1 ? correction : 0), z: 40000, heading: 0, speed: 1500 },
        helm, berth: null, following: null,
      })),
    };
  }
  const results = [];
  for (const hz of [60, 120]) {
    for (const predictor of [corrected, reference]) {
      predictor.reset();
      predictor.correct(image(0, 0), 0);
    }
    const dt = 1000 / hz;
    let nextTick = 6, correctedAt, previous, priorSpeed, t10, t90, difference;
    let peakChange = 0, peakPeer = 0;
    for (let n = 0; n < 5 * hz; n++) {
      const now = n * dt;
      const delay = 100 + 30 * Math.sin(nextTick);
      const held = nextTick >= 72 && nextTick < 84;
      if (now >= (held ? 2800 : nextTick * 1000 / 30 + delay)) {
        const tick = held ? 78 : nextTick;
        corrected.correct(image(tick, tick >= 72 ? 200 : 0), now);
        reference.correct(image(tick, 0), now);
        if (held) correctedAt = now;
        nextTick = tick + 6;
      }
      const ships = corrected.frame(now).ships;
      if (previous && now >= 950) {
        const dx = ships[0].x - previous[0].x;
        if (now < 2350) {
          if (!(dx > 0)) throw Error(hz + ' Hz own hull stopped or moved backwards under steady helm');
          const speed = dx / dt;
          if (priorSpeed !== undefined) peakChange = Math.max(peakChange, Math.abs(speed / priorSpeed - 1));
          priorSpeed = speed;
        }
        const peer = (ships[1].x - previous[1].x) / (1.5 * dt / 1000);
        if (peer < -1e-8) throw Error(hz + ' Hz peer playout reversed');
        peakPeer = Math.max(peakPeer, peer);
      }
      previous = ships;
      if (correctedAt !== undefined) {
        difference = ships[0].x - reference.frame(now).ships[0].x;
        if (difference >= .020 && t10 === undefined) t10 = now;
        if (difference >= .180 && t90 === undefined) t90 = now;
      }
    }
    if (peakChange > .10 || peakPeer > 2 || !(t90 - t10 >= 150) || Math.abs(.2 - difference) > .002)
      throw Error(JSON.stringify({ hz, peakChange, peakPeer, t10, t90, difference }));
    results.push({ hz, peakChange, peakPeer, correctionMs: t90 - t10 });
  }
  return results;
})
