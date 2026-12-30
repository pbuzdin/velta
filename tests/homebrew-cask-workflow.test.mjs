import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rel = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const brew = readFileSync(new URL("../.github/workflows/homebrew-tap.yml", import.meta.url), "utf8");
const script = readFileSync(new URL("../tools/bump-homebrew-cask.sh", import.meta.url), "utf8");

test("release.yml bumps the Homebrew cask after publishing with the exact tag", () => {
  const homebrewJob = rel.match(/^  homebrew:\n(?:    .*\n|\n)+/m)?.[0] ?? "";
  assert.ok(homebrewJob, "homebrew job missing in release.yml");
  assert.match(homebrewJob, /needs: \[release\]/);
  assert.match(homebrewJob, /uses: \.\/\.github\/workflows\/homebrew-tap\.yml/);
  assert.match(homebrewJob, /tag: \$\{\{ needs\.release\.outputs\.tag \}\}/);
  assert.match(homebrewJob, /secrets: inherit/);
  assert.match(rel, /^      tag: \$\{\{ steps\.tag\.outputs\.name \}\}$/m);
});

test("homebrew-tap.yml pushes with HOMEBREW_TAP_SSH_KEY and fails publish when push cannot happen", () => {
  assert.match(brew, /ssh-key: \$\{\{ secrets\.HOMEBREW_TAP_SSH_KEY \}\}/);
  assert.match(brew, /if \[ "\$HAS_SSH" = true \]; then echo "via=ssh"/);
  assert.match(brew, /env\.HAS_KEY == 'true' && env\.HAS_SSH != 'true'/);

  const pushStep = brew.match(/- name: Push the cask\n(?: {8,}.*\n|\n)+/)?.[0] ?? "";
  assert.ok(pushStep, "Push the cask step missing");
  assert.match(pushStep, /if: github\.event_name != 'pull_request' && steps\.bump\.outputs\.changed == 'true' && steps\.tag\.outputs\.dry == 'false'/);
  assert.match(pushStep, /if \[ "\$VIA" = none \]; then\s+echo "::error:[^"]*"\s+exit 1/);
  assert.doesNotMatch(pushStep, /cask NOT bumped[^\n]*\n\s*exit 0/);

  assert.match(script, /refusing downgrade/);
});
