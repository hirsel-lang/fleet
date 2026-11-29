"""Start one durable ocean and one SFU on a Fly Machine."""
import ipaddress
import json
import os
from pathlib import Path
import pwd
import re
import selectors
import signal
import socket
import subprocess
import sys
import tempfile

from install import provision as prepare_measurement
from invites import compact, new_key, public_jwk, sign


def write_private(config, filename, value, owner):
    path = config / filename
    path.unlink(missing_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), "wb") as file:
        file.write(value)
        os.fchown(file.fileno(), owner.pw_uid, owner.pw_gid)


def service_credentials(config, public, owner):
    with tempfile.TemporaryDirectory(dir="/run") as private:
        key = Path(private) / "service.pem"
        new_key(key)
        local = public_jwk(key)
        write_private(config, "jwks.json", compact({"keys": [*public, local]}), owner)
        for name in ("world", "sfu", "gateway"):
            audience = "ocean" if name == "world" else "fleet.media"
            token = sign(key, local["kid"], "fleet." + name, audience, 3600)
            write_private(config, name + ".jwt", token.encode(), owner)
        prepare_measurement(config, key, local["kid"], [*public, local], owner)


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
    host = os.environ.get("PUBLIC_HOST", "")
    if not re.fullmatch(r"[a-z0-9][a-z0-9.-]{0,252}", host):
        sys.exit("PUBLIC_HOST must be a DNS name")
    try:
        advertise = ipaddress.IPv4Address(os.environ.get("PUBLIC_IPV4", ""))
    except ipaddress.AddressValueError:
        sys.exit("PUBLIC_IPV4 must be the dedicated Fly IPv4")
    if not advertise.is_global:
        sys.exit("PUBLIC_IPV4 must be a public address")
    bind = socket.gethostbyname("fly-global-services")

    store = Path("ocean-volume")
    if not store.is_mount():
        sys.exit("the ocean-volume Fly mount is required")
    fleet = pwd.getpwnam("fleet")
    os.chown(store, fleet.pw_uid, fleet.pw_gid)
    store.chmod(0o700)

    config = Path("ocean-config")
    os.chown(config, fleet.pw_uid, fleet.pw_gid)
    config.chmod(0o700)
    keys = os.environ.pop("FLEET_JWKS", "")
    try:
        public = json.loads(keys)["keys"]
        if not isinstance(public, list) or not public:
            sys.exit("FLEET_JWKS must contain the public invite verification keys")
    except (ValueError, KeyError, TypeError):
        sys.exit("FLEET_JWKS must be a public JWKS")

    write_private(config, "origin", ("https://" + host).encode(), fleet)

    stopping = False
    native = []
    proxy = []

    def stop(_signum, _frame):
        nonlocal stopping
        stopping = True
        for process in reversed(proxy + native):
            process.terminate()

    def start(command, processes, stack, native_user=False, quiet=False):
        process = subprocess.Popen(
            command, env={"PATH": os.defpath},
            user=fleet.pw_uid if native_user else None, group=fleet.pw_gid if native_user else None,
            stdout=subprocess.DEVNULL if quiet else None,
            stderr=subprocess.DEVNULL if quiet else None,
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
        try:
            while not stopping:
                service_credentials(config, public, fleet)
                native_fds = []
                try:
                    native_fds.append(start(["bin/ocean"], native, watch, native_user=True))
                    # TURN can log packet contents. Report only its process exit status.
                    native_fds.append(start(
                        ["bin/sfu", bind, str(advertise), "0.0.0.0"],
                        native, watch, native_user=True, quiet=True,
                    ))
                    native_fds.append(start(["bin/harbour"], native, watch, native_user=True))
                    exited = watch.select(timeout=55 * 60)
                    if exited and not stopping:
                        process = exited[0][0].data
                        print(f"{process.args[0]} exited with status {process.wait()}", file=sys.stderr)
                        return 1
                finally:
                    terminate(native)
                    native.clear()
                    for fd in native_fds:
                        watch.unregister(fd)
                        os.close(fd)
        finally:
            terminate(proxy)
            os.close(proxy_fd)
    return 0


if __name__ == "__main__":
    sys.exit(main())
