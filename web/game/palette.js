// Time-of-day palettes. timeOfDay: 0 day, 0.5 golden hour, 1 dusk (continuous).
import { hexRgb as C, mix3, lerp, clamp } from './math.js';

const KEYS = [
  {
    zenith: C('#5FB8F2'), mid: C('#A8DDFB'), horizon: C('#E2F4FF'), fog: C('#D4EEFC'),
    sunCol: C('#FFFCEB'), sunEl: 0.95, sunAz: 2.3, sunSize: 0.0022,
    lit: [1.0, 1.0, 0.98], shade: [0.6, 0.64, 0.86], rim: [1, 1, 1],
    deep: C('#0B4FA8'), midW: C('#1877D6'), shoal: C('#2EC4C6'), foam: C('#F4FBFF'),
    glass: C('#CFE9F2'), ribbon: C('#FFFFFF'), sailGain: 0.9, golden: 0.0, dusk: 0.0,
    fogNear: 220, fogFar: 900,
  },
  {
    zenith: C('#5B6FB8'), mid: C('#F7A77A'), horizon: C('#FFD9A0'), fog: C('#F9C99A'),
    sunCol: C('#FFF1C9'), sunEl: 0.07, sunAz: 2.75, sunSize: 0.0045,
    lit: [1.06, 0.86, 0.7], shade: [0.56, 0.5, 0.78], rim: [1.0, 0.85, 0.6],
    deep: C('#1E4C9E'), midW: C('#3B74C4'), shoal: C('#4CC3B6'), foam: C('#FFEBD6'),
    glass: C('#FFE3A6'), ribbon: C('#FFF3E2'), sailGain: 1.0, golden: 1.0, dusk: 0.35,
    fogNear: 180, fogFar: 760,
  },
  {
    zenith: C('#1B2A6B'), mid: C('#4B4F9E'), horizon: C('#8A73B5'), fog: C('#56559A'),
    sunCol: C('#FFB38A'), sunEl: -0.05, sunAz: 2.9, sunSize: 0.004,
    lit: [0.8, 0.82, 1.04], shade: [0.46, 0.48, 0.78], rim: [0.8, 0.85, 1.0],
    deep: C('#2A3C8E'), midW: C('#3C4FA3'), shoal: C('#3E8FA8'), foam: C('#DCE4FF'),
    glass: C('#FFD978'), ribbon: C('#E2E6FF'), sailGain: 1.1, golden: 0.25, dusk: 1.0,
    fogNear: 150, fogFar: 640,
  },
];

const PAL_KEYS = Object.keys(KEYS[0]);

export function paletteAt(t, out = {}) {
  t = clamp(t, 0, 1);
  const i = t < 0.5 ? 0 : 1;
  const f = (t - i * 0.5) / 0.5;
  const a = KEYS[i], b = KEYS[i + 1];
  for (let j = 0; j < PAL_KEYS.length; j++) {
    const k = PAL_KEYS[j], va = a[k], vb = b[k];
    if (Array.isArray(va)) {
      const dst = out[k] ?? (out[k] = [0, 0, 0]);
      dst[0] = lerp(va[0], vb[0], f);
      dst[1] = lerp(va[1], vb[1], f);
      dst[2] = lerp(va[2], vb[2], f);
    } else {
      out[k] = lerp(va, vb, f);
    }
  }
  const el = out.sunEl, az = out.sunAz;
  const sd = out.sunDir ?? (out.sunDir = [0, 0, 0]);
  sd[0] = Math.cos(el) * Math.sin(az);
  sd[1] = Math.sin(el);
  sd[2] = Math.cos(el) * Math.cos(az);
  // Keep a readable key light after sunset: never below 22 degrees.
  const kel = Math.max(el, 0.38);
  const ld = out.lightDir ?? (out.lightDir = [0, 0, 0]);
  ld[0] = Math.cos(kel) * Math.sin(az);
  ld[1] = Math.sin(kel);
  ld[2] = Math.cos(kel) * Math.cos(az);
  return out;
}
