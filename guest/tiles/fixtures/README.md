# Tile wire fixtures

Message streams written by `guest/tiles` for GUEST-SPEC §1, with the source frames they
came from. A painter checks itself against them; when it and this encoder disagree with the
spec, the spec decides. Regenerate with:

```sh
hirsel build --release --set build.root_limit=1073741824 guest/tiles/tool -o .local/tiles-tool
(cd guest/tiles/fixtures && ../../../.local/tiles-tool fixtures)
```

## Layout

One directory per case. All integers are little-endian.

| File | Contents |
|---|---|
| `case.json` | `rw`, `rh` (root size), `frames` (source frame count), and per tier `t`, `s` (scale), `w`, `h` (tier image size), `messages` (count in the stream) |
| `source-K.rgba` | Source frame `K` (from 0): `rw × rh` root pixels, rows top to bottom, 4 bytes each, `R, G, B` then a byte to ignore |
| `tierT.stream` | Every message the tier sent, in order: a `u32` length, then the message (`Tiles` 0x01 or `Cursor` 0x02) |
| `tierT-final.rgba` | The tier image after the whole stream: `w × h` pixels of `R, G, B, 255`. It equals §1.1's downscale of the last source frame |

Each stream is one sender with one viewer that joined before the first frame. Frame `K`'s
damage was sent until nothing was pending, owed or in flight, and then frame `K + 1` began,
so the stream holds whole frames in order (`LAST` closes each); a few one-tile sweep frames
(§3.3) can sit between them. Budgets are the §0.2 defaults.

## Cases

| Case | Root | What it covers |
|---|---|---|
| `small` | 130 × 70 | Clipped edge tiles at every tier; a typed patch, then a 9-pixel scroll; a `Cursor` (12 × 20) before the tiles of frames 0 and 1 |
| `noise` | 200 × 130 | Incompressible pixels: stored DEFLATE blocks, runs split at `ceil(n/2)` (§1.3), messages near 16 KiB |
| `wide` | 1930 × 12 | Divisor 3 (`s` = 3, 6, 12) with clipped blocks on the right and bottom edges |
