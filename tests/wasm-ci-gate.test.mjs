import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Pin the CI wiring that prevents core/quilt PRs from silently breaking the
// wasm build/series on master (#1195 had to fix master in a merge PR because
// core/** never triggered wasm-core-opt-in.yml and core-patches.yml only
// checked lock hashes with continue-on-error).

const read = (p) =>
  readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const wasmWf = read(".github/workflows/wasm-core-opt-in.yml");
const coreWf = read(".github/workflows/core-patches.yml");
const backupE2e = read("scripts/e2e-velta-wasm-backup.mjs");

function triggerPaths(src, event) {
  const lines = src.split("\n");
  const i = lines.indexOf(`  ${event}:`);
  assert.ok(i >= 0, `missing ${event} trigger`);
  const pathsIdx = lines.findIndex((l, n) => n > i && l === "    paths:");
  assert.ok(pathsIdx > i, `missing ${event} paths block`);
  const out = [];
  for (let k = pathsIdx + 1; k < lines.length; k++) {
    const m = lines[k].match(/^ {6}- ['"]?([^'"]+)['"]?\s*$/);
    if (!m) break;
    out.push(m[1]);
  }
  return out;
}

function jobSlice(src, jobId) {
  const lines = src.split("\n");
  const i = lines.indexOf(`  ${jobId}:`);
  assert.ok(i >= 0, `missing job ${jobId}`);
  let j = i + 1;
  while (j < lines.length && !/^ {2}[A-Za-z0-9_-]+:\s*$/.test(lines[j])) j++;
  const block = lines.slice(i, j).join("\n");
  const stepsIdx = block.indexOf("\n    steps:");
  assert.ok(stepsIdx > 0, `missing steps for ${jobId}`);
  return { header: block.slice(0, stepsIdx), block };
}

test("wasm-core-opt-in triggers on core/, quilt tool and attachment-crypto for both push and PR", () => {
  for (const event of ["push", "pull_request"]) {
    const p = triggerPaths(wasmWf, event);
    for (const need of ["core/**", "packages/attachment-crypto/**", "tools/apply-core-patches.py"]) {
      assert.ok(p.includes(need), `${event} paths must include ${need}`);
    }
  }
  assert.deepEqual(triggerPaths(wasmWf, "push"), triggerPaths(wasmWf, "pull_request"));
});

test("full wasm-core job has bounded timeout and no job-level continue-on-error", () => {
  const { header, block } = jobSlice(wasmWf, "apply-on-copy-pack-smoke");
  const m = header.match(/^\s+timeout-minutes:\s*(\d+)\s*$/m);
  assert.ok(m, "job timeout-minutes missing");
  const mins = Number(m[1]);
  assert.ok(mins >= 30 && mins <= 60, `unexpected job timeout ${mins} min`);
  assert.doesNotMatch(header, /^\s+continue-on-error\s*:/m);
  assert.match(block, /- name: Browser backup import\/export \(#331\)/);
});

test("core-patches wasm-series-status blocks PRs and runs series apply + wasm32 cargo check", () => {
  const { header, block } = jobSlice(coreWf, "wasm-series-status");
  assert.doesNotMatch(block, /^\s+continue-on-error\s*:/m, "job must be blocking, not continue-on-error");
  const t = header.match(/^\s+timeout-minutes:\s*(\d+)\s*$/m);
  assert.ok(t && Number(t[1]) >= 10, "timeout must allow cold wasm32 cargo check");

  assert.ok(block.includes("tools/apply-wasm-core-patches.py lock-status"));
  assert.ok(block.includes("tools/apply-wasm-core-patches.py apply-on-copy"));
  assert.ok(block.includes("tools/apply-wasm-core-patches.py verify-copy"));
  assert.ok(block.includes("cargo check --locked -p deltachat --lib --target wasm32-unknown-unknown --no-default-features"));
  assert.ok(block.includes("targets: wasm32-unknown-unknown"));

  // Toolchain pin must match wasm-core-opt-in.yml exactly so the fast gate and
  // the full job never disagree on nightly compiler behavior.
  const tc = wasmWf.match(/^\s+toolchain:\s*(\S+)\s*$/m)?.[1];
  assert.ok(tc, "wasm-core-opt-in toolchain pin missing");
  assert.ok(block.includes(`toolchain: ${tc}`), "core-patches toolchain must match wasm-core-opt-in");

  // All `uses:` pinned to 40-hex SHA (also enforced globally in workflow-pins).
  for (const line of block.split("\n")) {
    const m = line.match(/uses:\s*([^\s#]+)/);
    if (m) assert.match(m[1], /@[0-9a-f]{40}$/, line);
  }
});

test("backup e2e wraps every page RPC in a bounded timer with cleanup and passes timeout in", () => {
  const t = backupE2e.match(/^const RPC_TIMEOUT_MS\s*=\s*([\d_]+)\s*$/m);
  assert.ok(t, "RPC_TIMEOUT_MS constant missing");
  const ms = Number(t[1].replaceAll("_", ""));
  assert.ok(ms >= 30_000 && ms <= 180_000, `RPC_TIMEOUT_MS out of safe band: ${ms}`);
  assert.match(backupE2e, /rpcOnce\(method, params\)\.catch\(\(e\) => \{/);
  assert.match(backupE2e, /\.finally\(\(\) => clearTimeout\(timer\)\)/);
  assert.match(backupE2e, /setTimeout\(\(\) => reject\(new Error\(`timed out after \$\{rpcTimeoutMs\} ms`\)\), rpcTimeoutMs\)/);
  assert.match(backupE2e, /\{\s*plain:[\s\S]*?rpcTimeoutMs:\s*RPC_TIMEOUT_MS,?\s*\}\)/);
});

test("timeout race rejects a never-settling RPC and resolves normal RPCs", async () => {
  const rpcTimeoutMs = 20;
  const runWithTimeout = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${rpcTimeoutMs} ms`)), rpcTimeoutMs);
      }),
    ]).finally(() => clearTimeout(timer));
  };
  await assert.rejects(runWithTimeout(new Promise(() => {})), /timed out after 20 ms/);
  assert.equal(await runWithTimeout(Promise.resolve("ok")), "ok");
});
