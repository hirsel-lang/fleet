#!/usr/bin/env python3
"""Manage the offline Fleet signing key and issue signed captain invites."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


def encode(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def compact(document):
    return json.dumps(document, separators=(",", ":")).encode()


def sign(key, kid, subject, audience, lifetime):
    now = int(time.time())
    header = encode(compact({"alg": "EdDSA", "kid": kid}))
    claims = encode(compact({
        "iss": "fleet.harbour", "sub": subject, "aud": audience,
        "iat": now, "nbf": now, "exp": now + lifetime,
    }))
    message = f"{header}.{claims}"
    with tempfile.NamedTemporaryFile() as payload:
        payload.write(message.encode("ascii"))
        payload.flush()
        signature = subprocess.check_output([
            "openssl", "pkeyutl", "-sign", "-rawin", "-inkey", key, "-in", payload.name,
        ])
    return f"{message}.{encode(signature)}"


def new_key(key):
    with key.open("xb") as output:
        subprocess.run(["openssl", "genpkey", "-algorithm", "Ed25519"], stdout=output, check=True)


def public_jwk(key):
    public = subprocess.check_output(["openssl", "pkey", "-in", key, "-pubout", "-outform", "DER"])
    prefix = bytes.fromhex("302a300506032b6570032100")
    if len(public) != len(prefix) + 32 or not public.startswith(prefix):
        raise ValueError("the signing key must be Ed25519")
    raw = public[len(prefix):]
    kid = encode(hashlib.sha256(raw).digest()[:16])
    return {"kty": "OKP", "crv": "Ed25519", "x": encode(raw), "kid": kid, "alg": "EdDSA"}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--key", type=Path, required=True)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("init")
    stage = actions.add_parser("stage")
    stage.add_argument("--app", required=True)
    invite = actions.add_parser("invite")
    invite.add_argument("captain")
    invite.add_argument("destination", type=Path)
    invite.add_argument("--minutes", type=int, default=60)
    args = parser.parse_args()

    if args.action == "init":
        new_key(args.key)
        return

    if args.key.stat().st_mode & 0o077:
        parser.error("the signing key must be private to its owner")
    public = public_jwk(args.key)
    if args.action == "invite":
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 _-]{0,63}", args.captain):
            parser.error("select a captain name of 1 to 64 letters, digits, spaces, underscores or hyphens")
        if not 1 <= args.minutes <= 60:
            parser.error("--minutes must be between 1 and 60")
        token = sign(args.key, public["kid"], args.captain, "ocean", args.minutes * 60)
        with args.destination.open("x") as output:
            output.write(token)
        return

    jwks = compact({"keys": [public]}).decode()
    # Feed the Fly CLI over stdin and discard its output. Never put values in argv.
    result = subprocess.run(
        ["fly", "secrets", "import", "--app", args.app, "--stage"],
        input=f"FLEET_JWKS={jwks}\n",
        text=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    if result.returncode:
        parser.exit(result.returncode, "Fly rejected the staged invite verification keys\n")


if __name__ == "__main__":
    main()
