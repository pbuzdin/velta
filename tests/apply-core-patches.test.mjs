import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// tools/apply-core-patches.py is the only sanctioned way to change the
// vendored core (AGENTS.md). Its verify mode used to be a false green: an op
// whose marker AND anchor were both gone was skipped and still counted.

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const TOOL = join(ROOT, "tools", "apply-core-patches.py");
const python = process.platform === "win32" ? "python" : "python3";
const run = (...args) => spawnSync(python, [TOOL, ...args], { encoding: "utf8" });

test("quilt tool self-test passes", () => {
  const r = run("self-test");
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

test("vendored core carries every quilt op (verify)", () => {
  const r = run("verify");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /(\d+)\/\1 patch ops present/);
});

test("verify fails when an op's marker AND anchor are both gone (scratch copy)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "velta-quilt-"));
  try {
    for (const f of ["src/smtp.rs", "src/smtp/smtp_tests.rs", "src/scheduler.rs",
      "src/scheduler/connectivity.rs", "src/context.rs", "src/imap.rs"]) {
      cpSync(join(ROOT, "core", f), join(scratch, f), { recursive: true });
    }
    const imap = join(scratch, "src/imap.rs");
    // Remove the #13 block and its anchor text, as an upstream rewrite would.
    const text = readFileSync(imap, "utf8");
    const broken = text.replace(/push notifications registered/g, "x").replace(/Failed to store device token/g, "y");
    assert.notEqual(broken, text);
    writeFileSync(imap, broken);
    const r = run("verify", "--core", scratch);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /MISSING: #13 .*anchor gone/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("#478 sync timing uses SystemTime (Instant::now panics on wasm32, #331)", () => {
  const tool = readFileSync(new URL("../tools/apply-core-patches.py", import.meta.url), "utf8");
  const imap = readFileSync(new URL("../core/src/imap.rs", import.meta.url), "utf8");
  for (const src of [tool, imap]) {
    assert.match(src, /let velta_fetch_started = crate::tools::SystemTime::now\(\);/);
    assert.equal(src.includes("velta_fetch_started = std::time::Instant::now()"), false);
  }
});

test("#14 reply counts/ids skip hidden rows (send_edit_request's quoting copy is not a reply)", async () => {
  const tool = readFileSync(new URL("../tools/apply-core-patches.py", import.meta.url), "utf8");
  const chat = readFileSync(new URL("../core/src/chat.rs", import.meta.url), "utf8");
  for (const src of [tool, chat]) assert.equal((src.match(/'a=\*' AND replies\.hidden=0/g) || []).length, 2);
});

test("fetch_upstream extracts with the data filter and refuses a tar-slip member (CodeQL alert 37)", () => {
  const scratch = mkdtempSync(join(tmpdir(), "velta-tarslip-"));
  try {
    const code = [
      "import importlib.util, io, os, sys, tarfile",
      "spec = importlib.util.spec_from_file_location('quilt', sys.argv[1])",
      "q = importlib.util.module_from_spec(spec); spec.loader.exec_module(q)",
      "def archive(name):",
      "    b = io.BytesIO()",
      "    with tarfile.open(fileobj=b, mode='w:gz') as t:",
      "        for n in ['core-1.0.0/Cargo.toml', name]:",
      "            i = tarfile.TarInfo(n); i.size = 1; t.addfile(i, io.BytesIO(b'x'))",
      "    return b.getvalue()",
      "class Resp:",
      "    def __init__(self, d): self.d = d",
      "    def read(self): return self.d",
      "    def __enter__(self): return self",
      "    def __exit__(self, *a): pass",
      "dest = sys.argv[2]",
      "q.urllib.request.urlopen = lambda url, timeout=0: Resp(archive('core-1.0.0/src/lib.rs'))",
      "top = q.fetch_upstream('1.0.0', os.path.join(dest, 'ok'))",
      "assert os.path.isfile(os.path.join(top, 'src', 'lib.rs')), top",
      "q.urllib.request.urlopen = lambda url, timeout=0: Resp(archive('core-1.0.0/../../escaped.txt'))",
      "try:",
      "    q.fetch_upstream('1.0.0', os.path.join(dest, 'bad'))",
      "except tarfile.OutsideDestinationError:",
      "    pass",
      "else:",
      "    raise SystemExit('tar-slip member was extracted')",
      "assert not os.path.exists(os.path.join(dest, 'escaped.txt'))",
      "print('ok')",
    ].join("\n");
    const r = spawnSync(python, ["-c", code, TOOL, scratch], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /ok/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
