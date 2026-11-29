// Playwright run-code with a page on the Hirsel harbour's origin.
async page => page.evaluate(async () => {
  const { loadPrediction } = await import('/net/prediction.js');
  const view = await loadPrediction();
  const helm = { turn: 0, sheet: -1, anchored: false };
  const ship = (id, x) => ({
    hull: { id, x, z: 40000, heading: 0, speed: 6000 },
    helm, berth: null, following: null,
  });
  const first = { seed: '8004', tick: '10', accepted: '0', generation: '1', ship: 1,
    fleet: [ship(1, 40000), ship(2, 80000)],
    captains: [{ ship: 1, name: 'north', agent: false }, { ship: 2, name: 'south', agent: false }] };
  view.correct(first, 100);
  view.helm(1n, { ...helm, anchored: true }, 100);
  if (view.frame(171).ships[0].x !== 40) throw new Error('unacknowledged anchor drifted');
  const next = { ...first, tick: '13', fleet: [ship(1, 41000), ship(2, 81000)] };
  view.correct(next, 200);
  const middle = view.frame(250);
  if (middle.ships[0].x !== 41 || middle.ships[1].x !== 80.5) {
    throw new Error('replay or peer interpolation lost the correction');
  }
  view.correct({ ...next, tick: '16', accepted: '1' }, 300);
  if (view.frame(350).ships[0].x <= 41) throw new Error('acknowledged anchor was replayed');
  return 'Predicted anchor, authoritative correction, replay, acknowledgement and peer interpolation passed';
})
