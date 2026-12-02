"""Provision private measurements when the harbour starts."""
import argparse
import os
import json
from pathlib import Path
import secrets
import stat
import subprocess
import tempfile



def write_private(path, value, owner):
    path.unlink(missing_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), "wb") as out:
        out.write(value)
        if owner is not None:
            os.fchown(out.fileno(), owner.pw_uid, owner.pw_gid)


def persistent_file(path, generate, owner, *, size=None):
    if not path.exists():
        with tempfile.NamedTemporaryFile(dir=path.parent) as out:
            os.fchmod(out.fileno(), 0o600)
            if owner is not None:
                os.fchown(out.fileno(), owner.pw_uid, owner.pw_gid)
            out.write(generate())
            out.flush()
            os.fsync(out.fileno())
            try:
                os.link(out.name, path)
            except FileExistsError:
                pass
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    info = path.lstat()
    uid = os.getuid() if owner is None else owner.pw_uid
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid
            or info.st_mode & 0o077 or (size is not None and info.st_size != size)):
        raise ValueError(f"Invalid private file {path.name}")


def provision(config, owner=None, *, root=Path(".")):
    for name in ("world", "gateway"):
        write_private(config / (name + ".token"), secrets.token_bytes(32), owner)

    private = root / 'ocean-volume/harbour-private'

    results = private / 'receiver-results'
    for directory in (private, results):
        directory.mkdir(mode=0o700, exist_ok=True)
        if owner is not None:
            os.chown(directory, owner.pw_uid, owner.pw_gid)

    persistent_file(private / "measure.key", lambda: secrets.token_bytes(32), owner, size=32)
    # Keep existing ciphertext readable while moving the key outside the gateway's Dir grant.
    wrapping = private.parent / "boat-wrap.key"
    previous_wrapping = private / "boat-wrap.key"
    if not wrapping.exists() and previous_wrapping.exists():
        previous_wrapping.rename(wrapping)
    persistent_file(wrapping, lambda: secrets.token_bytes(32), owner, size=32)
    signing = private / "place.key"
    persistent_file(signing, lambda: subprocess.check_output(
        ["/usr/bin/openssl", "genpkey", "-algorithm", "ED25519", "-outform", "DER"]), owner)
    public = subprocess.check_output(
        ["/usr/bin/openssl", "pkey", "-in", signing, "-inform", "DER", "-pubout", "-outform", "DER"])
    if len(public) != 44 or public[:12] != bytes.fromhex("302a300506032b6570032100"):
        raise ValueError("Invalid Ed25519 public key")
    write_private(config / "place.pub", public[12:], owner)

    references = json.loads(os.environ.get('FLEET_REFERENCE_CAPTAINS', '["Sam"]'))
    if not isinstance(references, list) or not all(isinstance(n, str) and 1 <= len(n) <= 24 for n in references):
        raise ValueError('FLEET_REFERENCE_CAPTAINS must be a JSON array of captain names')
    sources = json.loads(os.environ.get("FLEET_MEASURE_SOURCES", "[]"))
    if (not isinstance(sources, list) or len(sources) not in (0, 8)
            or any(type(ship) is not int or not 0 < ship < 2**32 for ship in sources)
            or len(set(sources)) != len(sources)):
        raise ValueError("FLEET_MEASURE_SOURCES must name eight distinct ship IDs")
    files = {"measure-references.json": json.dumps(references).encode(),
             "measure-sources.json": json.dumps(sources).encode()}
    for name in ('measure.js', 'measure.html'):
        files[name] = Path(__file__).with_name(name).read_bytes()
    files['gateway.token'] = (config / 'gateway.token').read_bytes()
    for name, data in files.items():
        # The native processes start after provisioning.
        write_private(private / name, data, owner)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    for name in ("ocean-config", "ocean-volume"):
        (args.root / name).chmod(0o700)
    provision(args.root / "ocean-config", root=args.root)
