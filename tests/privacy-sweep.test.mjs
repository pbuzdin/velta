// Fixtures build banned tokens by concatenation so this file itself carries no
// §6.6 literal and needs no whole-file exemption in tools/privacy-sweep.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findLeaksInDiff, isAllowedRuleLine } from "../tools/privacy-sweep.mjs";

const HOST_PART = "ae" + "za";
const IP_PART = "95.181." + "162.170";
const SHORT_ID = "a" + "7";
const DOMAIN_PART = "buro" + ".dev";
const PAT_STR = HOST_PART + "|95\\.181\\.162\\.170|\\ba" + "7\\b";

test("flags the exact #1019 escaped-regex host leak as an added line", () => {
  const diff = [
    "diff --git a/tests/example.test.mjs b/tests/example.test.mjs",
    "--- a/tests/example.test.mjs",
    "+++ b/tests/example.test.mjs",
    "@@ -223,0 +224,1 @@",
    `+    assert.doesNotMatch(src, /\\b(${SHORT_ID}\\.velta\\.cc|d13\\.${DOMAIN_PART})\\b/, f);`,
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
    `-    // ${IP_PART} removed line is fine`,
    "@@ -40,0 +45,3 @@ fn added",
    '+const ok = "relay.example.org";',
    `+const bad1 = "${IP_PART}";`,
    `+const bad2 = "${HOST_PART} hosting";`,
    "diff --git a/notes.txt b/notes.txt",
    "--- a/notes.txt",
    "+++ b/notes.txt",
    "@@ -1 +1 @@",
    `-old ${SHORT_ID} line`,
    `+new ${SHORT_ID} label`,
  ].join("\n");
  const hits = findLeaksInDiff(diff);
  assert.deepEqual(
    hits.map((h) => [h.file, h.line]),
    [["src/a.rs", 46], ["src/a.rs", 47], ["notes.txt", 1]],
  );
});

test("context and removed lines never flag; only exact policy lines are exempt", () => {
  const diff = [
    "--- a/foo.mjs",
    "+++ b/foo.mjs",
    "@@ -1,3 +1,3 @@",
    ` const ctx = "${HOST_PART} context";`,
    `-const old = "${IP_PART}";`,
    '+const clean = "nothing private here";',
    "--- a/AGENTS.md",
    "+++ b/AGENTS.md",
    "@@ -1007 +1007 @@",
    `+git grep -nE "${PAT_STR}"`,
    "--- a/tools/privacy-sweep.mjs",
    "+++ b/tools/privacy-sweep.mjs",
    "@@ -1,0 +5,1 @@",
    `+const LEAK_RE = /${HOST_PART}|\\ba7\\b/;`,
  ].join("\n");
  assert.deepEqual(findLeaksInDiff(diff), []);
});

test("AGENTS.md and sweep source prose lines are not blanket-exempt", () => {
  const diff = [
    "--- a/AGENTS.md",
    "+++ b/AGENTS.md",
    "@@ -100 +100,3 @@",
    `+The private host is on ${IP_PART} and ${SHORT_ID} label.`,
    `+git grep -nE "${PAT_STR}"`,
    "--- a/tools/privacy-sweep.mjs",
    "+++ b/tools/privacy-sweep.mjs",
    "@@ -1 +1,2 @@",
    `+const EXTRA_HOST = '${IP_PART}';`,
    `+const LEAK_RE = /${HOST_PART}|\\ba7\\b/;`,
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line]),
    [["AGENTS.md", 100], ["tools/privacy-sweep.mjs", 1]],
  );
});

test("privacy-sweep test file itself has no exemption and no banned literals", () => {
  assert.equal(isAllowedRuleLine("tests/privacy-sweep.test.mjs", `const x = "${HOST_PART}";`), false);
  const selfSrc = readFileSync(new URL(import.meta.url), "utf8");
  for (const [i, line] of selfSrc.split("\n").entries()) {
    const diff = [
      "--- a/tests/privacy-sweep.test.mjs",
      "+++ b/tests/privacy-sweep.test.mjs",
      "@@ -1,0 +1,1 @@",
      `+${line}`,
    ].join("\n");
    assert.deepEqual(findLeaksInDiff(diff), [], `line ${i + 1} of privacy-sweep.test.mjs would trip the sweep`);
  }
});

test("flags case variants of identifiers", () => {
  const diff = [
    "diff --git a/src/a.rs b/src/a.rs",
    "--- a/src/a.rs",
    "+++ b/src/a.rs",
    "@@ -1 +1,4 @@",
    `+const x = "${HOST_PART.toUpperCase()}";`,
    `+const y = "${SHORT_ID.toUpperCase()}";`,
    `+const z = "${"Buro" + ".dev"}";`,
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
    `+const leak = "${HOST_PART}";`,
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line, h.text]),
    [["src/a.c", 13, `const leak = "${HOST_PART}";`]],
  );

  const afterDash = [
    "--- a/src/b.c",
    "+++ b/src/b.c",
    "@@ -10,2 +10,2 @@",
    "--- old_ptr;",
    `+++ ${SHORT_ID}`,
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(afterDash).map((h) => [h.file, h.line, h.text]),
    [["src/b.c", 10, `++ ${SHORT_ID}`]],
  );
});

test("added +++ content containing a pattern is flagged and keeps line numbers", () => {
  const diff = [
    "diff --git a/src/a.c b/src/a.c",
    "--- a/src/a.c",
    "+++ b/src/a.c",
    "@@ -1,0 +2,2 @@",
    `+++ ${SHORT_ID}`,
    "+int next;",
  ].join("\n");
  assert.deepEqual(
    findLeaksInDiff(diff).map((h) => [h.file, h.line, h.text]),
    [["src/a.c", 2, `++ ${SHORT_ID}`]],
  );
});

test("workflow runs the trusted base sweep script without persisted credentials", () => {
  const yml = readFileSync(new URL("../.github/workflows/privacy-sweep.yml", import.meta.url), "utf8");
  assert.match(yml, /persist-credentials:\s*false/);
  assert.match(yml, /git show "origin\/\$BASE_REF:tools\/privacy-sweep\.mjs"/);
  assert.doesNotMatch(yml, /node tools\/privacy-sweep\.mjs/);
});
