import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const readWf = (name) =>
  readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8").replace(/\r\n/g, "\n");

const kmp = readWf("build-kmp.yml");
const win = readWf("build-windows.yml");

const stepSlice = (src, name, nextName) => {
  const from = src.indexOf(`      - name: ${name}\n`);
  assert.ok(from >= 0, `${name} step missing`);
  const to = nextName ? src.indexOf(`      - name: ${nextName}\n`, from + 1) : src.length;
  assert.ok(to > from, `${nextName} step after ${name} missing`);
  return src.slice(from, to);
};

test("KMP shim restore and save share one pre-build recorded key", () => {
  const recordIdx = kmp.indexOf("      - name: Record shim cache key\n");
  const restoreIdx = kmp.indexOf("      - name: Restore built shim\n");
  const buildIdx = kmp.indexOf("      - name: Build shim (aarch64)\n");
  assert.ok(recordIdx >= 0 && recordIdx < restoreIdx && restoreIdx < buildIdx, "key recorded once before restore and build");

  const record = stepSlice(kmp, "Record shim cache key", "Restore built shim");
  assert.match(record, /id: shim-key/);
  assert.match(record, /!velta-kmp\/native\/rpc-shim\/target\/\*\*/, "shim target dir excluded from source hash");

  const restore = stepSlice(kmp, "Restore built shim", "Rust android targets");
  const save = stepSlice(kmp, "Save built shim (master only)", "Check staged shim");
  assert.doesNotMatch(restore, /hashFiles\(/, "restore must not re-evaluate hashFiles inline");
  assert.doesNotMatch(save, /hashFiles\(/, "save must not re-evaluate hashFiles after cargo build");
  const keyRe = /key: (kmp-shim-android-aarch64-release-\$\{\{[^\n]+)/;
  const rk = restore.match(keyRe)?.[1];
  const sk = save.match(keyRe)?.[1];
  assert.ok(rk && sk, "both keys present");
  assert.equal(rk, sk, "restore and save keys must be identical strings");
});

test("every KMP/Windows hash key or path glob listing velta-xfer also lists velta-transfer", () => {
  for (const [name, src] of [["build-kmp.yml", kmp], ["build-windows.yml", win]]) {
    const hashLines = src.split("\n").filter((l) => l.includes("hashFiles(") && l.includes("packages/velta-xfer/**"));
    assert.ok(hashLines.length >= 2, `${name}: expected xfer hash lines`);
    for (const line of hashLines) {
      assert.ok(line.includes("packages/velta-transfer/**"), `${name} missing velta-transfer beside velta-xfer: ${line.trim()}`);
    }
    assert.ok(
      src.split("packages/velta-transfer/**").length - 1 >= hashLines.length + (name === "build-kmp.yml" ? 2 : 1),
      `${name}: pull_request paths also list velta-transfer`,
    );
  }
});
