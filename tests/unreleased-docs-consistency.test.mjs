import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

// Pins the docs-sync invariants that broke during parallel quilt merges:
// stacked duplicate header/Core paragraphs from conflict splices and stale
// hardcoded quilt op/file counts in current (non-historical) release sections.

const read = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");
const rootUrl = new URL("..", import.meta.url);

const py = process.platform === "win32" ? "python" : "python3";
const script = [
  "import importlib.util, json, re, collections",
  "spec = importlib.util.spec_from_file_location('q', 'tools/apply-core-patches.py')",
  "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
  "cnt = collections.Counter(p['id'].split()[0][1:] for p in m.PATCHES if re.match(r'^#\\d+\\s', p['id']))",
  "print(json.dumps({'ops': len(m.PATCHES), 'files': len({p['file'] for p in m.PATCHES}), 'byTracker': cnt}))",
].join("\n");
const run = spawnSync(py, ["-c", script], { cwd: rootUrl, encoding: "utf8" });
assert.equal(run.status, 0, run.stderr);
const quilt = JSON.parse(run.stdout.trim());

test("root README and AGENTS carry single non-duplicated current quilt header", () => {
  const readme = read("README.md");
  assert.equal(readme.split("The UI is plain HTML/CSS/ES modules (no bundler)").length - 1, 1);
  assert.equal(readme.split("**Version bumps are on master").length - 1, 1);
  assert.equal(readme.split("## Unreleased on master").length - 1, 1);
  assert.ok(readme.includes(`${quilt.ops} quilt operations across ${quilt.files} files`));
  assert.ok(readme.includes(`${quilt.ops} quilt ops across ${quilt.files} files`));
  for (const pr of ["#1176", "#1180", "#1185", "#1190", "#1172"]) assert.ok(readme.includes(pr), `README missing ${pr}`);

  const agents = read("AGENTS.md");
  assert.ok(agents.includes(`all ${quilt.ops} ops / ${quilt.files} files at last count`));
});

test("quilt-ops header and single-tracker op counts match apply-core-patches.py", () => {
  const qo = read("docs/agents/quilt-ops.md");
  assert.ok(qo.includes(`(${quilt.ops} ops, ${quilt.files} files;`), "quilt-ops current count line stale");
  for (const line of qo.split("\n")) {
    if (!line.startsWith("| ")) continue;
    const cols = line.split("|");
    const m = cols[1].trim().match(/^#(\d+)$/);
    if (!m) continue;
    const declared = cols[2].match(/(\d+) ops\s*$/);
    if (!declared) continue;
    const actual = quilt.byTracker[m[1]] ?? 0;
    assert.equal(Number(declared[1]), actual, `quilt-ops row #${m[1]} op count mismatch`);
  }
});

test("release notes have one current Core quilt statement per track and cover post-sync PRs", () => {
  const tauri = read(".github/release-notes/v1.5.18.md");
  assert.equal(tauri.split("The quilt is **").length - 1, 1);
  assert.ok(tauri.includes(`${quilt.ops} operations across ${quilt.files} files`));
  for (const pr of ["#1176", "#1180", "#1185", "#1189", "#1165", "#1194", "#1196", "#1172"]) assert.ok(tauri.includes(pr), `tauri notes missing ${pr}`);

  const kmp = read(".github/release-notes/kmp-1.1.3.md");
  assert.equal(kmp.split("Shared core quilt is **").length - 1, 1);
  assert.ok(kmp.includes(`${quilt.ops} operations across ${quilt.files} files`));
  for (const pr of ["#1158", "#1167", "#1169", "#1187", "#1190", "#1188"]) assert.ok(kmp.includes(pr), `kmp notes missing ${pr}`);
  assert.ok(!kmp.includes("#C<8hex>"), "KMP UI does not ship group permalinks yet (#1161 open)");

  const cli = read(".github/release-notes/cli-v1.0.4.md");
  assert.equal(cli.split("- **In-process core updates.**").length - 1, 1);
  assert.ok(cli.includes(`${quilt.ops} ops / ${quilt.files} files`));
  assert.ok(cli.includes("minisign") && cli.includes("#1172"));
});

test("release-history Prepared section has clean header and post-sync rows", () => {
  const hist = read("docs/agents/release-history.md");
  const prepared = hist.split("## Prepared on master")[1].split("\n## Shipped in")[0];
  assert.ok(prepared.includes(`**${quilt.ops} ops across ${quilt.files} files**`));
  for (const s of ["**424 ops", "**426 ops", "**428 ops", "across 56 files**. Latest published GitHub releases remain `v1.5.17`,\n(`packages/velta-cli/Cargo.toml`"]) {
    assert.ok(!prepared.includes(s), `splice fragment still present: ${s}`);
  }
  for (const pr of ["#1158", "#1167", "#1169", "#1172", "#1173", "#1175", "#1176", "#1180", "#1185", "#1189", "#1194", "#1195", "#1196"]) {
    assert.ok(prepared.includes(pr), `Prepared rows missing ${pr}`);
  }
});

test("shell READMEs and topic docs point at real unreleased notes files", () => {
  for (const rel of [
    ".github/release-notes/v1.5.18.md",
    ".github/release-notes/kmp-1.1.3.md",
    ".github/release-notes/cli-v1.0.4.md",
    "tools/run-tauri-android-unit-tests.sh",
    "tests/vectors/relay-pool-vectors.json",
  ]) assert.ok(existsSync(new URL(rel, rootUrl)), rel);

  assert.match(read("velta-app/README.md"), /Unreleased on master \(for 1\.5\.18\)/);
  assert.match(read("velta-kmp/README.md"), /Unreleased on master \(1\.1\.3/);
  assert.match(read("packages/velta-cli/README.md"), /Unreleased in 1\.0\.4 on master/);
  assert.match(read("velta-app/README.md"), /v1\.5\.17/);
  assert.match(read("velta-app/README.md"), /Current stable version:\*\*\s*`1\.5\.18`/);
});
