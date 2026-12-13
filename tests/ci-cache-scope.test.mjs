// A GitHub cache entry can be read only by the ref that saved it and by the
// default branch. A PR or tag save therefore serves that one PR or tag
// alone, while still counting against the repo's 10 GB: on 2026-12-13 nine
// such entries (2.6 GB, written by build-kmp.yml on PRs) pushed the repo
// over the limit and GitHub evicted the master sidecar and Rust entries the
// release builds restore. Rule: in the workflows that run on PRs or release
// tags, only master writes a cache. (The one writer left alone is
// setup-node's npm cache, ~7 MB: the action has no read-only switch.)
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const workflows = new URL("../.github/workflows/", import.meta.url);
const read = (name) =>
  readFileSync(new URL(name, workflows), "utf8").replace(/\r\n/g, "\n");

// Workflows that run on pull requests or on a release tag.
const PR_AND_RELEASE = [
  "build-android.yml",
  "build-kmp.yml",
  "build-linux.yml",
  "build-macos.yml",
  "build-windows.yml",
  "core-patches.yml",
];

// Opt-in builds off the release path, run per branch: the only reader of
// their entry is a re-run of that same branch, so they keep the combined
// action, which saves on a miss.
const SAME_REF_ONLY = ["build-windows-cross.yml", "wasm-core-opt-in.yml"];

// Caches whose key hashes every source file and the version. No master run
// can produce the entry a later release needs, so nothing writes them; the
// restore stays for a re-run inside one ref's own scope.
const RESTORE_ONLY = [
  "build-android.yml: apk-unsigned-",
  "build-linux.yml: bundles-unsigned-",
  "build-windows.yml: bundles-unsigned-",
];

// One entry per step ("- name:" / "- uses:" at the steps indentation),
// holding the step's own lines: a less-indented non-blank line ends it.
const steps = (workflow) =>
  workflow
    .split(/\n(?=      - (?:name|uses):)/)
    .slice(1)
    .map((part) => {
      const lines = [];
      for (const line of part.split("\n")) {
        if (lines.length && line.trim() !== "" && /^ {0,7}\S/.test(line)) break;
        lines.push(line);
      }
      return lines.join("\n");
    });

const uses = (step) =>
  step.match(/^(?: {8}uses: |      - uses: )(\S+)/m)?.[1];
const field = (step, name) =>
  step.match(new RegExp(`^ {8}${name}: (.+)$`, "m"))?.[1];
const input = (step, name) =>
  step.match(new RegExp(`^ {10}${name}: (.+)$`, "m"))?.[1];
const title = (step) => step.match(/^      - name: (.+)$/m)?.[1] ?? uses(step);
const paths = (step) => {
  const inline = input(step, "path");
  if (inline) return [inline];
  const block = step.split(/\n {8}path: \|\n/)[1];
  assert.ok(block, "path is neither inline nor a block scalar");
  return block
    .split("\n")
    .filter((line) => /^ {12}\S/.test(line))
    .map((line) => line.trim());
};

// Evaluates the gate expressions these workflows use — `a == 'b'`, `a != 'b'`
// and `&&` — for one run's context. An operand it does not know throws, so a
// new shape of gate has to be taught here on purpose.
const gate = (expression, ctx) =>
  expression
    .replace(/^\$\{\{ |\}\}$/g, "")
    .split(" && ")
    .every((clause) => {
      const match = clause.trim().match(/^(.+?) (==|!=) (.+)$/);
      assert.ok(match, `unsupported gate clause: ${clause}`);
      const value = (operand) => {
        const literal = operand.match(/^'(.*)'$/);
        if (literal) return literal[1];
        const resolved = operand.split(".").reduce((object, key) => object?.[key], ctx);
        // A skipped step's output is the empty string, as on GitHub.
        return resolved === undefined ? "" : resolved;
      };
      const [, left, operator, right] = match;
      return operator === "==" ? value(left) === value(right) : value(left) !== value(right);
    });

const run = (ref, event_name, VELTA_WARM = "false") => ({
  github: { ref, event_name },
  env: { VELTA_WARM },
  steps: {},
});
const OFF_MASTER = [
  ["pull request", run("refs/pull/812/merge", "pull_request")],
  ["release tag", run("refs/tags/v1.5.15", "push")],
  ["branch dispatch", run("refs/heads/feat/retry-relay-394", "workflow_dispatch")],
];
const WARM_MASTER = run("refs/heads/master", "push", "true");

// Every step of the PR/release workflows that can write a cache entry, with
// `writes(ctx)`: would it write on that run?
const writers = PR_AND_RELEASE.flatMap((file) =>
  steps(read(file))
    .map((step) => ({
      file,
      step,
      name: title(step),
      uses: uses(step),
    }))
    .filter((entry) =>
      /^(actions\/cache\/save|Swatinem\/rust-cache|gradle\/actions\/setup-gradle)@/.test(
        entry.uses ?? "",
      ),
    )
    .map((entry) => ({
      ...entry,
      writes: (ctx) => {
        const enabled = (expression) => (expression ? gate(expression, ctx) : true);
        if (entry.uses.startsWith("actions/cache/save@")) return enabled(field(entry.step, "if"));
        // A skipped step never reaches its save; rust-cache then needs its
        // own save-if, which defaults to true.
        if (entry.uses.startsWith("Swatinem/rust-cache@")) {
          return enabled(field(entry.step, "if")) && enabled(input(entry.step, "save-if"));
        }
        assert.ok(input(entry.step, "cache-read-only"), `${file}: ${entry.name} has no cache-read-only`);
        return !enabled(input(entry.step, "cache-read-only"));
      },
    })),
);

const cacheSteps = (action) =>
  PR_AND_RELEASE.flatMap((file) =>
    steps(read(file))
      .filter((step) => uses(step)?.startsWith(action))
      .map((step) => ({ file, step })),
  );

test("the combined cache action stays out of the PR and release workflows", () => {
  // actions/cache@ restores AND saves on a miss, whatever the ref ran.
  const users = readdirSync(workflows)
    .filter((name) => /uses: actions\/cache@/.test(read(name)))
    .sort();
  for (const name of users) {
    assert.ok(
      SAME_REF_ONLY.includes(name),
      `${name} saves on a miss from any ref: split it into restore + a master-only save, or list it in SAME_REF_ONLY`,
    );
  }
  for (const file of PR_AND_RELEASE) assert.doesNotMatch(read(file), /uses: actions\/cache@/);
});

test("every cache writer in the PR and release workflows writes from master only", () => {
  // The list must not be empty: an empty one passes every loop below.
  assert.deepEqual(
    Object.fromEntries(
      PR_AND_RELEASE.map((file) => [file, writers.filter((w) => w.file === file).length]),
    ),
    { "build-android.yml": 3, "build-kmp.yml": 6, "build-linux.yml": 2, "build-macos.yml": 2, "build-windows.yml": 2, "core-patches.yml": 1 },
  );
  for (const writer of writers) {
    const label = `${writer.file}: ${writer.name}`;
    for (const [what, ctx] of OFF_MASTER) {
      assert.equal(writer.writes(ctx), false, `${label} writes on a ${what}`);
    }
    assert.equal(writer.writes(WARM_MASTER), true, `${label} must write on a warm master run`);
  }
});

test("a save step repeats its restore's key and path, and never fires on a hit", () => {
  const saves = cacheSteps("actions/cache/save@");
  const restores = cacheSteps("actions/cache/restore@");
  assert.ok(saves.length >= 5);
  for (const { file, step } of saves) {
    const restored = restores.find(
      (other) => other.file === file && input(other.step, "key") === input(step, "key"),
    );
    assert.ok(restored, `${file}: no restore step with the key of "${title(step)}"`);
    assert.deepEqual(paths(step), paths(restored.step), `${file}: save and restore path`);
    const id = field(restored.step, "id");
    assert.ok(id, `${file}: the restore step has no id`);
    // A hit means the entry exists: writing it again can only fail.
    const onHit = { ...WARM_MASTER, steps: { [id]: { outputs: { "cache-hit": "true" } } } };
    assert.equal(gate(field(step, "if"), onHit), false, `${file}: save step runs on a cache hit`);
    assert.equal(gate(field(step, "if"), WARM_MASTER), true, `${file}: save step skips a miss`);
  }
});

test("bundle and APK caches are the only restores without a writer", () => {
  const saves = cacheSteps("actions/cache/save@");
  const restoreOnly = cacheSteps("actions/cache/restore@")
    .filter(
      ({ file, step }) =>
        !saves.some(
          (save) => save.file === file && input(save.step, "key") === input(step, "key"),
        ),
    )
    .map(({ file, step }) => `${file}: ${input(step, "key").split("-").slice(0, 2).join("-")}-`);
  assert.deepEqual(restoreOnly.sort(), [...RESTORE_ONLY].sort());
});

test("the cache families that grow on every master push have a prune job", () => {
  // setup-gradle ends every key with the commit SHA, so each master push
  // writes a new ~300 MB set (transforms, build cache, Gradle home) that no
  // later master run reads; the built shim's key hashes core/**, one 16 MB
  // entry per merge that touches the core. The Rust caches have prune-cache
  // jobs already.
  const workflow = read("build-kmp.yml");
  assert.ok(workflow.includes("\n  prune-cache:\n"), "build-kmp.yml has no prune-cache job");
  const job = workflow.slice(workflow.indexOf("\n  prune-cache:\n"));
  // Deleting needs the write scope, and only a master push may do it.
  assert.match(job, /^ {4}if: github\.event_name == 'push' && github\.ref == 'refs\/heads\/master'$/m);
  assert.match(job, /^ {6}actions: write$/m);
  // Master entries only, newest first, and only the two growing families.
  assert.match(job, /--ref refs\/heads\/master \\\n {14}--key "\$1" --sort created_at --order desc/);
  assert.deepEqual(
    [...job.matchAll(/^ {10}prune ([a-z0-9-]+)$/gm)].map((m) => m[1]),
    ["gradle-", "kmp-shim-android-"],
  );
  // The family is the key without its commit-specific hash; six are kept.
  assert.match(job, /family=\$\{key%-\*\}/);
  assert.match(job, /if \[ "\$\{seen\[\$family\]\}" -gt 6 \]/);
});
