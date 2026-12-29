import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The thread disc is a 32px content-box square with a 1px border (34px
// outside) inside a 44px hit box. Centered, it sat (44 - 34) / 2 + 2px
// margin away from its own bubble, farther than the gap to the unrelated
// bubble below. Padding on the far side now moves the disc, and the icon
// centered with it, against the bubble-facing edge; the bubble's facing
// bottom corner goes sharp to match the disc's sharp corner.
const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const decls = sel => {
  const re = new RegExp("(^|\\n)" + sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + " \\{([^}]*)\\}", "g");
  const all = [...css.matchAll(re)].map(m => m[2]);
  assert.ok(all.length, `${sel} rule exists`);
  return all.join(";");
};

test("thread disc hugs its bubble without moving the icon off the disc center", () => {
  const before = decls(".msg-thread-btn::before");
  assert.match(before, /width: 32px/);
  assert.doesNotMatch(before, /box-sizing: border-box/, "disc stays content-box (34px outside)");
  // Both disc and icon are centered in the grid area; padding shrinks that
  // area to the disc's outer size on the bubble side, so they move together.
  assert.match(decls(".msg-thread-btn"), /place-items: end center/);
  assert.match(decls(".msg-row:not(.out) .msg-thread-btn"), /padding-inline-end: 10px;/);
  assert.match(decls(".msg-row.out .msg-thread-btn"), /padding-inline-start: 10px;/);
  assert.doesNotMatch(css, /\.msg-thread-btn[^{]*\{[^}]*justify-items: (start|end)/,
    "justify-items start/end would push the 16px icon to the edge of the disc");
  // Hit box unchanged.
  const btn = decls(".msg-thread-btn");
  assert.match(btn, /width: 44px; height: 44px; margin: 0 2px;/);
});

test("bubble corner facing the thread disc is sharp, stickers excepted", () => {
  assert.match(decls(".msg-row.has-thread:not(.out) .bubble:not(.sticker)"), /border-end-end-radius: 0;/);
  assert.match(decls(".msg-row.has-thread.out .bubble:not(.sticker)"), /border-end-start-radius: 0;/);
  // The disc's own bubble-facing corner is the matching one.
  assert.match(decls(".msg-thread-btn::before"), /border-end-start-radius: 0;/);
  assert.match(decls(".msg-row.out .msg-thread-btn::before"), /border-end-end-radius: 0;/);
});
