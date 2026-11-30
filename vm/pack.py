#!/usr/bin/env python3
"""Verify and pack the pinned, framebuffer-only unkernel release."""
import argparse
import gzip
import hashlib
import json
import shutil
import tarfile
import tempfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from terminal.build import build as build_terminal

VM = Path(__file__).resolve().parent
RELEASES = "https://github.com/hirsel-lang/fleet/releases"
NOTICES = ("THIRD-PARTY.md", "COPYING", "LICENSE-MIT")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fetch(cache, name, pin):
    url, sha256 = pin
    dest = cache / sha256
    if dest.is_file() and digest(dest) == sha256:
        return dest
    request = urllib.request.Request(url, headers={"Accept": "application/octet-stream"})
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as staged:
        path = Path(staged.name)
    try:
        with urllib.request.urlopen(request, timeout=60) as remote, path.open("wb") as out:
            shutil.copyfileobj(remote, out)
        if digest(path) != sha256:
            raise ValueError(f"SHA-256 mismatch for {name} at {url}")
        path.replace(dest)
    finally:
        path.unlink(missing_ok=True)
    return dest


def put_json(path, data):
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def pack_sources(bundle, source_files):
    with tarfile.open(bundle, "w", format=tarfile.PAX_FORMAT) as archive:
        for name, path in sorted(source_files.items()):
            entry = tarfile.TarInfo(name)
            entry.mode = 0o644
            entry.size = path.stat().st_size
            with path.open("rb") as body:
                archive.addfile(entry, body)


def pack(cache, root, release, lock, alpine, write_manifest, source_output):
    prefix = f"/vm/assets/{release}/"
    release_page = f"{RELEASES}/tag/{release}"
    source_prefix = f"{RELEASES}/download/{release}/"
    inputs = lock["inputs"]
    pinned_sources = {name: inputs[name] for name in ("unkernel-source.tar.gz", "linux-source.tar.gz")}
    terminal = lock["guest_terminal"]
    vterm = terminal["libvterm"]
    pinned_sources["terminal/" + vterm] = inputs[vterm]
    for name, package in alpine.items():
        for filename, pin in package["files"].items():
            pinned_sources[f"alpine/{name}/{filename}"] = pin

    def fetch_source(item):
        name, pin = item
        return name, fetch(cache, name, pin)

    with ThreadPoolExecutor(max_workers=8) as workers:
        source_files = dict(workers.map(fetch_source, sorted(pinned_sources.items())))
    source_files.update({name: VM / name for name in NOTICES})
    source_files["BUILDING.md"] = VM / "SOURCE-BUILDING.md"
    source_files["alpine-sources.lock.json"] = VM / "alpine-sources.lock.json"
    source_files["unkernel.lock.json"] = VM / "unkernel.lock.json"
    for name in ("build.py", "terminal.c"):
        source_files["terminal/" + name] = VM / "terminal" / name
    source_files["terminal/guest.js"] = VM.parent / "web" / "vm" / "guest.js"
    # Reproduce the corresponding-source archive already published for this release.
    published_packer = (
        "https://raw.githubusercontent.com/hirsel-lang/fleet/"
        "cd70aa094c20f9abf28807437f830b99ce77a36f/vm/pack.py",
        "14184a6608b0c4fa944be74079953b363978a7e46d714372a05652dc3ef34cd4",
    )
    source_files["pack.py"] = fetch(cache, "pack.py", published_packer)
    binaries = dict(lock["published_modules"], **{"alpine.erofs": inputs["alpine.erofs"][1]})
    binaries[terminal["binary"]] = terminal["sha256"]
    terminal_source = {
        "binary": terminal["binary"],
        "guest_path": terminal["guest_path"],
        "license": "GPL-2.0-only",
        "files": ["linux-source.tar.gz", "pack.py",
                  *sorted(name for name in source_files if name.startswith("terminal/"))],
    }
    index = {
        "release": release,
        "manifest": prefix + "manifest.json",
        "licenses": "/licenses",
        "binaries": binaries,
        "files": {name: digest(path) for name, path in sorted(source_files.items())},
        "guest_terminal": terminal_source,
    }

    with tempfile.TemporaryDirectory(dir=root.parent) as scratch:
        stage = Path(scratch) / "dist"
        stage.mkdir(parents=True)
        package = fetch(cache, "unkernel.tgz", inputs["unkernel.tgz"])
        with tarfile.open(package, "r:gz") as archive:
            for name, expected in lock["published_modules"].items():
                dest = stage / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(f"package/dist/{name}") as body, dest.open("wb") as out:
                    shutil.copyfileobj(body, out)
                if digest(dest) != expected:
                    raise ValueError(f"Published file does not match the lock: {name}")
        distro = fetch(cache, "alpine.erofs", inputs["alpine.erofs"])
        shutil.copyfile(distro, stage / "alpine.erofs")
        executable = stage / terminal["binary"]
        build_terminal(source_files["terminal/" + vterm], source_files["linux-source.tar.gz"], executable)
        if digest(executable) != terminal["sha256"]:
            raise ValueError("Framebuffer terminal does not match the lock")
        for name in NOTICES:
            shutil.copyfile(VM / name, stage / name)
        source_index = Path(scratch) / "SOURCE-INDEX.json"
        put_json(source_index, index)
        source_files[source_index.name] = source_index
        bundle = Path(scratch) / "corresponding-source.tar"
        pack_sources(bundle, source_files)
        checksum_name = bundle.name + ".sha256"
        source = {
            "url": source_prefix + bundle.name,
            "sha256": digest(bundle),
            "bytes": bundle.stat().st_size,
            "checksum_url": source_prefix + checksum_name,
            "index": index,
        }

        def record(name):
            path = stage / name
            return {"url": prefix + name, "sha256": digest(path), "bytes": path.stat().st_size}

        public = {
            "release": release,
            "unkernel_commit": lock["commit"],
            "kernel_commit": lock["kernel_commit"],
            "licenses": "/licenses",
            "binaries": {name: record(name) for name in sorted(binaries)},
            "notices": {name: record(name) for name in NOTICES},
            "corresponding_source": source,
        }
        manifest = VM / "manifest.json"
        if not write_manifest and public != json.loads(manifest.read_text(encoding="utf-8")):
            raise ValueError("Packed release differs from vm/manifest.json")
        put_json(stage / "manifest.json", public)
        (stage / "licenses.html").write_text(
            f'<!doctype html><meta charset="utf-8"><a href="{release_page}">'
            'VM licenses and corresponding source</a>\n',
            encoding="utf-8",
        )
        for name in (*lock["published_modules"], "manifest.json", "licenses.html"):
            path = stage / name
            with path.open("rb") as original, path.with_name(path.name + ".gz").open("wb") as encoded:
                with gzip.GzipFile(filename="", mode="wb", fileobj=encoded, mtime=0) as compressed:
                    shutil.copyfileobj(original, compressed)
        destination = root
        if destination.exists():
            for path in sorted(stage.rglob("*")):
                if path.is_file():
                    existing = destination / path.relative_to(stage)
                    if not existing.is_file() or digest(existing) != digest(path):
                        raise ValueError(f"Existing version differs at {existing}. Move it away before packing.")
        else:
            stage.rename(destination)
        if write_manifest:
            put_json(manifest, public)
        if source_output is not None:
            source_output.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(bundle, source_output / bundle.name)
            (source_output / checksum_name).write_text(
                f'{source["sha256"]}  {bundle.name}\n', encoding="ascii")
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=VM.parent / ".local" / "vm-downloads")
    parser.add_argument("--write-manifest", action="store_true",
                        help="regenerate vm/manifest.json from the locked release")
    parser.add_argument("--source-output", type=Path,
                        help="write the GitHub source release assets to this directory")
    args = parser.parse_args()
    root = VM / "dist"
    args.cache.mkdir(parents=True, exist_ok=True)
    lock = json.loads((VM / "unkernel.lock.json").read_text(encoding="utf-8"))
    alpine = json.loads((VM / "alpine-sources.lock.json").read_text(encoding="utf-8"))
    print(pack(args.cache, root, lock["release"], lock, alpine,
               args.write_manifest, args.source_output))


if __name__ == "__main__":
    main()
