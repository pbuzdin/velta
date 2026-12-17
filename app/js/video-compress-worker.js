// Module worker for video-compress.js: demux → WebCodecs decode → resize →
// H.264 encode → MP4 mux, with the vendored Mediabunny subset. The file is
// never loaded whole: reads go back to the page (which owns the blobfile /
// media-server URL) one range at a time. Any failure posts { type: "fail" }
// and the page sends the original.
import { Input, Output, Conversion, Mp4OutputFormat, BufferTarget, BlobSource, CustomSource, MP4, QTFF, WEBM } from "../vendor/mediabunny.js";
import { targetDims, MAX_FPS } from "./video-compress.js";

let nextId = 1;
const pending = new Map();
const post = (m, transfer) => self.postMessage(m, transfer || []);
const fail = (reason) => post({ type: "fail", reason: String(reason?.message || reason || "failed") });

function remoteRead(start, end) {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    post({ type: "read", id, start, end });
  });
}

async function run({ blob, size, plan }) {
  if (typeof VideoEncoder !== "function" || typeof VideoDecoder !== "function") return fail("no WebCodecs in worker");
  const source = blob ? new BlobSource(blob) : new CustomSource({
    getSize: () => size,
    read: (start, end) => remoteRead(start, end),
    maxCacheSize: 16 * 1024 * 1024,
    prefetchProfile: "network",
  });
  const input = new Input({ source, formats: [MP4, QTFF, WEBM] });
  const vt = await input.getPrimaryVideoTrack();
  if (!vt) return fail("no video track");
  const dims = targetDims(vt.displayWidth, vt.displayHeight, plan.maxSide);
  if (!dims) return fail("no video dimensions");
  // Feature check with the real target: WebKitGTK and some Linux Chromium
  // builds expose VideoEncoder without an H.264 encoder.
  // Windows WebView2: hardware H.264 decode deadlocks in a dedicated worker
  // (the page then reports "stalled" and sends the original), so software.
  // Android WebView has no software HEVC/AVC codec. Camera-roll clips are
  // usually HEVC, and prefer-software makes VideoDecoder.configure throw
  // "Unsupported configuration". Hardware MediaCodec is the one that works.
  const accel = /android/i.test(self.navigator?.userAgent || "") ? "prefer-hardware" : "prefer-software";
  const sup = await VideoEncoder.isConfigSupported({ codec: "avc1.42E01F", width: dims.width, height: dims.height, bitrate: plan.videoBps, framerate: MAX_FPS, hardwareAcceleration: accel })
    .catch(() => null);
  if (!sup?.supported) return fail(`H.264 ${dims.width}x${dims.height} not supported`);
  let fps = 0;
  try { fps = (await vt.computePacketStats(120)).averagePacketRate || 0; } catch {}
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: "in-memory" }), target });
  const conversion = await Conversion.init({
    input, output, showWarnings: false, tracks: "primary",
    video: {
      codec: "avc", width: dims.width, height: dims.height, fit: "fill",
      bitrate: plan.videoBps, keyFrameInterval: 2, forceTranscode: true,
      hardwareAcceleration: accel,
      ...(fps > MAX_FPS + 1 ? { frameRate: MAX_FPS } : {}),
    },
    // AAC copies as is; anything else (Opus from WebM, PCM) becomes AAC.
    audio: (track) => track.codec === "aac" ? {} : { codec: "aac", bitrate: plan.audioBps },
  });
  // A dropped track (no AAC encoder on this engine, odd codec) would send a
  // silent or broken video: refuse, the original goes instead.
  const lost = conversion.discardedTracks.filter((d) => {
    const ty = d.track?.type;
    return (ty === "video" || ty === "audio") && d.reason !== "max_track_count_of_type_reached";
  });
  if (!conversion.isValid || lost.length) {
    return fail("tracks: " + (lost.map((d) => `${d.track.type} ${d.reason}`).join(", ") || "invalid"));
  }
  let last = 0;
  conversion.onProgress = (p) => {
    const now = Date.now();
    if (now - last < 250 && p < 1) return;
    last = now;
    post({ type: "progress", p });
  };
  post({ type: "progress", p: 0 });
  await conversion.execute();
  const buf = target.buffer;
  if (!buf || !buf.byteLength) return fail("empty output");
  post({ type: "done", bytes: buf, width: dims.width, height: dims.height }, [buf]);
}

self.onmessage = (e) => {
  if (typeof e.origin === "string" && e.origin !== "" && e.origin !== self.location?.origin) return;
  const m = e.data;
  if (!m) return;
  if (m.type === "data") {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error)); else p.resolve(m.bytes);
  } else if (m.type === "start") {
    run(m).catch(fail);
  }
};
