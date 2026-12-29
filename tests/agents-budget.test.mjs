// AGENTS.md stays a lean always-read guide; bulk reference/history lives in
// linked topic docs under docs/agents/ and velka-kmp/docs/ (CI-enforced so the
// 2026-12 split cannot silently regrow the way the 2026-12-13 split did).
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BUDGETS = new Map([
  ["AGENTS.md", 50 * 1024],
  ["velta-kmp/AGENTS.md", 24 * 1024],
]);

const stripCode = (text) =>
  text.replace(/```[\s\S]*?```/g, "").replace(/``[^`]*``|`[^`\n]*`/g, "");

test("AGENTS files stay under their byte budgets", () => {
  for (const [rel, max] of BUDGETS) {
    const bytes = Buffer.byteLength(readFileSync(resolve(ROOT, rel), "utf8"));
    assert.ok(
      bytes <= max,
      `${rel} is ${bytes} bytes (budget ${max}). Move prose/tables/logs to docs/agents/ or velka-kmp/docs/ ` +
      `and link them from the routing table; do not raise the cap to fit diary text.`,
    );
  }
});

test("root AGENTS does not carry the moved bulk tables/logs back inline", () => {
  const root = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
  for (const marker of ["| #393 | Relay karma", "| #896 |", "1.4.86: diagnostics bar", "Known-broken (pre-existing, re-checked 2026-09-26"]) {
    assert.ok(!root.includes(marker), `root AGENTS.md must link to topic docs instead of inlining: ${marker}`);
  }
  const glued = root.split("\n").filter((l) => !l.trimStart().startsWith("#") && /[^\s#]#{2,4} \d+\./.test(l));
  assert.deepEqual(glued, [], "heading glued mid-line in root AGENTS");
  const topNums = [...root.matchAll(/^## (\d+)\. /gm)].map((m) => Number(m[1]));
  assert.deepEqual(topNums, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], "root top-level sections 1..11 in order");
  const s6Nums = [...root.matchAll(/^### (6\.\d) /gm)].map((m) => m[1]);
  assert.deepEqual(s6Nums, ["6.1", "6.2", "6.3", "6.4", "6.5", "6.6"], "§6.1..§6.6 headings in order at line start");
});

test("root ASTRYX section stays build-less token-only (no React/TSX boilerplate)", () => {
  const root = readFileSync(resolve(ROOT, "AGENTS.md"), "utf8");
  const section = root.slice(root.indexOf("## Design system (ASTRYX)"));
  for (const banned of ["@astryxdesign/core/astryx.css", "<!-- ASTRYX:END -->", "astryx template <", "No <div> —", "main.tsx setup —"]) {
    assert.ok(!section.includes(banned), `ASTRYX section must not contain React/TSX boilerplate: ${banned}`);
  }
  assert.ok(section.includes("NO React") && section.includes("TypeScript/TSX"), "explicit no-React/TS rule present");
});

test("relative markdown links in AGENTS files resolve to real files/dirs", () => {
  const bad = [];
  for (const rel of BUDGETS.keys()) {
    const abs = resolve(ROOT, rel);
    const clean = stripCode(readFileSync(abs, "utf8"));
    for (const m of clean.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = m[1];
      if (/^(https?:|mailto:|#)/.test(target)) continue;
      const filePart = decodeURIComponent(target.split("#")[0]);
      if (!filePart || filePart.includes("<") || filePart.includes("$")) continue;
      const resolved = resolve(dirname(abs), filePart);
      if (!existsSync(resolved)) bad.push(`${rel}: [${m[0].slice(0, 60)}] -> ${target}`);
    }
  }
  assert.deepEqual(bad, [], "broken relative links in AGENTS files:\n" + bad.join("\n"));
});
