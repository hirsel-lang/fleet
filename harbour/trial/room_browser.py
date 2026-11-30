"""Run the browser checks through the production proxy routes."""
from contextlib import contextmanager
from pathlib import Path
import socket
import subprocess
import tempfile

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


@contextmanager
def edge(harbour_port, port=None):
    if port is None:
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
    with tempfile.TemporaryDirectory() as scratch:
        directory = Path(scratch)
        config = directory / "nginx.conf"
        rules = (ROOT / "deploy/fly/nginx.conf").read_text()
        temp_paths = "".join(f"\n    {kind}_temp_path {directory / kind};"
                             for kind in ("client_body", "proxy", "fastcgi", "uwsgi", "scgi"))
        config.write_text(rules.replace("/run/nginx.pid", str(directory / "nginx.pid"))
                          .replace("listen 8081;", f"listen 127.0.0.1:{port};")
                          .replace("proxy_pass http://127.0.0.1:8082;",
                                   f"proxy_pass http://127.0.0.1:{harbour_port};")
                          .replace("http {", f"http {{{temp_paths}"))
        origin = f"http://localhost:{port}"
        with subprocess.Popen(["nginx", "-p", scratch, "-c", str(config), "-g", "daemon off;"]) as proc:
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
                yield origin
            finally:
                if proc.poll() is None:
                    proc.terminate()
                proc.wait()
