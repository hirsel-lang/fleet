// Ending-condition capture for web/game. Run against a loopback-served web/ root:
//   playwright-cli -s=<session> run-code --filename=web/game/scene/capture.js
// Writes nothing itself: returns base64 PNGs plus checks and frame-time numbers;
// scene/capture.sh saves them under web/game/shots/.
async (page) => {
  const base = 'http://127.0.0.1:8712/game/scene/index.html';
  const out = { shots: {}, checks: {}, perf: {} };
  await page.setViewportSize({ width: 1280, height: 800 });
  const shot = async (name) => { out.shots[name] = (await page.screenshot()).toString('base64'); };
  for (const tod of ['day', 'golden', 'dusk']) {
    await page.goto(`${base}?tod=${tod}&t=8`);
    await page.waitForTimeout(2500);
    await shot(tod);
  }
  // Focus transition at golden hour: mid-flight, then settled.
  await page.goto(`${base}?tod=golden&t=8`);
  await page.waitForTimeout(2500);
  await page.evaluate(() => window.__harbour.focus('s1'));
  await page.waitForTimeout(260);
  await shot('focus-transition');
  await page.waitForTimeout(1200);
  await shot('focus');
  out.checks.focusVisible = await page.evaluate(() => !document.querySelector('.hv-focus').hidden);
  out.checks.screenFocused = await page.evaluate(() => document.activeElement?.classList.contains('hv-screen'));
  await page.evaluate(() => { window.__harbour.intents.length = 0; });
  await page.keyboard.press('KeyQ');
  await page.keyboard.press('Shift');
  await page.keyboard.press('Shift');
  await page.waitForTimeout(900);
  out.checks.intentsAfterDoubleShift = await page.evaluate(() => window.__harbour.intents.map((i) => `${i.kind}:${i.code ?? i.reason ?? i.on}${i.down === undefined ? '' : ':' + i.down}`));
  out.checks.focusHiddenAfterDoubleShift = await page.evaluate(() => document.querySelector('.hv-focus').hidden);
  await shot('helm-return');
  // Frame time over 10 s of chase view at day.
  await page.goto(`${base}?tod=day`);
  await page.waitForTimeout(3000);
  await page.evaluate(() => { window.__harbour.perf.raf.length = 0; window.__harbour.perf.cpu.length = 0; });
  await page.waitForTimeout(10000);
  out.perf = await page.evaluate(() => {
    const { raf, cpu } = window.__harbour.perf;
    const q = (a, f) => { const s = [...a].sort((x, y) => x - y); return Number(s[Math.floor(s.length * f)].toFixed(2)); };
    const g = document.createElement('canvas').getContext('webgl2');
    const ext = g.getExtension('WEBGL_debug_renderer_info');
    return {
      frames: raf.length, rafP50: q(raf, 0.5), rafP95: q(raf, 0.95), cpuP50: q(cpu, 0.5), cpuP95: q(cpu, 0.95),
      renderer: ext ? g.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown', ua: navigator.userAgent,
      viewport: `${innerWidth}x${innerHeight}@${devicePixelRatio}`,
    };
  });
  return JSON.stringify(out);
}
