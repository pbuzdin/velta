import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { stripTagsToText } from "../app/js/html-text.js";

const src = p => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const app = src("app/js/app.js");

// CodeQL #16/#17/#18: a single replace pass is an incomplete sanitizer —
// "<scr<script>ipt>" survives it. The helper strips to a fixed point, so no
// tag survives; sinks stay textContent.
test("stripTagsToText strips nested tags to a fixed point", () => {
  // The nested-tag bypass of a single pass: no tag survives the loop, the
  // leftovers ("ipt>") are inert text — safe for any textContent sink.
  const nested = stripTagsToText("<scr<script>ipt>alert(1)</scr</script>ipt>");
  assert.ok(!nested.includes("<"), JSON.stringify(nested));
  assert.ok(nested.includes("alert(1)"));
  assert.equal(stripTagsToText("<b>relay.example:</b> 1.3 GiB used"), "relay.example: 1.3 GiB used");
  assert.equal(stripTagsToText("  <br>text<b>more</b>  "), "textmore");
  assert.equal(stripTagsToText("<ul><li>1.3 GiB</li> <li>67%</li></ul>", " "), "1.3 GiB 67%");
  assert.equal(stripTagsToText(null), "");
});

test("the recovery code draws without modulo bias", () => {
  // #14: b % alph.length biases the first letters (256 % 30 = 16).
  assert.doesNotMatch(app, /alph\[b % alph\.length\]/);
  assert.match(app, /const v = b >> 2; \/\/ 0\.\.63/);
  assert.match(app, /if \(v < alph\.length\) raw \+= alph\[v\];/);
});
