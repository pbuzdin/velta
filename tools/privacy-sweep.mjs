#!/usr/bin/env node
// CI counterpart of AGENTS.md §6.6: sweeps ONLY lines added by a PR diff, so
// the pre-existing full-tree hits (AGENTS.md itself and older negative-assertion
// tests) never mask or cause failures. Adds the buro.dev host domain alongside
// §6.6's aeza / IP / \ba7\b patterns.
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const LEAK_RE = /aeza|95\.181\.162\.170|\ba7\b|buro\\?\.dev/i;

// Only the exact lines that quote the rule by design are exempt — not whole
// files, so arbitrary identifiers in AGENTS.md prose or sweep source code
// are still caught.
const POLICY_GREP_LINE = `git grep -nE "${LEAK_RE.source.slice(0, LEAK_RE.source.indexOf("|buro"))}"`;

export function isAllowedRuleLine(file, text) {
  if (file === "tests/privacy-sweep.test.mjs") return true;
  if (file === "tools/privacy-sweep.mjs" && text.includes("LEAK_RE =")) return true;
  if (file === "AGENTS.md" && text.trim().startsWith(POLICY_GREP_LINE)) return true;
  return false;
}

export function findLeaksInDiff(diff) {
  const hits = [];
  const lines = diff.split("\n");
  let file = null;
  let newLine = 0;
  let inHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      file = null;
      continue;
    }
    // Inside a hunk, --- / +++ lines are content whose payload starts with -- / ++.
    // The --- a/ +++ b/ pair also ends a hunk for header-only fixture diffs.
    if (inHunk && line.startsWith("--- a/") && (lines[i + 1] || "").startsWith("+++ b/")) {
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith("--- ")) continue;
    if (!inHunk && line.startsWith("+++ ")) {
      const p = line.slice(4);
      file = p.startsWith("b/") ? p.slice(2) : p === "/dev/null" ? null : p;
      continue;
    }
    if (line.startsWith("@@")) {
      inHunk = true;
      const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) newLine = Number(m[1]);
      continue;
    }
    if (!file || !inHunk) continue;
    if (line.startsWith("+")) {
      const text = line.slice(1);
      if (!isAllowedRuleLine(file, text) && LEAK_RE.test(text)) hits.push({ file, line: newLine, text });
      newLine++;
    } else if (line.startsWith(" ") || line === "") {
      newLine++;
    }
    // "-" lines and "\ No newline at end of file" do not advance the new file.
  }
  return hits;
}

export function main() {
  const baseRef = process.env.BASE_REF || "master";
  const base = execFileSync("git", ["merge-base", `origin/${baseRef}`, "HEAD"], { encoding: "utf8" }).trim();
  const diff = execFileSync("git", ["-c", "core.quotePath=false", "diff", "--unified=0", base, "HEAD"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const hits = findLeaksInDiff(diff);
  if (hits.length) {
    for (const h of hits) {
      console.log(`::error file=${h.file},line=${h.line}::§6.6 private relay identifier in added line: ${h.text.slice(0, 120)}`);
    }
    console.log(`Privacy sweep FAILED: ${hits.length} added line(s) hit AGENTS.md §6.6 patterns.`);
    process.exitCode = 1;
    return;
  }
  console.log("Privacy sweep clean: no §6.6 identifiers in added lines.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
