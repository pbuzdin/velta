// 2px spacing grid guard for padding declarations (AGENTS §6.4).
// Documented optical/target exceptions (bubble, composer, primary buttons, one
// 15px) and micro chip values (<=3px odd/fractional) pass. Known unlisted legacy
// entries are pinned in GRANDFATHERED — never add to it for new rules; remove an
// entry when its selector is snapped to the grid so exemptions cannot go stale.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const ALLOWED = new Set([
  ".bubble { padding: 7px 10px 6px }",
  "#composer-input { padding: 13px 12px }",
  ".btn-primary { padding: 11px 22px }",
  ".lang-card .lang-card-btn { padding: 11px 22px }",
  ".velta-video-play { padding: 15px }"
]);

const GRANDFATHERED = new Set([
  "#sync-bar { padding: 5px 12px }",
  ".chat-cats button { padding: 5px 2px }",
  ".chat-head { padding: calc(7px + env(safe-area-inset-top)) 10px 7px 12px }",
  ".core-banner-btn { padding: 7px 12px }",
  ".invite-copy { padding: 0 11px }",
  ".modal-cats button { padding: 5px 10px }",
  ".mp-play { padding: 8px 7px 8px 9px }",
  ".msg-bar-chip { padding: 7px 10px }",
  ".msg-fail-actions button { padding: 5px }",
  ".msg-links a { padding: 9px 12px }",
  ".pin-tray > summary { padding: 7px 14px }",
  ".pinned-bar { padding: 7px 14px }",
  ".relay-flag { padding: 3px 5px }",
  ".reply-preview { padding: 7px 14px }",
  ".selection-bar { padding: calc(5px + env(safe-area-inset-top)) 10px 5px 6px }",
  ".share-account { padding: 5px 12px }",
  ".toast-more { padding-top: 9px }"
]);

const norm = s => s.trim().replace(/\s+/g, " ").replace(/\s*!important$/, "");

function offGridEntries(cssText) {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, m => m.replace(/[^\n]/g, " "));
  const out = [];
  for (const m of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = norm(m[1]);
    if (sel.startsWith("@")) continue;
    for (const d of m[2].matchAll(/(?:^|;)\s*(padding(?:-(?:top|right|bottom|left|inline|block|inline-start|inline-end|block-start|block-end))?)\s*:\s*([^;]+)/g)) {
      const val = norm(d[2]);
      const odd = [...val.matchAll(/(-?\d+(?:\.\d+)?)px/g)].map(x => Number(x[1])).filter(n => n % 2 !== 0);
      if (odd.length) out.push(`${sel} { ${d[1]}: ${val} }`);
    }
  }
  return out;
}

function isMicro(entry) {
  const val = entry.split(": ")[1].replace(/ \}$/, "");
  const odd = [...val.matchAll(/(-?\d+(?:\.\d+)?)px/g)].map(x => Number(x[1])).filter(n => n % 2 !== 0);
  return odd.length > 0 && odd.every(n => Math.abs(n) <= 3);
}

function unapproved(cssText) {
  return [...new Set(offGridEntries(cssText))].filter(e => !ALLOWED.has(e) && !isMicro(e) && !GRANDFATHERED.has(e));
}

const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");

test("no new off-grid px paddings outside documented exceptions and grandfather list", () => {
  assert.deepEqual(unapproved(css), []);
});

test("exception allowlists have no stale entries (cleaned selectors must drop their exemption)", () => {
  const present = new Set(offGridEntries(css));
  const stale = [...ALLOWED, ...GRANDFATHERED].filter(e => !present.has(e));
  assert.deepEqual(stale, []);
});

test("detector self-test: flags new odd paddings, allows grid/micro/relative units", () => {
  const sample = `
    .brand-new { padding: 9px 12px; }
    .brand-new-2 { padding-top: 7px; }
    .grid-ok { padding: 8px 12px; }
    .micro-ok { padding: 3px 8px; }
    .rel-ok { padding: .2em .5em; }
  `;
  assert.deepEqual(unapproved(sample), [
    ".brand-new { padding: 9px 12px }",
    ".brand-new-2 { padding-top: 7px }",
  ]);
});
