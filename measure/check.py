"""Drive the captain measurement page through one complete software-GL run on an isolated harbour."""
import json
import os
import pwd
from contextlib import ExitStack
from pathlib import Path
import subprocess
import shutil
import sys
import tempfile
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
from install import provision as prepare_measurement, write_private
from report import verify
sys.path.insert(0, str(ROOT / "harbour/trial"))
from room_browser import edge
sys.path.insert(0, str(ROOT / 'vm'))
# The browser runner shares this file's basename. Import it by its path.
import importlib.util
spec = importlib.util.spec_from_file_location('vm_browser', ROOT / 'vm/check.py')
browser = importlib.util.module_from_spec(spec)
spec.loader.exec_module(browser)


def instrument_receiver_failure(private):
    script = private / 'measure.js'
    source = script.read_text()
    failure = "throw Error('Missing live VP8 tier for ship ' + w.sail.ship);"
    assert source.count(failure) == 1
    diagnostic = """{
      const expectedWidth = widths[requested.get(w.sail.ship)];
      const codec = reports.get(row?.codecId)?.mimeType?.toLowerCase();
      const conditions = {
        inboundRtp: Boolean(row), painted: Boolean(w.last), fresh: !w.stale,
        video: Boolean(w.video), width: w.canvas?.width === expectedWidth,
        vp8: codec === 'video/vp8',
      };
      const detail = {
        failed: Object.keys(conditions).filter(name => !conditions[name]),
        expectedSsrc: w.binding?.source.primary, mid: w.binding?.mid,
        inboundSsrcs: [...reports.values()].filter(row => row.type === 'inbound-rtp').map(row => row.ssrc),
        expectedWidth, width: w.canvas?.width, tier: w.tier, codec,
        framesDecoded: row?.framesDecoded, readyState: w.video?.readyState,
        muted: w.video?.srcObject?.getVideoTracks()[0]?.muted,
      };
      throw Error('Missing live VP8 tier for ship ' + w.sail.ship + ' ' + JSON.stringify(detail));
    }"""
    write_private(script, source.replace(failure, diagnostic).encode(), None)


def main():
    os.umask(0o077)
    config = ROOT / 'ocean-config'
    config.mkdir(exist_ok=True)
    volume = ROOT / 'ocean-volume'
    volume.mkdir(exist_ok=True)
    if any(config.iterdir()) or any(volume.iterdir()):
        raise RuntimeError('The ending check requires an empty isolated harbour')
    evidence = ROOT / 'evidence'
    evidence.mkdir(exist_ok=True)
    chrome = Path.home() / '.local/share/hirsel-browser/current'
    with tempfile.TemporaryDirectory() as tmp, ExitStack() as services:
        tmp = Path(tmp)
        prepare_measurement(config, pwd.getpwuid(os.getuid()), origin='http://127.0.0.1:8080')
        private = volume / 'harbour-private'
        instrument_receiver_failure(private)
        port = services.enter_context(browser.start([str(ROOT / '.local/harbour'), '0'], evidence / 'harbour.log', r'^LISTEN 127\.0\.0\.1:(\d+)$'))
        origin = services.enter_context(edge(port, 8080))
        ocean = subprocess.Popen([ROOT / '.local/ocean'], cwd=ROOT, stdout=subprocess.DEVNULL)
        def stop():
            if ocean.poll() is None:
                comm = subprocess.check_output(['ps', '-o', 'comm=', '-p', str(ocean.pid)], text=True).strip()
                if comm != 'ocean':
                    raise RuntimeError('Unexpected ocean process')
                ocean.terminate()
            ocean.wait()
        services.callback(stop)
        browser.wait_listener(ocean, 18004)
        services.enter_context(browser.start([str(ROOT / '.local/sfu'), '--origin', origin,
            '127.0.0.1', '127.0.0.1', '127.0.0.1'], tmp / 'sfu.log', r'^turn listening (\d+)$'))
        driver = services.enter_context(browser.start([str(chrome / 'chromedriver'), '--port=0'], tmp / 'driver.log', r'started successfully on port (\d+)'))
        options = SimpleNamespace(chrome=str(chrome / 'chrome'), chrome_arg=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required'])
        c = browser.Chrome(driver, options, tmp, tmp / 'profile', netlog=False)
        services.callback(c.quit)
        c.call('POST', '/timeouts', {'script': 360000})
        c.go(origin + '/net/session.js')
        refusals = c.guest("""return await Promise.all(['/measure','/measure/run.js','/measure/setup'].map(async u => (await fetch(u)).status))""")
        assert refusals == [403] * 3, refusals
        c.guest("""const {HarbourSession} = await import('/net/session.js');
            const session = await HarbourSession.open({name:'Visitor'});
            const seat = await session.media('0', {Join: [false, 'Desktop']});
            await session.media(seat.admission, 'Leave');
            await session.close();""")
        allowed = c.guest("""return (await (await fetch('/measure/setup')).json()).captain""")
        assert allowed == 'Visitor', allowed
        tampered = c.guest("""const {run} = await (await fetch('/measure/setup')).json();
            return (await fetch('/measure/result', {method:'POST', body:'{}',headers:{'X-Measure-Run':run,'X-Measure-Signature':'0'.repeat(64)}})).status""")
        assert tampered == 403
        # Exercise a capped class on this disposable server. This fixture is never
        # included in the signed measurements or hardware report.
        fixture = private / 'measure-results' / 'phone-1-admission-fixture.json'
        fixture.write_text(json.dumps({'scope':'phone', 'device':'phone', 'captain':'Sam', 'cap':1, 'details':'{}'}))
        other = private / 'measure-results' / 'phone-0-nonreference-fixture.json'
        other.write_text(json.dumps({'scope':'phone', 'device':'phone', 'captain':'Visitor', 'cap':0, 'details':'{}'}))
        try:
            admission = c.guest("""
              const {HarbourSession} = await import('/net/session.js');
              const s = await HarbourSession.open({cookies:'omit'});
              let seat;
              const pc = new RTCPeerConnection();
              const codecs = RTCRtpReceiver.getCapabilities('video').codecs.filter(
                c => ['video/vp8','video/rtx'].includes(c.mimeType.toLowerCase()));
              try {
                let over = 0;
                seat = await s.media('0',{Join:[false,'Measurement']});
                const measurement = seat.limit;
                await s.media(seat.admission,'Leave');
                seat = await s.media('0',{Join:[false,'Desktop']});
                const desktop = seat.limit;
                await s.media(seat.admission,'Leave');
                seat = await s.media('0',{Join:[false,'Phone']});
                for (let i = 0; i < 2; i++) pc.addTransceiver('video',{direction:'recvonly'}).setCodecPreferences(codecs);
                await pc.setLocalDescription(await pc.createOffer());
                try { await s.media(seat.admission, {Offer:['1', pc.localDescription.sdp]}); }
                catch (e) { over = e.status; }
                return {desktop, phone:seat.limit, over, measurement};
              } finally {
                pc.close();
                if (seat) await s.media(seat.admission,'Leave');
                await s.close();
              }""")
            assert admission == {'desktop': 8, 'phone': 1, 'over': 422, 'measurement': 8}, admission
            (evidence / 'admission-fixture.json').write_text(json.dumps(admission))
        finally:
            fixture.unlink()
            other.unlink()
        c.go(origin + '/measure')
        state = c.evaluate("""const done = arguments[0], status = document.querySelector('#status');
            if (!status) return done(document.body.innerText.slice(0,100));
            const finish = () => {
              if (/^(Result saved|Measurement stopped)/.test(status.textContent)) {
                observer.disconnect(); done(status.textContent);
              }
            };
            const observer = new MutationObserver(finish);
            observer.observe(status, {childList:true, subtree:true}); finish();""", asynchronous=True)
        print('Page:', state, flush=True)
        assert state == 'Result saved', state
        files = list((private / 'measure-results').glob('*.json'))
        assert len(files) == 1
        record = verify(files[0], (private / 'measure.key').read_bytes())
        scope, cap, run, details, name = record
        assert name == "Visitor"
        assert scope == 'PROXY'
        line = c.evaluate("return document.querySelector('#result').textContent")
        assert run in line
        (evidence / 'receipt.json').write_text(json.dumps({'line': line, 'unclaimed': refusals, 'tampered': tampered, 'details': details}, indent=2))
        docs = evidence / 'device-caps.md'
        subprocess.run([sys.executable, HERE / 'report.py', private, '--output', docs], check=True)
        assert run not in docs.read_text()
        # Production provisions references read-only. Replace the test reference
        # list as its owner, retaining those permissions on the new file.
        with tempfile.NamedTemporaryFile(dir=private, delete=False) as refs:
            os.fchmod(refs.fileno(), 0o400)
            refs.write(b'["Visitor"]')
        os.replace(refs.name, private / 'measure-references.json')
        subprocess.run([sys.executable, HERE / 'report.py', private, '--output', docs], check=True)
        assert run in docs.read_text()
        shutil.copyfile(files[0], evidence / files[0].name)
        print(line, flush=True)


if __name__ == '__main__':
    main()
