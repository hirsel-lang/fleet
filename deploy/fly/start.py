"""Start the Ocean, SFU, gateway and HTTPS reverse proxy."""
import ipaddress
import os
from pathlib import Path
import pwd
import re
import selectors
import signal
import socket
import subprocess
import sys
import time

from install import provision as prepare_measurement


def terminate(processes):
    for process in reversed(processes):
        process.terminate()
    for process in reversed(processes):
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


# Ocean preserves Runner's diagnostic and uses this status only for NotCurrent(Active).
NEEDS_INSTALL = 78

# The machine's internal topology. nginx.conf names the same loopback ports, and
# fly.toml publishes the TURN and media ports.
OCEAN = "127.0.0.1:18004"
SFU = "127.0.0.1:18005"
HARBOUR_PORT = "8082"
MEDIA_PORT = "17810"
TURN_PORT = "13478"


class InstallRefused(Exception):
    pass


def start_ocean(start, remove, stopping, origin):
    def open_ocean():
        ocean = start(["bin/ocean", "--listen", OCEAN, "--origin", origin], native_user=True)
        while (status := ocean.poll()) is None and not stopping():
            try:
                with socket.create_connection(("127.0.0.1", int(OCEAN.rsplit(":", 1)[1])), timeout=0.1):
                    return ocean, None
            except OSError:
                time.sleep(0.05)
        return ocean, status

    ocean, status = open_ocean()
    if status != NEEDS_INSTALL or stopping():
        return ocean, status

    remove(ocean)
    print("Ocean release changed. Running bin/ocean --hirsel-install.", flush=True)
    installer = start(["bin/ocean", "--listen", OCEAN, "--origin", origin, "--hirsel-install"],
                      native_user=True)
    status = installer.wait()
    remove(installer)
    if stopping():
        return installer, status
    if status:
        raise InstallRefused(f"Ocean standalone install refused with exit {status}")
    print("Ocean standalone install completed. Opening the installed release.", flush=True)
    return open_ocean()


def main():
    os.umask(0o077)
    if sys.argv[1:]:
        sys.exit("usage: start.py")
    host = os.environ.get("PUBLIC_HOST", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,252}", host):
        sys.exit("PUBLIC_HOST must be a DNS name")
    try:
        advertise = ipaddress.IPv4Address(os.environ.get("PUBLIC_IPV4", ""))
    except ipaddress.AddressValueError:
        sys.exit("PUBLIC_IPV4 must be the dedicated Fly IPv4")
    if not advertise.is_global:
        sys.exit("PUBLIC_IPV4 must be a public address")
    origin = "https://" + host
    if origin != "https://fleet.hirsel.ai":
        sys.exit("PUBLIC_HOST must be fleet.hirsel.ai")
    if any(not os.environ.get(name) for name in ("BOAT_CLIENT_ID", "BOAT_CLIENT_SECRET")):
        sys.exit("Boat OAuth credentials are missing")
    media = [socket.gethostbyname("fly-global-services"), str(advertise), "0.0.0.0"]

    store = Path("ocean-volume")
    if not store.is_mount():
        sys.exit("the ocean-volume mount is required")
    fleet = pwd.getpwnam("fleet")
    os.chown(store, fleet.pw_uid, fleet.pw_gid)
    store.chmod(0o700)

    config = Path("ocean-config")
    os.chown(config, fleet.pw_uid, fleet.pw_gid)
    config.chmod(0o700)
    prepare_measurement(config, fleet)

    stopping = False
    processes = {}

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
        for process in reversed(processes):
            process.terminate()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with selectors.DefaultSelector() as watch:
        def start(command, native_user=False, gateway_only=False):
            env = {"PATH": os.defpath}
            if gateway_only:
                env.update({name: os.environ[name] for name in ("BOAT_CLIENT_ID", "BOAT_CLIENT_SECRET")})
            process = subprocess.Popen(
                command, env=env,
                user=fleet.pw_uid if native_user else None,
                group=fleet.pw_gid if native_user else None,
            )
            processes[process] = None
            fd = os.pidfd_open(process.pid)
            try:
                watch.register(fd, selectors.EVENT_READ, process)
            except OSError:
                os.close(fd)
                raise
            processes[process] = fd
            if stopping:
                process.terminate()
            return process

        def remove(process):
            fd = processes.pop(process)
            if fd is not None:
                watch.unregister(fd)
                os.close(fd)

        try:
            try:
                ocean, status = start_ocean(start, remove, lambda: stopping, origin)
            except InstallRefused as error:
                # Fly's on-failure policy must not retry an explicit install refusal.
                print(error, file=sys.stderr, flush=True)
                return 0
            if stopping:
                return 0
            if status is not None:
                print(f"{ocean.args[0]} exited with status {status}", file=sys.stderr)
                return 1
            start(["bin/sfu", SFU, *media, MEDIA_PORT, TURN_PORT, "--origin", origin], native_user=True)
            start(["/opt/hirsel/hirsel", "launcher", "run", "bin/harbour", "--", HARBOUR_PORT, OCEAN, SFU,
                   "--origin", origin],
                  native_user=True, gateway_only=True)
            start(["/usr/sbin/nginx", "-c", "/etc/nginx/fleet.conf", "-g", "daemon off;"])
            exited = watch.select()
            if not stopping:
                process = exited[0][0].data
                print(f"{process.args[0]} exited with status {process.wait()}", file=sys.stderr)
                return 1
        finally:
            terminate(list(processes))
            for process in list(processes):
                remove(process)
    return 0


if __name__ == "__main__":
    sys.exit(main())
