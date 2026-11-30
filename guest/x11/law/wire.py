"""Record and decode X11 byte streams for the transcript law.

The proxy sits on a display socket of its own and forwards to the real server, keeping
both directions. The decoder splits a client stream into requests and a server stream into
replies, events and errors, and names each request with the opcodes the transcript's own
QueryExtension replies assigned. It decodes only what the law compares; it never fills a
value in from the Hirsel client.
"""
import os
import socket
import struct
import threading


class Proxy:
    def __init__(self, listen_path, server_path):
        self.listen_path = listen_path
        self.server_path = server_path
        self.sessions = []
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.listener.bind(listen_path)
        self.listener.listen(8)
        threading.Thread(target=self.accept, daemon=True).start()

    def accept(self):
        while True:
            try:
                client, _ = self.listener.accept()
            except OSError:
                return
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            server.connect(self.server_path)
            session = {"client": bytearray(), "server": bytearray(), "done": threading.Event()}
            self.sessions.append(session)
            ends = [threading.Event(), threading.Event()]
            threading.Thread(target=self.pump, args=(client, server, session["client"], ends[0]),
                             daemon=True).start()
            threading.Thread(target=self.pump, args=(server, client, session["server"], ends[1]),
                             daemon=True).start()
            threading.Thread(target=lambda: (ends[0].wait(), ends[1].wait(), session["done"].set()),
                             daemon=True).start()

    @staticmethod
    def pump(source, sink, log, end):
        try:
            while True:
                data = source.recv(1 << 20)
                if not data:
                    break
                log += data
                sink.sendall(data)
        except OSError:
            pass
        finally:
            for s in (source, sink):
                try:
                    s.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            end.set()

    def close(self):
        self.listener.close()
        os.unlink(self.listen_path)


CORE = {2: "ChangeWindowAttributes", 14: "GetGeometry", 38: "QueryPointer", 43: "GetInputFocus",
        73: "GetImage", 98: "QueryExtension"}
EXTENSION = {
    "DAMAGE": {0: "DamageQueryVersion", 1: "DamageCreate", 2: "DamageDestroy", 3: "DamageSubtract"},
    "XFIXES": {0: "FixesQueryVersion", 3: "FixesSelectCursorInput", 5: "FixesCreateRegion",
               10: "FixesDestroyRegion", 19: "FixesFetchRegion", 25: "FixesGetCursorImageAndName"},
    "XTEST": {0: "TestGetVersion", 2: "TestFakeInput"},
}


def pad(n):
    return (n + 3) & ~3


def setup(client, server):
    """Split the connection setup off both streams; return the parsed setup and the rest."""
    assert client[0:1] == b"l", "the law speaks little-endian"
    name_len, data_len = struct.unpack_from("<HH", client, 6)
    request_end = 12 + pad(name_len) + pad(data_len)
    status = server[0]
    assert status == 1, "setup refused"
    length = struct.unpack_from("<H", server, 6)[0]
    reply = bytes(server[:8 + 4 * length])
    base, mask = struct.unpack_from("<II", reply, 12)
    vendor_len = struct.unpack_from("<H", reply, 24)[0]
    formats = reply[29]
    root = struct.unpack_from("<I", reply, 40 + pad(vendor_len) + 8 * formats)[0]
    info = {"base": base, "mask": mask, "root": root}
    return info, reply, bytes(client[request_end:]), bytes(server[len(reply):])


def requests(stream):
    out = []
    at = 0
    while at < len(stream):
        if len(stream) - at < 4:
            raise ValueError("short request")
        length = struct.unpack_from("<H", stream, at + 2)[0] * 4
        if length == 0:
            length = struct.unpack_from("<I", stream, at + 4)[0] * 4
        out.append(bytes(stream[at:at + length]))
        at += length
    return out


def packets(stream):
    out = []
    at = 0
    while at < len(stream):
        kind = stream[at]
        length = 32
        if kind == 1 or (kind & 0x7F) == 35:
            length += 4 * struct.unpack_from("<I", stream, at + 4)[0]
        out.append(bytes(stream[at:at + length]))
        at += length
    return out


class Transcript:
    """One recorded session: named requests, each with its reply, plus events and errors."""

    def __init__(self, client, server):
        self.info, self.setup_reply, rest_c, rest_s = setup(client, server)
        self.requests = []  # (sequence, name, bytes)
        self.replies = {}  # sequence -> bytes
        self.events = []
        self.errors = []
        for p in packets(rest_s):
            if p[0] == 1:
                self.replies[struct.unpack_from("<H", p, 2)[0]] = p
            elif p[0] == 0:
                self.errors.append(p)
            else:
                self.events.append(p)
        majors = {}
        for sequence, raw in enumerate(requests(rest_c), start=1):
            opcode = raw[0]
            if opcode in CORE:
                name = CORE[opcode]
            elif opcode in majors:
                ext = majors[opcode]
                name = EXTENSION.get(ext, {}).get(raw[1], f"{ext}:{raw[1]}")
            else:
                name = f"opcode:{opcode}"
            self.requests.append((sequence, name, raw))
            reply = self.replies.get(sequence & 0xFFFF)
            if name == "QueryExtension" and reply is not None and reply[8]:
                n = struct.unpack_from("<H", raw, 4)[0]
                majors[reply[9]] = raw[8:8 + n].decode()

    def xid(self, value, names):
        """Rename a client-allocated resource by first appearance; keep server resources."""
        if value & ~self.info["mask"] == self.info["base"] and value != 0:
            return names.setdefault(value, f"id{len(names)}")
        if value == self.info["root"]:
            return "root"
        return value

    def decoded(self, keep):
        """The requests named in `keep`, decoded field by field with resources renamed."""
        names = {}
        out = []
        for sequence, name, raw in self.requests:
            if name not in keep:
                continue
            if name == "QueryExtension":
                n = struct.unpack_from("<H", raw, 4)[0]
                fields = [raw[8:8 + n].decode()]
            elif name == "GetImage":
                fmt = raw[1]
                drawable, = struct.unpack_from("<I", raw, 4)
                x, y, w, h, planes = struct.unpack_from("<hhHHI", raw, 8)
                fields = [fmt, self.xid(drawable, names), x, y, w, h, planes]
            elif name == "TestFakeInput":
                kind, detail = raw[4], raw[5]
                time, root = struct.unpack_from("<II", raw, 8)
                fields = [kind, detail, time, raw[35]]
                if kind == 6:
                    # Only motion reads the root and position; libXtst leaves them unset for
                    # keys and buttons, so they are padding there.
                    fields += [self.xid(root, names), *struct.unpack_from("<hh", raw, 24)]
            elif name in ("DamageQueryVersion", "FixesQueryVersion"):
                fields = list(struct.unpack_from("<II", raw, 4))
            elif name == "TestGetVersion":
                fields = [raw[4], struct.unpack_from("<H", raw, 6)[0]]
            elif name == "DamageCreate":
                damage, drawable = struct.unpack_from("<II", raw, 4)
                fields = [self.xid(damage, names), self.xid(drawable, names), raw[12]]
            elif name == "ChangeWindowAttributes":
                window, mask = struct.unpack_from("<II", raw, 4)
                values = list(struct.unpack_from(f"<{bin(mask).count('1')}I", raw, 12))
                fields = [self.xid(window, names), mask, values]
            elif name == "FixesSelectCursorInput":
                window, mask = struct.unpack_from("<II", raw, 4)
                fields = [self.xid(window, names), mask]
            elif name == "GetGeometry" or name == "QueryPointer":
                fields = [self.xid(struct.unpack_from("<I", raw, 4)[0], names)]
            elif name == "FixesGetCursorImageAndName":
                fields = []
            elif name == "FixesCreateRegion":
                region, = struct.unpack_from("<I", raw, 4)
                fields = [self.xid(region, names), raw[8:].hex()]
            else:
                # Every other kept request is a list of resource ids.
                words = struct.unpack_from(f"<{(len(raw) - 4) // 4}I", raw, 4)
                fields = [self.xid(w, names) for w in words]
            out.append([name] + fields)
        return out
