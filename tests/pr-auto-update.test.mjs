import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  GENERATED_PATHS,
  attemptAutoMerge,
  mergeFlatJson,
  selectCandidates,
  GENERATORS,
  generatorEnv,
  prProtectedChanges,
  isProtectedPath,
  runDefaultGenerators,
} from "../tools/pr-auto-update.mjs";

test("mergeFlatJson merges disjoint additions at EOF (the classic locale conflict)", () => {
  const base = JSON.stringify({ A: "1", Z: "z" }, null, 2) + "\n";
  const ours = JSON.stringify({ A: "1", Z: "z", PR: "from pr" }, null, 2) + "\n";
  const theirs = JSON.stringify({ A: "1", Z: "z", Master: "from master" }, null, 2) + "\n";
  const m = mergeFlatJson(base, ours, theirs);
  assert.equal(m.ok, true);
  assert.deepEqual(JSON.parse(m.text), { A: "1", Z: "z", PR: "from pr", Master: "from master" });
  assert.ok(m.text.endsWith("}\n"));
  assert.equal(m.text.includes("\\u"), false, "non-ASCII kept verbatim");
});

test("mergeFlatJson handles one-side edits, deletions and identical edits; rejects real clashes", () => {
  const base = JSON.stringify({ keep: "a", edit: "old", gone: "x", both: "b" });
  // ours edits `edit` and deletes `gone`; theirs leaves both unchanged.
  const ours = JSON.stringify({ keep: "a", edit: "new", both: "b" });
  // theirs changes `keep` and drops `gone` as well → `gone` deletes cleanly.
  const theirs = JSON.stringify({ keep: "changed", edit: "old", both: "same" });
  const m1 = mergeFlatJson(base, ours, theirs);
  assert.equal(m1.ok, true);
  assert.deepEqual(JSON.parse(m1.text), { keep: "changed", edit: "new", both: "same" });

  // Delete on one side vs unchanged on the other → deleted.
  const del = mergeFlatJson(JSON.stringify({ x: "1" }), "{}", JSON.stringify({ x: "1" }));
  assert.equal(del.ok, true);
  assert.equal(del.text, "{}\n");

  // Same key edited to different values → conflict naming that key.
  const clash = mergeFlatJson(JSON.stringify({ k: "0" }), JSON.stringify({ k: "1" }), JSON.stringify({ k: "2" }));
  assert.equal(clash.ok, false);
  assert.deepEqual(clash.keys, ["k"]);

  // Delete vs edit on other side → conflict.
  const delEdit = mergeFlatJson(JSON.stringify({ k: "0" }), "{}", JSON.stringify({ k: "1" }));
  assert.equal(delEdit.ok, false);

  // Non-flat or non-string values never auto-merge.
  assert.equal(mergeFlatJson("{}", '{"a":{"b":1}}', '{"a":"1"}').ok, false);
  assert.equal(mergeFlatJson("not json", "{}", "{}").ok, false);
});

test("selectCandidates: bot or labelled human PRs, never drafts/forks; onlyPr overrides filter", () => {
  const prs = [
    { number: 1, isDraft: false, headRepositoryOwner: { login: "pbuzdin" }, author: { login: "app/veltarus" }, labels: [] },
    { number: 2, isDraft: false, headRepositoryOwner: { login: "pbuzdin" }, author: { login: "human" }, labels: [{ name: "auto-update" }] },
    { number: 3, isDraft: false, headRepositoryOwner: { login: "pbuzdin" }, author: { login: "human" }, labels: [] },
    { number: 4, isDraft: true, headRepositoryOwner: { login: "pbuzdin" }, author: { login: "app/veltarus" }, labels: [] },
    { number: 5, isDraft: false, headRepositoryOwner: { login: "forkuser" }, author: { login: "app/veltarus" }, labels: [] },
  ];
  assert.deepEqual(selectCandidates(prs, { owner: "pbuzdin" }).map((p) => p.number), [1, 2]);
  assert.deepEqual(selectCandidates(prs, { owner: "pbuzdin", onlyPr: "3" }).map((p) => p.number), [3]);
  assert.deepEqual(selectCandidates(prs, { owner: "pbuzdin", onlyPr: "4" }), [], "draft never selected");
});

const g = (cwd, args) => spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
const must = (cwd, args) => {
  const r = g(cwd, args);
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
};

const writeGen = (repo) => {
  const main = readFileSync(join(repo, "main.css"), "utf8");
  const hash = createHash("sha256").update(main).digest("hex").slice(0, 8);
  for (const p of GENERATED_PATHS) {
    const full = join(repo, p);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, `hash:${hash}\n${main}`, "utf8");
  }
};

const MAIN_BASE = ".a { color: red; }\n" + "/* padding */\n".repeat(8) + ".z { color: black; }\n";
const editPrMain = (r) => {
  writeFileSync(join(r, "main.css"), readFileSync(join(r, "main.css"), "utf8").replace("red", "blue"), "utf8");
  writeGen(r);
};
const editMasterMain = (r) => {
  writeFileSync(join(r, "main.css"), readFileSync(join(r, "main.css"), "utf8").replace("black", "green"), "utf8");
  writeGen(r);
};

function makeMergeRepo(t, { prChange, masterChange }) {
  const root = mkdtempSync(join(tmpdir(), "pr-auto-up-test-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  must(repo, ["init", "-q", "-b", "master"]);
  must(repo, ["config", "user.name", "Test"]);
  must(repo, ["config", "user.email", "test@example.org"]);
  must(repo, ["config", "core.autocrlf", "false"]);
  must(repo, ["config", "commit.gpgsign", "false"]);

  writeFileSync(join(repo, "main.css"), MAIN_BASE, "utf8");
  writeGen(repo);
  mkdirSync(join(repo, "app/locales"), { recursive: true });
  writeFileSync(join(repo, "app/locales/fr.json"), JSON.stringify({ A: "1", Z: "z" }, null, 2) + "\n", "utf8");
  writeFileSync(join(repo, "src.js"), "export const v = 1;\n", "utf8");
  must(repo, ["add", "-A"]);
  must(repo, ["commit", "-q", "-m", "base"]);

  must(repo, ["checkout", "-q", "-b", "pr"]);
  prChange(repo);
  must(repo, ["add", "-A"]);
  must(repo, ["commit", "-q", "--allow-empty", "-m", "pr change"]);

  must(repo, ["checkout", "-q", "master"]);
  masterChange(repo);
  must(repo, ["add", "-A"]);
  must(repo, ["commit", "-q", "--allow-empty", "-m", "master change"]);

  const wt = join(root, "pr-wt");
  must(repo, ["worktree", "add", "-q", wt, "pr"]);
  t.after(() => {
    g(repo, ["worktree", "remove", "--force", wt]);
    g(repo, ["worktree", "prune"]);
    rmSync(root, { recursive: true, force: true });
  });
  return { repo, wt };
}

const appendLocale = (repo, key, val) => {
  const p = join(repo, "app/locales/fr.json");
  const o = JSON.parse(readFileSync(p, "utf8"));
  o[key] = val;
  writeFileSync(p, JSON.stringify(o, null, 2) + "\n", "utf8");
};

test("real git merge: generated + EOF locale conflicts auto-resolve into a merge commit", (t) => {
  const { wt } = makeMergeRepo(t, {
    prChange: (r) => {
      editPrMain(r);
      appendLocale(r, "FromPR", "pr val");
    },
    masterChange: (r) => {
      editMasterMain(r);
      appendLocale(r, "FromMaster", "master val");
    },
  });
  const headBefore = must(wt, ["rev-parse", "HEAD"]).trim();
  const res = attemptAutoMerge(wt, "master", { runGenerators: writeGen });
  assert.equal(res.status, "merged");
  const head = must(wt, ["rev-parse", "HEAD"]).trim();
  assert.notEqual(head, headBefore);
  assert.equal(must(wt, ["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(/\s+/).length, 3, "merge commit with two parents");
  assert.equal(must(wt, ["status", "--porcelain"]), "", "clean tree after commit");
  const fr = JSON.parse(readFileSync(join(wt, "app/locales/fr.json"), "utf8"));
  assert.deepEqual(fr, { A: "1", Z: "z", FromPR: "pr val", FromMaster: "master val" });
  const gen = readFileSync(join(wt, GENERATED_PATHS[0]), "utf8");
  assert.ok(gen.includes("blue") && gen.includes("green"), "regenerated from merged main.css");
});

test("clean master merge makes NO commit and leaves branch head unchanged", (t) => {
  const { wt } = makeMergeRepo(t, {
    prChange: (r) => writeFileSync(join(r, "src.js"), "export const v = 2;\n", "utf8"),
    masterChange: editMasterMain,
  });
  const before = must(wt, ["rev-parse", "HEAD"]).trim();
  assert.equal(attemptAutoMerge(wt, "master").status, "clean");
  assert.equal(must(wt, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(must(wt, ["status", "--porcelain"]), "");
});

test("source-code conflict aborts cleanly and leaves PR head untouched", (t) => {
  const { wt } = makeMergeRepo(t, {
    prChange: (r) => writeFileSync(join(r, "src.js"), "export const v = 2;\n", "utf8"),
    masterChange: (r) => writeFileSync(join(r, "src.js"), "export const v = 3;\n", "utf8"),
  });
  const before = must(wt, ["rev-parse", "HEAD"]).trim();
  assert.equal(attemptAutoMerge(wt, "master").status, "conflict");
  assert.equal(must(wt, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(must(wt, ["status", "--porcelain"]), "", "no half-merged state left");
});

test("conflicting locale key edit and modify/delete conflicts are not guessed", (t) => {
  const { wt } = makeMergeRepo(t, {
    prChange: (r) => appendLocale(r, "Z", "changed by pr"),
    masterChange: (r) => appendLocale(r, "Z", "changed by master"),
  });
  const before = must(wt, ["rev-parse", "HEAD"]).trim();
  assert.equal(attemptAutoMerge(wt, "master").status, "conflict");
  assert.equal(must(wt, ["status", "--porcelain"]), "");

  const md = makeMergeRepo(t, {
    prChange: (r) => appendLocale(r, "New", "pr adds"),
    masterChange: (r) => must(r, ["rm", "-q", "app/locales/fr.json"]),
  });
  const mdHead = must(md.wt, ["rev-parse", "HEAD"]).trim();
  assert.equal(attemptAutoMerge(md.wt, "master").status, "conflict");
  assert.equal(must(md.wt, ["rev-parse", "HEAD"]).trim(), mdHead);
  assert.equal(must(md.wt, ["status", "--porcelain"]), "", "modify/delete aborted cleanly");
  assert.ok(existsSync(join(md.wt, "app/locales/fr.json")), "PR locale file still present after abort");
});

test("generator failure rolls back to pre-merge state", (t) => {
  const { wt } = makeMergeRepo(t, {
    prChange: editPrMain,
    masterChange: editMasterMain,
  });
  const before = must(wt, ["rev-parse", "HEAD"]).trim();
  const res = attemptAutoMerge(wt, "master", {
    runGenerators: () => { throw new Error("boom"); },
  });
  assert.equal(res.status, "conflict");
  assert.equal(must(wt, ["rev-parse", "HEAD"]).trim(), before);
  assert.equal(must(wt, ["status", "--porcelain"]), "");
});

// ---- hardening: trusted generators, sanitized env, tools/.github skip ----

test("generatorEnv drops GitHub tokens and other credential variables", () => {
  const env = generatorEnv({
    PATH: "/usr/bin",
    HOME: "/home/x",
    GH_TOKEN: "secret",
    GITHUB_TOKEN: "secret",
    GH_ENTERPRISE_TOKEN: "secret",
    ACTIONS_RUNTIME_TOKEN: "secret",
    VELTARUS_PRIVATE_KEY: "secret",
    GIT_ASKPASS: "/x",
    NPM_CONFIG_PASSWORD: "secret",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraheader",
  });
  for (const k of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "ACTIONS_RUNTIME_TOKEN",
    "VELTARUS_PRIVATE_KEY", "GIT_ASKPASS", "NPM_CONFIG_PASSWORD", "GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0"]) {
    assert.equal(Object.hasOwn(env, k), false, `${k} stripped`);
  }
  assert.equal(env.PATH, "/usr/bin");
  assert.equal(env.GIT_TERMINAL_PROMPT, "0");
});

// Stub generator: records its env + cwd and where it resolved the repo root
// (import.meta.url, like the real design/theme/icon generators).
const stubGen = (tag) => `import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../", import.meta.url));
writeFileSync(new URL("../gen-log.jsonl", import.meta.url), JSON.stringify({ tag: ${JSON.stringify(tag)}, root, cwd: process.cwd(), env: process.env }) + "\\n", { flag: "a" });
`;

function writeStubs(dir, tag) {
  mkdirSync(join(dir, "tools"), { recursive: true });
  for (const s of GENERATORS) writeFileSync(join(dir, s), stubGen(tag), "utf8");
}

test("generators run the trusted master copies against the PR worktree, without GH_TOKEN", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pr-auto-up-gen-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const trusted = join(root, "master");
  const wt = join(root, "pr-wt");
  mkdirSync(trusted);
  mkdirSync(wt);
  writeStubs(trusted, "master");
  writeStubs(wt, "pr");
  const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
  process.env.GH_TOKEN = "gh-secret";
  process.env.GITHUB_TOKEN = "github-secret";
  try {
    runDefaultGenerators(wt, trusted);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
  assert.equal(existsSync(join(trusted, "gen-log.jsonl")), false, "nothing written into the master checkout");
  const lines = readFileSync(join(wt, "gen-log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, GENERATORS.length);
  for (const l of lines) {
    assert.equal(l.tag, "master", "trusted master generator code ran, not the PR's copy");
    assert.equal(l.env.GH_TOKEN, undefined);
    assert.equal(l.env.GITHUB_TOKEN, undefined);
    assert.ok(l.cwd === wt || l.cwd.endsWith("/pr-wt"), `cwd is the PR worktree (${l.cwd})`);
  }
  for (const s of GENERATORS) {
    assert.equal(readFileSync(join(wt, s), "utf8"), stubGen("master"), "worktree tools/ replaced by master copy");
  }
});

test("PRs changing tools/ or .github/ are detected (three-dot), master-side tool changes are not", (t) => {
  const mk = (prChange, masterChange) => makeMergeRepo(t, { prChange, masterChange });
  const toolsPr = mk(
    (r) => { mkdirSync(join(r, "tools"), { recursive: true }); writeFileSync(join(r, "tools/gen-design-tokens.mjs"), "// pr\n"); },
    editMasterMain,
  );
  assert.deepEqual(prProtectedChanges(toolsPr.repo, "pr", "master"), ["tools/gen-design-tokens.mjs"]);

  const wfPr = mk(
    (r) => { mkdirSync(join(r, ".github/workflows"), { recursive: true }); writeFileSync(join(r, ".github/workflows/x.yml"), "x\n"); },
    editMasterMain,
  );
  assert.deepEqual(prProtectedChanges(wfPr.repo, "pr", "master"), [".github/workflows/x.yml"]);

  const masterTools = mk(
    editPrMain,
    (r) => { editMasterMain(r); mkdirSync(join(r, "tools"), { recursive: true }); writeFileSync(join(r, "tools/gen-kmp-theme.mjs"), "// master\n"); },
  );
  assert.deepEqual(prProtectedChanges(masterTools.repo, "pr", "master"), [], "master changing generators does not skip the PR");
});

test("PRs changing app/js/icons.js (evaluated by gen-kmp-icons) are protected too", (t) => {
  assert.ok(isProtectedPath("app/js/icons.js"));
  assert.ok(!isProtectedPath("app/css/main.css"));
  assert.ok(!isProtectedPath("app/js/icons-extra.js"));
  const iconsPr = makeMergeRepo(t, {
    prChange: (r) => {
      mkdirSync(join(r, "app/js"), { recursive: true });
      writeFileSync(join(r, "app/js/icons.js"), "globalThis.pwned = true;\nexport const P = {};\n");
    },
    masterChange: editMasterMain,
  });
  assert.deepEqual(prProtectedChanges(iconsPr.repo, "pr", "master"), ["app/js/icons.js"]);

  const env = generatorEnv({ NODE_OPTIONS: "--require=/tmp/evil.cjs", NODE_PATH: "/tmp", PATH: "/usr/bin" });
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(env.NODE_PATH, undefined);
  assert.equal(env.PATH, "/usr/bin");
});

test("workflow checks out master without persisting credentials", () => {
  const wf = readFileSync(new URL("../.github/workflows/auto-update-prs.yml", import.meta.url), "utf8");
  assert.match(wf, /persist-credentials:\s*false/);
});
