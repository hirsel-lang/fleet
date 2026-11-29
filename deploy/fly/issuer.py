#!/usr/bin/env python3
"""Sign loopback service credentials for the native Fleet processes."""
import base64
import hashlib
import json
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
