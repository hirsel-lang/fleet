"""Exercise MID reuse, independent AOI tiers and the decoder cap on the playable page."""
from room_browser import OBSERVE_ROOM
import base64
import json

COLORS = ["#d73027", "#1a9850", "#4575b4", "#e6bf16", "#b340c9"]


def voyage(args, driver, origin, stack, profiles, route, browsers, wait):
    from check import Chrome
    evidence = args.evidence / route
    evidence.mkdir(parents=True, exist_ok=True)
    c = Chrome(driver, args, profiles, profiles / "multi-profile", netlog=False)
    stack.callback(c.quit)
    c.call("POST", "/timeouts", {"script": None})
    browsers.append((c, evidence))
    c.go(origin)
    c.guest(OBSERVE_ROOM)
    viewer = c.tab()

    def until(predicate):
        wait(c, predicate)

    # Observe each real texture source and each frame passed to the production renderer.
    c.guest(r"""
      window.diagnostics = [];
      const fetch = window.fetch.bind(window);
      window.fetch = async (url, init) => {
        const path = new URL(url,location).pathname;
        const packet = init?.body && JSON.parse(init.body);
        const action = packet?.action || packet;
        const kind = typeof action === 'string' ? action : Object.keys(action || {})[0];
        try {
          const res = await fetch(url,init);
          diagnostics.push([Math.round(performance.now()), path, kind, res.status, res.headers.get('Fleet-Refusal')]);
          if (diagnostics.length > 40) diagnostics.shift();
          return res;
        } catch(e) { diagnostics.push([Math.round(performance.now()), path, kind, e.message]); throw e; }
      };
      const {SailMedia} = await import('/net/media.js');
      const frame = SailMedia.prototype.frame;
      const start = SailMedia.prototype.start;
      window.textures = new Map();
      window.peers = new Set();
      SailMedia.prototype.start = function (...args) {
        window.viewer = this;
        const put = this.view.setSailSource;
        this.view.setSailSource = (ship, source, meta) => {
          if (source) textures.set(ship, source); else textures.delete(ship);
          put(ship, source, meta);
        };
        return start.apply(this,args);
      };
      SailMedia.prototype.frame = function (f) {
        frame.call(this,f);
        if (this.pc) peers.add(this.pc);
        window.scene = f;
      };
      window.negotiations = [];
      const setRemote = RTCPeerConnection.prototype.setRemoteDescription;
      RTCPeerConnection.prototype.setRemoteDescription = async function (desc) {
        const row = {type:desc.type, bytes:desc.sdp.length, sections:desc.sdp.split(/\r?\nm=/).length-1};
        negotiations.push(row);
        try { return await setRemote.call(this,desc); }
        catch (e) {row.error=e.message; throw e}
      };
      window.names = [];
      window.sailSamples = () => {
        const own = scene.ships.find(s => s.isSelf);
        return names.map(id => {
          const ship = scene.ships.find(s => s.id === id);
          const src = textures.get(id);
          let color;
          if (src) {
            const c = document.createElement('canvas'); c.width=c.height=1;
            const ctx=c.getContext('2d'); ctx.drawImage(src,0,0,1,1);
            color = Array.from(ctx.getImageData(0,0,1,1).data).slice(0,3);
          }
          return {id, lod:ship?.lod, meters:ship && Math.hypot(ship.x-own.x, ship.z-own.z),
                  width:src?.width, color, last:viewer.watches.get(id)?.last};
        });
      };
      document.querySelector('#name').value=args[0]; document.querySelector('#join').requestSubmit();
    """, "viewer")
    until("window.viewer?.ready")
    print("Viewer admitted", flush=True)
    ships, publishers = [], []
    def paint(index):
        directory = profiles / f"paint-{index}"
        directory.mkdir()
        peer = Chrome(driver, args, directory, directory / "profile", netlog=False)
        stack.callback(peer.quit)
        publishers.append(peer)
        return publisher(peer, origin, f"paint{index}", COLORS[index])
    for index, color in enumerate(COLORS[:4]):
        _, ship = paint(index)
        print(f"Publisher {index + 1} connected, ship {ship}", flush=True)
        ships.append(ship)
    c.switch(viewer)
    c.evaluate("window.names=arguments[0]", ships)

    def receipt(stage):
        rows = c.evaluate("return sailSamples()")
        (evidence / (stage + ".json")).write_text(json.dumps(rows, indent=2))
        print(stage, rows, flush=True)
        assert c.evaluate("return peers.size") == 1, "a watch replaced the viewer's peer"
        for i, row in enumerate(rows):
            if row["lod"] == "pennant":
                assert row.get("color") is None, row
            else:
                rgb = bytes.fromhex(COLORS[i][1:])
                def distance(color):
                    return sum((a-b)**2 for a,b in zip(row["color"], color))
                assert distance(rgb) == min(distance(bytes.fromhex(c[1:])) for c in COLORS), row
                assert distance(rgb) < 45**2, row
        return rows

    until("sailSamples().every(s => s.lod === 'near' && s.width === 640)")
    receipt("four-near")
    (evidence / "four-near.png").write_bytes(base64.b64decode(c.call("GET", "/screenshot")))
    _, fifth = paint(4)
    ships.append(fifth)
    c.switch(viewer)
    c.evaluate("window.names=arguments[0]", ships)
    until(f"viewer.sails.some(s => s.ship === {fifth})")
    assert receipt("fifth-pennant")[4]["lod"] == "pennant"

    # Sail the viewer west, then stop within each distance band. The server computes AOI.
    def steer(turn, anchored=False):
        c.guest("""await viewer.session.intent({Steer:{turn:args[0],sheet:-1,anchored:args[1]}})""",
                turn, anchored)

    steer(-1)
    until("((h) => h > 160 && h < 210)(viewer.session.prediction.current.fleet.find(s => s.hull.id === scene.ships.find(h => h.isSelf).id).hull.heading)")
    steer(0)
    for tier, meters, width in (("mid", 82, 320), ("far", 175, 160)):
        until(f"sailSamples().slice(0,4).every(s => s.meters >= {meters})")
        steer(0, True)
        until(f"sailSamples().slice(0,4).every(s => s.lod === '{tier}' && s.width === {width})")
        rows = receipt("four-" + tier)
        if tier == "mid":
            steer(0)
    previous = rows
    publishers[1].guest("publisher.close(); await publisher.session.close()")
    c.switch(viewer)
    until("sailSamples()[1].lod === 'pennant' && !textures.has(names[1])")
    until("sailSamples().every((s,i) => i === 1 || i === 4 || s.last > " +
          str(max(row.get("last") or 0 for row in previous)) + ")")
    until("sailSamples()[4].lod === 'far' && sailSamples()[4].width === 160")
    assert [s["lod"] for s in receipt("replacement")] == ["far", "pennant", "far", "far", "far"]
    offers = c.evaluate("return negotiations")
    assert all(1 <= row["sections"] <= 5 and row["bytes"] <= 32000 for row in offers), offers
    assert min(row["sections"] for row in offers) < 5, offers
    assert any(row["type"] == "offer" for row in offers), offers
    (evidence / "negotiations.json").write_text(json.dumps(offers, indent=2))
    print("multi passed", flush=True)


def publisher(c, origin, name, color):
    tab = c.new_tab(origin + "/net/session.js")
    ship = c.guest("""
      const {HarbourSession} = await import('/net/session.js');
      const {SailMedia} = await import('/net/media.js');
      const session = await HarbourSession.open({name:args[0]});
      const media = session.media.bind(session);
      session.media = async (admission, action) => {
        try { return await media(admission,action); }
        catch (e) { throw Error('ship '+session.prediction.current?.ship+' '+Object.keys(action)[0]+' '+e.message); }
      };
      const view = {requestedSailLayer:()=>0, setSailSource:()=>{}};
      window.publisher = new SailMedia(session,view,()=>{});
      const canvas = document.createElement('canvas'); canvas.width=640; canvas.height=480;
      const ctx = canvas.getContext('2d');
      let seq=0;
      function paint() {
        ctx.fillStyle=args[1]; ctx.fillRect(0,0,640,480); ctx.fillStyle='white';
        ctx.fillRect((seq++ * 7) % 620,40,8,40);
      }
      paint(); setInterval(paint,66);
      await publisher.start(canvas, false, {publisherOnly: true});
      return session.prediction.current.ship;
    """, name, color)
    return tab, ship
