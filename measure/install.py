"""Provision private measurements when the harbour starts."""
import argparse
import os
import json
from pathlib import Path
import secrets
import tempfile



def write_private(path, value, owner):
    path.unlink(missing_ok=True)
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o400), "wb") as out:
        out.write(value)
        if owner is not None:
            os.fchown(out.fileno(), owner.pw_uid, owner.pw_gid)


def provision(config, owner=None, *, root=Path("."), origin):
    write_private(config / "origin", origin.encode(), owner)
    for name in ("world", "sfu", "gateway"):
        write_private(config / (name + ".token"), secrets.token_bytes(32), owner)

    private = root / 'ocean-volume/harbour-private'

    results = private / 'measure-results'
    for directory in (private, results):
        directory.mkdir(mode=0o700, exist_ok=True)
        if owner is not None:
            os.chown(directory, owner.pw_uid, owner.pw_gid)

    key = private / 'measure.key'
    if not key.exists():
        with tempfile.NamedTemporaryFile(dir=private) as out:
            os.fchmod(out.fileno(), 0o400)
            if owner is not None:
                os.fchown(out.fileno(), owner.pw_uid, owner.pw_gid)
            out.write(secrets.token_bytes(32))
            out.flush()
            os.fsync(out.fileno())
            os.link(out.name, key)
    if key.stat().st_size != 32:
        raise ValueError('Invalid measurement signing key')

    references = json.loads(os.environ.get('FLEET_REFERENCE_CAPTAINS', '["Sam"]'))
    if not isinstance(references, list) or not all(isinstance(n, str) and 1 <= len(n) <= 24 for n in references):
        raise ValueError('FLEET_REFERENCE_CAPTAINS must be a JSON array of captain names')
    files = {'measure-references.json': json.dumps(references).encode()}
    for name in ('measure.js', 'measure.html'):
        files[name] = Path(__file__).with_name(name).read_bytes()
    for name in ('origin', 'gateway.token'):
        files[name] = (config / name).read_bytes()
    for name, data in files.items():
        # The native processes start after provisioning.
        write_private(private / name, data, owner)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("origin")
    args = parser.parse_args()
    os.umask(0o077)
    for name in ("ocean-config", "ocean-volume"):
        (args.root / name).chmod(0o700)
    provision(args.root / "ocean-config", root=args.root, origin=args.origin)
