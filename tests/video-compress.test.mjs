// WebCodecs video compression before send: the policy (Dash vs email), the
// helpers, and the never-reject fallback of compressVideo().
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  planVideoCompression, targetDims, estimateBytes, keepResult, readRange, probeUrl, totalFromContentRange,
  compressVideo, webCodecsSupported, _resetSupportProbe, EMAIL_MAX, MIN_BYTES, EMAIL_FIT, PROFILES,
} from "../app/js/video-compress.js";
import { EMAIL_MAX as XFER_EMAIL_MAX, THRESHOLD } from "../app/js/iroh-xfer.js";

const MB = 1024 * 1024;
const big = { kind: "video", size: 60 * MB, duration: 60, supported: true };

test("limits mirror the Dash module", () => {
  assert.equal(EMAIL_MAX, XFER_EMAIL_MAX);
  assert.equal(MIN_BYTES, THRESHOLD);
});

test("only a video sent as a video, on a supporting engine, above 6 MB is offered", () => {
  assert.equal(planVideoCompression({ ...big, kind: "file", route: "email" }).reason, "not-video");
  assert.equal(planVideoCompression({ ...big, supported: false, route: "email" }).reason, "unsupported");
  assert.equal(planVideoCompression({ ...big, size: 5 * MB, route: "email" }).reason, "small");
  assert.equal(planVideoCompression({ ...big, size: null, route: "email" }).offer, false);
  assert.equal(planVideoCompression({ ...big, route: "email" }).offer, true);
});

test("Dash and Loop keep the original by default; email compresses by default", () => {
  const dash = planVideoCompression({ ...big, route: "iroh" });
  assert.deepEqual([dash.offer, dash.on, dash.reason], [true, false, "dash"]);
  const loop = planVideoCompression({ ...big, isP2p: true });
  assert.deepEqual([loop.offer, loop.on, loop.reason], [true, false, "loop"]);
  const mail = planVideoCompression({ ...big, size: 20 * MB, duration: 30, route: "email" });
  assert.deepEqual([mail.on, mail.reason], [true, "email"]);
  assert.equal(mail.videoBps, PROFILES["0"].videoBps);
  // Route not checked yet (no plan): treated like email, Send re-plans after.
  assert.equal(planVideoCompression({ ...big, route: undefined }).on, true);
});

test("the chip overrides the default both ways", () => {
  assert.equal(planVideoCompression({ ...big, route: "iroh", choice: true }).on, true);
  assert.equal(planVideoCompression({ ...big, route: "iroh", choice: true }).reason, "chosen");
  assert.equal(planVideoCompression({ ...big, route: "email", choice: false }).on, false);
  assert.equal(planVideoCompression({ ...big, route: "email", choice: false }).reason, "declined");
});

test("a blocked video is fitted under the email cap, or not offered", () => {
  const fit = planVideoCompression({ ...big, size: 400 * MB, duration: 120, route: "blocked" });
  assert.equal(fit.on, true);
  assert.equal(fit.reason, "fit-email");
  assert.ok(fit.videoBps < PROFILES["0"].videoBps);
  assert.ok(fit.estimate <= EMAIL_MAX * EMAIL_FIT, `${fit.estimate}`);
  assert.equal(fit.fitsEmail, true);
  // 20 minutes cannot fit 22 MiB at a watchable bitrate.
  assert.equal(planVideoCompression({ ...big, size: 900 * MB, duration: 1200, route: "blocked" }).reason, "too-long");
  // Unknown duration: no fit can be promised.
  assert.equal(planVideoCompression({ ...big, duration: 0, route: "blocked" }).reason, "no-duration");
  // A short clip already fits at the normal target.
  assert.equal(planVideoCompression({ ...big, size: 80 * MB, duration: 20, route: "blocked" }).videoBps, PROFILES["0"].videoBps);
});

test("an already-compact video still shows the chip, default off; a press runs and targets 480p in compact quality", () => {
  // 30 s at ~2.6 Mbps total ≈ 10 MB: the profile bitrate saves nothing, so
  // the chip shows unpressed. The press must stick and aim under the 10% bar,
  // or Send never calls the encoder (12 MB / 34 MB clips).
  const p = planVideoCompression({ ...big, size: 10 * MB, duration: 30, route: "email" });
  assert.equal(p.reason, "already-compact");
  assert.equal(p.offer, true);
  assert.equal(p.on, false);
  const pressed = planVideoCompression({ ...big, size: 10 * MB, duration: 30, route: "email", choice: true });
  assert.equal(pressed.on, true);
  assert.equal(pressed.reason, "chosen");
  assert.ok(pressed.videoBps < PROFILES["0"].videoBps);
  assert.ok(pressed.estimate < 10 * MB * (1 - 0.1));
  assert.equal(planVideoCompression({ ...big, size: 10 * MB, duration: 30, route: "email", choice: false }).on, false);
  // Profile bitrate already clears 10% (12.6 MB / 35 s ≈ 11.8 MB): press keeps 720p quality.
  const mild = planVideoCompression({ ...big, size: 12.6 * MB, duration: 35, route: "email", choice: true });
  assert.equal(mild.on, true);
  assert.equal(mild.videoBps, PROFILES["0"].videoBps);
  const c = planVideoCompression({ ...big, route: "email", quality: "1" });
  assert.equal(c.maxSide, 854);
  assert.equal(c.chip, "480p");
  assert.equal(planVideoCompression({ ...big, route: "email", quality: "junk" }).maxSide, 1280);
});

test("targetDims caps the long side and keeps even dimensions", () => {
  assert.deepEqual(targetDims(1920, 1080, 1280), { width: 1280, height: 720, scaled: true });
  assert.deepEqual(targetDims(1080, 1920, 1280), { width: 720, height: 1280, scaled: true });
  assert.deepEqual(targetDims(640, 360, 1280), { width: 640, height: 360, scaled: false });
  const odd = targetDims(1921, 1081, 1280);
  assert.equal(odd.width % 2, 0); assert.equal(odd.height % 2, 0);
  assert.equal(targetDims(0, 10, 1280), null);
  assert.equal(estimateBytes(8, 1_000_000, 0), Math.round(1_000_000 * 1.03));
});

test("a result keeps only when it saves 10%", () => {
  assert.equal(keepResult(100, 89), true);
  assert.equal(keepResult(100, 91), false);
  assert.equal(keepResult(100, 0), false);
});

// A range server like blobfile: at most 4 bytes per answer here (4 MiB there).
const file = Uint8Array.from({ length: 23 }, (_, i) => i);
function rangedFetch(cap = 4, data = file) {
  const calls = [];
  const f = async (url, { headers }) => {
    const m = /bytes=(\d+)-(\d+)/.exec(headers.Range);
    const s = +m[1], e = Math.min(+m[2], s + cap - 1, data.length - 1);
    calls.push([s, e]);
    const body = data.slice(s, e + 1);
    return { status: 206, headers: new Map([["Content-Range", `bytes ${s}-${e}/${data.length}`]]),
      arrayBuffer: async () => body.buffer };
  };
  f.calls = calls;
  return f;
}

test("readRange loops over capped 206 answers", async () => {
  const f = rangedFetch();
  assert.deepEqual([...await readRange("u", 3, 15, f)], [...file.slice(3, 15)]);
  assert.ok(f.calls.length >= 3);
  assert.equal(totalFromContentRange("bytes 0-0/12345"), 12345);
  assert.equal(totalFromContentRange("junk"), null);
  assert.deepEqual(await probeUrl("u", f), { size: 23, ranged: true });
});

test("a server that ignores Range is read once, whole", async () => {
  const f = async () => ({ status: 200, headers: new Map([["Content-Length", "23"]]), blob: async () => new Blob([file]), arrayBuffer: async () => file.buffer });
  const r = await probeUrl("u", f);
  assert.equal(r.ranged, false);
  assert.equal(r.size, 23);
  assert.deepEqual([...await readRange("u", 2, 5, f)], [2, 3, 4]);
  await assert.rejects(probeUrl("u", async () => ({ status: 404, headers: new Map() })));
});

// A fake worker that answers like video-compress-worker.js.
function fakeWorker(script) {
  return class {
    constructor() { this.terminated = false; setTimeout(() => script(this), 0); }
    postMessage(m) { this.last = m; setTimeout(() => this.onrequest?.(m), 0); }
    terminate() { this.terminated = true; FakeLog.push("terminate"); }
    emit(m) { if (!this.terminated) this.onmessage?.({ data: m }); }
  };
}
const FakeLog = [];
const plan = { maxSide: 1280, videoBps: 2_500_000, audioBps: 128_000 };

test("compressVideo never rejects: no worker, unreadable source, worker failure", async () => {
  assert.equal((await compressVideo({ blob: new Blob([file]), plan, WorkerImpl: undefined })).reason, "no-worker");
  const r404 = await compressVideo({ urls: ["a", "b"], plan, fetchImpl: async () => ({ status: 404, headers: new Map() }), WorkerImpl: fakeWorker(() => {}) });
  assert.match(r404.reason, /^unreadable: size probe 404$/);
  const failing = await compressVideo({ blob: new Blob([file]), plan, WorkerImpl: fakeWorker((w) => w.emit({ type: "fail", reason: "H.264 1280x720 not supported" })) });
  assert.deepEqual([failing.ok, failing.reason], [false, "H.264 1280x720 not supported"]);
  const boom = await compressVideo({ blob: new Blob([file]), plan, WorkerImpl: class { constructor() { throw new Error("blocked by CSP"); } } });
  assert.match(boom.reason, /blocked by CSP/);
  const errored = await compressVideo({ blob: new Blob([file]), plan, WorkerImpl: fakeWorker((w) => w.onerror?.({ message: "load failed" })) });
  assert.match(errored.reason, /worker error/);
});

test("compressVideo: a silent worker is a stall, a bigger result is refused", async () => {
  const stalled = await compressVideo({ blob: new Blob([file]), plan, stallMs: 30, WorkerImpl: fakeWorker(() => {}) });
  assert.equal(stalled.reason, "stalled");
  const notSmaller = await compressVideo({ blob: new Blob([file]), plan, WorkerImpl: fakeWorker((w) => w.emit({ type: "done", bytes: new Uint8Array(22).buffer })) });
  assert.match(notSmaller.reason, /not smaller/);
});

test("compressVideo: proxies range reads, reports progress, returns the MP4", async () => {
  const progress = [];
  const f = rangedFetch();
  const W = fakeWorker((w) => {
    w.onrequest = (m) => {
      if (m.type === "start") { assert.equal(m.size, 23); assert.deepEqual(m.plan, plan); w.emit({ type: "read", id: 1, start: 0, end: 10 }); }
      if (m.type === "data") {
        assert.deepEqual([...m.bytes], [...file.slice(0, 10)]);
        w.emit({ type: "progress", p: 0.5 });
        w.emit({ type: "progress", p: 7 });
        w.emit({ type: "done", bytes: new Uint8Array(5).buffer, width: 1280, height: 720 });
      }
    };
  });
  const r = await compressVideo({ urls: ["dead", "u"], plan, onProgress: (p) => progress.push(p), WorkerImpl: W,
    fetchImpl: async (u, o) => (u === "dead" ? { status: 500, headers: new Map() } : f(u, o)) });
  assert.equal(r.ok, true);
  assert.deepEqual([r.from, r.to, r.width, r.height], [23, 5, 1280, 720]);
  assert.equal(r.blob.type, "video/mp4");
  assert.deepEqual(progress, [0.5, 1]);
});

test("compressVideo: abort terminates the worker at once", async () => {
  FakeLog.length = 0;
  const ac = new AbortController();
  const p = compressVideo({ blob: new Blob([file]), plan, signal: ac.signal, WorkerImpl: fakeWorker((w) => w.emit({ type: "progress", p: 0.1 })) });
  setTimeout(() => ac.abort(), 10);
  const r = await p;
  assert.equal(r.reason, "canceled");
  assert.ok(FakeLog.includes("terminate"));
  const pre = new AbortController(); pre.abort();
  assert.equal((await compressVideo({ blob: new Blob([file]), plan, signal: pre.signal })).reason, "canceled");
});

test("feature detection: no WebCodecs, or no H.264 encoder, means unsupported", async () => {
  _resetSupportProbe();
  assert.equal(await webCodecsSupported({}), false);
  _resetSupportProbe();
  const g = { Worker: class {}, VideoDecoder: class {}, VideoEncoder: class { static async isConfigSupported() { return { supported: false }; } } };
  assert.equal(await webCodecsSupported(g), false);
  _resetSupportProbe();
  g.VideoEncoder = class { static async isConfigSupported() { throw new Error("NotSupportedError"); } };
  assert.equal(await webCodecsSupported(g), false);
  _resetSupportProbe();
  g.VideoEncoder = class { static async isConfigSupported(c) { return { supported: c.codec.startsWith("avc1") }; } };
  assert.equal(await webCodecsSupported(g), true);
  _resetSupportProbe();
});

test("wiring: worker uses the vendored, pinned Mediabunny; send path compresses before the blocked check", () => {
  const worker = readFileSync(new URL("../app/js/video-compress-worker.js", import.meta.url), "utf8");
  assert.match(worker, /from "\.\.\/vendor\/mediabunny\.js"/);
  assert.match(worker, /e\.origin !== self\.location\?\.origin\) return/);
  assert.match(worker, /VideoEncoder\.isConfigSupported/);
  assert.match(worker, /discardedTracks/);
  assert.match(worker, /hardwareAcceleration: accel/);
  assert.match(worker, /prefer-hardware/);
  assert.match(worker, /prefer-software/);
  const vendor = readFileSync(new URL("../app/vendor/mediabunny.js", import.meta.url), "utf8");
  assert.match(vendor.slice(0, 600), /Mediabunny 1\.66\.5/);
  assert.match(vendor.slice(0, 600), /Mozilla Public License 2\.0/);
  const tool = readFileSync(new URL("../tools/vendor-mediabunny.mjs", import.meta.url), "utf8");
  assert.match(tool, /const SHA512 = "sha512-[A-Za-z0-9+/=]{88}"/);
  const cv = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  const send = cv.slice(cv.indexOf("async _sendPendingMediaNow("));
  assert.ok(send.indexOf("_compressPendingVideo(pm, vp)") < send.indexOf('pm.plan?.route === "blocked") { errToast'), "compress runs before the blocked verdict");
  assert.match(cv, /if \(pm\.compressed\) \{\s*filePath = pm\.compressed\.path;/);
  const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");
  assert.match(html, /id="btn-media-shrink"[^>]*aria-pressed/);
  assert.match(html, /id="btn-media-stop"/);
});
