import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = new URL("..", import.meta.url);
const script = new URL("../scripts/build-tauri-frontend.mjs", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
const tauriConf = JSON.parse(readFileSync(new URL("../velta-app/src-tauri/tauri.conf.json", import.meta.url), "utf8"));

test("tauri.conf.json bundles renderer into ../dist via build-tauri-frontend.mjs", () => {
  assert.equal(tauriConf.build.frontendDist, "../dist");
  assert.match(tauriConf.build.beforeBuildCommand, /build-tauri-frontend\.mjs/);
  assert.match(tauriConf.build.beforeDevCommand, /build-tauri-frontend\.mjs/);
});

test("build-tauri-frontend.mjs bundles app/, keeps lazy chunks split, and preserves required assets", () => {
  const out = mkdtempSync(join(tmpdir(), "velta-tauri-dist-"));
  try {
    execFileSync(process.execPath, [script, "--out", out], { stdio: "pipe" });

    // Core entry + static assets + classic head scripts + worker + sourcemaps.
    for (const rel of [
      "index.html",
      "manifest.webmanifest",
      "css/main.css",
      "css/main.css.map",
      "js/app.js",
      "js/app.js.map",
      "js/video-compress-worker.js",
      "js/video-compress-worker.js.map",
      "js/lufi-worker.js",
      "js/lufi-worker.js.map",
      "js/ui-scale.js",
      "js/chat-appearance.js",
      "js/boot-net.js",
      "locales/fr.json",
      "locales/ru.json",
      "builtin/group-call.xdc",
      "builtin/send-direct.xdc",
      "webxdc/group-call/icon.png",
      "webxdc/send-direct/icon.png",
      "icons/v-logo.svg",
      "vendor/virtual-scroller.js",
      "vendor/jsQR.js",
    ]) {
      assert.ok(existsSync(join(out, rel)), `missing ${rel}`);
    }

    // Source-only / PWA-only bloat must not ship in the shell bundle.
    assert.ok(!existsSync(join(out, "icons/velta-logo-src.png")), "velta-logo-src.png should be excluded");
    assert.ok(!existsSync(join(out, "webxdc-host")), "webxdc-host should be excluded");

    const jsFiles = readdirSync(join(out, "js")).filter((f) => f.endsWith(".js"));
    assert.ok(jsFiles.length < 45, `expected bundled chunks (<45), got ${jsFiles.length}`);

    // Dynamic imports (mock-core, qr-scan, image-compress, large-file) stay lazy.
    const appJs = readFileSync(join(out, "js/app.js"), "utf8");
    for (const lazy of ["mock-core", "qr-scan", "image-compress", "large-file"]) {
      const chunk = jsFiles.find((f) => f.startsWith(`${lazy}-`));
      assert.ok(chunk, `expected lazy chunk for ${lazy}`);
      assert.ok(appJs.includes(`import("./${chunk}")`), `app.js should dynamically import ${chunk}`);
    }

    // Worker bundle must inline mediabunny so new Worker(...) needs a single fetch.
    const workerJs = readFileSync(join(out, "js/video-compress-worker.js"), "utf8");
    assert.doesNotMatch(workerJs, /\.\.\/vendor\/mediabunny\.js/);
    assert.ok(workerJs.length > 100_000, "worker should inline mediabunny");

    // Lufi worker bundles sjcl + pure frame codec with no external relative imports.
    const lufiWorkerJs = readFileSync(join(out, "js/lufi-worker.js"), "utf8");
    assert.doesNotMatch(lufiWorkerJs, /\.\.\/vendor\/sjcl\.js/);
    assert.doesNotMatch(lufiWorkerJs, /from\s*["']\.\//, "lufi worker bundle must be self-contained");

    // Sourcemaps stay compact (sourcesContent omitted) while mapping back to app/js/.
    const appMap = JSON.parse(readFileSync(join(out, "js/app.js.map"), "utf8"));
    assert.equal(appMap.sourcesContent, undefined, "sourcesContent should be omitted");
    assert.ok(appMap.sources.some((s) => s.includes("app/js/app.js")), "sourcemap must reference source files");

    // index.html is unchanged so the CSP inline-script hash stays valid.
    assert.equal(
      readFileSync(join(out, "index.html"), "utf8"),
      readFileSync(new URL("app/index.html", repoRoot), "utf8"),
    );
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
