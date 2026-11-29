#!/usr/bin/env python3
"""Verify and pack the pinned, framebuffer-only unkernel release."""
import argparse
import hashlib
import html
import json
import shutil
import tarfile
import tempfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from terminal.build import build as build_terminal

VM = Path(__file__).resolve().parent
AUDIO = VM.parent / "web" / "game" / "audio"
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


def pack(cache, root, release, lock, alpine, write_manifest):
    prefix = f"/vm/assets/{release}/"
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
    source_files["pack.py"] = VM / "pack.py"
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

    with tempfile.TemporaryDirectory(dir=root) as scratch:
        stage = Path(scratch) / release
        stage.mkdir()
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
        bundle = stage / "corresponding-source.tar"
        pack_sources(bundle, source_files)
        for path in (stage / "alpine.erofs", bundle):
            path.with_name(path.name + ".sha256").write_text(digest(path), encoding="ascii")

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
            "corresponding_source": record(bundle.name) | {"index": index},
        }
        manifest = VM / "manifest.json"
        if not write_manifest and public != json.loads(manifest.read_text(encoding="utf-8")):
            raise ValueError("Packed release differs from vm/manifest.json")
        put_json(stage / "manifest.json", public)
        manifest_url = prefix + "manifest.json"
        release_label = html.escape(release)
        links = "".join(
            f'<li><a href="{prefix}{name}">{html.escape(name)}</a></li>\n'
            for name in (*sorted(set(binaries) - {terminal["binary"]}), *NOTICES)
        )
        audio = "".join(
            f'<li><a href="/game/audio/{html.escape(path.name)}">{html.escape(path.name)}</a>: '
            f'{"music" if path.name.startswith("fleet-") else "sound effect"} supplied by the Fleet project owner</li>\n'
            for path in sorted(AUDIO.glob("*.mp3"))
        )
        (stage / "licenses.html").write_text(
            '<!doctype html>\n<html lang="en"><meta charset="utf-8">\n'
            '<meta name="viewport" content="width=device-width">\n'
            f'<title>Fleet VM licenses</title><h1>Fleet VM licenses</h1>\n'
            f'<p><a href="{manifest_url}">{release_label} manifest</a></p>\n'
            '<p>The unkernel SDK uses MIT. Linux and the static BusyBox use GPL-2.0. '
            'Alpine packages retain their individual licenses.</p>\n'
            f'<p>The <a href="{prefix}{terminal["binary"]}">framebuffer terminal</a> uses GPL-2.0-only. '
            f'The <a href="{prefix}{bundle.name}">corresponding source bundle</a> covers the '
            'release and includes the terminal build and guest installation scripts.</p>\n'
            f'<ul>{links}</ul>\n'
            '<h2>Audio</h2>\n<p>Music and sound effects supplied by the Fleet project owner.</p>\n'
            f'<ul>{audio}</ul><p><a href="/">Fleet</a></p>\n</html>\n',
            encoding="utf-8",
        )
        destination = root / release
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
    return destination


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=VM / "dist" / ".downloads")
    parser.add_argument("--write-manifest", action="store_true",
                        help="regenerate vm/manifest.json from the locked release")
    args = parser.parse_args()
    root = VM / "dist"
    args.cache.mkdir(parents=True, exist_ok=True)
    root.mkdir(exist_ok=True)
    lock = json.loads((VM / "unkernel.lock.json").read_text(encoding="utf-8"))
    alpine = json.loads((VM / "alpine-sources.lock.json").read_text(encoding="utf-8"))
    print(pack(args.cache, root, lock["release"], lock, alpine, args.write_manifest))


if __name__ == "__main__":
    main()
