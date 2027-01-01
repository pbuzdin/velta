import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backupDownloadName, gzipBytes, gunzipBytes } from "../app/js/identity-backup.js";

// #104: the PWA's Export backup tab was Tauri-picker-gated and dead in the
// browser. The wasm branch writes the core's .tar into memfs and ships it
// byte-identical as a browser download (a zip wrapper would need unpacking
// before every restore — desktop import takes the .tar directly).

test("download filename: sanitized addr + ISO date, .tar extension", () => {
  assert.equal(backupDownloadName("you@nine.testrun.org", "2026-10-08"),
    "velta-backup-you_nine.testrun.org-2026-10-08.tar");
  assert.equal(backupDownloadName("We!rd+Addr@example.co.uk", "2026-01-02"),
    "velta-backup-We_rd_Addr_example.co.uk-2026-01-02.tar");
  assert.equal(backupDownloadName("", "2026-01-02"), "velta-backup-profile-2026-01-02.tar");
  assert.equal(backupDownloadName(null, "2026-01-02"), "velta-backup-profile-2026-01-02.tar");
});

const source = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
const stripped = source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/\/\/[^\n]*/g, " ");

test("export pane: wasm branch gates on the wasm backend and downloads; desktop branch keeps its picker", () => {
  assert.ok(stripped.includes("async function runBackupExport("), "runBackupExport exists");
  const gate = stripped.indexOf("core.backend?.kind === \"worker-wasm\" && !!core.transport?.readCoreFileList");
  assert.ok(gate !== -1, "pwaExport gate on backend kind + memfs read");
  assert.ok(stripped.includes("await runBackupExport(pass || null)"), "pane drives the wasm flow");
  assert.ok(stripped.includes("await core.exportBackup(dest, pass || null)"), "desktop/Android path unchanged");
  assert.ok(stripped.includes("backupDownloadName(state.account?.addr"), "download rides backupDownloadName");
  assert.ok(stripped.includes("shell(\"plugin:dialog|open\""), "desktop picker kept");
  assert.ok(stripped.includes("Backup export needs the desktop app or the Velta PWA"), "dead-end case explains itself");
});

test("export pane offers optional fully encrypted backup and keeps standard TAR", () => {
  assert.ok(stripped.includes("data-encrypt-all"), "checkbox in export pane");
  assert.ok(stripped.includes("await core.exportEncryptedBackup(dest, pass || \"\")"), "desktop encrypted path");
  assert.ok(stripped.includes("if (encryptAll) await core.exportEncryptedBackup(dir, pass || \"\")"), "Android encrypted path");
  assert.ok(stripped.includes("await core.exportBackup(dest, pass || null)"), "standard TAR path retained");
  assert.ok(stripped.includes("encryptAll && !pass"), "empty passphrase blocked");
});

test("gzip: CompressionStream round-trips, output carries the gzip magic", async () => {
  const bytes = new TextEncoder().encode("velta-backup-payload ".repeat(2000));
  const gz = await gzipBytes(bytes);
  assert.ok(gz.length < bytes.length, "repetitive payload compresses");
  assert.equal(gz[0], 0x1f);
  assert.equal(gz[1], 0x8b);
  assert.deepEqual(await gunzipBytes(gz), bytes);
});

test("export ships gzip (with matching name) and restore preps it through the shell", () => {
  assert.ok(stripped.includes("await gzipBytes(bytes)"), "export compresses when the platform offers it");
  assert.ok(stripped.includes('base + ".gz"'), ".gz suffix only when actually compressed");
  assert.ok(stripped.includes('invoke("prep_backup", { path: picked })'), "restore routes through the shell prep");
  assert.ok(stripped.includes('data-pane="import"'), "profile management has an import pane");
  assert.ok(stripped.includes("core.beginBackupImport(picked, importPass.value || null)"), "import lands in a fresh profile");
});

const swGen = readFileSync(new URL("../scripts/build-pwa.mjs", import.meta.url), "utf8");
test("generated sw.js knows how to decompress nothing but must route notification taps", () => {
  assert.ok(swGen.includes("notificationclick"), "notificationclick handler in SW template");
  assert.ok(swGen.includes("velta-notification-click"), "tap handover message type");
  assert.ok(swGen.includes("velta-pending-notification"), "cold-start stash round-trip");
});

test("import pane: PWA shows the tab and writes the picked tar into memfs", () => {
  assert.ok(stripped.includes("const canImport = !!tauriInvoke() || pwaBackup"), "import tab is not Tauri-only");
  assert.ok(stripped.includes("core.backend?.kind === \"worker-wasm\" && !!core.transport?.writeCoreFile"), "pwa import/export gate on writeCoreFile");
  assert.ok(stripped.includes("async function pickBackupTarPwa("), "PWA picker exists");
  assert.ok(stripped.includes("if (!invoke) return pickBackupTarPwa()"), "desktop picker still used when a shell is present");
  assert.ok(stripped.includes("await core.transport.writeCoreFile(path, bytes)"), "picked file lands in memfs");
  assert.ok(stripped.includes("await gunzipBytes(bytes)"), "gzip PWA downloads are unpacked before import");
  assert.ok(stripped.includes("The browser can only restore an unencrypted backup"), "PWA import explains the passphrase limit");
  assert.ok(stripped.includes("The browser writes an unencrypted backup"), "PWA export explains the passphrase limit");
  assert.ok(stripped.includes("core.beginBackupImport(picked, importPass.value || null)"), "import still lands in a fresh profile");
});

test("import failure rolls the new profile back even after progress was shown", () => {
  const start = source.indexOf("job.pending.then(() => finishOk()).catch");
  assert.ok(start !== -1, "import completion handler present");
  const catchBody = source.slice(start, start + 400);
  assert.match(catchBody, /if \(settled\) return;/);
  assert.doesNotMatch(catchBody, /settled \|\| seen/);
});

test("splash restore is offered in the PWA, not only in the desktop app", () => {
  assert.ok(stripped.includes("data-restore"), "splash has a restore action");
  assert.ok(stripped.includes("VELTA_PWA?.wasmCore") && stripped.includes("data-restore"), "wasm PWA can show restore");
  assert.ok(stripped.includes("if (!invoke && !pwaImport)"), "splash restore no longer dead-ends in the PWA");
});
