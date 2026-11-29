"""Measure the serviced world tick rate with active HTTP helms and snapshots."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
import http.client
import json
import secrets
import statistics
import time
from urllib.parse import urlsplit


class Captain:
    def __init__(self, endpoint, origin):
        self.http = http.client.HTTPConnection(endpoint.netloc, timeout=15)
        self.headers = {"Authorization": "Bearer " + secrets.token_hex(32), "Origin": origin,
                        "Content-Type": "application/json"}
        self.sequence = 0
        self.generation = None

    def call(self, packet):
        self.http.request("POST", "/ocean/session", json.dumps(packet), self.headers)
        reply = self.http.getresponse()
        body = reply.read()
        if reply.status != 200:
            raise RuntimeError(f"HTTP {reply.status}, queue ahead {reply.getheader('Ocean-Queue-Ahead')}")
        return json.loads(body)

    def open(self, name):
        frame = self.call({"Open": name})
        self.generation = frame["generation"]

    def close(self):
        try:
            if self.generation is not None:
                self.call({"Close": self.generation})
        finally:
            self.http.close()

    def steer(self, turn):
        self.sequence += 1
        return self.call({"Intent": [self.generation, str(self.sequence),
                          {"Steer": {"turn": turn, "sheet": -1, "anchored": False}}]})

    def sample(self, ships, seconds):
        first = self.steer(1)
        assert len(first["fleet"]) == ships
        start = time.monotonic()
        now = start
        next_helm = start + 1
        queries = 0
        while now - start < seconds:
            if now >= next_helm:
                last = self.steer(1 if self.sequence % 2 == 0 else -1)
                next_helm += 1
            else:
                last = self.call({"Snapshot": self.generation})
            assert len(last["fleet"]) == ships and all(c["attached"] for c in last["captains"])
            queries += 1
            now = time.monotonic()
            if now - start < seconds:
                time.sleep(.1)
        elapsed = now - start
        ticks = int(last["tick"]) - int(first["tick"])
        return {"ticks": ticks, "seconds": round(elapsed, 3), "hz": round(ticks / elapsed, 3),
                "queries": queries}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("endpoint")
    p.add_argument("--origin", required=True)
    p.add_argument("--counts", nargs="+", type=int, required=True)
    p.add_argument("--seconds", type=int, default=20)
    args = p.parse_args()
    with ExitStack() as stack, ThreadPoolExecutor(max_workers=max(args.counts)) as pool:
        fleet = []
        for count in args.counts:
            while len(fleet) < count:
                c = Captain(urlsplit(args.endpoint), args.origin)
                stack.callback(c.close)
                c.open("Sounding " + secrets.token_hex(4))
                fleet.append(c)
            time.sleep(.5)
            results = list(pool.map(lambda c: c.sample(count, args.seconds), fleet))
            print(json.dumps({"ships": count, "median_hz": statistics.median(r["hz"] for r in results),
                              "captains": results}), flush=True)


if __name__ == "__main__":
    main()
