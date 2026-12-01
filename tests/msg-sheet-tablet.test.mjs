import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Tablet message sheet: full width blew the 1fr reaction circles to ~160px.
const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "");

test("wide screens cap the sheet and size the reaction circles", () => {
  const i = css.indexOf("@media (min-width: 600px) {\n  .ctx-menu.msg-sheet");
  assert.ok(i > 0, "wide sheet media block");
  const block = css.slice(i, css.indexOf("\n}\n", i));
  assert.match(block, /max-width:\s*var\(--sheet-max-w\)/);
  assert.match(block, /margin-inline:\s*auto/);
  assert.match(block, /repeat\(6,\s*var\(--msg-react-size\)\)/);
  assert.match(css, /--sheet-max-w:\s*\d+px/);
  assert.match(css, /--msg-react-size:\s*\d+px/);
});

test("phones keep the six flexible columns", () => {
  assert.match(css, /\.msg-reacts \{\s*display: grid; grid-template-columns: repeat\(6, 1fr\);/);
});
