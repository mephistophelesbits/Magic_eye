"use strict";
// Turn a decoded depth map into 3D Gaussian splats, and write them as the
// standard 3DGS .ply that splat viewers (SuperSplat, Spark, gsplat.js, the
// antimatter15 viewer, Polycam, ...) open.
//
// The decoder only recovers a front-facing relief, so this is a sheet of
// gaussians lying on that surface: one per sampled pixel, flattened along the
// surface normal and stretched along steep slopes so the sheet has no gaps.
//
// Coordinates follow the 3DGS / COLMAP convention: x right, y down, z away
// from the viewer. The image spans 2 units across, centred on the origin, and
// nearer points (higher depth) get smaller z.

import { clamp, colorizeRelief } from "./decoder.js";

export var SH_C0 = 0.28209479177387814;   // degree-0 spherical-harmonic constant

// depth: Float32Array w*h in 0..1 (nearer = larger).
// opts.step       sample every step-th pixel (default 2)
// opts.depthScale relief height, in units of half the image width (default 0.55,
//                 the same as the page's Model view)
// opts.minDepth   drop samples flatter than this, e.g. 0.06 keeps only the shape
//                 and loses the background plane (default 0: keep everything)
// opts.colors     RGBA Uint8ClampedArray w*h*4; default: the shaded relief ramp
// opts.opacity    0..1 (default 0.92)
// Returns { count, positions, colors, opacities, scales, rotations }, all flat
// Float32Arrays: xyz, rgb 0..1, alpha 0..1, linear sigma xyz, quaternion wxyz.
export function depthToSplats(depth, w, h, opts) {
  opts = opts || {};
  var step = Math.max(1, opts.step | 0 || 2);
  var ZS = opts.depthScale != null ? opts.depthScale : 0.55;
  var minDepth = opts.minDepth || 0;
  var alpha = opts.opacity != null ? opts.opacity : 0.92;
  var px = opts.colors || colorizeRelief(depth, w, h);

  var u = 2 / Math.max(1, w - 1);           // world units per pixel
  var sigma = 0.6 * step * u;               // neighbours overlap at ~1 sigma
  var cx = (w - 1) / 2, cy = (h - 1) / 2;

  var cap = Math.ceil(w / step) * Math.ceil(h / step);
  var pos = new Float32Array(cap * 3), col = new Float32Array(cap * 3);
  var opa = new Float32Array(cap), scl = new Float32Array(cap * 3), rot = new Float32Array(cap * 4);
  var n = 0;

  for (var y = 0; y < h; y += step) {
    for (var x = 0; x < w; x += step) {
      var i = y * w + x, d = depth[i];
      if (d < minDepth) continue;

      // surface slope in world units: z = -ZS * depth
      var gx = -ZS * (depth[y * w + clamp(x + 1, 0, w - 1)] - depth[y * w + clamp(x - 1, 0, w - 1)]) / (2 * u);
      var gy = -ZS * (depth[clamp(y + 1, 0, h - 1) * w + x] - depth[clamp(y - 1, 0, h - 1) * w + x]) / (2 * u);

      // Orthonormal frame on the surface: e0 along the x tangent (1,0,gx),
      // e2 the normal tx × ty = (-gx,-gy,1), e1 = e2 × e0. Right-handed.
      var l0 = Math.sqrt(1 + gx * gx);
      var e0x = 1 / l0, e0y = 0, e0z = gx / l0;
      var l2 = Math.sqrt(gx * gx + gy * gy + 1);
      var e2x = -gx / l2, e2y = -gy / l2, e2z = 1 / l2;
      var e1x = e2y * e0z - e2z * e0y, e1y = e2z * e0x - e2x * e0z, e1z = e2x * e0y - e2y * e0x;

      var o3 = n * 3, o4 = n * 4;
      pos[o3] = (x - cx) * u; pos[o3 + 1] = (y - cy) * u; pos[o3 + 2] = -ZS * d;
      col[o3] = px[i * 4] / 255; col[o3 + 1] = px[i * 4 + 1] / 255; col[o3 + 2] = px[i * 4 + 2] / 255;
      opa[n] = alpha;
      // stretch along the slope so the sheet stays closed on steep walls, but
      // not without limit: a depth cliff would otherwise become one long streak
      scl[o3] = sigma * Math.min(l0, 4);
      scl[o3 + 1] = sigma * Math.min(e1y + gy * e1z, 4);   // ty = (0,1,gy) projected on e1
      scl[o3 + 2] = sigma * 0.12;               // thin along the normal
      matToQuat(e0x, e1x, e2x, e0y, e1y, e2y, e0z, e1z, e2z, rot, o4);
      n++;
    }
  }
  return {
    count: n,
    positions: pos.subarray(0, n * 3), colors: col.subarray(0, n * 3),
    opacities: opa.subarray(0, n), scales: scl.subarray(0, n * 3), rotations: rot.subarray(0, n * 4)
  };
}

// Row-major 3x3 rotation matrix -> unit quaternion (w,x,y,z) written to out[o..o+3].
function matToQuat(m00, m01, m02, m10, m11, m12, m20, m21, m22, out, o) {
  var tr = m00 + m11 + m22, s, qw, qx, qy, qz;
  if (tr > 0) {
    s = Math.sqrt(tr + 1) * 2;
    qw = 0.25 * s; qx = (m21 - m12) / s; qy = (m02 - m20) / s; qz = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    qw = (m21 - m12) / s; qx = 0.25 * s; qy = (m01 + m10) / s; qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    qw = (m02 - m20) / s; qx = (m01 + m10) / s; qy = 0.25 * s; qz = (m12 + m21) / s;
  } else {
    s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    qw = (m10 - m01) / s; qx = (m02 + m20) / s; qy = (m12 + m21) / s; qz = 0.25 * s;
  }
  var l = Math.sqrt(qw * qw + qx * qx + qy * qy + qz * qz);
  out[o] = qw / l; out[o + 1] = qx / l; out[o + 2] = qy / l; out[o + 3] = qz / l;
}

// Per-splat 3D covariance R·S²·Rᵀ as 6 floats (xx, xy, xz, yy, yz, zz), the
// form a renderer projects to screen space.
export function splatCovariances(s) {
  var out = new Float32Array(s.count * 6);
  for (var i = 0; i < s.count; i++) {
    var q = i * 4, w = s.rotations[q], x = s.rotations[q + 1], y = s.rotations[q + 2], z = s.rotations[q + 3];
    var r00 = 1 - 2 * (y * y + z * z), r01 = 2 * (x * y - w * z), r02 = 2 * (x * z + w * y);
    var r10 = 2 * (x * y + w * z), r11 = 1 - 2 * (x * x + z * z), r12 = 2 * (y * z - w * x);
    var r20 = 2 * (x * z - w * y), r21 = 2 * (y * z + w * x), r22 = 1 - 2 * (x * x + y * y);
    var a = s.scales[i * 3], b = s.scales[i * 3 + 1], c = s.scales[i * 3 + 2];
    var a2 = a * a, b2 = b * b, c2 = c * c, o = i * 6;
    out[o]     = r00 * r00 * a2 + r01 * r01 * b2 + r02 * r02 * c2;
    out[o + 1] = r00 * r10 * a2 + r01 * r11 * b2 + r02 * r12 * c2;
    out[o + 2] = r00 * r20 * a2 + r01 * r21 * b2 + r02 * r22 * c2;
    out[o + 3] = r10 * r10 * a2 + r11 * r11 * b2 + r12 * r12 * c2;
    out[o + 4] = r10 * r20 * a2 + r11 * r21 * b2 + r12 * r22 * c2;
    out[o + 5] = r20 * r20 * a2 + r21 * r21 * b2 + r22 * r22 * c2;
  }
  return out;
}

// The property layout of the reference 3DGS .ply, degree-0 colour only (no
// f_rest_*: a relief has no view-dependent colour, and it cuts the file 3.6x).
export var PLY_PROPS = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2",
  "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];

// Binary little-endian .ply as an ArrayBuffer. Stored the way 3DGS trains them:
// colour as SH DC coefficients, opacity as a logit, scales as natural logs.
export function encodeSplatPly(s) {
  var header = "ply\nformat binary_little_endian 1.0\n" +
    "comment Magic Eye decoder: depth relief as 3D gaussians\n" +
    "element vertex " + s.count + "\n" +
    PLY_PROPS.map(function (p) { return "property float " + p + "\n"; }).join("") +
    "end_header\n";
  var hb = new TextEncoder().encode(header);
  var stride = PLY_PROPS.length * 4;
  var buf = new ArrayBuffer(hb.length + s.count * stride);
  new Uint8Array(buf).set(hb);
  var dv = new DataView(buf, hb.length);
  for (var i = 0; i < s.count; i++) {
    var o = i * stride, i3 = i * 3, i4 = i * 4;
    var a = clamp(s.opacities[i], 1e-4, 1 - 1e-4);
    var v = [
      s.positions[i3], s.positions[i3 + 1], s.positions[i3 + 2], 0, 0, 0,
      (s.colors[i3] - 0.5) / SH_C0, (s.colors[i3 + 1] - 0.5) / SH_C0, (s.colors[i3 + 2] - 0.5) / SH_C0,
      Math.log(a / (1 - a)),
      Math.log(s.scales[i3]), Math.log(s.scales[i3 + 1]), Math.log(s.scales[i3 + 2]),
      s.rotations[i4], s.rotations[i4 + 1], s.rotations[i4 + 2], s.rotations[i4 + 3]
    ];
    for (var k = 0; k < v.length; k++) dv.setFloat32(o + k * 4, v[k], true);
  }
  return buf;
}
