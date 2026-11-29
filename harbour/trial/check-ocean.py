"""Check the public name flow, incoming decoders, restart and queue on the game URL.

After RESTART, the controller restarts the ocean with the same Store and a
two-ship cap, and replies READY on stdin. The initial cap must admit three.
"""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import secrets
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "vm"))
from check import Chrome, start


OBSERVE = """
window.peers = [];
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(config) { super(config); peers.push(this); }
};
const original = window.fetch;
window.fetch = async (...args) => {
  const response = await original(...args);
  if (response.ok && response.url.endsWith('/ocean/session')) {
    window.image = await response.clone().json();
  }
  return response;
};
window.decoded = async () => {
  if (!peers.length) return [];
  const stats = await peers.at(-1).getStats();
  return [...stats.values()].filter(s => s.type === 'inbound-rtp' && s.kind === 'video' &&
    s.framesDecoded > 0).map(s => [s.ssrc, s.framesDecoded]);
};
"""


def submit(browser, name):
    browser.evaluate("""
        document.querySelector('#name').value = arguments[0];
        document.querySelector('#join').requestSubmit();
    """, name)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for option in ('origin', 'chrome', 'chromedriver'):
        p.add_argument('--' + option, required=True)
    p.add_argument('--chrome-arg', action='append', default=[])
    p.add_argument('--tcp', action='store_true')
    args = p.parse_args()
    suffix = secrets.token_hex(3)
    names = ['Fjord ' + suffix, 'Delta ' + suffix, 'Sound ' + suffix]
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as stack:
        root = Path(tmp)
        port = stack.enter_context(start([args.chromedriver, '--port=0'], root / 'driver.log',
                                         r'started successfully on port (\d+)'))
        browsers = []
        for i, name in enumerate(names):
            b = Chrome(port, args, root, root / f'profile-{i}', netlog=False)
            stack.callback(b.quit)
            b.call('POST', '/timeouts', {'script': 120000, 'pageLoad': 120000})
            b.call('POST', '/goog/cdp/execute', {'cmd': 'Page.addScriptToEvaluateOnNewDocument',
                                                  'params': {'source': OBSERVE}})
            b.go(args.origin)
            b.wait_js("document.querySelector('#join') && document.querySelector('#name')")
            for width in (360, 719, 720, 721, 1000, 1440):
                b.call('POST', '/goog/cdp/execute', {'cmd':'Emulation.setDeviceMetricsOverride',
                       'params':{'width':width, 'height':760,'deviceScaleFactor':1,'mobile':False}})
                assert b.evaluate("""
                    const log = document.querySelector('aside').getBoundingClientRect();
                    const view = document.querySelector('#harbour').getBoundingClientRect();
                    const gear = document.querySelector('.fs-gear').getBoundingClientRect();
                    return (log.top >= view.bottom || log.right <= view.left) &&
                      (log.top >= 60 || log.right <= innerWidth - 60) &&
                      gear.left >= innerWidth - 60 && gear.bottom <= 60 &&
                      document.documentElement.scrollWidth === innerWidth;
                """), width
            b.call('POST', '/goog/cdp/execute', {'cmd': 'Emulation.setDeviceMetricsOverride',
                   'params': {'width': 640, 'height': 480, 'deviceScaleFactor': 1, 'mobile': False}})
            if i == 1:
                for duplicate in (names[0], names[0].swapcase(), names[0].replace('F','Ｆ')):
                    submit(b, duplicate)
                    b.wait_js("document.querySelector('#status').textContent.includes('name is taken') && !document.querySelector('#join button').disabled")
                    b.evaluate("document.querySelector('#status').textContent = ''")
            if args.tcp:
                b.evaluate("document.querySelector('#tcp').checked = true")
            submit(b, name)
            try:
                b.wait_js("window.image && !document.querySelector('#aboard').hidden")
            except Exception:
                print('join status', b.evaluate("return document.querySelector('#status').textContent"), flush=True)
                raise
            b.evaluate("document.querySelector('.fs-gear').click()")
            assert b.evaluate("return document.querySelector('.fs-captain dd').textContent") == name
            b.evaluate("document.querySelector('.fs-close').click()")
            browsers.append(b)
            print('joined', name, b.evaluate('return image.ship'), flush=True)
        ships = []
        for b in browsers:
            b.wait_js("window.image?.captains.filter(c => c.attached).length === 3")
            seen = b.evaluate('return image.captains.filter(c => c.attached).map(c => c.name)')
            assert sorted(seen) == sorted(names), seen
            try:
                streams = b.guest("""
                    const first = new Map();
                    while (true) {
                      const tracks = await decoded();
                      if (tracks.length === 2 && tracks.every(([ssrc,n]) => first.has(ssrc) && n > first.get(ssrc))) return tracks;
                      for (const [ssrc,n] of tracks) if (!first.has(ssrc)) first.set(ssrc,n);
                      await new Promise(r => setTimeout(r,250));
                    }
                """)
            except Exception:
                for peer in browsers:
                    print(peer.evaluate("return [document.querySelector('#status').textContent,document.querySelector('#media-state').textContent,document.querySelector('#guest').textContent,peers.map(p=>[p.connectionState,p.signalingState])]"), flush=True)
                raise
            identity = b.evaluate('return [image.ship,image.generation]')
            ships.append(identity)
            print(json.dumps({'ship':identity[0], 'roster':seen, 'decoders':streams}), flush=True)
        for b in browsers:
            b.go(args.origin + '/licenses')
        print('RESTART', flush=True)
        if input().strip() != 'READY':
            raise RuntimeError('Restart confirmation missing')
        for i,b in enumerate(browsers):
            b.go(args.origin)
            if i < 2:
                b.wait_js('window.image && !document.querySelector("#aboard").hidden')
                ship, gen = b.evaluate('return [image.ship,image.generation]')
                assert ship == ships[i][0] and int(gen) > int(ships[i][1])
        browsers[2].wait_js('document.querySelector("#status").textContent.includes("Ocean full, 0 ahead")')
        # Release the first seat through the production close operation.
        browsers[0].guest("""const reply=await fetch('/ocean/session', {method:'POST',headers:{
            'Content-Type':'application/json', Authorization:'Bearer '+localStorage.getItem('fleet-device')},
            body:JSON.stringify({Close:image.generation})}); if(!reply.ok)throw Error(reply.status)""")
        browsers[0].go(args.origin + '/licenses')
        browsers[2].wait_js('window.image && !document.querySelector("#aboard").hidden')
        ship, gen = browsers[2].evaluate('return [image.ship,image.generation]')
        assert ship == ships[2][0] and int(gen) > int(ships[2][1])
        print('Three durable ships recovered. The queued captain entered after a seat opened.',flush=True)


if __name__ == '__main__':
    main()
