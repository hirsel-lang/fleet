"""Four profiles watch one approved stage and exercise the disposable guest lease."""
import json

from check import BASE

# At the HTTP delivery boundary, withhold a real publisher snapshot carrying input.
# Keep the old lease image in subsequent replies to simulate a lost revocation.
# Release the outstanding response only after the new game generation is live.
FAULTS = """
const transport = window.fetch;
window.fetch = async (...args) => {
  const reply = await transport(...args);
  if (!reply.ok || !reply.url.endsWith('/harbour/session')) return reply;
  const image = await reply.clone().json();
  if (window.holdNext && JSON.parse(args[1].body).Signal && image.social.grant && image.social.events.length) {
    window.holdNext = false;
    window.frozen = image.social;
    const buffered = new Response(await reply.arrayBuffer(), {headers: reply.headers});
    await new Promise(resolve => { window.deliverOld = resolve; });
    return buffered;
  }
  if (window.frozen && image.generation === frozen.grant.sail.generation && !image.social.grant) {
    window.firstDroppedAt ??= Date.now();
    window.lostRevokes = (window.lostRevokes || 0) + 1;
    image.social = frozen;
    return new Response(JSON.stringify(image), {headers: reply.headers});
  }
  return reply;
};
window.ui = id => document.getElementById(id);
window.receipt = () => ui('control-receipt')?.textContent;
window.receipts = [];
new MutationObserver(() => {
  const msg = window.receipt();
  if (msg && receipts.at(-1) !== msg) receipts.push(msg);
}).observe(document, {childList:true,subtree:true});
"""


def run(browsers, click, wait):
    (driver, _), (owner, path), (blocked, _), (observer, _) = browsers
    report = {}

    def record(name, data):
        report[name] = data
        (path.parent / "ending-check.json").write_text(json.dumps(report, indent=2) + "\n")
        print(name, json.dumps(data), flush=True)

    # The second real spawn sails east toward the designated lighthouse berth.
    owner.evaluate("""window.addEventListener('ocean-frame', function moorCourse() {
      if (own().hull.x > -26000 && !own().helm.anchored) {
        window.removeEventListener('ocean-frame', moorCourse); ui('anchor').click();
      }
    }); ui('anchor').click()""")
    wait(owner, "own().helm.anchored && own().hull.x > -26000")
    click(owner, "moor")
    wait(owner, "own().berth === 3")
    wait(owner, "!ui('share').disabled")
    click(owner, "share")
    wait(owner, "!ui('stage').disabled")
    click(owner, "stage")
    for viewer in (driver, blocked, observer):
        wait(viewer, "!ui('watch-stage').disabled")
        initial = viewer.guest("return rtc()")
        assert initial["bytes"] == 0 and initial["frames"] == 0, initial
        click(viewer, "watch-stage")
    for viewer in (driver, blocked, observer):
        wait(viewer, "window.remoteSail?.videoWidth && ui('media-state').textContent.startsWith('Live')")
    received = [v.guest("return rtc()") for v in (driver, blocked, observer)]
    assert all(m["frames"] > 0 and m["codec"].lower() == "video/vp8" for m in received), received
    record("approved-stage", received)

    click(observer, "mute")
    assert observer.evaluate("return !remoteSail.srcObject")
    assert driver.evaluate("return !!remoteSail.srcObject")
    click(observer, "mute")
    wait(observer, "remoteSail.srcObject && remoteSail.videoWidth")
    click(observer, "report")
    wait(observer, "ui('status').textContent === 'Report received'")
    record("local-mute-and-report", observer.evaluate("return {report:ui('status').textContent, resumed:!!remoteSail.srcObject}"))

    owner.guest("""const { HarbourSession } = await import('/net/session.js');
      const { WorkerKernel } = await import(args[0]);
      const proto = WorkerKernel.prototype;
      const descriptor = Object.getOwnPropertyDescriptor(proto, 'evdev');
      const keys = new Set(), buttons = new Set(), observed = new WeakSet();
      let operations = 0, keyUps = 0, buttonUps = 0;
      window.devices = () => ({keys:keys.size, buttons:buttons.size, operations, keyUps, buttonUps});
      Object.defineProperty(proto, 'evdev', {...descriptor, get() {
        const device = descriptor.get.call(this);
        if (device && !observed.has(device)) {
          observed.add(device);
          for (const [method, held] of [['key',keys], ['tabletButton',buttons]]) {
            const send = device[method];
            device[method] = function(code, down) {
              const accepted = send.call(this,code,down);
              if (accepted) {
                operations++;
                if (down) held.add(code);
                else if (held.delete(code)) { if (held === keys) keyUps++; else buttonUps++; }
              }
              return accepted;
            };
          }
        }
        return device;
      }});
      const request = HarbourSession.prototype.request;
      await new Promise(resolve => {
        HarbourSession.prototype.request = function(...args) {
          HarbourSession.prototype.request = request;
          window.boundSession = this;
          resolve();
          return request.apply(this,args);
        };
      });
""", BASE + "web.mjs")

    def handover():
        click(driver, "raft")
        wait(owner, "!ui('give').disabled")
        click(owner, "give")
        wait(driver, "!ui('focus-guest').disabled")
        assert "north controls south" in owner.evaluate("return ui('control-state').textContent")
        click(driver, "focus-guest")
        wait(driver, "document.activeElement.matches('.hv-screen')")
        driver.evaluate("""const s = document.activeElement;
          s.dispatchEvent(new KeyboardEvent('keydown',{code:'KeyA',key:'a',bubbles:true}));""")
        # Use a real browser pointer to capture the drag on the focused canvas.
        screen = driver.call("POST", "/element", {"using": "css selector", "value": ".hv-screen"})
        driver.call("POST", "/actions", {"actions": [{"type": "pointer", "id": "drag",
            "parameters": {"pointerType": "mouse"}, "actions": [
                {"type": "pointerMove", "origin": screen, "x": 0, "y": 0, "duration": 0},
                {"type": "pointerDown", "button": 0},
                {"type": "pointerMove", "origin": screen, "x": 10, "y": 8, "duration": 0}]}]})
        wait(owner, "receipt().includes('1 keys and 1 button mask held')")

    handover()
    click(owner, "release")
    wait(owner, "receipt().includes('Released 1 keys and 1 button mask')")
    wait(driver, "ui('release').disabled")
    released = owner.evaluate("return {release:receipt(), evdev:devices()}")
    assert released["evdev"]["keys"] == released["evdev"]["buttons"] == 0
    assert released["evdev"]["keyUps"] == released["evdev"]["buttonUps"] == 1
    record("revoke-held-key-and-drag", released)
    driver.call("DELETE", "/actions")
    driver.evaluate("document.querySelector('.hv-helm').click()")

    # An ignored block by the receiver must still stop RTP on its connected PC.
    blocked.evaluate("""window.addEventListener('ocean-frame', function restricted() {
      if (!ocean.social.restricted.includes(2)) return;
      window.removeEventListener('ocean-frame', restricted);
      const tick = ocean.tick;
      requestAnimationFrame(async () => {
        window.blockAt = {tick, cleared: !remoteSail.srcObject, rtc: await rtc()};
      });
    })""")
    owner.evaluate("""ui('crew').value='3'; ui('crew').dispatchEvent(new Event('change')); ui('block').click()""")
    wait(blocked, "window.blockAt")
    sample = blocked.evaluate("return blockAt")
    assert sample["cleared"], sample
    first = observer.guest("return rtc()")
    # Keep checking the original receiver while an admitted peer decodes new frames.
    observer.evaluate("window.frameFloor = arguments[0]", first["frames"] + 5)
    observer.guest("""while ((await rtc()).frames < frameFloor) {
        await new Promise(r => remoteSail.requestVideoFrameCallback(r));
    }""")
    after = blocked.guest("return {rtc:await rtc(), connected:pcs.at(-1).connectionState, image:!!remoteSail.srcObject}")
    assert after["connected"] == "connected" and not after["image"], after
    assert sample["rtc"]["bytes"] == after["rtc"]["bytes"] and sample["rtc"]["frames"] == after["rtc"]["frames"], (sample, after)
    record("block-stops-sfu-and-clears", {"firstRestrictedTick": sample, "after": after})

    owner.evaluate("ui('crew').value='1'; ui('crew').dispatchEvent(new Event('change'))")
    handover()
    # Delay the actual resync response. Regular snapshots continue arriving.
    owner.guest("""      window.holdNext = true;
      void boundSession.signal('resync').catch(() => {});""")
    wait(owner, "window.deliverOld")
    click(driver, "release")
    wait(driver, "ui('release').disabled")
    wait(owner, "window.lostRevokes && receipt().includes('lease expired')")
    loss = owner.evaluate("return {discarded:lostRevokes,release:receipt(),firstDropMs:firstDroppedAt,expiresMs:Number(frozen.grant.expires),evdev:devices()}")
    assert loss["firstDropMs"] < loss["expiresMs"], loss
    assert loss["evdev"]["keys"] == loss["evdev"]["buttons"] == 0
    assert loss["evdev"]["keyUps"] == loss["evdev"]["buttonUps"] == 2
    record("lost-revoke", loss)
    old_generation = owner.evaluate("return ocean.generation")
    click(owner, "reconnect")
    wait(owner, f"window.ocean && Number(ocean.generation) > {int(old_generation)}")
    before = owner.evaluate("return devices()")
    owner.evaluate("deliverOld()")
    wait(owner, "receipt().includes('Refused delayed input from a retired generation')")
    refused = owner.evaluate("return {generation:ocean.generation, refusal:receipt(), evdev:devices()}")
    assert refused["evdev"] == before, (before, refused)
    record("delayed-input", refused)
