#!/usr/bin/env node
// Auto-update-prs bot: on master pushes that touch generator inputs (or manual
// dispatch), merge master into open PR branches whose conflicts are ONLY
// generated outputs and/or app/locales/*.json, resolve those mechanically
// (3-way JSON merge for locales, re-running the real generators) and push a
// merge commit. Never force-pushes, never resolves source-code conflicts,
// never touches fork branches or draft PRs. Human PRs opt in with the
// `auto-update` label or via workflow_dispatch with a PR number.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const GENERATORS = [
  "tools/gen-design-tokens.mjs",
  "tools/gen-design-components.mjs",
  "tools/gen-kmp-theme.mjs",
  "tools/gen-kmp-icons.mjs",
  "tools/gen-kmp-strings.mjs",
];

export const GENERATED_PATHS = [
  "docs/design-tokens.html",
  "docs/design-components.html",
  "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/VeltaTokens.kt",
  "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/VeltaIcons.kt",
  "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/LangRu.kt",
  "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/LangFr.kt",
];

const GENERATED_SET = new Set(GENERATED_PATHS);
const LOCALE_RE = /^app\/locales\/[a-zA-Z][a-zA-Z-]*\.json$/;
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export const isGeneratedPath = (p) => GENERATED_SET.has(p);
export const isLocalePath = (p) => LOCALE_RE.test(p);

const MISSING = Symbol("missing");
const isFlatStrings = (v) =>
  v !== null && typeof v === "object" && !Array.isArray(v) &&
  Object.values(v).every((s) => typeof s === "string");

// Three-way merge of flat string→string locale JSON (base/ours/theirs text).
// `null` base means the file did not exist in the merge base. Disjoint edits,
// one-side changes and same-value edits merge; anything else returns ok:false.
export function mergeFlatJson(baseText, oursText, theirsText) {
  let base;
  let ours;
  let theirs;
  try {
    base = baseText === null ? {} : JSON.parse(baseText);
    ours = JSON.parse(oursText);
    theirs = JSON.parse(theirsText);
  } catch {
    return { ok: false, keys: ["<invalid JSON>"] };
  }
  if (![base, ours, theirs].every(isFlatStrings)) {
    return { ok: false, keys: ["<non-flat locale JSON>"] };
  }
  const keys = [...Object.keys(ours), ...Object.keys(theirs).filter((k) => !Object.hasOwn(ours, k))];
  const out = {};
  const conflicts = [];
  for (const k of keys) {
    const b = Object.hasOwn(base, k) ? base[k] : MISSING;
    const o = Object.hasOwn(ours, k) ? ours[k] : MISSING;
    const t = Object.hasOwn(theirs, k) ? theirs[k] : MISSING;
    let value;
    if (o === t) value = o;
    else if (o === b) value = t;
    else if (t === b) value = o;
    else { conflicts.push(k); continue; }
    if (value !== MISSING) out[k] = value;
  }
  if (conflicts.length) return { ok: false, keys: conflicts };
  return { ok: true, text: JSON.stringify(out, null, 2) + "\n" };
}

export function selectCandidates(prs, { owner, onlyPr = "" } = {}) {
  return prs.filter((pr) => {
    if (pr.isDraft) return false;
    if (pr.headRepositoryOwner?.login !== owner) return false;
    if (onlyPr) return String(pr.number) === String(onlyPr);
    return pr.author?.login === "app/veltarus" ||
      (pr.labels || []).some((l) => l.name === "auto-update");
  });
}

const git = (cwd, args, { check = true } = {}) => {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (check && r.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${r.status}): ${(r.stderr || r.stdout || "").trim()}`);
  }
  return r;
};

const stageText = (cwd, n, p) => {
  const r = git(cwd, ["show", `:${n}:${p}`], { check: false });
  return r.status === 0 ? r.stdout : null;
};

function runDefaultGenerators(worktree) {
  for (const script of GENERATORS) {
    execFileSync(process.execPath, [join(worktree, script)], {
      cwd: worktree,
      stdio: "pipe",
      maxBuffer: 16 * 1024 * 1024,
    });
  }
}

// Runs inside a clean worktree checked out at the PR head. Returns:
//   { status: "clean" }     — master merges without conflicts; no commit made
//   { status: "merged" }    — merge commit created on top of PR head
//   { status: "conflict" }  — needs a human; worktree reset to pre-merge state
export function attemptAutoMerge(
  worktree,
  baseRef = "origin/master",
  { runGenerators = runDefaultGenerators, log = () => {} } = {},
) {
  const headBefore = git(worktree, ["rev-parse", "HEAD"]).stdout.trim();
  const merge = git(worktree, ["merge", "--no-ff", "--no-commit", baseRef], { check: false });
  if (merge.status === 0) {
    git(worktree, ["merge", "--abort"], { check: false });
    return { status: "clean" };
  }
  const u = git(worktree, ["diff", "--name-only", "--diff-filter=U", "-z"], { check: false });
  const unmerged = (u.stdout || "").split("\0").filter(Boolean);
  const bail = (reason, keys) => {
    git(worktree, ["merge", "--abort"], { check: false });
    log(`skip: ${reason}${keys?.length ? ` (${keys.slice(0, 5).join(", ")})` : ""}`);
    return { status: "conflict", reason, files: unmerged };
  };

  if (!unmerged.length) return bail("merge failed without unmerged paths");
  if (!unmerged.every((p) => isGeneratedPath(p) || isLocalePath(p))) {
    return bail("source-code conflict outside generated/locale files", unmerged);
  }

  const localeWrites = new Map();
  for (const p of unmerged) {
    const base = stageText(worktree, 1, p);
    const ours = stageText(worktree, 2, p);
    const theirs = stageText(worktree, 3, p);
    // Modify/delete conflicts never get auto-resurrected or deleted.
    if (ours === null || theirs === null) {
      return bail("modify/delete conflict left for author", [p]);
    }
    if (isLocalePath(p)) {
      const m = mergeFlatJson(base, ours, theirs);
      if (!m.ok) return bail("locale key edited differently on both sides", m.keys);
      localeWrites.set(p, m.text);
    }
  }

  for (const [p, text] of localeWrites) writeFileSync(join(worktree, p), text, "utf8");
  try {
    runGenerators(worktree);
  } catch (e) {
    const detail = (e.stderr?.toString() || e.message || String(e)).trim().split("\n").pop();
    return bail("generator failed", [detail]);
  }

  const stage = [...GENERATED_PATHS, ...localeWrites.keys()].filter((p) => existsSync(join(worktree, p)));
  git(worktree, ["add", "--", ...stage]);
  const stillUnmerged = (git(worktree, ["diff", "--name-only", "--diff-filter=U"]).stdout || "").trim();
  if (stillUnmerged) return bail("unmerged paths remain after resolution", stillUnmerged.split("\n"));

  git(worktree, [
    "-c", "user.name=veltarus[bot]",
    "-c", "user.email=veltarus[bot]@users.noreply.github.com",
    "-c", "commit.gpgsign=false",
    "commit", "-m", "chore: merge master and regenerate conflicted outputs",
  ]);
  const headAfter = git(worktree, ["rev-parse", "HEAD"]).stdout.trim();
  if (headAfter === headBefore) return bail("merge commit did not advance HEAD");
  return { status: "merged", files: unmerged };
}

export function main(env = process.env) {
  const repoFull = env.GITHUB_REPOSITORY || "pbuzdin/velta";
  const [owner] = repoFull.split("/");
  const onlyPr = (env.ONLY_PR || "").trim();
  const maxPrs = Number(env.MAX_PRS || 10);
  const repoRoot = process.cwd();

  git(repoRoot, ["fetch", "--quiet", "origin", "master:refs/remotes/origin/master"]);
  const raw = execFileSync("gh", [
    "pr", "list", "--repo", repoFull, "--state", "open", "--base", "master", "--limit", "100",
    "--json", "number,headRefName,headRefOid,headRepositoryOwner,author,labels,isDraft",
  ], { encoding: "utf8", env });

  let candidates = selectCandidates(JSON.parse(raw), { owner, onlyPr });
  if (candidates.length > maxPrs) candidates = candidates.slice(0, maxPrs);
  console.log(`auto-update: ${candidates.length} candidate PR(s)${onlyPr ? ` (manual pr=${onlyPr})` : ""}`);

  let pushed = 0;
  let clean = 0;
  let skipped = 0;
  let errors = 0;

  for (const pr of candidates) {
    const branch = pr.headRefName;
    if (!SAFE_REF.test(branch)) { skipped++; continue; }
    const tmpBase = mkdtempSync(join(tmpdir(), "velta-auto-update-"));
    const wt = join(tmpBase, "wt");
    try {
      git(repoRoot, ["fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`]);
      const fetchedSha = git(repoRoot, ["rev-parse", `refs/remotes/origin/${branch}`]).stdout.trim();
      if (fetchedSha !== pr.headRefOid) {
        console.log(`#${pr.number} (${branch}): head moved since listing — skip`);
        skipped++;
        continue;
      }
      git(repoRoot, ["worktree", "add", "--quiet", "--detach", wt, fetchedSha]);
      const res = attemptAutoMerge(wt, "origin/master", { log: (m) => console.log(`#${pr.number}: ${m}`) });
      if (res.status === "clean") {
        clean++;
        continue;
      }
      if (res.status === "conflict") {
        skipped++;
        continue;
      }
      // Non-force push: rejects atomically if the branch moved meanwhile.
      const push = git(wt, ["push", "origin", `HEAD:refs/heads/${branch}`], { check: false });
      if (push.status !== 0) {
        console.warn(`#${pr.number} push rejected (${(push.stderr || "").trim().split("\n")[0]}) — leaving branch untouched`);
        skipped++;
        continue;
      }
      pushed++;
      console.log(`#${pr.number} (${branch}): pushed merge + regenerated outputs (${res.files.join(", ")})`);
    } catch (e) {
      errors++;
      console.error(`::warning::PR #${pr.number} auto-update error: ${e.message}`);
    } finally {
      git(repoRoot, ["worktree", "remove", "--force", wt], { check: false });
      rmSync(tmpBase, { recursive: true, force: true });
      git(repoRoot, ["worktree", "prune"], { check: false });
    }
  }
  console.log(`auto-update done: ${pushed} pushed, ${clean} clean, ${skipped} skipped, ${errors} errors`);
  if (errors) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
