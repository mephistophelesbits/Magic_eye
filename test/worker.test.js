import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeJob, decodeDepth, detectPeriod, polish } from "../decoder.js";

function tiledRGBA(w, h, period, seed = 1) {
  let s = seed;
  const rand = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff; };
  const data = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    const base = new Uint8ClampedArray(period).map(() => (rand() * 255) | 0);
    for (let x = 0; x < w; x++) {
      const v = base[x % period], o = (y * w + x) * 4;
      data[o] = data[o + 1] = data[o + 2] = v; data[o + 3] = 255;
    }
  }
  return data;
}

test("detectPeriod and decodeDepth report rising progress ending at 1", () => {
  const w = 300, h = 20, data = tiledRGBA(w, h, 40);
  for (const run of [
    (cb) => detectPeriod(data, w, h, cb),
    (cb) => decodeDepth(data, w, h, 40, cb),
  ]) {
    const seen = [];
    run((f) => seen.push(f));
    assert.ok(seen.length > 1);
    for (let i = 1; i < seen.length; i++) assert.ok(seen[i] > seen[i - 1]);
    assert.equal(seen.at(-1), 1);
  }
});

test("decodeJob with autoPeriod finds the period and polishes at the requested passes", () => {
  const w = 300, h = 20, data = tiledRGBA(w, h, 40);
  const stages = [];
  const r = decodeJob({ data, w, h, autoPeriod: true, period: 100, passes: 2 },
    (stage, frac) => stages.push(frac));
  assert.ok(Math.abs(r.period - 40) <= 1);
  assert.ok(r.confidence > 0.5);
  assert.equal(r.passes, 2);
  assert.deepEqual(Array.from(r.polished), Array.from(polish(r.depth, r.dw, r.dh, 2)));
  for (let i = 1; i < stages.length; i++) assert.ok(stages[i] >= stages[i - 1]);
  assert.equal(stages.at(-1), 1);
});

test("decodeJob returns null depth when the period is too wide", () => {
  const w = 60, h = 10, data = new Uint8ClampedArray(w * h * 4).fill(255);
  const r = decodeJob({ data, w, h, autoPeriod: false, period: 100, passes: 0 });
  assert.equal(r.depth, null);
  assert.equal(r.period, 100);
});

test("decode-worker answers decode and polish messages", async () => {
  const sent = [];
  globalThis.self = { postMessage: (m) => sent.push(m) };
  await import("../decode-worker.js");
  const w = 300, h = 20, data = tiledRGBA(w, h, 40);

  self.onmessage({ data: { type: "polish", job: 1, passes: 1 } });
  assert.equal(sent.at(-1).type, "error", "polish before any decode is an error, not a throw");

  self.onmessage({ data: { type: "decode", job: 2, data: data.buffer, w, h, autoPeriod: true, period: 100, passes: 1 } });
  const progress = sent.filter((m) => m.type === "progress" && m.job === 2);
  assert.ok(progress.length >= 5, "progress is reported while decoding");
  const done = sent.at(-1);
  assert.equal(done.type, "decoded");
  assert.equal(done.job, 2);
  assert.ok(Math.abs(done.period - 40) <= 1);
  const depth = new Float32Array(done.depth);
  assert.equal(depth.length, done.dw * done.dh);
  assert.equal(new Float32Array(done.polished).length, depth.length);

  self.onmessage({ data: { type: "polish", job: 3, passes: 3 } });
  const pol = sent.at(-1);
  assert.equal(pol.type, "polished");
  assert.equal(pol.passes, 3);
  assert.deepEqual(Array.from(new Float32Array(pol.polished)), Array.from(polish(depth, done.dw, done.dh, 3)));
  delete globalThis.self;
});
