#!/usr/bin/env node
// Rebuilds app/vendor/mediabunny.js — the tree-shaken subset of Mediabunny
// (https://github.com/Vanilagy/mediabunny, MPL-2.0) the video compressor
// uses (app/js/video-compress-worker.js). Pinned: bump VERSION and SHA512
// together. Needs network (npm pack) and npx esbuild.
//
//   node tools/vendor-mediabunny.mjs
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "1.66.5";
const SHA512 = "sha512-g2H+TdA0cKszM4ZKae9JszxWKLUpmte1Je/F9TY5Et0uO9a6k82V7HGrI3X9RT6ILFOK3Vi2nB9SjifWn5yyPw==";
const EXPORTS = ["Input", "Output", "Conversion", "ConversionCanceledError", "Mp4OutputFormat", "BufferTarget",
  "BlobSource", "CustomSource", "MP4", "QTFF", "WEBM"];

const dir = mkdtempSync(join(tmpdir(), "mediabunny-"));
try {
  execFileSync("npm", ["pack", `mediabunny@${VERSION}`, "--silent"], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
  const tgz = join(dir, `mediabunny-${VERSION}.tgz`);
  const sum = "sha512-" + createHash("sha512").update(readFileSync(tgz)).digest("base64");
  if (SHA512 !== "PINNED_BELOW" && sum !== SHA512) throw new Error(`mediabunny ${VERSION} tarball hash ${sum} != pinned ${SHA512}`);
  execFileSync("tar", ["xzf", tgz], { cwd: dir });
  writeFileSync(join(dir, "entry.js"), `export { ${EXPORTS.join(", ")} } from "./package/dist/bundles/mediabunny.mjs";\n`);
  const out = join(dir, "out.js");
  execFileSync("npx", ["-y", "esbuild@0.28.2", "entry.js", "--bundle", "--minify", "--format=esm", "--legal-comments=none", `--outfile=${out}`], { cwd: dir, stdio: "inherit" });
  const header = `/*! Mediabunny ${VERSION} (subset: ${EXPORTS.join(", ")}) — https://github.com/Vanilagy/mediabunny
 * (c) Vanilagy. Licensed under the Mozilla Public License 2.0 (https://mozilla.org/MPL/2.0/).
 * Source Code Form: https://registry.npmjs.org/mediabunny/-/mediabunny-${VERSION}.tgz (${sum})
 * Built unmodified by tools/vendor-mediabunny.mjs (esbuild 0.28.2 --bundle --minify). Do not edit. */\n`;
  writeFileSync(new URL("../app/vendor/mediabunny.js", import.meta.url), header + readFileSync(out, "utf8"));
  console.log(`app/vendor/mediabunny.js ← mediabunny ${VERSION} ${sum}`);
} finally { rmSync(dir, { recursive: true, force: true }); }
