import { test } from "node:test";
import assert from "node:assert/strict";
import { makeTestStereogram, detectPeriod, decodeDepth } from "../decoder.js";

// Seeded LCG so the generated wallpaper (and so the result) is reproducible.
function lcg(seed) {
  let s = seed;
  return () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
}

// The README claims: on a synthetic stereogram with a known depth map the
// period locks exactly and the mean absolute depth error is 0.058 (0-1 scale).
test("decoder recovers the test shark within the README's 0.058 accuracy", () => {
  const t = makeTestStereogram(780, 460, lcg(12345));

  // Generator eye separation is 112 px, so the far plane repeats every 56 px.
  const { period } = detectPeriod(t.data, t.w, t.h);
  assert.equal(period, 56, "period should lock exactly");

  const res = decodeDepth(t.data, t.w, t.h, period);
  assert.ok(res, "expected a decode result");

  // The truth map peaks at 0.8; the decoder stretches its output to 0..1.
  let peak = 0;
  for (const v of t.depth) if (v > peak) peak = v;

  // Decoder pixel x matches x against x + s, so it measures the surface at the
  // midpoint of that pair, about half a period to the right in the truth map.
  const off = period >> 1;
  let err = 0, n = 0;
  for (let y = 0; y < res.dh; y++) {
    for (let x = 0; x < res.dw; x++) {
      err += Math.abs(res.depth[y * res.dw + x] - t.depth[y * t.w + x + off] / peak);
      n++;
    }
  }
  const mae = err / n;
  assert.ok(mae <= 0.058, `mean absolute depth error ${mae.toFixed(4)} exceeds 0.058`);
});
