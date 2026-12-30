import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoFile = (p) => new URL(`../${p}`, import.meta.url);

test("tag publish runs serialize without cancelling each other", () => {
  const yml = readFileSync(repoFile(".github/workflows/velta-cli.yml"), "utf8").replace(/\r\n/g, "\n");
  const block = yml.split("\nconcurrency:\n")[1]?.split("\n\n")[0] ?? "";
  assert.match(block, /startsWith\(github\.ref, 'refs\/tags\/'\) && 'tag-publish'/, "tags share one concurrency group");
  assert.match(block, /github\.run_id/, "non-tag push/dispatch keep per-run groups");
  assert.match(block, /cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/, "only PR runs cancel in progress");
});

const bashProbe = spawnSync("bash", ["--version"], { encoding: "utf8" });
const hasBash = !bashProbe.error && bashProbe.status === 0;

const FAKE_GH = `#!/usr/bin/env bash
set -euo pipefail
state="$FAKE_GH_STATE"
mkdir -p "$state"
cmd="\${1:-} \${2:-}"
if [ "$#" -ge 2 ]; then shift 2; fi
case "$cmd" in
  "release view")
    if [[ " $* " == *" --json "* ]]; then
      if [ -f "$state/versions.txt" ]; then printf 'versions.txt\\n'; fi
      exit 0
    fi
    if [ -f "$state/versions.txt" ] || [ -f "$state/release-exists" ]; then exit 0; fi
    exit 1
    ;;
  "release download")
    dest=""
    prev=""
    for a in "$@"; do
      if [ "$prev" = "--dir" ]; then dest="$a"; fi
      prev="$a"
    done
    [ -n "$dest" ] || exit 1
    cp "$state/versions.txt" "$dest/versions.txt"
    ;;
  "release list")
    printf 'cli-v1.0.0\\n'
    ;;
  "release upload")
    file="$2"
    [ -s "$file" ] || exit 1
    cp "$file" "$state/last-attempt.txt"
    if [ "\${FAKE_FAIL_FIRST_UPLOAD:-0}" = "1" ] && [ ! -f "$state/failed-once" ]; then
      touch "$state/failed-once"
      exit 1
    fi
    cp "$file" "$state/versions.txt"
    touch "$state/release-exists"
    ;;
  "release create")
    file="$2"
    cp "$file" "$state/versions.txt"
    touch "$state/release-exists"
    ;;
  *)
    echo "unexpected gh call: $cmd $*" >&2
    exit 1
    ;;
esac
`;

test("versions.txt script keeps the other channel and retries a failed clobber upload", { skip: !hasBash }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "velta-versions-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  const state = join(dir, "state");
  mkdirSync(bin, { recursive: true });
  const ghPath = join(bin, "gh");
  writeFileSync(ghPath, FAKE_GH);
  chmodSync(ghPath, 0o755);
  const pyPath = join(bin, "python3");
  writeFileSync(pyPath, "#!/usr/bin/env bash\ncat >/dev/null\nprintf 'cli-v1.0.0 -\\n'\n");
  chmodSync(pyPath, 0o755);
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "versions.txt"), "# Velta CLI update channels, written by velta-cli.yml.\nstable=cli-v1.0.4\npreview=cli-v1.0.3-preview.1\n");

  const scriptPath = fileURLToPath(repoFile("packages/velta-cli/scripts/update-versions-txt.sh")).replace(/\\/g, "/");
  const posixBin = bin.replace(/\\/g, "/");
  const posixState = state.replace(/\\/g, "/");
  const run = (tag, failFirst = false) => {
    const r = spawnSync("bash", [scriptPath], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${posixBin}${delimiter}${process.env.PATH}`,
        FAKE_GH_STATE: posixState,
        GITHUB_REPOSITORY: "example/velta",
        GITHUB_SHA: "0".repeat(40),
        TAG: tag,
        FAKE_FAIL_FIRST_UPLOAD: failFirst ? "1" : "0",
      },
    });
    assert.equal(r.status, 0, `run ${tag} failed: ${r.stdout}\n${r.stderr}`);
  };

  run("cli-v1.0.5", true);
  assert.ok(existsSync(join(state, "failed-once")), "first upload failed once to exercise retry");
  const afterStable = readFileSync(join(state, "versions.txt"), "utf8");
  assert.match(afterStable, /stable=cli-v1\.0\.5/);
  assert.match(afterStable, /preview=cli-v1\.0\.3-preview\.1/, "stable update preserved preview channel");

  run("cli-v1.0.6-preview.1");
  const text = readFileSync(join(state, "versions.txt"), "utf8");
  assert.match(text, /stable=cli-v1\.0\.5/, "preview update preserved stable channel");
  assert.match(text, /preview=cli-v1\.0\.6-preview\.1/, "preview channel updated");
});
