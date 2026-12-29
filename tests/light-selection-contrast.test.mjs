import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const read = p => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const CSS = read("app/css/main.css");
const ctx = vm.createContext({});
vm.runInContext(read("app/js/chat-appearance.js"), ctx);
const A = ctx.VeltaChatAppearance;
const block = sel => {
  const i = CSS.indexOf(sel + " {");
  assert.ok(i >= 0, sel);
  return CSS.slice(i, CSS.indexOf("}", i));
};
const tokens = sel => Object.fromEntries(
  [...block(sel).matchAll(/(?:^|[;{\n])\s*--([\w-]+):\s*([^;]+);/gm)].map(m => [m[1], m[2].trim()])
);
const dark = tokens(":root");
const themes = {
  dark,
  light: { ...dark, ...tokens('html[data-theme="light"]') },
  brutal: { ...dark, ...tokens('html[data-theme="brutal"]') },
};
themes.amoled = { ...dark, ...tokens('html[data-theme="dark"][data-amoled]') };

function palette(theme, accent) {
  const t = { ...themes[theme] };
  const base = theme === "amoled" ? "dark" : theme;
  if (accent) {
    const d = A.deriveAccent(accent, base);
    for (const k of base === "brutal" ? A.BRUTAL_KEYS : Object.keys(A.VAR_NAMES)) {
      t[A.VAR_NAMES[k].slice(2)] = d[k];
    }
  }
  const resolve = (v, over = t.bg) => {
    if (v.startsWith("#")) return v;
    let m = v.match(/^var\(--([\w-]+)\)$/);
    if (m) {
      assert.ok(t[m[1]], "missing --" + m[1]);
      return resolve(t[m[1]], over);
    }
    m = v.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/);
    if (m) {
      const c = "#" + m.slice(1, 4).map(x => Number(x).toString(16).padStart(2, "0")).join("");
      return A.mix(over, c, Number(m[4]));
    }
    m = v.match(/^color-mix\(in srgb, var\(--([\w-]+)\) (\d+)%, var\(--([\w-]+)\)\)$/);
    if (m) return A.mix(resolve("var(--" + m[3] + ")"), resolve("var(--" + m[1] + ")"), Number(m[2]) / 100);
    throw new Error("unsupported color: " + v);
  };
  return (name, over) => resolve("var(--" + name + ")", over);
}

test("light selection, controls, and unread badges use the light palette tokens", () => {
  assert.equal(themes.light["selection-bg"], A.mix(themes.light["bg-sidebar"], themes.light["accent-tint"], 0.13));
  assert.equal(themes.light["selection-meta"], A.mix(themes.light.text, themes.light["text-dim"], 0.5));
  assert.equal(themes.light["accent-strong"], A.mix(themes.light["accent-text"], themes.light.text, 0.12));
  assert.equal(themes.light["on-accent-strong"], "#f4f4f4");

  const section = CSS.slice(CSS.indexOf("/* Light theme: soft selected chats"));
  const rules = [...section.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .map(m => ({ selectors: m[1].split(",").map(s => s.trim()), body: m[2] }));
  const has = (selector, decl) => assert.ok(
    rules.some(r => r.selectors.includes('html[data-theme="light"] ' + selector) && r.body.includes(decl)),
    selector + " needs " + decl
  );
  has(".chat-item.active .ci-name", "color: var(--text)");
  for (const s of [".ci-last", ".ci-time", ".ci-mute", ".ci-pin", ".ci-ticks", ".ci-lock", ".ci-lock.open"])
    has(".chat-item.active " + s, "color: var(--selection-meta)");
  has(".chat-item.active .ci-ticks.read", "color: var(--accent-strong)");
  for (const s of [".ci-last .draft", ".ci-last .typing", ".ci-ticks.failed"])
    has(".chat-item.active " + s, "color: var(--text)");
  for (const s of [".chat-cats button.active", ".list-new", ".ci-badge", ".btn-primary",
    ".msg-row .btn-text.btn-primary", "#main-composer.armed .send-btn:not(:disabled)"]) {
    has(s, "background: var(--accent-strong)");
    has(s, "color: var(--on-accent-strong)");
  }
  has(".ci-badge.muted", "background: var(--badge-muted-bg); color: var(--text)");
  has(".list-new:hover", "filter: none; background: var(--accent-strong-hover)");
  for (const r of rules) for (const s of r.selectors)
    assert.ok(s.startsWith('html[data-theme="light"] '), "light-only selector: " + s);
});

test("selected chats and unread badges keep WCAG AA in every theme and custom accent", () => {
  const accents = [...A.PRESETS.map(p => p[0]), "#000000", "#ffffff", "#000080", "#ff0000", "#00ff00",
    "#0000ff", "#ff6699", "#f2e14c", "#808080"];
  for (let r = 0; r <= 255; r += 51) for (let g = 0; g <= 255; g += 51) for (let b = 0; b <= 255; b += 51)
    accents.push("#" + [r, g, b].map(x => x.toString(16).padStart(2, "0")).join(""));

  for (const theme of Object.keys(themes)) for (const accent of accents) {
    const c = palette(theme, accent);
    const sel = theme === "brutal" ? c("nb-main") : c("selection-bg");
    const check = (fg, bg, label, min = 4.5) => {
      const ratio = A.contrast(fg, bg);
      assert.ok(ratio >= min, theme + " " + (accent || "default") + " " + label + ": " + fg + " on " + bg + " = " + ratio.toFixed(2));
    };
    if (theme === "light") {
      check(c("text"), sel, "selected title, draft, typing and failed indicator");
      check(c("selection-meta", sel), sel, "selected preview, time and icons");
      check(c("accent-strong"), sel, "read ticks and unread badge boundary", 3);
      for (const bg of ["accent-strong", "accent-strong-hover", "accent-strong-active"])
        check(c("on-accent-strong"), c(bg), bg);
      check(c("text"), c("badge-muted-bg"), "muted unread badge");
      assert.equal(c("on-accent-strong"), "#f4f4f4");
    } else if (theme === "brutal") {
      check(c("nb-main-ink"), sel, "brutal selected chat");
    } else {
      check(c("text"), sel, "dark selected title");
      check(c("selection-meta", sel), sel, "dark selected metadata");
      check(c("on-badge"), c("accent-2"), "dark unread badge");
      check(c("on-badge-muted"), c("badge-muted-bg"), "dark muted badge");
    }
  }
});
