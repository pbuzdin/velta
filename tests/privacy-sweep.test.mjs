// This file is in RULE_FILES of tools/privacy-sweep.mjs because its fixtures
// contain the exact patterns the sweep bans.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findLeaksInDiff } from "../tools/privacy-sweep.mjs";

test("flags the exact #1019 escaped-regex host leak as an added line", () => {
  const diff = [
    "diff --git a/tests/example.test.mjs b/tests/example.test.mjs",
    "--- a/tests/example.test.mjs",
    "+++ b/tests/example.test.mjs",
    "@@ -223,0 +224,1 @@",
    '+    assert.doesNotMatch(src, /\\b(a7\\.velta\\.cc|d13\\.buro\\.dev)\\b/, f);',
  ].join("\n");
  const hits = findLeaksInDiff(diff);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "tests/example.test.mjs");
  assert.equal(hits[0].line, 224);
});

test("flags §6.6 patterns and full domains, tracks line numbers across hunks and files", () => {
  const diff = [
    "diff --git a/src/a.rs b/src/a.rs",
    "--- a/src/a.rs",
    "+++ b/src/a.rs",
    "@@ -10,2 +10,0 @@ fn removed",
    '-    // 95.181.162.170 removed line is fine',
    "@@ -40,0 +45,3 @@ fn added",
    '+const ok = "relay.example.org";',
    '+const bad1 = "95.181.162.170";',
    '+const bad2 = "aeza hosting";',
    "diff --git a/notes.txt b/notes.txt",
    "--- a/notes.txt",
    "+++ b/notes.txt",
    "@@ -1 +1 @@",
    '-old a7 line',
    '+new a7 label',
  ].join("\n");
  const hits = findLeaksInDiff(diff);
  assert.deepEqual(
    hits.map((h) => [h.file, h.line]),
    [["src/a.rs", 46], ["src/a.rs", 47], ["notes.txt", 1]],
  );
});

test("context and removed lines never flag; rule files are exempt from self-matching", () => {
  const diff = [
    "--- a/foo.mjs",
    "+++ b/foo.mjs",
    "@@ -1,3 +1,3 @@",
    ' const ctx = "aeza context";',
    '-const old = "95.181.162.170";',
    '+const clean = "nothing private here";',
    "--- a/AGENTS.md",
    "+++ b/AGENTS.md",
    "@@ -1007 +1007 @@",
    '+git grep -nE "aeza|95\\.181\\.162\\.170|\\ba7\\b"',
    "--- a/tools/privacy-sweep.mjs",
    "+++ b/tools/privacy-sweep.mjs",
    "@@ -1,0 +5,1 @@",
    "+const LEAK_RE = /aeza|\\ba7\\b/;",
  ].join("\n");
  assert.deepEqual(findLeaksInDiff(diff), []);
});

test("AGENTS.md and sweep source prose lines are not blanket-exempt", () => {
  const diff = [
    "--- a/AGENTS.md",
    "+++ b/AGENTS.md",
    "@@ -100 +100,3 @@",
    "+The private host is on 95.181.162.170 and a7 label.",
    "+git grep -nE \"aeza|95\\.181\\.162\\.170|\\ba7\\b\"",
    "--- a/tools/privacy-sweep.mjs",
    "+++ b/tools/privacy-sweep.mjs",
    "@@ -1 +1,2 @@",
    "+const EXTRA_HOST = '95.181.162.170';",
    "+const LEAK_RE = /aeza|\\ba7\\b/;",
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line]),
    [["AGENTS.md", 100], ["tools/privacy-sweep.mjs", 1]],
  );
});

test("flags case variants of identifiers", () => {
  const diff = [
    "diff --git a/src/a.rs b/src/a.rs",
    "--- a/src/a.rs",
    "+++ b/src/a.rs",
    "@@ -1 +1,4 @@",
    '+const x = "AEZA";',
    '+const y = "A7";',
    '+const z = "Buro.dev";',
    '+const ok = "relay.example.org";',
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line]),
    [["src/a.rs", 1], ["src/a.rs", 2], ["src/a.rs", 3]],
  );
});

test("added ++ lines inside hunks are content, never file headers", () => {
  const diff = [
    "diff --git a/src/a.c b/src/a.c",
    "--- a/src/a.c",
    "+++ b/src/a.c",
    "@@ -10,0 +11,3 @@",
    "+++ counter;",
    "+const after = 1;",
    "+const leak = \"aeza\";",
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line, h.text]),
    [["src/a.c", 13, 'const leak = "aeza";']],
  );

  // Deleted "-- ..." content ("--- ..." in diff) must not end hunk mode either.
  const deleted = [
    "diff --git a/src/b.c b/src/b.c",
    "--- a/src/b.c",
    "+++ b/src/b.c",
    "@@ -10,2 +10,1 @@",
    "--- old_ptr;",
    "+++ new_ptr;",
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(deleted).map((h) => [h.file, h.line, h.text]),
    [],
  );

  const deletedLeak = deleted.replace("++ new_ptr;", "++ a7");
  assert.deepEqual(
    findLeaksInDiff(deletedLeak).map((h) => [h.file, h.line, h.text]),
    [["src/b.c", 10, "++ a7"]],
  );
});

test("added +++ content containing a pattern is flagged and keeps line numbers", () => {
  const diff = [
    "diff --git a/src/a.c b/src/a.c",
    "--- a/src/a.c",
    "+++ b/src/a.c",
    "@@ -1,0 +2,2 @@",
    "+++ a7",
    "+int next;",
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line, h.text]),
    [["src/a.c", 2, "++ a7"]],
  );
});

test("workflow runs the trusted base sweep script without persisted credentials", () => {
  const yml = readFileSync(new URL("../.github/workflows/privacy-sweep.yml", import.meta.url), "utf8");
  assert.match(yml, /persist-credentials:\s*false/);
  assert.match(yml, /git show "origin\/\$BASE_REF:tools\/privacy-sweep\.mjs"/);
  assert.doesNotMatch(yml, /node tools\/privacy-sweep\.mjs/);
});
