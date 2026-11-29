"""Provision private measurements when the native service credentials rotate."""
import os
from pathlib import Path
import secrets
import tempfile

from invites import compact, sign


def provision(config, signing_key, kid, verification_keys, owner):
    private = Path('ocean-volume/harbour-private')
    results = private / 'measure-results'
    for directory in (private, results):
        directory.mkdir(mode=0o700, exist_ok=True)
        os.chown(directory, owner.pw_uid, owner.pw_gid)

    key = private / 'measure.key'
    if not key.exists():
        with tempfile.NamedTemporaryFile(dir=private) as out:
            os.fchmod(out.fileno(), 0o400)
            os.fchown(out.fileno(), owner.pw_uid, owner.pw_gid)
            out.write(secrets.token_bytes(32))
            out.flush()
            os.fsync(out.fileno())
            os.link(out.name, key)
    if key.stat().st_size != 32:
        raise ValueError('Invalid measurement signing key')

    tickets = [sign(signing_key, kid, 'fleet.measure.' + str(i), 'ocean', 3600) for i in range(9)]
    files = {'measure-owner': b'Sam', 'measure-tickets.json': compact(tickets)}
    for name in ('measure.js', 'measure.html'):
        files[name] = Path(__file__).with_name(name).read_bytes()
    for name in ('origin', 'gateway.jwt'):
        files[name] = (config / name).read_bytes()
    for name, data in files.items():
        # The supervisor has stopped every native process before a rotation.
        path = private / name
        path.unlink(missing_ok=True)
        with path.open('xb') as out:
            os.fchmod(out.fileno(), 0o400)
            os.fchown(out.fileno(), owner.pw_uid, owner.pw_gid)
            out.write(data)

    verifier = Path('vm/dist/harbour-jwks.json')
    verifier.write_bytes(compact({'keys': verification_keys}))
    verifier.chmod(0o644)
