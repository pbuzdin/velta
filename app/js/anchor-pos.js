// CSS anchor positioning (Chromium 125+, Safari 26): the browser places an
// anchored menu against its anchor, clamps it and flips it on its own, so
// the JS measure-and-place pass is skipped. Engines without it (WebKitGTK on
// Linux, older Android WebViews) keep each menu's JS placement unchanged.
// The CSS for the anchored variants (main.css, "Anchor positioning") is
// keyed on the `.anchored` class added here, never on @supports alone, so
// one switch picks the path.
export function anchorPositioningSupported() {
  try { return !!globalThis.CSS?.supports?.("anchor-name: --a"); } catch { return false; }
}

// Named anchors resolve to the last element in tree order carrying the name,
// so a menu's anchor class moves: the previous holder loses it first.
export function setMenuAnchor(el, cls) {
  const doc = el?.ownerDocument || globalThis.document;
  for (const old of doc?.querySelectorAll?.("." + cls) || []) if (old !== el) old.classList.remove(cls);
  el?.classList?.add(cls);
}
