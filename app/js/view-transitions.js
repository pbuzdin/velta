// view-transitions.js — View Transitions API wrapper (chat open/back, media
// viewer morph). One rule everywhere: when the engine has no
// document.startViewTransition, or the user asked for reduced motion, the
// DOM update runs at once, exactly as before. Durations and easings live in
// main.css motion tokens (--motion-*, --ease-*); this file only decides
// WHEN to animate and which few elements carry a view-transition-name.
//
// Naming is scoped: the stylesheet names .sidebar/#main only under
// html[data-vt="chat-open"|"chat-back"], and the viewer morph names exactly
// one element (the tapped thumbnail, then the viewer's picture) for the
// length of one transition — never a list of bubbles, so long chats add no
// snapshot work.

const MEDIA_NAME = "vt-media";

function docOf(doc) { return doc ?? (typeof document !== "undefined" ? document : null); }

export function prefersReducedMotion(win = globalThis) {
  try { return !!win.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches; } catch { return false; }
}

// True when a transition would actually run (API present, motion allowed,
// page visible). Hidden pages skip anyway; checking first avoids a frame.
export function canViewTransition(doc, win = globalThis) {
  const d = docOf(doc);
  if (!d || typeof d.startViewTransition !== "function") return false;
  if (d.visibilityState === "hidden") return false;
  return !prefersReducedMotion(win);
}

let active = null;

// Run `update` (sync or async) inside a view transition tagged `kind`
// (html[data-vt=kind] for the stylesheet). Resolves with update's result
// once the DOM update has run — callers continue after it as they did
// after the plain update.
// A throw in `update` rejects, as a direct call would have thrown.
// `named`: [[element, name]] pairs set for the OLD snapshot only; `update`
// names the new-state element itself (see morphMedia).
export function runViewTransition(kind, update, { doc, win, named = [] } = {}) {
  const d = docOf(doc);
  if (!canViewTransition(d, win)) {
    try { return Promise.resolve(update()); } catch (err) { return Promise.reject(err); }
  }
  // A transition still running is finished at once (its update already ran
  // or runs now); the new one starts from the current state.
  try { active?.skipTransition(); } catch {}
  const root = d.documentElement;
  const clearNamed = () => { for (const [el] of named) { try { el.style.viewTransitionName = ""; } catch {} } };
  for (const [el, name] of named) el.style.viewTransitionName = name;
  root.dataset.vt = kind;
  let vt, result;
  try {
    vt = d.startViewTransition(async () => { clearNamed(); result = await update(); });
  } catch (err) {
    clearNamed();
    delete root.dataset.vt;
    try { return Promise.resolve(update()); } catch (e) { return Promise.reject(e); }
  }
  active = vt;
  const done = () => {
    if (active === vt) { active = null; delete root.dataset.vt; }
    clearNamed();
  };
  // finished never rejects for a skipped/aborted animation; the update
  // callback's own error surfaces through updateCallbackDone below.
  vt.finished.then(done, done);
  return vt.updateCallbackDone.then(() => result);
}

// Is `el` connected and at least partly on screen? A morph back into a
// thumbnail that scrolled away (or was recycled by the virtual scroller)
// would fly to a stale spot; those closes just fade.
export function visibleInViewport(el, win = globalThis) {
  if (!el?.isConnected || typeof el.getBoundingClientRect !== "function") return false;
  const r = el.getBoundingClientRect();
  const vw = win.innerWidth || 0, vh = win.innerHeight || 0;
  return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
}

// Shared-element morph between a bubble thumbnail and the viewer picture.
// open: `from` (thumbnail) is named in the old state; `update` builds the
// viewer and returns the element to name in the new state.
// close: the viewer picture is named in the old state; `update` tears the
// viewer down and the thumbnail (when still visible) is named in the new one.
export function morphMedia(kind, { from, to, update, doc, win } = {}) {
  const d = docOf(doc);
  const w = win ?? globalThis;
  const src = kind === "media-open" ? from : to;
  const named = src && visibleInViewport(src, w) ? [[src, MEDIA_NAME]] : [];
  let target = null;
  const run = async () => {
    const res = await update();
    target = kind === "media-open" ? res : (from && visibleInViewport(from, w) ? from : null);
    if (target && named.length) target.style.viewTransitionName = MEDIA_NAME;
  };
  const p = runViewTransition(kind, run, { doc: d, win: w, named });
  const clear = () => { if (target) { try { target.style.viewTransitionName = ""; } catch {} } };
  // Drop the new-state name when the animation ends (or at once without one).
  const vt = active;
  if (vt && canViewTransition(d, w)) vt.finished.then(clear, clear);
  else p.then(clear, clear);
  return p;
}

// Wait for an <img> to decode (bounded) so the new snapshot is the picture,
// not an empty box. Never rejects.
export function decodeSoon(img, ms = 180) {
  if (!img || typeof img.decode !== "function") return Promise.resolve();
  return Promise.race([img.decode().catch(() => {}), new Promise(r => setTimeout(r, ms))]);
}

// Box the viewer <video> to the thumbnail's aspect inside `stage` before
// its metadata loads (a bare <video> is 300×150), so the morph lands on the
// final size. Cleared on loadedmetadata.
export function fitBox(aspect, stageW, stageH) {
  if (!(aspect > 0) || !(stageW > 0) || !(stageH > 0)) return null;
  let w = stageW, h = w / aspect;
  if (h > stageH) { h = stageH; w = h * aspect; }
  return { width: Math.round(w), height: Math.round(h) };
}
