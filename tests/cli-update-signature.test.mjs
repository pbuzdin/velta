// `velta update` verifies a minisign signature on SHA256SUMS.txt against
// SUMS_PUBLIC_KEY compiled into the binary. The publish workflow must sign
// before uploading release assets, fail closed without the environment secret,
// and refuse a key that does not match SUMS_PUBLIC_KEY.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoFile = (p) => new URL(`../${p}`, import.meta.url);
const yml = readFileSync(repoFile(".github/workflows/velta-cli.yml"), "utf8").replace(/\r\n/g, "\n");
const updateRs = readFileSync(repoFile("packages/velta-cli/src/update.rs"), "utf8");

const publishBlock = yml.split("\n  publish:\n")[1] ?? "";
const sumsStep = publishBlock.split("- name: Name release assets and write combined SHA256SUMS.txt")[1] ?? "";
const signPart = publishBlock.split("- name: Sign SHA256SUMS.txt with minisign")[1] ?? "";
const signStep = signPart.split("\n      - name:")[0] ?? "";
const createPart = publishBlock.split("- name: Create GitHub Release")[1] ?? "";

test("publish job signs in the cli-release environment before uploading assets", () => {
  assert.match(publishBlock.split("\n    runs-on:")[0], /environment: cli-release/);
  assert.ok(sumsStep.length > 0, "combined SHA256SUMS.txt step missing");
  assert.ok(signStep.length > 0, "minisign sign step missing");
  assert.ok(createPart.length > 0, "Create GitHub Release step missing");
  assert.ok(
    publishBlock.indexOf("- name: Name release assets and write combined SHA256SUMS.txt") <
      publishBlock.indexOf("- name: Sign SHA256SUMS.txt with minisign"),
    "sums must be finalized before signing",
  );
  assert.ok(
    publishBlock.indexOf("- name: Sign SHA256SUMS.txt with minisign") <
      publishBlock.indexOf("- name: Create GitHub Release"),
    "signature must exist before out/* is uploaded",
  );
  assert.match(createPart, /gh release upload "\$TAG" out\/\*/);
});

test("minisign download is checksum-pinned to an Ed25519-only release", () => {
  assert.ok(!yml.includes("minisign-2."), "minisign 2.x defaults to SLH-DSA keys");
  const pins = yml.match(/[0-9a-f]{64}  \$RUNNER_TEMP\/minisign-0\.12\.tar\.gz/g) ?? [];
  assert.ok(pins.length >= 2, "test and publish jobs must both pin the tarball sha256");
  assert.equal(new Set(pins).size, 1, "test and publish pins disagree");
  assert.match(yml, /releases\/download\/0\.12\/minisign-0\.12-linux\.tar\.gz/);
  assert.match(yml, /sha256sum -c -/);
});

test("updater enforces tag-bound prehashed signature on sums before binary download", () => {
  assert.match(updateRs, /key\.verify\(sums, &sig, false\)/, "allow_legacy must be false");
  assert.ok(updateRs.includes('format!("Velta CLI {tag} SHA256SUMS.txt")'), "tag-bound comment format");
  const install = updateRs.split("pub async fn install_release(")[1] ?? "";
  const verifyAt = install.indexOf("verify_sums_signature(&sums_bytes, sig_text, &release.tag_name)?");
  const binDownloadAt = install.indexOf("download(bin_url, MAX_BINARY_BYTES)");
  const parseAt = install.indexOf("String::from_utf8(sums_bytes)");
  assert.ok(verifyAt > 0 && binDownloadAt > verifyAt && parseAt > verifyAt);
});

const FAKE_MINISIGN = `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' "$*" >> "$FAKE_MS_STATE/calls"
mode="$1"; shift
arg_after() {
  local flag="$1" prev="" a
  shift
  for a in "$@"; do
    if [ "$prev" = "$flag" ]; then printf '%s' "$a"; return; fi
    prev="$a"
  done
  return 1
}
case "$mode" in
  -R)
    s="$(arg_after -s "$@")"
    p="$(arg_after -p "$@")"
    if [ -f "$p" ]; then echo "pub exists" >&2; exit 1; fi
    if [ "$(cat "$s")" = "good-secret" ]; then
      printf 'untrusted comment: fake\\n%s\\n' "$FAKE_GOOD_PUB" > "$p"
    else
      printf 'untrusted comment: fake\\nWRONG_PUBKEY\\n' > "$p"
    fi
    ;;
  -S)
    t="$(arg_after -t "$@")"
    [ "$t" = "Velta CLI $TAG SHA256SUMS.txt" ] || { echo "wrong -t comment: $t" >&2; exit 1; }
    out="$(arg_after -x "$@")"
    printf 'fake signature\\n' > "$out"
    ;;
  -V)
    [[ " $* " == *" -H "* ]] || { echo "verify without -H" >&2; exit 1; }
    [[ " $* " == *" -Q "* ]] && printf 'Velta CLI %s SHA256SUMS.txt\\n' "$TAG"
    ;;
  *) exit 1 ;;
esac
`;

const bashProbe = spawnSync("bash", ["--version"], { encoding: "utf8" });
const hasBash = !bashProbe.error && bashProbe.status === 0;

test(
  "sign script fails closed on empty secret, wrong key, and cleans up temp key",
  { skip: !hasBash },
  (t) => {
    const runCase = (secret) => {
      const dir = mkdtempSync(join(tmpdir(), "velta-cli-sign-test-"));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const state = join(dir, "state");
      const rt = join(dir, "rt");
      const bin = join(dir, "bin");
      mkdirSync(state);
      mkdirSync(rt);
      mkdirSync(bin);
      writeFileSync(join(bin, "minisign"), FAKE_MINISIGN, { mode: 0o755 });
      mkdirSync(join(dir, "packages/velta-cli/src"), { recursive: true });
      writeFileSync(join(dir, "packages/velta-cli/src/update.rs"), updateRs);
      mkdirSync(join(dir, "out"));
      writeFileSync(join(dir, "out/SHA256SUMS.txt"), "deadbeef  velta-linux-x86_64\n");

      const lines = signStep.split("\n");
      const runAt = lines.findIndex((l) => l.trim() === "run: |");
      const script = lines
        .slice(runAt + 1)
        .filter((l) => l.startsWith("          "))
        .map((l) => l.slice(10))
        .join("\n");
      writeFileSync(join(dir, "sign.sh"), script + "\n");

      const r = spawnSync("bash", ["./sign.sh"], {
        cwd: dir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: rt.replace(/\\/g, "/"),
          TAG: "cli-v9.9.9",
          CLI_MINISIGN_SECRET_KEY: secret,
          FAKE_GOOD_PUB: "RWRoYwFcm2hzck0fHeuT0bl86VBKwoQi2venmAskcI14w9SVJw0Ya2pM",
          FAKE_MS_STATE: state.replace(/\\/g, "/"),
        },
      });
      let calls = "";
      try {
        calls = readFileSync(join(state, "calls"), "utf8");
      } catch {
        calls = "";
      }
      let sigExists = true;
      try {
        readFileSync(join(dir, "out/SHA256SUMS.txt.minisig"));
      } catch {
        sigExists = false;
      }
      let keyLeft = true;
      try {
        readFileSync(join(rt, "cli-minisign.key"));
      } catch {
        keyLeft = false;
      }
      return { r, calls, sigExists, keyLeft, out: `${r.stdout}\n${r.stderr}` };
    };

    const ok = runCase("good-secret");
    assert.equal(ok.r.status, 0, ok.out);
    assert.ok(ok.calls.includes("-S -H"), "did not sign with -H");
    assert.ok(ok.sigExists, "signature asset not produced");
    assert.equal(ok.keyLeft, false, "temp secret key was not removed");

    for (const bad of ["", "wrong-secret"]) {
      const res = runCase(bad);
      assert.notEqual(res.r.status, 0, `accepted secret ${JSON.stringify(bad)}`);
      assert.ok(!res.calls.includes("-S -H"), "signed despite bad secret");
      assert.equal(res.sigExists, false);
      assert.equal(res.keyLeft, false);
    }
  },
);
