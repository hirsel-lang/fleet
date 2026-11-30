"""Run the browser checks through the production proxy routes."""
from contextlib import contextmanager
from pathlib import Path
import re
import signal
import socket
import subprocess
import tempfile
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


class Site:
    """The production nginx routes on a loopback origin."""

    def __init__(self, directory, port, harbour_port, ocean):
        self.directory = directory
        self.port = port
        self.harbour = harbour_port
        self.origin = f"http://localhost:{port}"
        self.process = None
        self.write(ocean)

    def write(self, ocean):
        rules = (ROOT / "deploy/fly/nginx.conf").read_text()
        temp_paths = "".join(f"\n    {kind}_temp_path {self.directory / kind};"
                             for kind in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi"))
        (self.directory / "nginx.conf").write_text(
            rules.replace("/run/nginx.pid", str(self.directory / "nginx.pid"))
            .replace("listen 8081;", f"listen 127.0.0.1:{self.port};")
            .replace("proxy_pass http://127.0.0.1:18004/hirsel;", f"proxy_pass http://{ocean}/hirsel;")
            .replace("proxy_pass http://127.0.0.1:8082;", f"proxy_pass http://127.0.0.1:{self.harbour};")
            .replace("http {", f"http {{{temp_paths}"))

    def route(self, ocean):
        """Send /ocean/wire to another ocean address."""
        self.write(ocean)
        self.process.send_signal(signal.SIGHUP)


@contextmanager
def edge(harbour_port, ocean, port=None):
    if port is None:
        port = closed_port()
    with tempfile.TemporaryDirectory() as scratch:
        site = Site(Path(scratch), port, harbour_port, ocean)
        with subprocess.Popen(["nginx", "-p", scratch, "-c", str(site.directory / "nginx.conf"),
                               "-g", "daemon off;"]) as proc:
            site.process = proc
            try:
                # nginx has no readiness API. TCP admission proves its listener is up.
                for _ in range(40):
                    try:
                        with socket.create_connection(("127.0.0.1", port), timeout=.25):
                            break
                    except ConnectionRefusedError:
                        try:
                            proc.wait(timeout=.025)
                        except subprocess.TimeoutExpired:
                            continue
                        raise RuntimeError(f"nginx exited with status {proc.returncode}")
                else:
                    raise RuntimeError("nginx did not open the page listener")
                yield site
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait()
