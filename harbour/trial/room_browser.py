"""Shared Ocean process and browser observation helpers."""
from contextlib import contextmanager
from pathlib import Path
import re
import socket
import subprocess
import time

ROOT = Path(__file__).resolve().parents[2]

# Wrap the client at its public entry point. The voyage still runs the ordinary
# play page and captures only application state, never credentials or wire bytes.
OBSERVE_ROOM = """
const { HarbourSession } = await import('/net/session.js');
const open = HarbourSession.open;
HarbourSession.open = async function (options) {
  const session = await open.call(this, {...options, onFrame: frame => {
    options?.onFrame?.(frame);
    window.ocean = window.image = frame;
    window.firstImage ??= frame;
    window.dispatchEvent(new Event('ocean-frame'));
  }});
  window.session = session;
  return session;
};
"""

NEXT_FRAME = """
window.nextFrame = () => new Promise(resolve => {
  const previous = session.onFrame;
  session.onFrame = frame => {
    session.onFrame = previous;
    previous?.(frame);
    resolve(frame);
  };
});
"""


def logged_port(process, log, mark, pattern, what, timeout=120):
    """The port a child prints after `mark` in its log, once it listens."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = re.search(pattern, log.read_bytes()[mark:])
        if found:
            return int(found[1])
        if process.poll() is not None:
            raise RuntimeError(f"{what} exited {process.returncode} before listening. See {log}")
        time.sleep(0.05)
    raise RuntimeError(f"{what} did not listen. See {log}")


@contextmanager
def ocean(binary, directory, log, origin, port=0):
    """The ocean Place on 127.0.0.1:port (0 takes a free one) serving the page at origin.
    Yields its port and requires a clean exit on SIGTERM."""
    mark = log.stat().st_size if log.exists() else 0
    with log.open("ab") as out, subprocess.Popen([binary, "--listen", f"127.0.0.1:{port}",
                                                                    "--origin", origin],
                                                 cwd=directory, stdout=out, stderr=out) as process:
        try:
            yield logged_port(process, log, mark, rb"Ocean listening 127\.0\.0\.1:(\d+)", "ocean")
        finally:
            if process.poll() is None:
                name = subprocess.check_output(["ps", "-o", "comm=", "-p", str(process.pid)],
                                               text=True).strip()
                if not Path(binary).name.startswith(name):
                    raise RuntimeError(f"Unexpected ocean process {name}")
                process.terminate()
            if process.wait() != 0:
                raise RuntimeError(f"Ocean exited with status {process.returncode}")


def closed_port():
    """A loopback port nothing listens on, for a peer a check does not start."""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@contextmanager
def edge(harbour_port, ocean, port):
    """Connect historical binaries and trial-only entries under one origin."""
    from boat_media import Edge

    server = Edge(None, None, harbour_port, ocean, port=port)
    server.origin = f"http://localhost:{port}"
    server.start()
    try:
        yield server
    finally:
        server.close()
