import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { iconStrokeVars, applyIconStrokeVars } from "../app/js/icon-stroke.js";

const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("iconStrokeVars lands on integer device-pixel widths for ladder sizes, DPRs and UI zooms", () => {
  for (const dpr of [1, 1.25, 1.5, 2]) {
    for (const zoom of [0.85, 1, 1.15]) {
      const vars = iconStrokeVars(dpr, zoom);
      for (const size of [14, 16, 20, 22]) {
        const devStroke = vars[size] * size * dpr * zoom / 24;
        const expected = Math.max(1, Math.round(2 * size * dpr * zoom / 24));
        assert.ok(Math.abs(devStroke - expected) < 1e-3, `dpr=${dpr} zoom=${zoom} size=${size}: dev stroke ${devStroke} != ${expected}`);
      }
    }
  }
  assert.deepEqual(iconStrokeVars(1), { 14: 1.7143, 16: 1.5, 20: 2.4, 22: 2.1818 });
});

test("applyIconStrokeVars writes CSS vars once and updates on DPR/zoom changes", () => {
  let sets = 0;
  const store = {};
  const rootStyle = {
    zoom: "",
    getPropertyValue(n) { return store[n] || ""; },
    setProperty(n, v) { sets++; store[n] = String(v); },
  };
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  try {
    Object.defineProperty(globalThis, "document", { configurable: true, value: { documentElement: { style: rootStyle } } });
    Object.defineProperty(globalThis, "window", { configurable: true, value: { devicePixelRatio: 1.25 } });
    applyIconStrokeVars();
    assert.equal(sets, 4);
    assert.equal(store["--icon-sw-16"], String(iconStrokeVars(1.25, 1)[16]));
    applyIconStrokeVars();
    assert.equal(sets, 4, "no redundant DOM writes when nothing changed");
    rootStyle.zoom = "1.15";
    applyIconStrokeVars();
    assert.equal(sets, 8, "UI zoom change updates all four vars");
  } finally {
    if (prevDoc) Object.defineProperty(globalThis, "document", prevDoc); else delete globalThis.document;
    if (prevWin) Object.defineProperty(globalThis, "window", prevWin); else delete globalThis.window;
  }
  assert.doesNotThrow(() => applyIconStrokeVars(), "no-op outside a DOM environment");
});

test("main.css scopes snapped strokes to 24-grid house icons and ui.js applies them", () => {
  const css = read("app/css/main.css");
  assert.match(css, /\.bar-btn svg\[viewBox="0 0 24 24"\][^{]*\{ stroke-width: var\(--icon-sw-22, 2\); \}/);
  assert.match(css, /\.ctx-item svg\[viewBox="0 0 24 24"\][\s\S]*?stroke-width: var\(--icon-sw-20, 2\); \}/);
  assert.match(css, /\.acct-pop \.ctx-item svg\[viewBox="0 0 24 24"\][\s\S]*?stroke-width: var\(--icon-sw-16, 2\); \}/);
  assert.doesNotMatch(css, /viewBox="0 0 (624|277)/, "brand mark viewBoxes are never selected");
  const app = read("app/js/app.js");
  assert.match(app, /window\.addEventListener\("resize", applyIconStrokeVars\)/);
});
