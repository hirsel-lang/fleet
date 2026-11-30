"""Measure authoritative Room ticks with several active helms in one Chromium."""
import argparse
from contextlib import ExitStack
import json
from pathlib import Path
import statistics
import sys
import tempfile

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "vm"))
from check import Chrome, start


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("origin")
    p.add_argument("--counts", nargs="+", type=int, required=True)
    p.add_argument("--seconds", type=int, default=20)
    chrome = Path.home() / ".local/share/hirsel-browser/current"
    p.add_argument("--chrome", default=str(chrome / "chrome"))
    p.add_argument("--chromedriver", default=str(chrome / "chromedriver"))
    p.add_argument("--chrome-arg", action="append", default=[])
    args = p.parse_args()
    with tempfile.TemporaryDirectory() as scratch, ExitStack() as stack:
        path = Path(scratch)
        driver = stack.enter_context(start([args.chromedriver, "--port=0"], path / "driver.log",
                                           r"started successfully on port (\d+)"))
        # Profiles isolate the SDK's durable caller storage. Only the SDK loads in each tab.
        browsers = []
        for count in args.counts:
            while len(browsers) < count:
                b = Chrome(driver, args, path, path / str(len(browsers)), netlog=False)
                stack.callback(b.quit)
                b.go(args.origin + "/licenses")
                b.guest("""const {HarbourSession} = await import('/net/session.js');
                    const name = 'Sounding ' + crypto.randomUUID().slice(0, 8);
                    window.session = await HarbourSession.open({name});
                """)
                b.call("POST", "/timeouts", {"script": 1000 * (args.seconds + 15)})
                browsers.append(b)
            for b in browsers:
                b.evaluate("""const [ships, seconds] = arguments;
                    window.sample = (async () => {
                      const steer = turn => session.intent({Steer: {turn, sheet:-1, anchored:false}});
                      const first = await steer(1), start = performance.now();
                      let turn = -1, updates = 0, badRoster = false;
                      const check = frame => frame.fleet.length === ships && frame.captains.every(c => c.attached);
                      if (!check(first)) throw Error('Wrong initial roster');
                      session.onFrame = frame => {
                        if (!check(frame)) badRoster = true;
                        updates++;
                      };
                      while (performance.now() - start < seconds * 1000) {
                        await new Promise(resolve => setTimeout(resolve, 1000));
                        await steer(turn);
                        turn = -turn;
                      }
                      if (badRoster) throw Error('Captain roster changed');
                      const elapsed = (performance.now() - start) / 1000;
                      const ticks = Number(BigInt(session.prediction.current.tick) - BigInt(first.tick));
                      return {ticks, seconds: elapsed, hz: ticks / elapsed, updates};
                    })();
                """, count, args.seconds)
            results = [b.guest("return sample") for b in browsers]
            print(json.dumps({"ships": count, "median_hz": statistics.median(r["hz"] for r in results),
                              "captains": results}), flush=True)


if __name__ == "__main__":
    main()
