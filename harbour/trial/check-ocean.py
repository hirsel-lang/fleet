"""Check the public name flow, incoming decoders, the full-ocean queue and restart on the game URL.

One captain more than the ocean seats waits in line and enters when a seat opens. After
RESTART, the controller restarts the ocean with the same Store and replies READY on stdin.
"""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import secrets
import sys
import re
import tempfile

from browser import Chrome, start
from room_browser import OBSERVE_ROOM


ROUTE = Path(__file__).resolve().parents[1] / 'ocean/route.hirsel'
CAPACITY = int(re.search(r'pub const CAPACITY: u64 = (\d+)', ROUTE.read_text())[1])

OBSERVE = """
window.peers = [];
window.RTCPeerConnection = class extends RTCPeerConnection {
  constructor(config) { super(config); peers.push(this); }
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
        document.querySelector('#rename').requestSubmit();
    """, name)


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for option in ('origin', 'chrome', 'chromedriver'):
        p.add_argument('--' + option, required=True)
    p.add_argument('--chrome-arg', action='append', default=[])
    p.add_argument('--tcp', action='store_true')
    args = p.parse_args()
    suffix = secrets.token_hex(3)
    places = ['Fjord', 'Delta', 'Sound', 'Bight', 'Skerry', 'Inlet', 'Firth', 'Strait', 'Haven']
    names = [place + ' ' + suffix for place in places[:CAPACITY + 1]]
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
            b.guest(OBSERVE_ROOM)
            b.wait_js("document.querySelector('#rename') && document.querySelector('#name')")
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
                    b.wait_js("document.querySelector('#rename-error').textContent.includes('name is taken') && !document.querySelector('#rename button').disabled")
                    b.evaluate("document.querySelector('#status').textContent = ''")
            if args.tcp:
                b.evaluate("document.querySelector('#tcp').checked = true")
            submit(b, name)
            browsers.append(b)
            if i == CAPACITY:
                break
            try:
                b.wait_js("window.image && document.querySelector('#captain').textContent !== 'Joining the ocean…'")
            except Exception:
                print('join status', b.evaluate("return document.querySelector('#status').textContent"), flush=True)
                raise
            b.evaluate("document.querySelector('.fs-gear').click()")
            assert b.evaluate("return document.querySelector('.fs-captain dd').textContent") == name
            b.evaluate("document.querySelector('.fs-close').click()")
            print('joined', name, b.evaluate('return image.ship'), flush=True)
        # One more than the ocean seats: the last captain is told it is first in line.
        last = browsers[CAPACITY]
        last.wait_js('document.querySelector("#status").textContent.includes("Ocean full · 0 ahead")')
        assert last.evaluate("return window.image") is None
        # Release the first seat through the production close operation.
        browsers[0].guest("await session.close()")
        browsers[0].go(args.origin + '/blank.html')
        last.wait_js("window.image && document.querySelector('#captain').textContent !== 'Joining the ocean…'")
        print('The waiting captain entered after a seat opened.', flush=True)
        sailing = browsers[1:]
        ships = []
        for b in sailing:
            b.wait_js(f"window.image?.captains.filter(c => c.attached).length === {CAPACITY}")
            seen = b.evaluate('return image.captains.filter(c => c.attached).map(c => c.name)')
            assert sorted(seen) == sorted(names[1:]), seen
            streams = b.guest("return decoded()")
            assert streams == [], "unsigned guest profiles received an unpaired desktop"
            identity = b.evaluate('return [image.ship,image.generation]')
            ships.append(identity)
            print(json.dumps({'ship':identity[0], 'roster':seen, 'decoders':streams}), flush=True)
        for b in sailing:
            b.go(args.origin + '/blank.html')
        print('RESTART', flush=True)
        if input().strip() != 'READY':
            raise RuntimeError('Restart confirmation missing')
        for i, b in enumerate(sailing):
            b.go(args.origin)
            b.guest(OBSERVE_ROOM)
            b.evaluate("document.querySelector('#reconnect').click()")
            b.wait_js('window.image && document.querySelector("#captain").textContent !== "Joining the ocean…"')
            ship, gen = b.evaluate('return [image.ship,image.generation]')
            assert ship == ships[i][0] and int(gen) > int(ships[i][1])
        print(f'{CAPACITY} durable ships recovered.', flush=True)


if __name__ == '__main__':
    main()
