import { test } from "node:test";
import assert from "node:assert/strict";
import { sharkDepth, makeTestStereogram, decodeJob } from "../decoder.js";
import { otsu, objectMask, bbox, guideImages, paintPrompt, falRun, MESHERS, PAINTER } from "../rebuild.js";

test("objectMask finds the shark in its known depth map", () => {
  const w = 390, h = 230, d = sharkDepth(w, h);
  const cut = otsu(d);
  assert.ok(cut > 0.05 && cut < 0.75, "cut " + cut);
  const { mask } = objectMask(d, w, h);
  let agree = 0;
  for (let i = 0; i < w * h; i++) if ((d[i] > 0.4) === !!mask[i]) agree++;
  assert.ok(agree / (w * h) > 0.97, "agreement " + agree / (w * h));
  const b = bbox(mask, w, h);
  assert.ok(b.x0 > w * 0.1 && b.x1 < w * 0.95 && b.y0 > h * 0.1 && b.y1 < h * 0.9, JSON.stringify(b));
});

test("objectMask drops specks but keeps several real objects", () => {
  const w = 100, h = 60, d = new Float32Array(w * h);
  const blob = (cx, cy, r) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if ((x - cx) ** 2 + (y - cy) ** 2 < r * r) d[y * w + x] = 0.9; };
  blob(25, 30, 12); blob(70, 30, 10); d[5 * w + 95] = 0.9; // one-pixel speck
  const { mask } = objectMask(d, w, h);
  assert.equal(mask[30 * w + 25], 1);
  assert.equal(mask[30 * w + 70], 1);
  assert.equal(mask[5 * w + 95], 0);
});

test("guideImages renders a centred clay relief and a depth guide from a real decode", () => {
  const t = makeTestStereogram(780, 460, mulberry(7));
  const r = decodeJob({ data: t.data, w: t.w, h: t.h, autoPeriod: true, passes: 2 });
  const g = guideImages(r.polished, r.dw, r.dh, { size: 256 });
  assert.ok(g, "guides");
  assert.equal(g.relief.length, 256 * 256 * 4);
  const px = (buf, x, y) => buf[(y * 256 + x) * 4];
  // Corners are background: white clay sheet, black depth.
  assert.equal(px(g.relief, 2, 2), 255);
  assert.equal(px(g.depth, 2, 2), 0);
  // The centre is object: shaded, and bright in the depth guide.
  assert.ok(px(g.relief, 128, 128) < 250, "relief centre " + px(g.relief, 128, 128));
  assert.ok(px(g.depth, 128, 128) > 70, "depth centre " + px(g.depth, 128, 128));
  // Shading varies across the object (it's lit, not a flat stencil).
  let lo = 255, hi = 0;
  for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
    if (px(g.depth, x, y) > 0) { const v = px(g.relief, x, y); lo = Math.min(lo, v); hi = Math.max(hi, v); }
  }
  assert.ok(hi - lo > 60, "shading range " + (hi - lo));
});

test("guideImages returns null on a flat field", () => {
  assert.equal(guideImages(new Float32Array(80 * 50), 80, 50), null);
});

test("paintPrompt names the subject and asks for a clean background", () => {
  const p = paintPrompt("a shark", "side view");
  assert.match(p, /a shark, side view/);
  assert.match(p, /white background/);
});

test("falRun submits, polls and returns the result", async () => {
  const calls = [], states = [];
  const fake = async (url, init = {}) => {
    calls.push([init.method || "GET", url, init.headers && init.headers.Authorization]);
    if (init.method === "POST") return ok({ request_id: "r1", status_url: "https://q/s", response_url: "https://q/r" });
    if (url === "https://q/s") return ok({ status: calls.length < 4 ? "IN_PROGRESS" : "COMPLETED" });
    return ok({ model_glb: { url: "https://cdn/x.glb" } });
  };
  const out = await falRun("fal-ai/trellis-2", MESHERS["trellis-2"].input("data:x"), "k:s",
    { fetch: fake, sleep: async () => {}, onStatus: s => states.push(s) });
  assert.equal(MESHERS["trellis-2"].glb(out), "https://cdn/x.glb");
  assert.deepEqual(calls[0], ["POST", "https://queue.fal.run/fal-ai/trellis-2", "Key k:s"]);
  assert.deepEqual(states, ["IN_PROGRESS", "IN_PROGRESS", "COMPLETED"]);
});

test("falRun explains a bad key", async () => {
  const fake = async () => ({ ok: false, status: 401, text: async () => '{"detail":"Unauthorized"}' });
  await assert.rejects(falRun("fal-ai/x", {}, "bad", { fetch: fake }), /HTTP 401 \(check the fal.ai key\): Unauthorized/);
});

test("request shapes match each service's documented inputs", () => {
  assert.deepEqual(Object.keys(MESHERS["trellis-2"].input("u")).sort(), ["image_url", "resolution", "texture_size"]);
  assert.equal(MESHERS["hunyuan3d-v3"].input("u").input_image_url, "u");
  assert.equal(MESHERS["hunyuan3d-v3"].glb({ model_urls: { glb: { url: "g" } } }), "g");
  const p = PAINTER.input("a shark", "data:d");
  assert.equal(p.control_lora_image_url, "data:d");
  assert.equal(p.preprocess_depth, false);
  assert.equal(PAINTER.image({ images: [{ url: "i" }] }), "i");
});

function ok(body) { return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) }; }
function mulberry(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
