"""Provision private measurements when the native service credentials rotate."""
import os
import json
from pathlib import Path
import secrets
import tempfile



def provision(config, owner):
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

    references = json.loads(os.environ.get('FLEET_REFERENCE_CAPTAINS', '["Sam"]'))
    if not isinstance(references, list) or not all(isinstance(n, str) and 1 <= len(n) <= 24 for n in references):
        raise ValueError('FLEET_REFERENCE_CAPTAINS must be a JSON array of captain names')
    files = {'measure-references.json': json.dumps(references).encode()}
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
