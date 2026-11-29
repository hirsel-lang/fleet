"""Replay the native trace through the shipping Wasm module using Wasmtime."""
import argparse
import io
import json
import struct
from pathlib import Path

import wasmtime


def word(stream):
    return struct.unpack("<I", stream.read(4))[0]


def field(stream):
    size = word(stream)
    result = stream.read(size)
    if len(result) != size:
        raise ValueError("truncated native trace")
    return result


def leb(stream):
    value = 0
    for shift in range(0, 35, 7):
        byte = stream.read(1)[0]
        value |= (byte & 127) << shift
        if byte < 128:
            return value
    raise ValueError("invalid Wasm section length")


def entry_ids(wasm):
    stream = io.BytesIO(wasm)
    stream.seek(8)
    while kind := stream.read(1):
        section = io.BytesIO(stream.read(leb(stream)))
        if kind == b"\x00" and section.read(leb(section)) == b"hirsel.compute.v1":
            return {e["path"][-1]: e["id"] for e in json.load(section)["descriptor"]["entries"]}
    raise ValueError("missing Hirsel compute descriptor")


def replay(wasm, native):
    entries = entry_ids(wasm)
    store = wasmtime.Store()
    module = wasmtime.Module(store.engine, wasm)
    guest = wasmtime.Instance(store, module, []).exports(store)
    memory = guest["memory"]
    base = guest["hc_control"](store)

    def control(phase):
        words = struct.unpack("<8I", memory.read(store, base, base + 32))
        assert words[:2] == (1, phase), words
        return words

    checked = 0
    trace = io.BytesIO(native)
    while trace.tell() < len(native):
        name = field(trace).decode()
        args = field(trace)
        expected = field(trace)
        assert guest["hc_begin"](store, entries[name], len(args), 1048576, 1000000, 0, 0) == 0
        memory.write(store, args, control(1)[2])
        status = guest["hc_run"](store)
        if status:
            raise RuntimeError(f"record {checked} {name}: guest status {status}")
        at, size = control(2)[4:6]
        actual = memory.read(store, at, at + size)
        if actual != expected:
            raise AssertionError(f"record {checked} {name}: native {expected.hex()}, Wasm {actual.hex()}")
        assert guest["hc_release"](store) == 0
        checked += 1
    if not checked:
        raise ValueError("empty native trace")
    print(f"{checked} native weather, sailing and docking results matched Wasmtime")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wasm", type=Path)
    parser.add_argument("native", type=Path)
    args = parser.parse_args()
    replay(args.wasm.read_bytes(), args.native.read_bytes())
