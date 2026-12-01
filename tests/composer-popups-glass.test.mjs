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
