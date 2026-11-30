"""The real guest media suite: one Boat sandbox publishes its desktop to a public harbour.

The host runs the ocean and SFU dev Places (advertising the public address), the
test-only harbour entry, a TLS edge on :8443 and two sandboxed Chrome captains
(owner and stranger). One Boat sandbox, created with the scoped key through
boat_real.hirsel, bootstraps the hash-pinned guest helper with the fixed exec,
pairs, and runs two headless viewers (direct and TURN/TCP) against its own
publication while the owner drives input. The sandbox is deleted and the
deletion operation awaited before the suite returns.

The key is reached only as the fixture entry's Secret grant. Evidence holds
sandbox and operation ids, statuses and colour timelines, never the key, desktop
URLs, tickets, device credentials or session ids.
"""
import base64
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import time
import uuid
from contextlib import ExitStack
from pathlib import Path

import boat_media as m

KEY = "/home/sam/.config/hirsel/boat-fleet.key"
PUBLIC_IP = os.environ.get("FLEET_PUBLIC_IP", "188.40.230.165")
INGRESS = ("8443/tcp", "17810/udp", "13478/tcp", "13478/udp")
VM_CA = "/tmp/fleet-ca.pem"
NET = ("Net=Resolve boat.dev;Connect 0.0.0.0/0 443-443 public;Connect ::/0 443-443 public;"
       "Tls boat.dev 443-443 System")
SFU_LOCAL = ('Literal("http://localhost:8080"), Literal("127.0.0.1"), Literal("127.0.0.1"),\n'
             '                Literal("127.0.0.1")')


class Boat:
    """boat_real.hirsel in a throwaway package beside the launcher's Boat client."""

    def __init__(self, work, evidence):
        self.package = work / "realpkg"
        self.assets = work / "assets"
        self.assets.mkdir()
        self.log = (evidence / "boat.log").open("a", buffering=1)
        if self.package.exists():
            shutil.rmtree(self.package)
        self.package.mkdir()
        shutil.copy(m.ROOT / "harbour/trial/boat_real.hirsel", self.package / "real.hirsel")
        shutil.copy(m.ROOT / "harbour/trial/boat_scoped.hirsel", self.package / "boat.hirsel")
        shutil.copy(m.ROOT / "harbour/boat_api/oauth.hirsel", self.package / "oauth.hirsel")
        (self.package / "hirsel.hcfg").write_text("""pkg_v1.Package(
    name: "hirsel.ai/fleet/boat_real",
    version: "1.0.0",
    charge: ChargeV1,
    sources: [("real.hirsel", "main"), ("boat.hirsel", "boat_api"), ("oauth.hirsel", "oauth")],
    dependencies: [
        ("std", Toolchain(package: "std", major: 1, authority: [])),
    ],
)
""")

    def __call__(self, *argv, timeout=420):
        # FLEET_BOAT_PREFIX runs the Boat client elsewhere, e.g. in the host network namespace.
        command = [*os.environ.get("FLEET_BOAT_PREFIX", "").split(), m.HIRSEL, "run",
                   str(self.package), "--entry",
                   "hirsel.ai/fleet/boat_real@1/main/real", "--dir", str(self.assets),
                   "--grant", NET, "--grant", "Clock", "--grant", "Tasks", "--grant", "Stdout",
                   "--grant", f"Secret:api_key=file:{KEY} to boat.dev", "--", *argv]
        done = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
        out = done.stdout.strip()
        self.log.write(f"$ boat {' '.join(argv[:1] + tuple(a for a in argv[1:2]))} -> "
                       f"{done.returncode}\n")
        if done.returncode and not out:
            self.log.write(done.stderr[-600:] + "\n")
        return done.returncode, out

    def exec(self, sandbox, name, script, seconds):
        (self.assets / name).write_text(script)
        code, out = self(("exec"), sandbox, name, str(seconds), timeout=seconds + 120)
        try:
            reply = json.loads(out.splitlines()[-1])
        except (ValueError, IndexError):
            raise m.Failed(f"exec {name}: no reply ({code})")
        self.log.write(f"exec {name}: exit {reply.get('exitCode')}\n")
        return reply


def heredoc(path, data):
    return (f"base64 -d > {path} <<'FLEET'\n" + base64.b64encode(data).decode() + "\nFLEET\n")


def ingress(action):
    """Temporary IPv4 test ingress for the sandbox, removed when the suite ends.

    FLEET_PUBLIC_NET names a script taking up|down for hosts that route the suite
    ports some other way (for example into a network namespace)."""
    if script := os.environ.get("FLEET_PUBLIC_NET"):
        subprocess.run([script, "up" if action == "add" else "down"], check=action == "add")
        return
    for rule in INGRESS:
        verb = ["allow", rule] if action == "add" else ["delete", "allow", rule]
        subprocess.run(["sudo", "-n", "ufw", *verb], check=False, capture_output=True)


def run(args, evidence):
    results = []
    deadline = time.monotonic() + args.wait_host
    while True:
        load, available = m.host_ready()
        if load < 24 and available >= 25 << 30:
            break
        if time.monotonic() > deadline:
            raise m.Failed(f"host busy: load1 {load:.1f}, MemAvailable {available >> 30} GiB")
        time.sleep(15)
    origin = f"https://{PUBLIC_IP}:{m.EDGE_PORT}"
    m.ORIGIN = origin
    work = Path(os.environ.get("TMPDIR", "/tmp")) / f"boat-real-{os.getpid()}"
    work.mkdir(parents=True)
    ca, cert, key, spki = m.tls(work, PUBLIC_IP)
    boat = Boat(work, evidence)
    counts = {"intended": 1, "created": 0, "deleted": 0, "remaining": 0}

    code, out = boat("scope")
    (evidence / "boat-scope.txt").write_text(out + "\n")
    scope = dict(line.split(" ", 1) for line in out.splitlines() if " " in line)
    m.law(results, "Boat scope allows account and limits", scope.get("account") == "allowed" and
          scope.get("preflight") == "allowed", scope)
    m.law(results, "Boat scope refuses administration",
          scope.get("administration", "").startswith("error 40"), scope)

    state = m.ROOT / ".local/captain"
    shutil.rmtree(state, ignore_errors=True)
    for name in ("ocean-config", "ocean-volume"):
        (state / name).mkdir(parents=True)
    subprocess.run([sys.executable, "-B", "measure/install.py", str(state), origin], cwd=m.ROOT,
                   check=True)
    env = dict(os.environ, PATH=str(Path(shutil.which(m.HIRSEL)).parent) + ":/usr/bin:/bin")
    manifest = m.ROOT / "hirsel.hcfg"
    original = manifest.read_text()
    if SFU_LOCAL not in original:
        raise m.Failed("root dev SFU arguments changed; update boat_real.SFU_LOCAL")
    (work / "hirsel.hcfg.orig").write_text(original)
    helper_sha = hashlib.sha256((m.ROOT / "web/guest/desktop.py").read_bytes()).hexdigest()
    sandbox = None
    with ExitStack() as stack:
        # The SFU must advertise the public address for an off-host publisher.
        manifest.write_text(original.replace(SFU_LOCAL, (
            'Literal("http://localhost:8080"), Literal("0.0.0.0"), '
            f'Literal("{PUBLIC_IP}"),\n                Literal("0.0.0.0")')))
        stack.callback(manifest.write_text, original)
        stack.enter_context(m.service([m.HIRSEL, "dev", ".", "--member", "harbour/ocean", "--member", "harbour/sfu", "--fresh"], evidence / "dev.log",
                                      r"hirsel dev harbour/sfu: (Activated)", env=env,
                                      names=("hirsel",)))
        ports = stack.enter_context(m.service(m.harbour_command(m.gateway_fixture(work / "fixture", capture=True)),
                                              evidence / "harbour.log", m.HARBOUR_READY, env=env,
                                              names=("hirsel", "program")))
        edge = m.Edge(cert, key, int(ports[0]), bind="0.0.0.0", helper=m.ROOT / "web/guest/desktop.py")
        edge.start()
        stack.callback(edge.close)
        fixture = m.Fixture(int(ports[1]))
        ingress("add")
        stack.callback(ingress, "remove")

        scope_unit = f"hirsel-8029-browsers-{os.getpid()}"
        driver = stack.enter_context(m.service(
            ["systemd-run", "--user", "--scope", "--quiet", f"--unit={scope_unit}",
             "-p", "CPUQuota=1600%", "-p", "MemoryMax=12G", str(args.chromedriver), "--port=0"],
            evidence / "driver.log", r"started successfully on port (\d+)",
            names=("chromedriver",)))
        stack.callback(subprocess.run, ["systemctl", "--user", "stop", scope_unit + ".scope"],
                       check=False, capture_output=True)
        browsers = {}
        for name in ("owner", "stranger"):
            c = m.Chrome(driver[0], args.chrome, work / ("profile-" + name), [], spki)
            stack.callback(c.quit)
            browsers[name] = c
        captains = {n: m.join(c, f"real-{n}{os.getpid() % 1000}", False) for n, c in browsers.items()}
        sessions = {n: secrets.token_hex(16) for n in browsers}
        members = {n: m.member(fixture, captains[n]["device"], sessions[n]) for n in browsers}

        run_id = str(uuid.uuid4())
        idem = str(uuid.uuid4())
        (evidence / "run.json").write_text(json.dumps({"run": run_id, "idempotency": idem,
                                                        "intended": 1}) + "\n")
        code, out = boat("create", run_id, idem)
        if "create error network" in out:
            code, out = boat("create", run_id, idem)
        if out.startswith("created "):
            sandbox = out.split()[1]
            counts["created"] = 1
            (evidence / "run.json").write_text(json.dumps({"run": run_id, "idempotency": idem,
                                                            "intended": 1, "sandbox": sandbox}) + "\n")

            def remove():
                code, out = boat("delete", sandbox, timeout=900)
                if out.startswith("deleted "):
                    counts["deleted"] = 1
                code, gone = boat("state", sandbox)
                counts["remaining"] = 0 if "error 404" in gone else 1
                (evidence / "delete.txt").write_text(f"{out}\nstate {gone}\n")
            stack.callback(remove)
        else:
            m.law(results, "one sandbox created", False, {"reply": out or f"exit {code}"})
            if "quota" in out:
                print("INCOMPLETE real check: Boat quota refused the create", flush=True)
        if sandbox:
            qualify(boat, sandbox, fixture, browsers, captains, sessions, members, spki, ca,
                    origin, helper_sha, results, evidence)
            fixture.post("retire", {"owner": captains["owner"]["device"], "publish_epoch": "1"})
    m.law(results, "sandbox deleted with nothing left", counts == {"intended": 1, "created": 1,
                                                                    "deleted": 1, "remaining": 0},
          counts)
    (evidence / "real.json").write_text(json.dumps({"laws": results, "counts": counts}, indent=2))
    failed = [r["law"] for r in results if not r["ok"]]
    print(f"real: {len(results) - len(failed)}/{len(results)} laws passed; "
          f"intended {counts['intended']} created {counts['created']} deleted {counts['deleted']} "
          f"remaining {counts['remaining']}", flush=True)
    return not failed


def qualify(boat, sandbox, fixture, browsers, captains, sessions, members, spki, ca, origin,
            helper_sha, results, evidence):
    code, out = boat("ready", sandbox, timeout=900)
    if not out.startswith("ready "):
        raise m.Failed(f"sandbox not ready: {out}")
    code, out = boat("desktop", sandbox, timeout=300)
    m.law(results, "Boat desktop provisioned", out == "desktop ready", {"reply": out})
    probe = boat.exec(sandbox, "probe.sh", "set -u\nls /tmp/.X11-unix\n"
                      "for t in python3 curl sha256sum google-chrome-stable; do "
                      "command -v $t >/dev/null && echo has-$t; done\n", 30)
    displays = [":" + n[1:] for n in probe.get("stdout", "").split() if n[:1] == "X" and
                n[1:].isdigit()]
    (evidence / "vm-probe.txt").write_text(probe.get("stdout", ""))
    if len(displays) != 1:
        raise m.Failed(f"expected one X display on the VM: {displays}")
    display = displays[0]
    setup = ("set -eu\n" + heredoc(VM_CA, ca.read_bytes()) +
             heredoc("/tmp/boat_desk.py", (m.ROOT / "harbour/trial/boat_desk.py").read_bytes()) +
             heredoc("/tmp/boat_viewers.py",
                     (m.ROOT / "harbour/trial/boat_viewers.py").read_bytes()) +
             "rm -f /tmp/fleet-paint /tmp/fleet-desk.log; mkfifo /tmp/fleet-paint\n"
             f"DISPLAY={display} setsid nohup python3 -I /tmp/boat_desk.py {display} "
             "/tmp/fleet-desk.log /tmp/fleet-paint >/tmp/fleet-desk.out 2>&1 </dev/null &\n"
             "sleep 3; head -n 1 /tmp/fleet-desk.log\n")
    reply = boat.exec(sandbox, "setup.sh", setup, 60)
    m.law(results, "test window mapped on the guest desktop",
          reply.get("stdout", "").startswith("ready "), {"stdout": reply.get("stdout", "")[:80]})

    status, command = fixture.post("bootstrap", {"origin": origin, "helper_sha256": helper_sha,
                                                 "display": display, "ca": VM_CA})
    if status != 200:
        raise m.Failed(f"bootstrap command {status}")
    (evidence / "bootstrap.sh").write_text(command["command"] + "\n")
    reply = boat.exec(sandbox, "bootstrap.sh", command["command"], 180)
    try:
        ready = json.loads(reply.get("stdout", "").strip().splitlines()[-1])
    except (ValueError, IndexError):
        ready = {}
    m.law(results, "fixed exec fetched and verified the pinned helper",
          reply.get("exitCode") == 0 and ready.get("helper") == helper_sha,
          {"exit": reply.get("exitCode"), "helper": ready.get("helper"),
           "stderr": reply.get("stderr", "")[-200:]})
    if "ticket" not in ready:
        raise m.Failed("guest helper did not start")
    status, _ = fixture.post("pair", {"owner": captains["owner"]["device"],
                                      "session": sessions["owner"], "digest": ready["ticket"],
                                      "publish_epoch": "1", "ttl_ms": "300000"})
    m.law(results, "owner paired the Boat guest", status == 200, {"status": status})
    owner = browsers["owner"]
    owner.until("(async () => (await inbound()).frames > 0)()", 120, "owner decoded the guest")
    route = owner.js("return await inbound()")
    m.law(results, "owner self-view decodes the Boat desktop over UDP",
          route["frames"] > 0 and route["protocol"] == "udp", route)

    seconds = 150
    reply = boat.exec(sandbox, "viewers.sh",
                      f"setsid nohup python3 -I /tmp/boat_viewers.py '{origin}' '{spki}' {seconds} "
                      ">/tmp/fleet-viewers.log 2>&1 </dev/null &\necho started\n", 30)
    if "started" not in reply.get("stdout", ""):
        raise m.Failed("VM viewers did not start")
    time.sleep(45)
    target = members["owner"]
    status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                               "input_epoch": "0", "sequence": "1",
                                               "events": [{"Key": [m.KEY_A, True]}]},
                             sessions["stranger"])
    m.law(results, "stranger input refused", status == 403, {"status": status})
    status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                               "input_epoch": "1", "sequence": "1",
                                               "events": [{"Key": [m.KEY_A, True]},
                                                          {"Key": [m.KEY_A, False]}]},
                             sessions["owner"])
    m.law(results, "owner key input accepted", status == 200, {"status": status})
    time.sleep(20)
    # A paired ticket starts at input epoch 1; the key batch's input window lapsed during
    # the pause above, which resets the ticket to epoch 2 and sequence 0.
    status, _ = fixture.post("control/input", {"target": target, "publish_epoch": "1",
                                               "input_epoch": "2", "sequence": "1",
                                               "events": [{"Pointer": [32768, 32768, 0]},
                                                          {"Pointer": [32768, 32768, 1]},
                                                          {"Pointer": [32768, 32768, 0]}]},
                             sessions["owner"])
    m.law(results, "owner pointer input accepted", status == 200, {"status": status})
    owner.until("sailPixels() && ((p) => p.center[0] > 150 && p.center[1] > 120 && "
                "p.center[2] < 90)(sailPixels())", 20, "yellow frame on the owner view")
    time.sleep(120)
    reply = boat.exec(sandbox, "collect.sh", "tail -n 1 /tmp/fleet-viewers.log\n"
                      "grep -c '^key\\|^button' /tmp/fleet-desk.log || true\n"
                      "grep '^key\\|^button' /tmp/fleet-desk.log | tail -n 8\n", 30)
    lines = reply.get("stdout", "").splitlines()
    try:
        summary = json.loads(lines[0])["summary"]
    except (ValueError, IndexError, KeyError):
        summary = []
    (evidence / "vm-viewers.json").write_text(json.dumps(summary, indent=2))
    (evidence / "vm-desk-events.txt").write_text("\n".join(lines[1:]) + "\n")
    by = {("tcp" if v["tcp"] else "udp"): v for v in summary}
    udp, tcp = by.get("udp", {}), by.get("tcp", {})
    route_udp, route_tcp = udp.get("route") or {}, tcp.get("route") or {}
    m.law(results, "VM viewer decodes over direct UDP",
          route_udp.get("protocol") == "udp" and route_udp.get("candidate") != "relay" and
          (route_udp.get("codec") or "").lower() == "video/vp8", udp)
    m.law(results, "VM viewer decodes over TURN/TCP",
          (route_tcp.get("candidate"), route_tcp.get("relay")) == ("relay", "tcp"), tcp)
    m.law(results, "owner input reached remote viewers in order",
          all(v.get("colours", [])[:3] == ["green", "blue", "yellow"] for v in (udp, tcp)),
          {k: v.get("colours") for k, v in by.items()})
