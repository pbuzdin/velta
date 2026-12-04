import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canViewTransition, runViewTransition, morphMedia, visibleInViewport, fitBox, decodeSoon } from "../app/js/view-transitions.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const win = (reduce = false) => ({ innerWidth: 400, innerHeight: 800, matchMedia: (q) => ({ matches: reduce && q.includes("reduce") }) });
const el = (rect = { top: 10, left: 10, bottom: 110, right: 110, width: 100, height: 100 }) =>
  ({ isConnected: true, style: { viewTransitionName: "" }, getBoundingClientRect: () => rect });

// Fake document whose startViewTransition records the old/new snapshot names.
function fakeDoc() {
  const doc = {
    visibilityState: "visible",
    documentElement: { dataset: {} },
    calls: [],
    startViewTransition(cb) {
      const rec = { vt: doc.documentElement.dataset.vt };
      doc.calls.push(rec);
      let finish;
      const finished = new Promise(r => { finish = r; });
      const updateCallbackDone = Promise.resolve().then(cb);
      updateCallbackDone.then(() => setTimeout(finish, 0), () => setTimeout(finish, 0));
      return { updateCallbackDone, finished, skipTransition() {} };
    },
  };
  return doc;
}

test("no API: the update runs synchronously, nothing is tagged", async () => {
  const doc = { documentElement: { dataset: {} } };
  let ran = false;
  const p = runViewTransition("chat-open", () => { ran = true; return 7; }, { doc, win: win() });
  assert.equal(ran, true, "ran before the promise settled — same timing as before");
  assert.equal(await p, 7);
  assert.equal(doc.documentElement.dataset.vt, undefined);
  assert.equal(canViewTransition(doc, win()), false);
});

test("prefers-reduced-motion: no transition even with the API", async () => {
  const doc = fakeDoc();
  let ran = false;
  runViewTransition("chat-open", () => { ran = true; }, { doc, win: win(true) });
  assert.equal(ran, true);
  assert.equal(doc.calls.length, 0);
});

test("hidden page: no transition", () => {
  const doc = fakeDoc();
  doc.visibilityState = "hidden";
  assert.equal(canViewTransition(doc, win()), false);
});

test("with the API: html[data-vt] tags the transition and is cleared after", async () => {
  const doc = fakeDoc();
  let ran = false;
  const p = runViewTransition("chat-back", () => { ran = true; return "flipped"; }, { doc, win: win() });
  assert.equal(doc.documentElement.dataset.vt, "chat-back");
  assert.equal(await p, "flipped", "resolves with the update's result (openChat reads it)");
  assert.equal(ran, true);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(doc.documentElement.dataset.vt, undefined);
  assert.equal(doc.calls[0].vt, "chat-back");
});

test("a throwing update rejects like a direct call", async () => {
  const doc = fakeDoc();
  await assert.rejects(runViewTransition("chat-open", () => { throw new Error("boom"); }, { doc, win: win() }), /boom/);
});

test("media morph names exactly one element per state and clears it", async () => {
  const doc = fakeDoc();
  const thumb = el(), pic = el();
  let oldName = null;
  const p = morphMedia("media-open", {
    from: thumb, doc, win: win(),
    update: () => { oldName = thumb.style.viewTransitionName; return pic; },
  });
  assert.equal(thumb.style.viewTransitionName, "vt-media", "thumbnail named for the old snapshot");
  await p;
  assert.equal(oldName, "", "name moved off the thumbnail before the new state");
  assert.equal(pic.style.viewTransitionName, "vt-media", "viewer picture named for the new snapshot");
  await new Promise(r => setTimeout(r, 5));
  assert.equal(pic.style.viewTransitionName, "");
  assert.equal(thumb.style.viewTransitionName, "");
});

test("closing into a thumbnail that scrolled away just fades (no names)", async () => {
  const doc = fakeDoc();
  const gone = el({ top: -500, left: 0, bottom: -400, right: 100, width: 100, height: 100 });
  const pic = el();
  await morphMedia("media-close", { from: gone, to: pic, doc, win: win(), update: () => {} });
  assert.equal(gone.style.viewTransitionName, "");
  assert.equal(visibleInViewport(gone, win()), false);
  assert.equal(visibleInViewport({ isConnected: false }, win()), false);
});

test("fitBox keeps the thumbnail aspect inside the stage", () => {
  assert.deepEqual(fitBox(16 / 9, 400, 700), { width: 400, height: 225 });
  assert.deepEqual(fitBox(9 / 16, 400, 600), { width: 338, height: 600 });
  assert.equal(fitBox(0, 400, 600), null);
});

test("decodeSoon never rejects and is bounded", async () => {
  await decodeSoon({ decode: () => Promise.reject(new Error("x")) });
  await decodeSoon({ decode: () => new Promise(() => {}) }, 5);
  await decodeSoon(null);
});

test("stylesheet: motion tokens, names only under html[data-vt]", () => {
  const css = read("app/css/main.css");
  for (const t of ["--motion-short", "--motion-medium", "--ease-standard", "--ease-out", "--ease-in"]) {
    assert.match(css, new RegExp(`[;{\\s]${t}:\\s`), `${t} defined`);
  }
  const names = [...css.matchAll(/^([^{}\n]*)\{[^}]*view-transition-name:/gm)].map(m => m[1]);
  assert.ok(names.length > 0);
  for (const sel of names) assert.match(sel, /html\[data-vt/, `name outside a transition: ${sel}`);
  // The phone slide fallback (no API) stays, now on tokens.
  assert.match(css, /\.main \{ position: fixed; inset: 0; transform: translateX\(100%\); transition: transform var\(--motion-medium\) var\(--ease-out\)/);
  // View-transition timings come from tokens, not raw values.
  for (const m of css.matchAll(/::view-transition[^{]*\{([^}]*)\}/g)) {
    assert.doesNotMatch(m[1], /\d(ms|s)\b|cubic-bezier/, `raw timing in ${m[0].slice(0, 80)}`);
  }
});

test("wiring: swipe-back never animates twice; viewers morph from the tapped element", () => {
  const app = read("app/js/app.js");
  assert.match(app, /onBack: \(\) => closeChat\(\{ animate: false \}\)/);
  assert.match(app, /hasUAVisualTransition/);
  assert.match(app, /chatView\.paintTransition = /);
  const cv = read("app/js/chat-view.js");
  assert.match(cv, /openImageLightbox\(fileUrl\(m\.filePath\), m\.fileName \|\| "photo", \{ from: mediaImg \}\)/);
  assert.match(cv, /setVideoLightboxOpener\(\(src, name, from\) => openVideoLightbox\(src, name, \{ from \}\)\)/);
  assert.match(read("app/js/components.js"), /videoLightboxOpener\(this\.src, this\.name \|\| "Video", this\)/);
});

test("each lightbox build replaces a viewer that a skipped transition already opened", () => {
  const ui = read("app/js/ui.js");
  for (const fn of ["buildImageLightbox(src, caption, from) {", "buildVideoLightbox(src, caption, from, ret = document.activeElement) {"]) {
    const at = ui.indexOf(`function ${fn}`);
    assert.notEqual(at, -1, fn);
    const body = ui.slice(at, ui.indexOf("lightboxEl = overlay;", at));
    assert.match(body, /teardownLightbox\(false\);/, `${fn} must tear down a viewer opened by an earlier callback`);
    assert.ok(body.indexOf("teardownLightbox(false)") < body.indexOf("document.createElement"), "teardown before the new overlay is built");
  }
});
