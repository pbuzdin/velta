// Hardware video compression before send (WebCodecs). A video staged AS A
// VIDEO (never "send as file") can be re-encoded in the UI to H.264/AVC,
// long side capped, ~2.5 Mbps, before core gets the file. The policy below
// is pure (node tests); compressVideo() runs the encode in a module worker
// (video-compress-worker.js + the vendored Mediabunny subset) and never
// rejects: unsupported, failed, stalled or not-smaller all resolve
// { ok: false, reason } and the caller sends the original.
//
// Dash and email (#470): Dash carries the ORIGINAL up to 2 GB to a Velta
// contact, so a video that will go over Dash (or Loop) is not compressed by
// default. Email is where size hurts — chatmail's ~30 MiB message limit
// leaves EMAIL_MAX for the file — so a video that goes by email (Delta Chat
// contacts, groups, Dash off) is compressed by default, and a video too big
// for email that Dash cannot deliver ("blocked") is compressed to FIT email
// when the duration allows. The strip chip overrides the default either way.
// Plain ES module, no imports: the worker loads it too.

/** Mirrors iroh-xfer.js EMAIL_MAX (tests pin them equal). */
export const EMAIL_MAX = 22 * 1024 * 1024;
/** Below this a video sends as is (= the Dash threshold, 6 MB). */
export const MIN_BYTES = 6 * 1024 * 1024;
/** Margin for the MP4 index and bitrate overshoot when fitting email. */
export const EMAIL_FIT = 0.9;
/** The fit-to-email bitrate floor: below it the picture is not worth it. */
export const MIN_VIDEO_BPS = 400_000;
/** A result keeps only when it saves at least 10% (like the WebP path). */
export const MIN_SAVING = 0.1;
/** The worker reports progress at least this often; silence = stalled. */
export const STALL_MS = 45_000;
export const MAX_FPS = 30;

/** Per "Image quality" (velta-media-quality): standard "0", compact "1". */
export const PROFILES = {
  "0": { maxSide: 1280, videoBps: 2_500_000, audioBps: 128_000, chip: "720p" },
  "1": { maxSide: 854, videoBps: 1_000_000, audioBps: 64_000, chip: "480p" },
};
export const profileFor = (quality) => PROFILES[String(quality)] || PROFILES["0"];

/** Output size: long side capped at maxSide, even dimensions (H.264 4:2:0). */
export function targetDims(width, height, maxSide) {
  const w = Number(width), h = Number(height);
  if (!(w > 0) || !(h > 0)) return null;
  const s = Math.min(1, maxSide / Math.max(w, h));
  const even = (n) => Math.max(2, 2 * Math.round(n / 2));
  return { width: even(w * s), height: even(h * s), scaled: s < 1 };
}

/** Bytes a duration at these bitrates produces (+3% container). */
export const estimateBytes = (seconds, videoBps, audioBps) =>
  Math.round(((videoBps + audioBps) * seconds / 8) * 1.03);

/**
 * Whether the strip offers compression for a staged attachment, whether it
 * is on, and the target. `route`: the #470 plan ("iroh" | "email" |
 * "blocked" | undefined while unchecked). `choice`: the chip (true/false),
 * null = default. Returns { offer, on, reason, maxSide, videoBps, audioBps,
 * estimate, fitsEmail, chip }.
 */
export function planVideoCompression({ kind, size, duration, route, isP2p = false, supported, choice = null, quality = "0" } = {}) {
  const p = profileFor(quality);
  const base = { offer: false, on: false, maxSide: p.maxSide, videoBps: p.videoBps, audioBps: p.audioBps, estimate: null, fitsEmail: false, chip: p.chip };
  if (kind !== "video") return { ...base, reason: "not-video" };
  if (!supported) return { ...base, reason: "unsupported" };
  const bytes = Number(size);
  if (!(bytes > MIN_BYTES)) return { ...base, reason: "small" };
  const secs = Number(duration) > 0 && Number.isFinite(Number(duration)) ? Number(duration) : 0;
  const blocked = route === "blocked";
  let videoBps = p.videoBps;
  if (secs && (blocked || bytes > EMAIL_MAX) && route !== "iroh" && !isP2p) {
    // Fit email: lower the video bitrate until the estimate lands under the cap.
    const budget = Math.floor((EMAIL_MAX * EMAIL_FIT * 8) / (secs * 1.03)) - p.audioBps;
    videoBps = Math.min(videoBps, budget);
    if (videoBps < MIN_VIDEO_BPS) {
      if (blocked) return { ...base, reason: "too-long" };
      videoBps = p.videoBps; // Dash may still take it: plain compression
    }
  }
  if (blocked && !secs) return { ...base, reason: "no-duration" }; // can't promise a fit
  const estimate = secs ? estimateBytes(secs, videoBps, p.audioBps) : null;
  if (estimate != null && estimate > bytes * (1 - MIN_SAVING * 2)) {
    // Profile bitrate would not clearly pay, so the chip shows default OFF
    // (#655 follow-up). The press still wins: otherwise aria-pressed never
    // flips and Send skips the encoder. When that bitrate would miss the
    // 10% keep bar, drop it (floor MIN_VIDEO_BPS) so a 12–34 MB clip shrinks.
    let bps = videoBps;
    let est = estimate;
    if (choice === true && secs && est >= bytes * (1 - MIN_SAVING)) {
      const cap = Math.floor((bytes * (1 - MIN_SAVING) * 0.96 * 8) / (secs * 1.03)) - p.audioBps;
      if (cap >= MIN_VIDEO_BPS) {
        bps = Math.min(bps, cap);
        est = estimateBytes(secs, bps, p.audioBps);
      }
    }
    const on = choice === true && est < bytes * (1 - MIN_SAVING);
    return { ...base, offer: true, on, reason: on ? "chosen" : "already-compact", videoBps: bps, estimate: est, fitsEmail: est <= EMAIL_MAX * EMAIL_FIT };
  }
  const fitsEmail = estimate != null && estimate <= EMAIL_MAX * EMAIL_FIT;
  const auto = !(route === "iroh" || isP2p);
  const on = choice == null ? auto : !!choice;
  const reason = choice != null ? (on ? "chosen" : "declined") : on ? (blocked ? "fit-email" : "email") : isP2p ? "loop" : "dash";
  return { ...base, offer: true, on, reason, videoBps, estimate, fitsEmail };
}

/** Keep the re-encode only when it saves at least MIN_SAVING. */
export const keepResult = (inBytes, outBytes) => Number(outBytes) > 0 && Number(outBytes) < Number(inBytes) * (1 - MIN_SAVING);

let supportProbe = null;
/** Can this engine encode H.264 with WebCodecs, in a worker? Cached. */
export function webCodecsSupported(g = globalThis) {
  if (supportProbe) return supportProbe;
  supportProbe = (async () => {
    try {
      if (typeof g.VideoEncoder !== "function" || typeof g.VideoDecoder !== "function" || typeof g.Worker !== "function") return false;
      const r = await g.VideoEncoder.isConfigSupported({ codec: "avc1.42E01F", width: 1280, height: 720, bitrate: 2_500_000, framerate: 30 });
      return !!r?.supported;
    } catch { return false; }
  })();
  return supportProbe;
}
export function _resetSupportProbe() { supportProbe = null; }

/** Parse "bytes 0-0/12345" → 12345, else null. */
export function totalFromContentRange(v) {
  const m = /\/(\d+)\s*$/.exec(String(v || ""));
  return m ? Number(m[1]) : null;
}

/**
 * Read [start, end) from a range-capable URL. The blobfile scheme answers
 * at most 4 MiB per request (#551), so this loops until the range is full.
 * A server that ignores Range (200) answers the whole body: slice it.
 */
export async function readRange(url, start, end, fetchImpl = globalThis.fetch) {
  const out = new Uint8Array(end - start);
  let at = start;
  while (at < end) {
    const r = await fetchImpl(url, { headers: { Range: `bytes=${at}-${end - 1}` } });
    if (r.status === 200) {
      const all = new Uint8Array(await r.arrayBuffer());
      out.set(all.subarray(at, end), at - start);
      return out;
    }
    if (r.status !== 206) throw new Error(`range read ${r.status}`);
    const chunk = new Uint8Array(await r.arrayBuffer());
    if (!chunk.length) throw new Error("range read: empty answer");
    const n = Math.min(chunk.length, end - at);
    out.set(chunk.subarray(0, n), at - start);
    at += n;
  }
  return out;
}

/** Biggest file read whole when a server ignores Range (the PWA's /blob). */
export const WHOLE_READ_MAX = 512 * 1024 * 1024;

/**
 * Size of a URL from a bytes=0-0 probe: { size, ranged }. A 206 gives the
 * total in Content-Range; a 200 means Range is ignored, and then `blob` is
 * the whole body (bounded by WHOLE_READ_MAX) so reads never re-download it.
 */
export async function probeUrl(url, fetchImpl = globalThis.fetch) {
  const r = await fetchImpl(url, { headers: { Range: "bytes=0-0" } });
  if (r.status === 206) {
    const n = totalFromContentRange(r.headers.get("Content-Range"));
    try { await r.arrayBuffer(); } catch {}
    if (n != null) return { size: n, ranged: true };
    throw new Error("size probe: no Content-Range total");
  }
  if (r.status === 200) {
    const n = Number(r.headers.get("Content-Length"));
    if (n > WHOLE_READ_MAX) { try { r.body?.cancel?.(); } catch {} throw new Error("size probe: too big to read whole"); }
    const blob = await r.blob();
    if (blob.size > WHOLE_READ_MAX) throw new Error("size probe: too big to read whole");
    return { size: blob.size, ranged: false, blob };
  }
  throw new Error(`size probe ${r.status}`);
}

/**
 * Re-encode a video in a worker. `source`: a Blob, or `urls` (range-capable,
 * tried in order). `plan`: from planVideoCompression. `onProgress(0..1)`.
 * `signal`: AbortSignal — aborting terminates the worker at once.
 * Resolves { ok: true, blob, from, to, ms, width, height } or
 * { ok: false, reason, ms }. Never rejects.
 */
export async function compressVideo({ blob = null, urls = [], plan, onProgress = () => {}, signal = null,
  fetchImpl = globalThis.fetch, WorkerImpl = globalThis.Worker, workerUrl = new URL("./video-compress-worker.js", import.meta.url), stallMs = STALL_MS } = {}) {
  const t0 = Date.now();
  const fail = (reason) => ({ ok: false, reason: String(reason || "failed"), ms: Date.now() - t0 });
  if (signal?.aborted) return fail("canceled");
  if (typeof WorkerImpl !== "function") return fail("no-worker");
  let url = null, size = blob ? blob.size : null, lastErr = "no source";
  if (!blob) {
    for (const u of [...new Set(urls.filter(Boolean))]) {
      try {
        const pr = await probeUrl(u, fetchImpl);
        if (pr.ranged) { size = pr.size; url = u; } else { blob = pr.blob; size = blob.size; }
        break;
      } catch (e) { lastErr = e?.message || String(e); }
      if (signal?.aborted) return fail("canceled");
    }
    if (!url && !blob) return fail(urls.some(Boolean) ? `unreadable: ${lastErr}` : "unreadable");
  }
  let worker;
  try { worker = new WorkerImpl(workerUrl, { type: "module", name: "video-compress" }); } catch (e) { return fail(`worker: ${e?.message || e}`); }
  return await new Promise((resolve) => {
    let done = false, stall = 0;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(stall);
      signal?.removeEventListener?.("abort", onAbort);
      try { worker.terminate(); } catch {}
      resolve(r);
    };
    const arm = () => { clearTimeout(stall); stall = setTimeout(() => finish(fail("stalled")), stallMs); };
    const onAbort = () => finish(fail("canceled"));
    signal?.addEventListener?.("abort", onAbort);
    worker.onerror = (e) => { e?.preventDefault?.(); finish(fail(`worker error: ${e?.message || "load failed"}`)); };
    worker.onmessage = async ({ data: m }) => {
      if (done || !m) return;
      arm();
      if (m.type === "read") {
        try {
          const bytes = await readRange(url, m.start, m.end, fetchImpl);
          if (!done) worker.postMessage({ type: "data", id: m.id, bytes }, [bytes.buffer]);
        } catch (e) {
          if (!done) worker.postMessage({ type: "data", id: m.id, error: String(e?.message || e) });
        }
      } else if (m.type === "progress") {
        try { onProgress(Math.max(0, Math.min(1, Number(m.p) || 0))); } catch {}
      } else if (m.type === "done") {
        const out = new Blob([m.bytes], { type: "video/mp4" });
        if (!keepResult(size, out.size)) { finish(fail(`not smaller (${size} → ${out.size})`)); return; }
        finish({ ok: true, blob: out, from: size, to: out.size, ms: Date.now() - t0, width: m.width, height: m.height });
      } else if (m.type === "fail") {
        finish(fail(m.reason));
      }
    };
    arm();
    worker.postMessage({ type: "start", blob, size, plan: { maxSide: plan.maxSide, videoBps: plan.videoBps, audioBps: plan.audioBps } });
  });
}
