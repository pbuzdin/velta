// PWA dist slimming: source-only icons are dropped and JS/CSS are minified in
// the dist output only (app/ stays readable source).
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const appRoot = join(root, "app");
const script = join(root, "scripts", "build-pwa.mjs");

function* walk(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else yield p;
  }
}

function fakeWasmDist(dir) {
  const w = join(dir, "wasm-dist");
  mkdirSync(w, { recursive: true });
  writeFileSync(join(w, "velta_wasm.js"), "// test glue\nexport function sqlite_export() {}\n");
  writeFileSync(join(w, "velta_wasm_bg.wasm"), Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));
  return w;
}

function buildDist(dir) {
  const out = join(dir, "dist");
  execFileSync(process.execPath, [script, "--wasm-dist", fakeWasmDist(dir), "--out", out], { stdio: "pipe" });
  return out;
}

import { createRequire } from "node:module";
const esbuild = createRequire(join(root, "velta-app", "package.json"))("esbuild");

test("nothing in app/ references the source-only logo master or traced icon", () => {
  const hits = [];
  for (const p of walk(appRoot)) {
    if (/\.(png|jpg|jpeg|webp|gif|xdc)$/.test(p)) continue;
    const src = readFileSync(p, "utf8");
    if (src.includes("velta-logo-src") || src.includes("icons/icon.svg")) hits.push(relative(appRoot, p));
  }
  assert.deepEqual(hits, []);
});

test("PWA dist drops source-only icons and ships minified, valid JS/CSS", () => {
  const dir = mkdtempSync(join(tmpdir(), "velta-pwa-slim-"));
  try {
    // Stale copy from an older build must be removed on rebuild.
    const stale = join(dir, "dist");
    mkdirSync(join(stale, "icons"), { recursive: true });
    writeFileSync(join(stale, "icons", "velta-logo-src.png"), "stale");
    const out = buildDist(dir);

    assert.ok(!existsSync(join(out, "icons/velta-logo-src.png")), "velta-logo-src.png must not ship in the PWA dist");
    assert.ok(!existsSync(join(out, "icons/icon.svg")), "icons/icon.svg must not ship in the PWA dist");
    for (const keep of ["icons/icon-192.png", "icons/icon-512.png", "icons/maskable-512.png", "icons/v-logo.svg"]) {
      assert.ok(existsSync(join(out, keep)), "missing " + keep);
    }

    const sw = readFileSync(join(out, "sw.js"), "utf8");
    assert.doesNotMatch(sw, /velta-logo-src\.png/);
    assert.doesNotMatch(sw, /icons\/icon\.svg/);
    const precache = JSON.parse(sw.match(/const PRECACHE = (\[[\s\S]*?\]);/)[1]);
    for (const f of precache) assert.ok(existsSync(join(out, f)), "precached file missing: " + f);

    let checked = 0;
    let shrunk = 0;
    for (const p of walk(out)) {
      const rel = relative(out, p).replaceAll("\\", "/");
      if (rel.startsWith("wasm/") || rel.startsWith("vendor/")) continue;
      if (!/\.(js|css)$/.test(rel)) continue;
      const src = join(appRoot, rel);
      const dist = readFileSync(p, "utf8");
      if (existsSync(src)) {
        const orig = readFileSync(src, "utf8");
        assert.ok(Buffer.byteLength(dist) <= Buffer.byteLength(orig), rel + " grew");
        if (Buffer.byteLength(dist) < Buffer.byteLength(orig)) shrunk++;
      }
      // esbuild parses both classic scripts and ES modules.
      assert.doesNotThrow(() => esbuild.transformSync(dist, { loader: rel.endsWith(".css") ? "css" : "js", logLevel: "silent" }), rel + " does not parse");
      checked++;
    }
    assert.ok(checked > 50, "expected many JS/CSS files, got " + checked);
    assert.ok(shrunk > 50, "expected minified files, got " + shrunk);

    // Big app sources are minified (comments/whitespace gone).
    for (const rel of ["js/app.js", "js/chat-view.js", "css/main.css"]) {
      assert.ok(statSync(join(out, rel)).size < statSync(join(appRoot, rel)).size * 0.85, rel + " not minified");
    }
    // The glass backdrop filter reference survives CSS minification.
    assert.match(readFileSync(join(out, "css/main.css"), "utf8"), /backdrop-filter:url\(#velta-glass\)/);

    // Classic head scripts still publish their globals.
    assert.match(readFileSync(join(out, "js/chat-appearance.js"), "utf8"), /VeltaChatAppearance/);
    assert.match(readFileSync(join(out, "js/boot-net.js"), "utf8"), /__veltaBootErrors/);

    // Vendored bundles ship byte-identical (already minified, license headers).
    for (const f of readdirSync(join(appRoot, "vendor"))) {
      assert.deepEqual(readFileSync(join(out, "vendor", f)), readFileSync(join(appRoot, "vendor", f)), "vendor/" + f + " changed");
    }

    // Generated config keeps exact formatting for pwa-web.yml / e2e-pwa-onboarding
    // and still defines window.VELTA_PWA.
    const cfgText = readFileSync(join(out, "pwa-config.js"), "utf8");
    assert.ok(cfgText.includes('wsProxyUrl: "",'), "pwa-web.yml wsProxyUrl grep must still match");
    assert.match(cfgText, /  onboardingKeys: [^,\n]+,/, "e2e-pwa-onboarding onboardingKeys regex must still match");
    const ctx = { window: {}, navigator: {} };
    vm.runInNewContext(cfgText, ctx);
    assert.equal(ctx.window.VELTA_PWA.wasmCore, true);

    // app/ sources are untouched.
    const status = spawnSync("git", ["status", "--porcelain", "--", "app"], { cwd: root, encoding: "utf8" });
    assert.equal(status.stdout.trim(), "", "app/ must stay unmodified");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
