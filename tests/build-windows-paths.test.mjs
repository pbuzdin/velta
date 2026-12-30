import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const workflow = readFileSync(
  new URL("../.github/workflows/build-windows.yml", import.meta.url),
  "utf8",
);
const pullRequest = workflow
  .split("  pull_request:\n")[1]
  .split("\nenv:")[0];
const paths = [...pullRequest.matchAll(/^\s+- '([^']+)'$/gm)].map((m) => m[1]);
const expectedPaths = [
  "app/**",
  "core/**",
  "packages/attachment-crypto/**",
  "packages/db-key-core/**",
  "packages/velta-p2p/**",
  "packages/velta-xfer/**",
  "packages/velta-transfer/**",
  "scripts/build-tauri-frontend.mjs",
  "velta-app/package.json",
  "velta-app/package-lock.json",
  "velta-app/src-tauri/**",
  "!velta-app/src-tauri/gen/android/**",
  "velta-kmp/native/rpc-shim/**",
  ".github/workflows/build-windows.yml",
];

const glob = (pattern) =>
  new RegExp(
    `^${pattern
      .split("**")
      .map((part) =>
        part
          .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
          .replace(/\*/g, "[^/]*"),
      )
      .join(".*")}$`,
  );

const matchesPullRequestPaths = (path) =>
  paths.reduce((included, pattern) => {
    const excluded = pattern.startsWith("!");
    return glob(excluded ? pattern.slice(1) : pattern).test(path)
      ? !excluded
      : included;
  }, false);

const detect = workflow
  .split("      - name: Detect Windows build inputs\n")[1]
  .split("\n  build-windows:")[0];
const [, sharedPattern] = detect.match(/grep -Eq '([^']+)'/);
const [, tauriPattern] = detect.match(/grep -E '([^']+)'/);
const [, androidPattern] = detect.match(/grep -Ev '([^']+)'/);
const requiresWindows = (changed) =>
  changed.some((path) => new RegExp(sharedPattern).test(path)) ||
  changed.some(
    (path) =>
      new RegExp(tauriPattern).test(path) &&
      !new RegExp(androidPattern).test(path),
  );

const examples = [
  ["docs-only", ["docs/ci.md"], false],
  ["pure Android-generated", ["velta-app/src-tauri/gen/android/app/build.gradle.kts"], false],
  ["shared Tauri", ["velta-app/src-tauri/src/main.rs"], true],
  ["core", ["core/src/lib.rs"], true],
  ["velta-transfer", ["packages/velta-transfer/src/lib.rs"], true],
  ["WASM-only", ["packages/velta-wasm/src/lib.rs"], false],
];

test("Windows pull-request paths contain only shared desktop inputs", () => {
  assert.deepEqual(paths, expectedPaths);
});

test("Windows pull-request paths and change detection classify inputs", () => {
  for (const [name, changed, expected] of examples) {
    assert.equal(
      changed.some(matchesPullRequestPaths),
      expected,
      `${name}: pull_request.paths`,
    );
    assert.equal(requiresWindows(changed), expected, `${name}: change detection`);
  }
});

test("mixed shared and Android-generated changes still build Windows", () => {
  const changed = [
    "velta-app/src-tauri/gen/android/app/build.gradle.kts",
    "velta-app/src-tauri/src/main.rs",
  ];
  assert.equal(changed.some(matchesPullRequestPaths), true);
  assert.equal(requiresWindows(changed), true);
});
