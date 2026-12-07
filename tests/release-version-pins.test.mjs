// README version pins must match tauri.conf.json / core/Cargo.toml (#200).
// A local sidecar, if present, must print that same core version (gitignored;
// CI Ubuntu has no exe, so that assertion is skipped when the file is absent).
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), "utf8");

function appVersion() {
  const conf = JSON.parse(read("velta-app/src-tauri/tauri.conf.json"));
  assert.equal(typeof conf.version, "string");
  assert.match(conf.version, /^\d+\.\d+\.\d+/);
  return conf.version;
}

function coreVersion() {
  const cargo = read("core/Cargo.toml");
  const pkg = cargo.match(/^\[package\][^\[]*/m);
  assert.ok(pkg, "core/Cargo.toml [package] section");
  const m = pkg[0].match(/^version = "([^"]+)"/m);
  assert.ok(m, "core/Cargo.toml [package].version");
  return m[1];
}

function lockedPackageVersion(name) {
  const lock = read("velta-app/src-tauri/Cargo.lock");
  const match = lock.match(new RegExp(`name = "${re(name)}"\\nversion = "([^"]+)"`));
  assert.ok(match, `${name} entry in Cargo.lock`);
  return match[1];
}

function assertVersionAtLeast(actual, minimum, label) {
  const parse = (value) => value.split(".").map(Number);
  const a = parse(actual);
  const m = parse(minimum);
  assert.ok(
    a.length === 3 && m.length === 3 &&
      (a[0] > m[0] ||
        (a[0] === m[0] && (a[1] > m[1] || (a[1] === m[1] && a[2] >= m[2])))),
    `${label} ${actual} is older than ${minimum}`,
  );
}

function hostTriple() {
  const r = spawnSync("rustc", ["-vV"], { encoding: "utf8" });
  const m = (r.status === 0 ? r.stdout : "").match(/^host:\s+(\S+)/m);
  return m?.[1] ?? null;
}

function sidecarPath() {
  const dir = join(ROOT, "velta-app", "src-tauri", "binaries");
  const names = ["velta-rpc-server-x86_64-pc-windows-msvc.exe"];
  const triple = hostTriple();
  if (triple) {
    names.push(`velta-rpc-server-${triple}`);
    names.push(`velta-rpc-server-${triple}.exe`);
  }
  for (const name of names) {
    const p = join(dir, name);
    if (existsSync(p)) return p;
  }
  return null;
}

function re(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

test("velta-app README pins the tauri.conf and core Cargo.toml versions", () => {
  const app = appVersion();
  const core = coreVersion();
  const readme = read("velta-app/README.md");
  assert.match(readme, new RegExp(`Current stable version:\\*\\*\\s*\`${re(app)}\``));
  assert.match(readme, new RegExp(`deltachat-core-rust ${re(core)}`));
  assert.match(readme, /tauri\.conf\.json/);
  assert.match(readme, /core\/Cargo\.toml/);
});

test("Tauri desktop shell keeps the 2.13-era ecosystem floor", () => {
  const manifest = read("velta-app/src-tauri/Cargo.toml");
  const rustVersion = manifest.match(/^rust-version = "([^"]+)"/m)?.[1];
  assert.ok(rustVersion, "velta-app rust-version");
  assertVersionAtLeast(`${rustVersion}.0`, "1.94.0", "velta-app MSRV");
  const minimums = {
    tauri: "2.13.0",
    "tauri-build": "2.8.0",
    "tauri-plugin-deep-link": "2.6.3",
    "tauri-plugin-dialog": "2.9.0",
    "tauri-plugin-fs": "2.8.0",
    "tauri-plugin-notification": "2.8.1",
    "tauri-plugin-opener": "2.7.3",
    "tauri-plugin-process": "2.4.0",
    "tauri-plugin-single-instance": "2.5.5",
    "tauri-plugin-updater": "2.14.1",
  };
  for (const [name, minimum] of Object.entries(minimums)) {
    assertVersionAtLeast(lockedPackageVersion(name), minimum, name);
  }
});

const sidecar = sidecarPath();
test("bundled sidecar --version matches vendored core", { skip: !sidecar && "sidecar binary not present" }, () => {
  const core = coreVersion();
  const r = spawnSync(sidecar, ["--version"], { encoding: "utf8", timeout: 15000 });
  assert.equal(r.error, undefined, r.error?.message);
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const printed = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  assert.ok(
    printed.includes(core),
    `--version printed ${JSON.stringify(printed)}, expected ${core}`,
  );
});
