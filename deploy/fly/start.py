"""Start one durable ocean and one SFU."""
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
    prepare_measurement(config, fleet, origin=origin)

    stopping = False
    native = []
    proxy = []

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
        for process in reversed(proxy + native):
            process.terminate()

    def start(command, processes, stack, native_user=False):
        process = subprocess.Popen(
            command, env={"PATH": os.defpath},
            user=fleet.pw_uid if native_user else None, group=fleet.pw_gid if native_user else None,
        )
        processes.append(process)
        if stopping:
            process.terminate()
        fd = os.pidfd_open(process.pid)
        stack.register(fd, selectors.EVENT_READ, process)
        return fd

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with selectors.DefaultSelector() as watch:
        proxy_fd = start(
            ["/usr/sbin/nginx", "-c", "/etc/nginx/fleet.conf", "-g", "daemon off;"],
            proxy, watch,
        )
        native_fds = []
        try:
            native_fds.append(start(["bin/ocean"], native, watch, native_user=True))
            native_fds.append(start(
                ["bin/sfu", "--origin", origin, *media], native, watch, native_user=True,
            ))
            native_fds.append(start(["bin/harbour"], native, watch, native_user=True))
            exited = watch.select()
            if not stopping:
                process = exited[0][0].data
                print(f"{process.args[0]} exited with status {process.wait()}", file=sys.stderr)
                return 1
        finally:
            terminate(native)
            for fd in native_fds:
                watch.unregister(fd)
                os.close(fd)
            terminate(proxy)
            os.close(proxy_fd)
    return 0


if __name__ == "__main__":
    sys.exit(main())
