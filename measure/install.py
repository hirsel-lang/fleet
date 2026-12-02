"""Provision harbour keys and tokens when the harbour starts."""
import argparse
import os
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
    private.mkdir(mode=0o700, exist_ok=True)
    if owner is not None:
        os.chown(private, owner.pw_uid, owner.pw_gid)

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
    write_private(private / 'gateway.token', (config / 'gateway.token').read_bytes(), owner)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    for name in ("ocean-config", "ocean-volume"):
        (args.root / name).chmod(0o700)
    provision(args.root / "ocean-config", root=args.root)
