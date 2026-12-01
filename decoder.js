"use strict";

export function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

export function boxH(buf, w, h, r) {
  var out = new Float32Array(w * h), inv = 1 / (2 * r + 1);
  for (var y = 0; y < h; y++) {
    var row = y * w, sum = 0;
    for (var x = -r; x <= r; x++) sum += buf[row + clamp(x, 0, w - 1)];
    for (var x2 = 0; x2 < w; x2++) {
      out[row + x2] = sum * inv;
      sum += buf[row + clamp(x2 + r + 1, 0, w - 1)] - buf[row + clamp(x2 - r, 0, w - 1)];
    }
  }
  return out;
}

// Exact 3x3 median via a fixed 19-exchange network (Paeth / Devillard).
// Same result as sorting the 9 samples, ~10x faster than Array.prototype.sort.
export function median3(src, w, h) {
  var out = new Float32Array(w * h);
  for (var y = 0; y < h; y++) {
    var ru = clamp(y - 1, 0, h - 1) * w, rc = y * w, rd = clamp(y + 1, 0, h - 1) * w;
    for (var x = 0; x < w; x++) {
      var xl = x > 0 ? x - 1 : 0, xr = x < w - 1 ? x + 1 : w - 1, t;
      var p0 = src[ru + xl], p1 = src[ru + x], p2 = src[ru + xr];
      var p3 = src[rc + xl], p4 = src[rc + x], p5 = src[rc + xr];
      var p6 = src[rd + xl], p7 = src[rd + x], p8 = src[rd + xr];
      if (p1 > p2) { t = p1; p1 = p2; p2 = t; }
      if (p4 > p5) { t = p4; p4 = p5; p5 = t; }
      if (p7 > p8) { t = p7; p7 = p8; p8 = t; }
      if (p0 > p1) { t = p0; p0 = p1; p1 = t; }
      if (p3 > p4) { t = p3; p3 = p4; p4 = t; }
      if (p6 > p7) { t = p6; p6 = p7; p7 = t; }
      if (p1 > p2) { t = p1; p1 = p2; p2 = t; }
      if (p4 > p5) { t = p4; p4 = p5; p5 = t; }
      if (p7 > p8) { t = p7; p7 = p8; p8 = t; }
      if (p0 > p3) { t = p0; p0 = p3; p3 = t; }
      if (p5 > p8) { t = p5; p5 = p8; p8 = t; }
      if (p4 > p7) { t = p4; p4 = p7; p7 = t; }
      if (p3 > p6) { t = p3; p3 = p6; p6 = t; }
      if (p1 > p4) { t = p1; p1 = p4; p4 = t; }
      if (p2 > p5) { t = p2; p2 = p5; p5 = t; }
      if (p4 > p7) { t = p4; p4 = p7; p7 = t; }
      if (p4 > p2) { t = p4; p4 = p2; p2 = t; }
      if (p6 > p4) { t = p6; p6 = p4; p4 = t; }
      if (p4 > p2) { t = p4; p4 = p2; p2 = t; }
      out[rc + x] = p4;
    }
  }
  return out;
}

export function polish(depth, w, h, passes) {
  var d = median3(depth, w, h);
  for (var i = 0; i < passes; i++) d = boxV(boxH(d, w, h, 2), w, h, 2);
  return d;
}

// onProgress(frac), optional: called with 0..1 as the search advances.
export function detectPeriod(d, w, h, onProgress) {
  var lo = 20, hi = Math.min(320, Math.floor(w / 2.6));
  if (hi <= lo) return { period: lo, confidence: 0 };
  var cost = new Float64Array(hi + 1);
  for (var s = lo; s <= hi; s++) {
    var sum = 0, n = 0;
    for (var y = 0; y < h; y += 2) {
      var row = y * w * 4;
      for (var x = 0; x + s < w; x += 2) {
        var a = row + x * 4, b = a + s * 4;
        sum += Math.abs(d[a] - d[b]) + Math.abs(d[a + 1] - d[b + 1]) + Math.abs(d[a + 2] - d[b + 2]);
        n++;
      }
    }
    cost[s] = n ? sum / n : 1e9;
    if (onProgress) onProgress((s - lo + 1) / (hi - lo + 1));
  }
  var best = lo;
  for (var s2 = lo; s2 <= hi; s2++) if (cost[s2] < cost[best]) best = s2;

  var sorted = Array.prototype.slice.call(cost, lo, hi + 1).sort(function (p, q) { return p - q; });
  var baseline = sorted[Math.floor(sorted.length * 0.5)];
  var thr = Math.min(cost[best] * 1.25, baseline * 0.80);
  for (var s3 = lo + 1; s3 < best; s3++) {
    if (cost[s3] < thr && cost[s3] <= cost[s3 - 1] && cost[s3] <= cost[s3 + 1]) { best = s3; break; }
  }

  // Confidence: how far below the typical (median) cost the winner sits. A real
  // stereogram has a sharp dip (confidence -> 1); noise has none (-> 0).
  var confidence = baseline > 1e-9 ? clamp(1 - cost[best] / baseline, 0, 1) : 0;
  return { period: best, confidence: confidence };
}

// onProgress(frac), optional: called with 0..1 as the shift sweep advances.
export function decodeDepth(data, w, h, period, onProgress) {
  var d = data;
  var sMin = Math.max(8, Math.round(period * 0.70));
  var sMax = Math.max(sMin + 2, Math.round(period * 1.05));
  var dw = w - sMax;
  if (dw < 40) return null;

  var bestCost = new Float32Array(dw * h);
  for (var i = 0; i < dw * h; i++) bestCost[i] = Infinity;
  var bestS = new Int16Array(dw * h);
  var raw = new Float32Array(dw * h);
  var cLo = new Float32Array(dw * h), cHi = new Float32Array(dw * h), prevAgg = null;
  for (var i2 = 0; i2 < dw * h; i2++) { cLo[i2] = Infinity; cHi[i2] = Infinity; }

  for (var s = sMin; s <= sMax; s++) {
    for (var y = 0; y < h; y++) {
      var rs = y * w * 4, rd = y * dw;
      for (var x = 0; x < dw; x++) {
        var a = rs + x * 4, b = a + s * 4;
        raw[rd + x] = Math.abs(d[a] - d[b]) + Math.abs(d[a + 1] - d[b + 1]) + Math.abs(d[a + 2] - d[b + 2]);
      }
    }
    var agg = boxV(boxH(raw, dw, h, 4), dw, h, 3);
    for (var j = 0; j < dw * h; j++) {
      var aj = agg[j];
      if (aj < bestCost[j]) {
        bestCost[j] = aj; bestS[j] = s;
        cLo[j] = prevAgg ? prevAgg[j] : Infinity;
        cHi[j] = Infinity;
      } else if (bestS[j] === s - 1) {
        cHi[j] = aj;
      }
    }
    prevAgg = agg;
    if (onProgress) onProgress((s - sMin + 1) / (sMax - sMin + 1));
  }

  var depth = new Float32Array(dw * h);
  var span = Math.max(1, period - sMin);
  for (var m = 0; m < dw * h; m++) {
    var c0 = bestCost[m], cm = cLo[m], cp = cHi[m], dlt = 0;
    if (cm < Infinity && cp < Infinity) {
      var den = cm - 2 * c0 + cp;
      if (den > 1e-6) dlt = clamp(0.5 * (cm - cp) / den, -0.5, 0.5);
    }
    depth[m] = clamp((period - (bestS[m] + dlt)) / span, 0, 1);
  }

  var n = dw * h, histo = new Int32Array(257), acc = 0, loP = -1, hiP = 1;
  var clean = median3(depth, dw, h);
  for (var m2 = 0; m2 < n; m2++) histo[(clean[m2] * 256) | 0]++;
  for (var bb = 0; bb <= 256; bb++) {
    acc += histo[bb];
    if (loP < 0 && acc >= n * 0.01) loP = bb / 256;
    if (acc >= n * 0.99) { hiP = (bb + 1) / 256; break; }
  }
  if (hiP - loP > 0.04) {
    var inv = 1 / (hiP - loP);
    for (var m3 = 0; m3 < n; m3++) depth[m3] = clamp((depth[m3] - loP) * inv, 0, 1);
  }

  return { depth: depth, shift: bestS, dw: dw, dh: h };
}

var RAMP = [[79, 184, 201], [233, 229, 219], [232, 163, 61]];
export function ramp(t) {
  var i = t < 0.5 ? 0 : 1, f = t < 0.5 ? t * 2 : (t - 0.5) * 2;
  var a = RAMP[i], b = RAMP[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

export function colorizeRelief(d, w, h) {
  var px = new Uint8ClampedArray(w * h * 4);
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var i = y * w + x, o = i * 4, z = d[i];
      var zx = d[clamp(x + 1, 0, w - 1) + y * w] - d[clamp(x - 1, 0, w - 1) + y * w];
      var zy = d[x + clamp(y + 1, 0, h - 1) * w] - d[x + clamp(y - 1, 0, h - 1) * w];
      var nx = -zx * 26, ny = -zy * 26, nz = 1;
      var len = Math.sqrt(nx * nx + ny * ny + nz * nz); nx /= len; ny /= len; nz /= len;
      var lum = clamp(nx * (-0.42) + ny * (-0.60) + nz * 0.68, 0, 1);
      var lit = 0.20 + 0.95 * lum;
      var c = ramp(0.30 + 0.55 * z);
      px[o] = c[0] * lit; px[o + 1] = c[1] * lit; px[o + 2] = c[2] * lit; px[o + 3] = 255;
    }
  }
  return px;
}

export function boxV(buf, w, h, r) {
  var out = new Float32Array(w * h), inv = 1 / (2 * r + 1);
  for (var x = 0; x < w; x++) {
    var sum = 0;
    for (var y = -r; y <= r; y++) sum += buf[clamp(y, 0, h - 1) * w + x];
    for (var y2 = 0; y2 < h; y2++) {
      out[y2 * w + x] = sum * inv;
      sum += buf[clamp(y2 + r + 1, 0, h - 1) * w + x] - buf[clamp(y2 - r, 0, h - 1) * w + x];
    }
  }
  return out;
}

// One full decode, as the page needs it: optional period detection, the depth
// sweep, then a polish at the current smoothing. Shared by decode-worker.js and
// the page's same-thread fallback. onProgress(stage, frac) reports overall 0..1.
export function decodeJob(job, onProgress) {
  var data = job.data, w = job.w, h = job.h, period = job.period, confidence = null;
  var report = onProgress || function () {};
  var decodeFrom = 0;
  if (job.autoPeriod) {
    var dp = detectPeriod(data, w, h, function (f) { report("Reading the pattern", f * 0.3); });
    period = dp.period; confidence = dp.confidence; decodeFrom = 0.3;
  }
  var res = decodeDepth(data, w, h, period, function (f) {
    report("Measuring pattern spacing", decodeFrom + f * (0.92 - decodeFrom));
  });
  if (!res) return { period: period, confidence: confidence, depth: null };
  report("Smoothing", 0.95);
  var polished = polish(res.depth, res.dw, res.dh, job.passes | 0);
  report("Done", 1);
  return { period: period, confidence: confidence, depth: res.depth, shift: res.shift,
           dw: res.dw, dh: res.dh, passes: job.passes | 0, polished: polished };
}

// ---------------------------------------------------------------- test stereogram

// Is (px,py) inside the triangle (ax,ay)-(bx,by)-(cx,cy)? Either winding.
function inTri(px, py, ax, ay, bx, by, cx, cy) {
  var d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  var d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  var d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  var neg = d1 < 0 || d2 < 0 || d3 < 0, pos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(neg && pos);
}

// Hidden surface for the test image: a shark, like the classic poster.
// Returns a 0..0.8 depth map with softened edges.
export function sharkDepth(w, h) {
  var depth = new Float32Array(w * h);
  var ex = w * 0.44, ey = h * 0.54, rx = w * 0.26, ry = h * 0.14;
  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) {
      var px = x + 0.5, py = y + 0.5, ux = (px - ex) / rx, uy = (py - ey) / ry;
      var hit = ux * ux + uy * uy <= 1 ||
        // tail (a quad, split into two triangles)
        inTri(px, py, w * 0.68, h * 0.54, w * 0.84, h * 0.34, w * 0.81, h * 0.54) ||
        inTri(px, py, w * 0.68, h * 0.54, w * 0.81, h * 0.54, w * 0.84, h * 0.72) ||
        // dorsal fin
        inTri(px, py, w * 0.36, h * 0.44, w * 0.44, h * 0.20, w * 0.52, h * 0.46) ||
        // pectoral fin
        inTri(px, py, w * 0.38, h * 0.64, w * 0.31, h * 0.82, w * 0.48, h * 0.67);
      depth[y * w + x] = hit ? 0.80 : 0;
    }
  }
  depth = boxV(boxH(depth, w, h, 6), w, h, 6);   // soften edges into a volume
  return boxV(boxH(depth, w, h, 4), w, h, 4);
}

// Render an autostereogram of `depth` (0..1, nearer = larger) using the
// Thimbleby, Inglis & Witten (1994) constraint algorithm over a blue mottled
// "water" wallpaper. `rand` supplies the texture noise; pass a seeded one for
// a reproducible image. Returns RGBA pixels.
export function renderStereogram(depth, w, h, rand) {
  rand = rand || Math.random;
  function tex(x, y) {
    var v = Math.sin(x * 0.055 + Math.sin(y * 0.045) * 3.1)
          + Math.sin((x * 0.5 + y) * 0.052 + Math.sin(x * 0.031) * 2.2)
          + Math.sin(y * 0.083 + Math.sin((x - y) * 0.021) * 2.6);
    v = clamp(v / 6 + 0.5 + (rand() - 0.5) * 0.55, 0, 1);
    return [46 + 159 * v, 124 + 114 * v, 183 + 65 * v];
  }

  var E = 112, mu = 0.30;
  var px = new Uint8ClampedArray(w * h * 4);
  var same = new Int32Array(w);

  for (var y = 0; y < h; y++) {
    for (var x = 0; x < w; x++) same[x] = x;
    for (var x2 = 0; x2 < w; x2++) {
      var z = depth[y * w + x2];
      var sep = Math.round((1 - mu * z) * E / (2 - mu * z));
      var left = x2 - (sep >> 1), right = left + sep;
      if (left >= 0 && right < w) {
        var visible = true, tt = 1, zt;
        do {
          zt = z + 2 * (2 - mu * z) * tt / (mu * E);
          var aa = x2 - tt, bb = x2 + tt;
          visible = (aa < 0 || depth[y * w + aa] < zt) && (bb >= w || depth[y * w + bb] < zt);
          tt++;
        } while (visible && zt < 1);
        if (visible) {
          var l = same[left];
          while (l !== left && l !== right) {
            if (l < right) { left = l; l = same[left]; }
            else { same[left] = right; left = right; l = same[left]; right = l; }
          }
          same[left] = right;
        }
      }
    }
    for (var x3 = w - 1; x3 >= 0; x3--) {
      var o = (y * w + x3) * 4;
      if (same[x3] === x3) {
        var cc = tex(x3, y);
        px[o] = cc[0]; px[o + 1] = cc[1]; px[o + 2] = cc[2];
      } else {
        var sp = (y * w + same[x3]) * 4;
        px[o] = px[sp]; px[o + 1] = px[sp + 1]; px[o + 2] = px[sp + 2];
      }
      px[o + 3] = 255;
    }
  }
  return px;
}

// A complete test stereogram with a known answer: the shark, 780x460 by default.
export function makeTestStereogram(w, h, rand) {
  w = w || 780; h = h || 460;
  var depth = sharkDepth(w, h);
  return { data: renderStereogram(depth, w, h, rand), w: w, h: h, depth: depth };
}
