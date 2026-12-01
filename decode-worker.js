"use strict";
// Module worker that runs the heavy decode off the page's main thread.
// Adapted from the AR branch's worker.js. Protocol:
//   in  {type:"decode", job, data(ArrayBuffer), w, h, autoPeriod, period, passes}
//   in  {type:"polish", job, passes}            re-smooth the last decode
//   out {type:"progress", job, stage, frac}
//   out {type:"decoded", job, period, confidence, depth, shift, dw, dh, passes, polished}
//   out {type:"polished", job, passes, polished}
//   out {type:"error", job, message}
// The page cancels a stale decode by terminating this worker and starting a new one.
import { decodeJob, polish } from "./decoder.js";

var last = null; // { depth, dw, dh } of the most recent decode, kept for re-polishing

self.onmessage = function (e) {
  var msg = e.data, job = msg.job;
  try {
    if (msg.type === "decode") {
      var lastFrac = -1;
      var res = decodeJob({
        data: new Uint8ClampedArray(msg.data), w: msg.w, h: msg.h,
        autoPeriod: msg.autoPeriod, period: msg.period, passes: msg.passes
      }, function (stage, frac) {
        if (frac - lastFrac < 0.02 && frac < 1) return; // ~50 updates is plenty
        lastFrac = frac;
        self.postMessage({ type: "progress", job: job, stage: stage, frac: frac });
      });
      if (!res.depth) {
        last = null;
        self.postMessage({ type: "decoded", job: job, period: res.period, confidence: res.confidence, depth: null });
        return;
      }
      last = { depth: res.depth, dw: res.dw, dh: res.dh };
      var depth = res.depth.slice(); // keep our own copy for later polish requests
      self.postMessage({
        type: "decoded", job: job, period: res.period, confidence: res.confidence,
        depth: depth.buffer, shift: res.shift.buffer, dw: res.dw, dh: res.dh,
        passes: res.passes, polished: res.polished.buffer
      }, [depth.buffer, res.shift.buffer, res.polished.buffer]);
    } else if (msg.type === "polish") {
      if (!last) throw new Error("nothing decoded yet");
      var p = polish(last.depth, last.dw, last.dh, msg.passes | 0);
      self.postMessage({ type: "polished", job: job, passes: msg.passes | 0, polished: p.buffer }, [p.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: "error", job: job, message: String(err && err.message || err) });
  }
};
