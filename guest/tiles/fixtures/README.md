# Tile wire fixtures

Message streams written by `guest/tiles` for GUEST-SPEC §1, with the source frames they
came from. A painter checks itself against them; when it and this encoder disagree with the
spec, the spec decides. Regenerate with:

```sh
hirsel build --release --set build.root_limit=1073741824 guest/tiles/tool -o .local/tiles-tool
(cd guest/tiles/fixtures && ../../../.local/tiles-tool fixtures)
python3 guest/laws/tiles_reference.py guest/tiles/fixtures --write
```

The tool writes the sources, streams and `case.json`. `guest/laws/tiles_reference.py`, a
painter written from §1 alone (zlib and Pillow), replays each stream, checks it against the
sources and writes the finals; without `--write` it checks them.

## Layout

One directory per case. All integers are little-endian.

| File | Contents |
|---|---|
| `case.json` | `rw`, `rh` (root size), `frames` (source frame count), and per tier `t`, `s` (scale), `w`, `h` (tier image size), `messages` (count in the stream) |
| `source-K.rgba` | Source frame `K` (from 0): `rw × rh` root pixels, rows top to bottom, 4 bytes each, `R, G, B` then a byte to ignore |
| `tierT.stream` | Every message the tier sent, in order: a `u32` length, then the message (`Tiles` 0x01 or `Cursor` 0x02) |
| `tierT-final.rgba` | The tier image after the whole stream: `w × h` pixels of `R, G, B, 255`. What the stream paints: §1.1's downscale of the last source frame exactly on `Deflate` tiles, and its Pillow (libjpeg) decode on `Jpeg` tiles |

Each stream is one sender with one viewer that joined before the first frame. Frame `K`'s
damage was sent until nothing was pending, owed or in flight, and then frame `K + 1` began,
so the stream holds whole frames in order (`LAST` closes each); a few one-tile sweep frames
(§3.3) can sit between them. Budgets are the §0.2 defaults.

`Jpeg` records (§4.5) are lossy. A painter matches `tierT-final.rgba` exactly when its JPEG
decoder agrees with libjpeg's, as browsers do; otherwise it compares `Jpeg` tiles under the
tolerance stated in `guest/laws/tiles_reference.py`.

## Cases

| Case | Root | What it covers |
|---|---|---|
| `small` | 130 × 70 | Clipped edge tiles at every tier; a typed patch, then a 9-pixel scroll; a `Cursor` (12 × 20) before the tiles of frames 0 and 1; most runs are `Jpeg` |
| `noise` | 200 × 130 | Incompressible pixels: every run is sent as `Jpeg` (§4.5) |
| `wide` | 1930 × 12 | Divisor 3 (`s` = 3, 6, 12) with clipped blocks on the right and bottom edges; its gradients are sent as `Jpeg` |
| `photo` | 256 × 144 | A photo-like desktop with a 128 × 72 video at (64, 36) that changes in each of 5 frames: `Jpeg` runs over clipped edge tiles, beside `Deflate` runs at `Full` |
