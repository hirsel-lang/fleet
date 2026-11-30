// Playwright run-code with a page on the Hirsel harbour's origin.
async page => page.evaluate(async () => {
  const { loadPrediction } = await import('/net/prediction.js');
  const view = await loadPrediction();
  const helm = { turn: 0, sheet: -1, anchored: false };
  const ship = (id, x) => ({
    hull: { id, x, z: 40000, heading: 0, speed: 6000 },
    helm, berth: null, following: null,
  });
  const first = { seed: '8004', tick: '10', processed: '0', accepted: '0', early: 0, generation: '1', ship: 1,
    fleet: [ship(1, 40000), ship(2, 80000)],
    captains: [{ ship: 1, name: 'north', agent: false }, { ship: 2, name: 'south', agent: false }] };
  // Project the two Vee slots onto screen right for each compass quadrant.
  // The sailing law labels slot zero port and slot one starboard.
  for (const heading of [0, 90, 180, 270]) {
    const leader = { ...first.fleet[0].hull, heading };
    const limits = { bytes: 1048576n, steps: 1000000n };
    const followers = [0, 1].map(index => {
      const slot = view.compute.sailing.slot(leader, { tag: 'Vee' }, index, limits).value;
      return { ...ship(index + 2, slot.x), hull: { ...leader, ...slot, id: index + 2 } };
    });
    view.reset();
    view.correct({ ...first, fleet: [{ ...first.fleet[0], hull: leader }, ...followers],
      captains: [...first.captains, { ship: 3, name: 'third', agent: false }] }, 100);
    const [bow, port, starboard] = view.frame(100).ships;
    const screenX = p => -(p.x - bow.x) * Math.cos(bow.heading) +
      (p.z - bow.z) * Math.sin(bow.heading);
    if (!(screenX(port) < 0 && screenX(starboard) > 0))
      throw Error('Port projects to screen right at chart heading ' + heading);
  }
  view.reset();
  view.correct(first, 100);
  view.helm(1n, { ...helm, anchored: true }, 100);
  // The anchor holds from the tick the command aims at, a few ticks ahead of the image.
  const held = view.frame(171).ships[0].x;
  if (view.frame(195).ships[0].x !== held) throw new Error('unacknowledged anchor drifted');
  const next = { ...first, tick: '13', fleet: [ship(1, 41000), ship(2, 81000)] };
  view.correct(next, 200);
  if (view.frame(200).ships[0].x !== held) throw new Error('correction snapped at receipt');
  // Replayed anchor stays engaged while the visible position settles on 41 m.
  for (let i = 1; i <= 8; i++) {
    view.correct({ ...next, tick: String(13 + 3 * i), fleet: [ship(1, 41000), ship(2, 81000 + i * 1000)] },
      200 + 100 * i);
  }
  const atStart = view.frame(1000).ships;
  const later = view.frame(1050).ships;
  if (Math.abs(later[0].x - 41) > .01 || !later[0].anchored ||
      !(later[1].x > atStart[1].x && later[1].x < 89)) {
    throw new Error('anchor replay or buffered peer interpolation lost the correction');
  }
  view.correct({ ...next, tick: '40', processed: '1', accepted: '1' }, 1100);
  const released = view.frame(1250).ships[0];
  if (released.anchored || released.x <= 41) throw new Error('acknowledged anchor was replayed');
  return 'Predicted anchor, authoritative correction, replay, acknowledgement and peer interpolation passed';
})
