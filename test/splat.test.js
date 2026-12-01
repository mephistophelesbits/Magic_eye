import { test } from "node:test";
import assert from "node:assert/strict";
import { depthToSplats, encodeSplatPly, splatCovariances, PLY_PROPS, SH_C0 } from "../splat.js";
import { sharkDepth } from "../decoder.js";

const near = (a, b, eps = 1e-5) => assert.ok(Math.abs(a - b) < eps, `${a} vs ${b}`);

// Minimal reader for what encodeSplatPly writes.
function readPly(buf) {
  const bytes = new Uint8Array(buf);
  const marker = new TextEncoder().encode("end_header\n");
  let end = -1;
  for (let i = 0; i < bytes.length && end < 0; i++) {
    if (marker.every((c, k) => bytes[i + k] === c)) end = i + marker.length;
  }
  const header = new TextDecoder().decode(bytes.subarray(0, end));
  const count = +/element vertex (\d+)/.exec(header)[1];
  const props = [...header.matchAll(/property float (\S+)/g)].map((m) => m[1]);
  const dv = new DataView(buf, end);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const r = {};
    props.forEach((p, k) => { r[p] = dv.getFloat32((i * props.length + k) * 4, true); });
    rows.push(r);
  }
  return { header, count, props, rows, bodyBytes: buf.byteLength - end };
}

function rotate(q, v) {  // q = [w,x,y,z]
  const [w, x, y, z] = q;
  const m = [
    [1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y)],
    [2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x)],
    [2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y)],
  ];
  return m.map((row) => row[0] * v[0] + row[1] * v[1] + row[2] * v[2]);
}

test("a flat depth map gives one axis-aligned, thin splat per sample", () => {
  const w = 9, h = 5, depth = new Float32Array(w * h).fill(0.5);
  const s = depthToSplats(depth, w, h, { step: 2, depthScale: 1 });
  assert.equal(s.count, 5 * 3);
  for (let i = 0; i < s.count; i++) {
    near(s.positions[i * 3 + 2], -0.5);
    near(Math.abs(s.rotations[i * 4]), 1);           // identity quaternion
    assert.ok(s.scales[i * 3 + 2] < s.scales[i * 3] / 4);
    near(s.scales[i * 3], s.scales[i * 3 + 1]);
  }
  // spans 2 units across, centred, y down
  near(s.positions[0], -1); near(s.positions[1], -0.5);
  near(s.positions[(s.count - 1) * 3], 1); near(s.positions[(s.count - 1) * 3 + 1], 0.5);
});

test("nearer depth means smaller z (3DGS camera looks down +z)", () => {
  const w = 3, h = 1, depth = Float32Array.from([0, 0.5, 1]);
  const s = depthToSplats(depth, w, h, { step: 1, depthScale: 1 });
  assert.ok(s.positions[2] > s.positions[5] && s.positions[5] > s.positions[8]);
});

test("on a slope, each splat's flat axis lines up with the surface normal", () => {
  const w = 20, h = 10, depth = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) depth[y * w + x] = x / (w - 1) * 0.5 + y / (h - 1) * 0.3;
  const ZS = 0.8, s = depthToSplats(depth, w, h, { step: 1, depthScale: ZS });
  const u = 2 / (w - 1);
  const gx = -ZS * 0.5 / (w - 1) / u, gy = -ZS * 0.3 / (h - 1) / u;
  const nl = Math.hypot(gx, gy, 1), normal = [-gx / nl, -gy / nl, 1 / nl];
  const i = 5 * w + 10;   // interior sample
  const q = Array.from(s.rotations.subarray(i * 4, i * 4 + 4));
  near(Math.hypot(...q), 1);
  rotate(q, [0, 0, 1]).forEach((c, k) => near(c, normal[k]));
  // covariance is thin along the normal, wide in the tangent plane
  const cv = splatCovariances(s).subarray(i * 6, i * 6 + 6);
  const quad = (v) => v[0] * v[0] * cv[0] + 2 * v[0] * v[1] * cv[1] + 2 * v[0] * v[2] * cv[2] +
    v[1] * v[1] * cv[3] + 2 * v[1] * v[2] * cv[4] + v[2] * v[2] * cv[5];
  const tx = [1 / Math.hypot(1, gx), 0, gx / Math.hypot(1, gx)];
  assert.ok(quad(normal) < quad(tx) / 20);
});

test("minDepth drops the background plane", () => {
  const w = 200, h = 120, depth = sharkDepth(w, h);
  const all = depthToSplats(depth, w, h, { step: 2 });
  const shape = depthToSplats(depth, w, h, { step: 2, minDepth: 0.06 });
  assert.equal(all.count, 100 * 60);
  assert.ok(shape.count > 200 && shape.count < all.count / 2);
  for (let i = 0; i < shape.count; i++) assert.ok(-shape.positions[i * 3 + 2] / 0.55 >= 0.06 - 1e-6);
});

test("custom colours pass through as 0..1 rgb", () => {
  const w = 2, h = 1, colors = Uint8ClampedArray.from([255, 0, 51, 255, 0, 255, 0, 255]);
  const s = depthToSplats(new Float32Array(2), w, h, { step: 1, colors });
  assert.deepEqual(Array.from(s.colors).map((c) => Math.round(c * 255)), [255, 0, 51, 0, 255, 0]);
});

test("encodeSplatPly writes the standard 3DGS layout and round-trips", () => {
  const w = 40, h = 24, depth = sharkDepth(w, h);
  const s = depthToSplats(depth, w, h, { step: 3, opacity: 0.8 });
  const ply = readPly(encodeSplatPly(s));
  assert.match(ply.header, /^ply\nformat binary_little_endian 1\.0\n/);
  assert.deepEqual(ply.props, PLY_PROPS);
  assert.equal(ply.count, s.count);
  assert.equal(ply.bodyBytes, s.count * PLY_PROPS.length * 4);
  for (const i of [0, 7, s.count - 1]) {
    const r = ply.rows[i];
    near(r.x, s.positions[i * 3]); near(r.z, s.positions[i * 3 + 2]);
    near(0.5 + SH_C0 * r.f_dc_1, s.colors[i * 3 + 1]);
    near(1 / (1 + Math.exp(-r.opacity)), 0.8);
    near(Math.exp(r.scale_0), s.scales[i * 3], 1e-6);
    near(Math.exp(r.scale_2), s.scales[i * 3 + 2], 1e-6);
    near(r.rot_0, s.rotations[i * 4]); near(r.rot_3, s.rotations[i * 4 + 3]);
    for (const p of PLY_PROPS) assert.ok(Number.isFinite(r[p]), p);
  }
});
