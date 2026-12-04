// blobfile answers 413 to an un-ranged GET over 32 MiB; consumers that only
// hold the URL (image lightbox, Dash preview/open) swap to the streaming
// media server through mediaFallbackForUrl().
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.window = globalThis.window || globalThis;
window.__TAURI__ = undefined;
const { fileUrl, mediaFallbackForUrl } = await import("../app/js/media.js");

test("a blobfile URL maps to the media server URL for the same path", () => {
  window.veltaBlobfileOk = true;
  window.veltaMediaBase = "http://127.0.0.1:5555/tok";
  const p = "/data/accounts/xfer-in/big picture.png";
  const blob = fileUrl(p);
  assert.match(blob, /^blobfile:\/\/localhost\//);
  const fb = mediaFallbackForUrl(blob);
  assert.equal(fb, `http://127.0.0.1:5555/tok/${encodeURIComponent(p)}`);
  // thumbnail query is dropped, the path survives
  assert.equal(mediaFallbackForUrl(fileUrl(p, { thumb: true })), fb);
});

test("nothing to try for non-blobfile URLs or without a media server", () => {
  window.veltaBlobfileOk = true;
  window.veltaMediaBase = "http://127.0.0.1:5555/tok";
  assert.equal(mediaFallbackForUrl("http://127.0.0.1:5555/tok/x"), "");
  assert.equal(mediaFallbackForUrl(""), "");
  assert.equal(mediaFallbackForUrl(undefined), "");
});

test("the lightbox, Dash preview and Dash open use the fallback", () => {
  const ui = readFileSync(new URL("../app/js/ui.js", import.meta.url), "utf8");
  const xfer = readFileSync(new URL("../app/js/iroh-xfer-ui.js", import.meta.url), "utf8");
  assert.match(ui, /img\.addEventListener\("error"[\s\S]{0,200}mediaFallbackForUrl/);
  assert.match(xfer, /xferStreamed[\s\S]{0,200}mediaFallbackForUrl|mediaFallbackForUrl[\s\S]{0,200}xferStreamed/);
  assert.match(xfer, /st\.size > 32 \* 1024 \* 1024\) url = mediaFallbackForUrl/);
});
