import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const root = new URL("../", import.meta.url);
const yaml = readFileSync(new URL(".github/workflows/tests.yml", root), "utf8");
const script = readFileSync(new URL("tools/run-tauri-android-unit-tests.sh", root), "utf8");
const testDir = new URL("velta-app/src-tauri/gen/android/app/src/test/java/org/velta/", root);
const testFiles = readdirSync(testDir).filter(f => f.endsWith("Test.kt"));

test("tests.yml runs the Tauri Android JVM unit script and gates the required summary check on it", () => {
  assert.match(yaml, /  tauri-android-unit:\n(?:    .*\n)+?        run: bash tools\/run-tauri-android-unit-tests\.sh/);
  const job = yaml.slice(yaml.indexOf("  tauri-android-unit:"), yaml.indexOf("  javascript-and-browser:"));
  assert.match(job, /runs-on: ubuntu-24\.04/);
  assert.match(job, /timeout-minutes: \d+/);

  const summary = yaml.slice(yaml.indexOf("  javascript-and-browser:"));
  assert.match(summary, /needs: \[changes, javascript, browser, tauri-android-unit\]/);
  assert.match(summary, /TAURI_ANDROID_UNIT: \$\{\{ needs\.tauri-android-unit\.result \}\}/);
  assert.match(summary, /\[ "\$TAURI_ANDROID_UNIT" = success \]/);
});

test("runner compiles pure-JVM main deps and discovers every *Test.kt via checksum-pinned kotlinc + JUnit", () => {
  assert.ok(testFiles.length >= 2, "expected Tauri Android unit tests in src/test");
  assert.match(script, /set -euo pipefail/);
  assert.match(script, /find "\$TEST_DIR" -type f -name '\*Test\.kt'/);
  assert.match(script, /org\.junit\.runner\.JUnitCore "\$\{TEST_CLASSES\[@\]\}"/);
  for (const main of ["BackgroundPolicy.kt", "P2pMulticastLock.kt"]) {
    assert.ok(script.includes(`$SRC_DIR/${main}`), `MAIN_FILES includes ${main}`);
  }
  // Three downloads (kotlinc zip, junit, hamcrest) all verified by sha256sum.
  assert.equal((script.match(/fetch "https:\/\//g) || []).length, 3);
  assert.match(script, /sha256sum -c -/);
});
