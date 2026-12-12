// Loop view master switch (#676): the "on"/"off" state word on the
// accent-tinted card (.loop-off / .loop-bottom .ctx-item) must reach WCAG AA
// (4.5:1) on every theme, AMOLED included, with the default and custom
// accents, at rest (14% --accent-tint) and on hover (24%).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const CSS = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const SRC = readFileSync(new URL("../app/js/chat-appearance.js", import.meta.url), "utf8");
const ctx = { globalThis: {} }; ctx.globalThis = ctx; vm.runInNewContext(SRC, ctx);
const A = ctx.VeltaChatAppearance;

const block = sel => { const i = CSS.indexOf(sel + " {"); assert.ok(i >= 0, sel); return CSS.slice(i, CSS.indexOf("\n}", i)); };
const parse = b => Object.fromEntries([...b.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/gi)].map(m => [m[1], m[2].trim()]));
const ROOT = parse(block(":root"));
const THEMES = {
  dark: ROOT,
  amoled: { ...ROOT, "--bg": "#000000", "--bg-sidebar": "#000000" }, // .sidebar paints --bg on AMOLED (#277)
  light: { ...ROOT, ...parse(block('html[data-theme="light"]')) },
  brutal: { ...ROOT, ...parse(block('html[data-theme="brutal"]')) },
};
const rgb = h => { const n = parseInt(h.slice(1), 16); return [n >> 16 & 255, n >> 8 & 255, n & 255]; };
const lum = c => c.map(x => { x /= 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }).reduce((s, x, i) => s + x * [0.2126, 0.7152, 0.0722][i], 0);
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

// Resolve the state word's color from the cascade: the card override if
// present, else the shared .ctx-state/.loop-state rule.
const decl = sel => { const i = CSS.indexOf(sel + " {"); if (i < 0) return null; const m = /(?:^|[;{\s])color:\s*([^;]+);/.exec(CSS.slice(i, CSS.indexOf("}", i))); return m ? m[1].trim() : null; };
function stateToken() {
  const over = decl(".loop-bottom .ctx-item .loop-state, .loop-off .ctx-item .loop-state");
  const tok = over ?? decl(".ctx-state, .loop-state");
  const m = /^var\((--[a-z0-9-]+)\)$/.exec(tok || "");
  assert.ok(m, "state word color is a token: " + tok);
  return m[1];
}
const tintPct = (sel, fallback) => { const i = CSS.indexOf(sel); if (i < 0) return fallback; const m = /var\(--accent-tint\)\s*(\d+(?:\.\d+)?)%/.exec(CSS.slice(i, CSS.indexOf("}", i))); return m ? Number(m[1]) / 100 : fallback; };

function check(label, theme, t) {
  const tok = stateToken();
  const fg = rgb(t[tok]);
  const tint = rgb(t["--accent-tint"]), bg = rgb(t["--bg-sidebar"]);
  const out = [];
  for (const [st, sel] of [["rest", ".loop-bottom .ctx-item, .loop-off .ctx-item"], ["hover", ".loop-bottom .ctx-item:hover, .loop-off .ctx-item:hover"]]) {
    const p = tintPct(sel, st === "rest" ? 0.14 : 0.24);
    const card = tint.map((v, i) => p * v + (1 - p) * bg[i]);
    const r = ratio(fg, card);
    if (r < 4.5) out.push(`${label} ${theme} ${st}: ${tok} ${r.toFixed(2)}`);
  }
  return out;
}

test("Loop switch card state word reaches AA on every theme", () => {
  const bad = Object.entries(THEMES).flatMap(([th, t]) => check("default", th, t));
  assert.deepEqual(bad, []);
});

test("Loop switch card state word reaches AA with custom accents", () => {
  const bad = [];
  for (const acc of ["#ffd400", "#00c853", "#ff4081", "#2962ff", "#1d3a8a", "#3fa34d", "#e0516e", "#f2e14c", "#a6e3ff", "#e8e8f0", "#10131a", "#f4f4f4"]) {
    for (const th of ["dark", "amoled", "light", "brutal"]) {
      const base = th === "amoled" ? "dark" : th;
      const d = A.deriveAccent(acc, base);
      const keys = base === "brutal" ? A.BRUTAL_KEYS : Object.keys(A.VAR_NAMES);
      const t = { ...THEMES[th] };
      for (const k of keys) t[A.VAR_NAMES[k]] = d[k];
      bad.push(...check(acc, th, t));
    }
  }
  assert.deepEqual(bad, []);
});
