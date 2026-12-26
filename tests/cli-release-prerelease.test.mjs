// A cli-v* release must publish with the prerelease state its tag implies
// and without claiming the repo-wide "Latest" badge. Both broke with
// cli-v1.0.1 (issue #960): `gh release create` without --latest made it the
// repo Latest, the hand-fix was flagging it prerelease, and `velta update`
// — which scans stable releases only — went dark. The workflow now states
// both flags explicitly on create, re-asserts them on re-upload, and gates
// the run on the published state matching the tag class.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const yml = readFileSync(
  new URL("../.github/workflows/velta-cli.yml", import.meta.url),
  "utf8",
).replace(/\r\n/g, "\n");

const step = yml.split("- name: Create GitHub Release")[1] ?? "";

test("create-release step exists", () => {
  assert.ok(step.length > 0, "Create GitHub Release step not found");
});

test("prerelease is an explicit tag-class decision, not a maybe-empty array", () => {
  // The old `pre=()` + `${pre[@]}` shape could pass nothing and let gh
  // defaults decide. Flags must come from an explicit boolean.
  assert.match(step, /pre=(true|false); else pre=/, "tag-class boolean missing");
  assert.match(
    step,
    /--prerelease="\$pre"/,
    "--prerelease must be bound to the tag class",
  );
  assert.doesNotMatch(step, /pre=\(\)/, "empty-array form is back");
});

test("cli releases never claim the repo-wide Latest badge", () => {
  // Desktop v* releases own "Latest"; a cli stable release must not steal it
  // (stealing it is what got cli-v1.0.1 hand-flagged prerelease in #960).
  assert.match(step, /--latest=false/);
});

test("re-upload path re-asserts the flags", () => {
  // The clobber path used to leave a drifted release untouched. Every
  // publish run must heal the state via release edit with the same flags.
  assert.match(step, /gh release edit "\$TAG"[\s\S]*?\$\{flags\[@\]\}/);
});

test("run fails if the published prerelease state drifts", () => {
  assert.match(
    step,
    /releases\/tags\/\$TAG.*--jq '\.prerelease'/s,
    "post-publish prerelease assertion missing",
  );
  assert.match(step, /::error::release \$TAG published with prerelease=/);
  assert.match(step, /exit 1/);
});
