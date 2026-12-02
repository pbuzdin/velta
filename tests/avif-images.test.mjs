// AVIF photos: the core sends .avif as Viewtype::File (image/avif) because
// its image crate has no AVIF decoder. Velta draws such a file as a photo
// (receive) and turns an AVIF picked as a photo into WebP (send), so the
// core makes it a real Image that Delta Chat and older clients show.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isAvifAttachment } from "../app/js/format.js";
import { JsonRpcCore } from "../app/js/rpc-core.js";
import { sniffImage, decideTranscode, webpWins, compressImage, coreLimits, MAX_INPUT_BYTES } from "../app/js/image-compress.js";
// share-in.js → components.js needs HTMLElement.
import { installChatViewGlobals } from "./helpers/fake-dom.mjs";
installChatViewGlobals();
const { shareStageKind } = await import("../app/js/share-in.js");

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const bytesOf = (...parts) => Uint8Array.from(parts.flatMap(p => typeof p === "string" ? [...p].map(c => c.charCodeAt(0)) : p));
// ftyp box: size, "ftyp", major brand, minor version, compatible brands.
const ftyp = (major, ...compat) => bytesOf([0, 0, 0, 16 + 4 * compat.length], "ftyp", major, [0, 0, 0, 0], ...compat);
const padded = (head, n) => { const b = new Uint8Array(n); b.set(head); return b; };

// ---- receive: rendering decision ----

test("isAvifAttachment: by mime or by name, nothing else", () => {
  assert.equal(isAvifAttachment({ fileMime: "image/avif" }), true);
  assert.equal(isAvifAttachment({ fileMime: "IMAGE/AVIF; charset=binary" }), true);
  assert.equal(isAvifAttachment({ fileName: "photo.AVIF" }), true);
  assert.equal(isAvifAttachment({ filePath: "/blobs/abc.avif" }), true);
  assert.equal(isAvifAttachment({ fileMime: "image/avif-x" }), false);
  assert.equal(isAvifAttachment({ fileMime: "image/heic", fileName: "a.heic" }), false);
  assert.equal(isAvifAttachment({ fileName: "avif.pdf" }), false);
  assert.equal(isAvifAttachment(), false);
});

const coreMsg = (over) => ({
  id: 9, chatId: 12, fromId: 20, timestamp: 10, sortTimestamp: 10, state: 10,
  sender: { id: 20, displayName: "Bob" }, downloadState: "Done", ...over,
});

test("a File with image/avif renders as an image bubble; other files stay files", () => {
  const core = new JsonRpcCore();
  const avif = core._mapMessage(coreMsg({ viewType: "File", file: "/acc/blobs/x.avif", fileName: "x.avif", fileMime: "image/avif", fileBytes: 12345 }));
  assert.equal(avif.viewtype, "image");
  assert.equal(avif.fileName, "x.avif");
  assert.equal(avif.filePath, "/acc/blobs/x.avif");
  // Mime alone (a renamed attachment) is enough; so is the name alone.
  assert.equal(core._mapMessage(coreMsg({ viewType: "File", file: "/b/y.bin", fileName: "y.bin", fileMime: "image/avif" })).viewtype, "image");
  assert.equal(core._mapMessage(coreMsg({ viewType: "File", file: "/b/z.avif", fileName: "z.avif", fileMime: "application/octet-stream" })).viewtype, "image");
  assert.equal(core._mapMessage(coreMsg({ viewType: "File", file: "/b/doc.pdf", fileName: "doc.pdf", fileMime: "application/pdf" })).viewtype, "file");
  assert.equal(core._mapMessage(coreMsg({ viewType: "File", file: "/b/i.heic", fileName: "i.heic", fileMime: "image/heic" })).viewtype, "file");
  // Real images are untouched.
  assert.equal(core._mapMessage(coreMsg({ viewType: "Image", file: "/b/p.jpg", fileName: "p.jpg", fileMime: "image/jpeg" })).viewtype, "image");
});

test("an AVIF pre-message (file not downloaded yet) gets the photo download card", () => {
  const m = new JsonRpcCore()._mapMessage(coreMsg({
    viewType: "Text", text: "hi [File – 1.2 MiB]", fileName: "cat.avif", fileBytes: 1_200_000, downloadState: "Available",
  }));
  assert.equal(m.viewtype, "image");
  assert.equal(m.text, "hi");
});

test("the bubble falls back to the file chip when the AVIF does not decode", () => {
  const cv = read("app/js/chat-view.js");
  const err = cv.slice(cv.indexOf("const onImgError = () => {"), cv.indexOf("mediaImg.onerror = onImgError;"));
  assert.match(err, /isAvifAttachment\(m\)/, "the img onerror knows AVIF");
  assert.match(err, /fileChipHtml\(m\)/, "and swaps the photo box for the plain file chip");
  assert.ok(err.indexOf("isAvifAttachment(m)") < err.indexOf("Couldn't load image"), "before the broken-photo card");
  // The file branch and the fallback share one chip (open / download).
  assert.match(cv, /m\.viewtype === "file"\) \{\s*bubble \+= fileChipHtml\(m,/);
});

test("the shell serves .avif as image/avif", () => {
  assert.match(read("velta-app/src-tauri/src/lib.rs"), /"avif" => "image\/avif"/);
  assert.match(read("velta-app/src-tauri/src/p2p.rs"), /"avif" => "image\/avif"/);
});

// ---- send: conversion decision ----

test("sniffImage: AVIF by ftyp brand, animated when it is an image sequence", () => {
  assert.deepEqual(sniffImage(ftyp("avif", "mif1", "miaf")), { format: "avif", animated: false, alpha: false });
  assert.equal(sniffImage(ftyp("mif1", "avif", "miaf")).format, "avif", "mif1 major + avif compatible is AVIF, not HEIC");
  assert.equal(sniffImage(ftyp("avis", "avif", "msf1")).animated, true);
  assert.equal(sniffImage(ftyp("mif1", "avis")).animated, true);
  assert.equal(sniffImage(ftyp("heic", "mif1")).format, "heic", "HEIC stays HEIC");
  assert.equal(sniffImage(ftyp("mif1", "heic")).format, "heic");
  assert.equal(sniffImage(bytesOf("ftypavif")).format, null, "ftyp has to sit at byte 4");
});

test("decideTranscode: a still AVIF always converts inside the core budget; animated stays a file", () => {
  const s = coreLimits("0");
  const still = { format: "avif", animated: false, alpha: false };
  // No size gate: a 20 KB AVIF converts too (unconverted it is a file to Delta Chat).
  assert.deepEqual(decideTranscode({ bytes: 20_000, info: still, quality: "0" }),
    { try: true, limited: true, maxPixels: s.maxWh * s.maxWh, targetBytes: s.maxBytes, convert: true });
  assert.equal(decideTranscode({ bytes: 20_000, info: { ...still, alpha: true } }).try, true, "WebP keeps transparency");
  assert.equal(decideTranscode({ bytes: 20_000, info: { ...still, animated: true } }).reason, "animated");
  assert.equal(decideTranscode({ bytes: MAX_INPUT_BYTES + 1, info: still }).reason, "too-big");
});

test("webpWins: for AVIF the bar is the core limit, not a saving", () => {
  const plan = { convert: true, targetBytes: 940_000 };
  assert.equal(webpWins(40_000, 120_000, plan), true, "WebP bigger than the AVIF is fine");
  assert.equal(webpWins(40_000, 950_000, plan), false, "over the limit: try the next quality");
});

function fakes({ w = 1200, h = 800, sizes = [150_000], type = "image/webp", fail = null } = {}) {
  const calls = { decode: 0, encode: [] };
  return {
    calls,
    deps: {
      decode: async () => { calls.decode++; if (fail) throw new Error(fail); return { width: w, height: h, close() {} }; },
      encode: async (_d, width, height, q) => {
        calls.encode.push({ width, height, q });
        return { size: sizes[Math.min(calls.encode.length - 1, sizes.length - 1)], type };
      },
    },
  };
}
const avifBlob = (n = 40_000, head = ftyp("avif", "mif1", "miaf")) => new Blob([padded(head, n)], { type: "image/avif" });

test("compressImage: WebP off leaves a still AVIF byte-exact; JPEG behaves as before", async () => {
  // #652 follow-up: the "Compress photos (WebP)" switch owns transcoding —
  // AVIF no longer converts with both settings off (it rides out unchanged,
  // the HEIC trade: the core then sends it as a File).
  const f = fakes({ sizes: [150_000] });
  const input = avifBlob();
  const r = await compressImage(input, { name: "cat.avif", webp: false, resize: false, deps: f.deps });
  assert.equal(r.transcoded, false);
  assert.equal(r.reason, "disabled");
  assert.equal(r.blob, input);
  assert.equal(r.name, "cat.avif");
  assert.equal(f.calls.decode, 0, "no decode without a target format");
  // A plain JPEG with both settings off is left alone, as before.
  const jpeg = new Blob([padded([0xff, 0xd8, 0xff, 0xe0], 2_000_000)], { type: "image/jpeg" });
  assert.equal((await compressImage(jpeg, { webp: false, resize: false, deps: fakes().deps })).reason, "disabled");
});

test("compressImage: AVIF over the core limit walks the quality ladder, then sends the smallest", async () => {
  const fit = fakes({ sizes: [1_200_000, 800_000] });
  const r = await compressImage(avifBlob(), { name: "a.avif", deps: fit.deps });
  assert.equal(r.transcoded, true);
  assert.equal(fit.calls.encode.length, 2);
  assert.equal(r.to, 800_000);
  const none = fakes({ sizes: [1_500_000, 1_300_000, 1_100_000] });
  const r2 = await compressImage(avifBlob(), { name: "a.avif", deps: none.deps });
  assert.equal(r2.transcoded, true, "the core can recode a WebP, it cannot recode AVIF");
  assert.equal(r2.to, 1_100_000);
});

test("compressImage: the 2k cap still applies to AVIF when it is on", async () => {
  const f = fakes({ w: 6000, h: 4000 });
  await compressImage(avifBlob(), { name: "big.avif", resize: true, deps: f.deps });
  assert.ok(Math.max(f.calls.encode[0].width, f.calls.encode[0].height) <= 2048);
});

test("compressImage: animated AVIF, no decoder or no WebP encoder keep the original, flagged as AVIF", async () => {
  const anim = await compressImage(avifBlob(40_000, ftyp("avis", "avif")), { name: "a.avif", deps: fakes().deps });
  assert.equal(anim.transcoded, false);
  assert.equal(anim.format, "avif");
  const noDec = await compressImage(avifBlob(), { name: "a.avif", deps: fakes({ fail: "no avif" }).deps });
  assert.equal(noDec.transcoded, false);
  assert.equal(noDec.format, "avif");
  const noEnc = await compressImage(avifBlob(), { name: "a.avif", deps: fakes({ type: "image/png" }).deps });
  assert.equal(noEnc.reason, "no-webp-encoder");
  assert.equal(noEnc.format, "avif");
});

test("send path: an AVIF that stayed AVIF goes to the core as a File, never as an Image", () => {
  const cv = read("app/js/chat-view.js");
  assert.match(cv, /else if \(r\.format === "avif"\) sendViewtype = "file";/);
  assert.match(cv, /viewtype: sendViewtype, file: filePath/);
  // The compressor always runs for a staged photo (AVIF ignores the two settings).
  assert.match(cv, /if \(ic\) \{\s*const r = await ic\.compressImage\(pm\.blob/);
  // Multi-picks that skip the strip use the same conversion.
  const helper = cv.slice(cv.indexOf("async _avifPhotoForSend("), cv.indexOf("// Sending or opening an app records it"));
  assert.match(helper, /compressImage\(/);
  assert.match(helper, /viewtype: "file"/);
  assert.equal((cv.match(/this\._avifPhotoForSend\(/g) || []).length, 2, "both multi-image loops");
});

test("pickers, drop and share-in treat .avif as a photo", () => {
  const cv = read("app/js/chat-view.js");
  assert.match(cv, /extensions: \["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif"\]/);
  assert.equal((cv.match(/bmp: "image\/bmp", avif: "image\/avif" \}/g) || []).length, 3, "picker, drop, share");
  assert.equal(shareStageKind(["/tmp/shared.avif"]), "image");
});
