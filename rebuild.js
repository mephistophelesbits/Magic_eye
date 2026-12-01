"use strict";
// Helpers for the "rebuild as a full 3D model" experiment (rebuild.html).
// DOM-free so they can be tested in Node: they turn a decoded depth map into
// the two pictures the AI services need, and talk to fal.ai's queue API.

import { clamp, boxH, boxV } from "./decoder.js";

// ---------------------------------------------------------------- silhouette

// Otsu's threshold on a 0..1 field: the cut that best separates the flat
// background plane from the raised object.
export function otsu(d) {
  var hist = new Float64Array(256), n = d.length;
  for (var i = 0; i < n; i++) hist[clamp((d[i] * 255) | 0, 0, 255)]++;
  var total = 0;
  for (var k = 0; k < 256; k++) total += k * hist[k];
  var wB = 0, sumB = 0, best = -1, cut = 0.5;
  for (var t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    var wF = n - wB;
    if (!wF) break;
    sumB += t * hist[t];
    var mB = sumB / wB, mF = (total - sumB) / wF, between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) { best = between; cut = (t + 0.5) / 255; }
  }
  return cut;
}

// Foreground mask: above the Otsu cut, minus specks. Connected components
// smaller than `minFrac` of the largest are dropped (decode noise), so a
// scene with several real objects keeps all of them.
export function objectMask(d, w, h, minFrac) {
  minFrac = minFrac === undefined ? 0.04 : minFrac;
  var cut = otsu(d), n = w * h, mask = new Uint8Array(n);
  for (var i = 0; i < n; i++) mask[i] = d[i] > cut ? 1 : 0;

  var label = new Int32Array(n), sizes = [0], stack = new Int32Array(n);
  for (var s = 0; s < n; s++) {
    if (!mask[s] || label[s]) continue;
    var id = sizes.length, top = 0, size = 0;
    stack[top++] = s; label[s] = id;
    while (top) {
      var p = stack[--top], x = p % w, y = (p / w) | 0;
      size++;
      if (x > 0 && mask[p - 1] && !label[p - 1]) { label[p - 1] = id; stack[top++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) { label[p + 1] = id; stack[top++] = p + 1; }
      if (y > 0 && mask[p - w] && !label[p - w]) { label[p - w] = id; stack[top++] = p - w; }
      if (y < h - 1 && mask[p + w] && !label[p + w]) { label[p + w] = id; stack[top++] = p + w; }
    }
    sizes.push(size);
  }
  var biggest = Math.max.apply(null, sizes), keepMin = biggest * minFrac;
  for (var j = 0; j < n; j++) mask[j] = label[j] && sizes[label[j]] >= keepMin ? 1 : 0;
  return { mask: mask, cut: cut, area: biggest };
}

export function bbox(mask, w, h) {
  var x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (var y = 0; y < h; y++) for (var x = 0; x < w; x++) {
    if (!mask[y * w + x]) continue;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return x1 < 0 ? null : { x0: x0, y0: y0, x1: x1, y1: y1 };
}

// ---------------------------------------------------------------- guide images

function sample(buf, w, h, x, y) {           // bilinear, clamped
  x = clamp(x, 0, w - 1); y = clamp(y, 0, h - 1);
  var xi = Math.min(w - 2, x | 0), yi = Math.min(h - 2, y | 0), fx = x - xi, fy = y - yi, o = yi * w + xi;
  var a = buf[o] + (buf[o + 1] - buf[o]) * fx, b = buf[o + w] + (buf[o + w + 1] - buf[o + w]) * fx;
  return a + (b - a) * fy;
}

// Crop the object to a centred square with some margin and render the two
// images the pipeline sends out, both `size` x `size` RGBA:
//  - relief: the shape as matte grey clay, lit from the upper left, on white.
//    What an image-to-3D model or a vision model reads best.
//  - depth: a depth-ControlNet style map, white = near, black background.
export function guideImages(d, w, h, opts) {
  opts = opts || {};
  var size = opts.size || 768, pad = opts.pad === undefined ? 0.14 : opts.pad;
  var m = objectMask(d, w, h), box = bbox(m.mask, w, h);
  if (!box) return null;

  // Background level and object peak, for the depth ramp.
  var bg = 0, nb = 0, peak = 0;
  for (var i = 0; i < w * h; i++) {
    if (m.mask[i]) { if (d[i] > peak) peak = d[i]; }
    else { bg += d[i]; nb++; }
  }
  bg = nb ? bg / nb : 0;
  var range = Math.max(1e-3, peak - bg);

  // Soft-edged mask so the silhouette isn't a pixel staircase when scaled up.
  var soft = new Float32Array(w * h);
  for (var k = 0; k < w * h; k++) soft[k] = m.mask[k];
  soft = boxV(boxH(soft, w, h, 2), w, h, 2);
  // Shade from a smoothed copy: the decode has pixel-scale noise that would
  // otherwise read as a rough, pitted surface.
  var r = Math.max(2, Math.round(Math.max(w, h) / 160)), sm = d;
  for (var pass = 0; pass < 3; pass++) sm = boxV(boxH(sm, w, h, r), w, h, r);

  var bw = box.x1 - box.x0 + 1, bh = box.y1 - box.y0 + 1;
  var side = Math.max(bw, bh) * (1 + 2 * pad), cx = (box.x0 + box.x1 + 1) / 2, cy = (box.y0 + box.y1 + 1) / 2;
  var scale = side / size, ox = cx - side / 2, oy = cy - side / 2;

  // Height in output pixels for shading: the relief is shallow, so exaggerate.
  var relief = opts.relief || 0.22 * Math.max(bw, bh) / scale;
  var L = [-0.45, -0.55, 0.70], ln = Math.hypot(L[0], L[1], L[2]);
  L = [L[0] / ln, L[1] / ln, L[2] / ln];

  var rel = new Uint8ClampedArray(size * size * 4), dep = new Uint8ClampedArray(size * size * 4);
  for (var y = 0; y < size; y++) {
    for (var x = 0; x < size; x++) {
      var sx = ox + (x + 0.5) * scale - 0.5, sy = oy + (y + 0.5) * scale - 0.5, o = (y * size + x) * 4;
      var inside = sx >= 0 && sy >= 0 && sx <= w - 1 && sy <= h - 1;
      var a = inside ? sample(soft, w, h, sx, sy) : 0;
      a = clamp((a - 0.25) / 0.5, 0, 1);
      var z = inside ? clamp((sample(sm, w, h, sx, sy) - bg) / range, 0, 1) : 0;

      // Shading from the depth gradient, one output pixel apart.
      var zx = (sample(sm, w, h, sx + scale, sy) - sample(sm, w, h, sx - scale, sy)) / range * relief / 2;
      var zy = (sample(sm, w, h, sx, sy + scale) - sample(sm, w, h, sx, sy - scale)) / range * relief / 2;
      var nl = Math.hypot(zx, zy, 1), lam = clamp((-zx * L[0] - zy * L[1] + L[2]) / nl, 0, 1);
      var shade = 70 + 175 * lam;

      var bgc = 255;
      rel[o] = rel[o + 1] = rel[o + 2] = Math.round(bgc + (shade - bgc) * a);
      rel[o + 3] = 255;
      var dv = Math.round(255 * a * (0.30 + 0.70 * z));
      dep[o] = dep[o + 1] = dep[o + 2] = dv;
      dep[o + 3] = 255;
    }
  }
  return { relief: rel, depth: dep, size: size, box: box, coverage: m.area / (w * h) };
}

// ---------------------------------------------------------------- prompts

export function paintPrompt(name, detail) {
  var what = (name || "the object").trim();
  var extra = detail && detail.trim() ? ", " + detail.trim() : "";
  return "A realistic photograph of " + what + extra +
    ". The whole subject in frame and centred, seen from the same angle as the depth map," +
    " isolated on a plain white background, soft even studio lighting, sharp detail, no text.";
}

// What Claude is asked, with the two guide images attached.
export var IDENTIFY_PROMPT =
  "These two images show a 3D shape recovered from a Magic Eye autostereogram. " +
  "The first is the recovered surface rendered as grey clay, lit from the upper left. " +
  "The second is its depth map (white is nearest). Only the front-facing relief is known: " +
  "there is no colour or texture, edges are soft, and the decode can be noisy.\n\n" +
  "Name the object or scene the stereogram's artist most likely hid. Classic Magic Eye subjects " +
  "include animals, vehicles, letters and words, simple geometric solids, hearts, stars and landmarks. " +
  "If it reads as text, give the text. Give a short name, a one-sentence visual description an image " +
  "generator could use to paint a realistic version from this viewpoint, your confidence from 0 to 1, " +
  "and up to three alternatives.";

export var IDENTIFY_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", description: "Short name, e.g. 'a shark'" },
    description: { type: "string", description: "One sentence for an image generator, viewpoint included" },
    confidence: { type: "number" },
    alternatives: { type: "array", items: { type: "string" } }
  },
  required: ["name", "description", "confidence", "alternatives"],
  additionalProperties: false
};

// ---------------------------------------------------------------- fal.ai queue

// Run one fal.ai model through its queue API: submit, poll status, fetch the
// result. `fetchFn` is injectable for tests. onStatus(state, extra) reports
// "IN_QUEUE" (with queue_position), "IN_PROGRESS" and "COMPLETED".
export async function falRun(endpoint, input, key, opts) {
  opts = opts || {};
  var fetchFn = opts.fetch || fetch, onStatus = opts.onStatus || function () {};
  var sleep = opts.sleep || function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  var auth = { "Authorization": "Key " + key, "Content-Type": "application/json" };

  var sub = await fetchFn("https://queue.fal.run/" + endpoint, {
    method: "POST", headers: auth, body: JSON.stringify(input)
  });
  if (!sub.ok) throw new Error(await falError(sub, "submit to " + endpoint));
  var job = await sub.json();
  var statusUrl = job.status_url || ("https://queue.fal.run/" + endpoint + "/requests/" + job.request_id + "/status");
  var responseUrl = job.response_url || ("https://queue.fal.run/" + endpoint + "/requests/" + job.request_id);

  var deadline = Date.now() + (opts.timeoutMs || 10 * 60 * 1000), wait = 1000;
  for (;;) {
    var st = await fetchFn(statusUrl, { headers: auth });
    if (!st.ok) throw new Error(await falError(st, "status check"));
    var s = await st.json();
    onStatus(s.status, s);
    if (s.status === "COMPLETED") break;
    if (s.status && s.status !== "IN_QUEUE" && s.status !== "IN_PROGRESS") throw new Error("fal.ai job " + s.status);
    if (Date.now() > deadline) throw new Error("fal.ai job timed out after " + Math.round((opts.timeoutMs || 600000) / 60000) + " min");
    await sleep(wait);
    wait = Math.min(4000, wait * 1.5);
  }
  var res = await fetchFn(responseUrl, { headers: auth });
  if (!res.ok) throw new Error(await falError(res, "fetch result"));
  return res.json();
}

async function falError(res, what) {
  var body = "";
  try { body = await res.text(); } catch (e) { /* ignore */ }
  var detail = body;
  try {
    var j = JSON.parse(body);
    detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail || j);
  } catch (e) { /* keep raw text */ }
  var hint = res.status === 401 || res.status === 403 ? " (check the fal.ai key)" :
             res.status === 402 ? " (fal.ai account is out of credit)" : "";
  return "fal.ai " + what + " failed: HTTP " + res.status + hint + (detail ? ": " + String(detail).slice(0, 300) : "");
}

// The 3D services, with their request shapes and where the GLB comes back.
export var MESHERS = {
  "trellis-2": {
    label: "TRELLIS.2 (Microsoft)", endpoint: "fal-ai/trellis-2", price: "about $0.25 to $0.30",
    input: function (url) { return { image_url: url, resolution: "1024", texture_size: "2048" }; },
    glb: function (out) { return out && out.model_glb && out.model_glb.url; }
  },
  "hunyuan3d-v3": {
    label: "Hunyuan3D 3 (Tencent)", endpoint: "fal-ai/hunyuan3d-v3/image-to-3d", price: "about $0.38",
    input: function (url) { return { input_image_url: url, generate_type: "Normal" }; },
    glb: function (out) {
      return out && ((out.model_glb && out.model_glb.url) || (out.model_urls && out.model_urls.glb && out.model_urls.glb.url));
    }
  }
};

export var PAINTER = {
  endpoint: "fal-ai/flux-control-lora-depth", price: "about $0.04",
  input: function (prompt, depthUrl) {
    return { prompt: prompt, control_lora_image_url: depthUrl, preprocess_depth: false,
             control_lora_strength: 0.85, image_size: "square_hd", num_images: 1, output_format: "png" };
  },
  image: function (out) { return out && out.images && out.images[0] && out.images[0].url; }
};
