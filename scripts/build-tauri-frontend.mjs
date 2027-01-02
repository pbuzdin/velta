#!/usr/bin/env node
// Bundle app/ into velta-app/dist for Tauri shell builds (desktop + Android).
// Keeps app/ unbundled as the source of truth for dev, PWA, demo, and node --test.
//
// Usage:
//   node scripts/build-tauri-frontend.mjs [--app-root app] [--out velta-app/dist]
import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return null;
  const next = args[i + 1];
  return next && !next.startsWith("--") ? next : true;
};

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const appRoot = resolve(repoRoot, flag("app-root") || "app");
const outDir = resolve(repoRoot, flag("out") || "velta-app/dist");

const require = createRequire(join(repoRoot, "velta-app/package.json"));
let esbuild;
try {
  esbuild = require("esbuild");
} catch {
  console.error(
    "FAIL: esbuild not installed in velta-app/node_modules.\n" +
    "Run: npm ci --prefix velta-app"
  );
  process.exit(1);
}

const TARGET = ["es2022", "chrome109", "safari16"];
const CLASSIC_SCRIPTS = ["ui-scale.js", "chat-appearance.js", "boot-net.js"];
const STATIC_VENDOR = ["virtual-scroller.js", "jsQR.js"];

const t0 = performance.now();
rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, "js"), { recursive: true });
mkdirSync(join(outDir, "css"), { recursive: true });
mkdirSync(join(outDir, "vendor"), { recursive: true });

// 1. Main app ESM bundle with code splitting: collapses ~95 eager boot modules
//    into js/app.js while keeping dynamic import() targets (mock-core, qr-scan,
//    image-compress, large-file, settings-transfer, etc.) lazy on disk.
const appBuild = await esbuild.build({
  entryPoints: [join(appRoot, "js/app.js")],
  bundle: true,
  format: "esm",
  splitting: true,
  outdir: join(outDir, "js"),
  entryNames: "[name]",
  chunkNames: "[name]-[hash]",
  target: TARGET,
  minify: true,
  sourcemap: true,
  sourcesContent: false,
  external: ["node:*"],
  metafile: true,
  logLevel: "warning",
});

// 2. Standalone ESM bundles for module workers (video-compress inlines
//    mediabunny; lufi-worker inlines sjcl) so new Worker(...) needs one fetch.
for (const workerFile of ["video-compress-worker.js", "lufi-worker.js"]) {
  await esbuild.build({
    entryPoints: [join(appRoot, "js", workerFile)],
    bundle: true,
    format: "esm",
    splitting: false,
    outfile: join(outDir, "js", workerFile),
    target: TARGET,
    minify: true,
    sourcemap: true,
    sourcesContent: false,
    logLevel: "warning",
  });
}

// 3. Classic <head> scripts (non-module, run synchronously before first paint).
await esbuild.build({
  entryPoints: CLASSIC_SCRIPTS.map((f) => join(appRoot, "js", f)),
  bundle: false,
  outdir: join(outDir, "js"),
  target: TARGET,
  minify: true,
  sourcemap: true,
  sourcesContent: false,
  logLevel: "warning",
});

// 4. Main stylesheet (minify only; backdrop-filter url(#velta-glass) preserved).
await esbuild.build({
  entryPoints: [join(appRoot, "css/main.css")],
  bundle: false,
  outfile: join(outDir, "css/main.css"),
  target: TARGET,
  minify: true,
  sourcemap: true,
  sourcesContent: false,
  logLevel: "warning",
});

// 5. Static assets required by index.html and import.meta.url lookups.
cpSync(join(appRoot, "index.html"), join(outDir, "index.html"));
cpSync(join(appRoot, "manifest.webmanifest"), join(outDir, "manifest.webmanifest"));
cpSync(join(appRoot, "locales"), join(outDir, "locales"), { recursive: true });
cpSync(join(appRoot, "builtin"), join(outDir, "builtin"), { recursive: true });
cpSync(join(appRoot, "webxdc"), join(outDir, "webxdc"), { recursive: true });
cpSync(join(appRoot, "icons"), join(outDir, "icons"), {
  recursive: true,
  filter: (src) => !src.endsWith("velta-logo-src.png"),
});
for (const file of STATIC_VENDOR) {
  const src = join(appRoot, "vendor", file);
  if (existsSync(src)) cpSync(src, join(outDir, "vendor", file));
}

const jsOutputs = Object.keys(appBuild.metafile.outputs).filter((p) => p.endsWith(".js"));
const appBytes = statSync(join(outDir, "js/app.js")).size;
const cssBytes = statSync(join(outDir, "css/main.css")).size;
const ms = (performance.now() - t0).toFixed(0);
console.log(
  `bundled Tauri frontend in ${ms} ms → ${outDir} ` +
  `(app.js ${(appBytes / 1024).toFixed(1)} KB, ${jsOutputs.length - 1} lazy chunks, ` +
  `main.css ${(cssBytes / 1024).toFixed(1)} KB)`
);
