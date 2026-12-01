import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The "/" recent-commands and "@" mention listboxes are appended to
// #main-composer and float above it (position:absolute; bottom:100%).
// The glass composer once lifted every child with `> * { position: relative }`,
// which pulled the listbox into the flex row: the bar (and the lens plate)
// grew to the list's height, and the list floated top-right.
const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");

function rulesFor(selectorTest) {
  const out = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const sels = m[1].trim().split(",").map(s => s.trim());
    if (sels.some(selectorTest)) out.push({ sel: m[1].trim(), body: m[2] });
  }
  return out;
}

test("popups stay absolute above the composer", () => {
  const base = rulesFor(s => s === ".recent-commands-pop");
  assert.ok(base.length, "base rule");
  assert.match(base[0].body, /position:\s*absolute/);
  assert.match(base[0].body, /bottom:\s*100%/);
  assert.ok(rulesFor(s => s === "#main-composer").some(r => /position:\s*relative/.test(r.body)));
});

test("no #main-composer child rule turns the popups relative/static", () => {
  // A `#main-composer… > *` rule with position must exclude the popups.
  for (const { sel, body } of rulesFor(s => /#main-composer[^ ]*\s*>\s*\*/.test(s))) {
    assert.doesNotMatch(body, /position\s*:/, `${sel} would pull the listbox into the row`);
  }
  for (const { sel, body } of rulesFor(s => /#main-composer\.glass-on\s*>/.test(s))) {
    if (!/position\s*:\s*(relative|static)/.test(body)) continue;
    assert.match(sel, /:not\(\.recent-commands-pop\)/, sel);
  }
});

test("glass popups line up with the plate edges", () => {
  const r = rulesFor(s => s === "#main-composer.glass-on > .recent-commands-pop");
  assert.equal(r.length, 1);
  assert.match(r[0].body, /left:\s*var\(--glass-gap\)/);
});

// CSS anchor positioning: the lists are pinned to #main-composer by anchor
// name and capped under the chat header; without it, bottom: 100% as above.
test("anchored variant: on the composer, under the header, glass plate edges", () => {
  const sup = css.slice(css.indexOf("@supports (anchor-name: --a) {"));
  const r = /\n\s*\.recent-commands-pop\.anchored \{([^}]*)\}/.exec(sup)?.[1] || "";
  assert.match(r, /position: fixed/);
  assert.match(r, /position-anchor: --velta-composer/);
  assert.match(r, /bottom: anchor\(top\)/);
  assert.match(r, /anchor\(--velta-history top, 0px\) \+ var\(--pop-edge\)/);
  assert.match(r, /min\(calc\(var\(--vh\) \* \.50\), 340px\)/, "old max-height cap kept");
  const g = /#main-composer\.glass-on > \.recent-commands-pop\.anchored \{([^}]*)\}/.exec(sup)?.[1] || "";
  assert.match(g, /var\(--glass-gap\)/);
  assert.match(g, /var\(--glass-thumb\)/);
});

class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.dataset = {}; this.listeners = {}; this.classList = { toggle() {}, add() {} }; this.parent = null; this.value = ""; }
  set textContent(v) { this._t = v; if (v === "") this.children = []; }
  get textContent() { return this._t; }
  setAttribute(k, v) { this.attrs[k] = String(v); } getAttribute(k) { return this.attrs[k] ?? null; } removeAttribute(k) { delete this.attrs[k]; }
  appendChild(c) { c.parent = this; this.children.push(c); return c; }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; }
  addEventListener(t, f) { (this.listeners[t] ||= []).push(f); }
  dispatchEvent(e) { (this.listeners[e.type] || []).forEach(f => f(e)); }
  focus() {}
}

for (const on of [true, false]) {
  test(`"@" and "/" lists ${on ? "get" : "skip"} .anchored when anchor positioning is ${on ? "supported" : "missing"}`, async (t) => {
    const prevCSS = globalThis.CSS, prevEvent = globalThis.Event, prevLS = globalThis.localStorage;
    globalThis.CSS = { supports: (q) => on && /anchor-name/.test(q) };
    globalThis.Event ??= class { constructor(type) { this.type = type; } };
    if (!globalThis.localStorage) { const m = new Map(); globalThis.localStorage = { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) }; }
    t.after(() => { globalThis.CSS = prevCSS; globalThis.Event = prevEvent; globalThis.localStorage = prevLS; });
    const { attachMentionPicker } = await import("../app/js/mentions.js");
    const { attachRecentCommands, recordCommand } = await import("../app/js/recent-commands.js");
    const doc = { createElement: tag => new El(tag) };
    const input = new El("textarea"); input.ownerDocument = doc;
    const bar = new El("footer");
    const mp = attachMentionPicker(input, bar, () => [{ id: 2, name: "Ada", code: "C0FE" }, { id: 3, name: "Bob", code: "B0B0" }]);
    input.value = "@"; input.selectionStart = 1; input.dispatchEvent(new Event("input")); mp.handleKey({ key: "Shift", preventDefault() {} });
    const mention = bar.children.find(c => /mention-pop/.test(c.className));
    assert.ok(mention, "mention list open");
    assert.equal(/\banchored\b/.test(mention.className), on);
    mp.handleKey({ key: "Escape", preventDefault() {} });
    recordCommand(1, 5, "/relay list"); recordCommand(1, 5, "/help");
    const bar2 = new El("footer"); const input2 = new El("textarea"); input2.ownerDocument = doc;
    const rc = attachRecentCommands(input2, bar2, () => ({ accountId: 1, chatId: 5 }));
    input2.value = "/"; input2.dispatchEvent(new Event("input")); rc.handleKey?.({ key: "Shift", preventDefault() {} });
    const cmds = bar2.children.find(c => /recent-commands-pop/.test(c.className));
    assert.ok(cmds, "commands list open");
    assert.equal(/\banchored\b/.test(cmds.className), on);
  });
}
