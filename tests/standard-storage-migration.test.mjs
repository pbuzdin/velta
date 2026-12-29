import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const app = fs.readFileSync(path.join(root, "app/js/app.js"), "utf8");
const css = fs.readFileSync(path.join(root, "app/css/main.css"), "utf8");
const libRs = fs.readFileSync(path.join(root, "velta-app/src-tauri/src/lib.rs"), "utf8");
const ctxRs = fs.readFileSync(path.join(root, "core/src/context.rs"), "utf8");
const patchesPy = fs.readFileSync(path.join(root, "tools/apply-core-patches.py"), "utf8");
const ru = JSON.parse(fs.readFileSync(path.join(root, "app/locales/ru.json"), "utf8"));
const fr = JSON.parse(fs.readFileSync(path.join(root, "app/locales/fr.json"), "utf8"));
const plan = fs.readFileSync(path.join(root, "docs/security/db-encryption-plan.md"), "utf8");
const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");

test("Issue #889: core replaces upstream misleading encrypted-DB warning with Velta guidance", () => {
  assert.ok(ctxRs.includes("Velta-only encrypted storage"));
  // #916 retired "Convert to upstream-compatible storage"; the notice must not point at it.
  assert.ok(!ctxRs.includes('"Convert to upstream-compatible storage"'), "notice text must not name the retired button");
  assert.ok(!ctxRs.includes("To switch to standard upstream-compatible storage"));
  assert.ok(ctxRs.includes("get it rewritten in place"), "stored stale notices are rewritten on open");
  assert.ok(!ctxRs.includes("experimental database encryption"));
  assert.ok(patchesPy.includes("#889 Velta-specific encrypted storage guidance"));
});

test("Issue #889: Tauri backend registers storage mode and non-destructive migration commands", () => {
  for (const cmd of [
    "get_storage_status",
    "convert_to_standard_storage",
    "cancel_storage_migration",
    "delete_legacy_encrypted_profiles",
  ]) {
    assert.ok(libRs.includes(cmd), `missing Tauri command ${cmd}`);
  }
  // Retired with #916 single-mode: set_storage_mode_encrypted ignored the locked
  // flag, respawned keyless and showed a lock screen until restart. Command and
  // opt-in button removed; direct invoke can no longer reach it either.
  assert.ok(!libRs.includes("set_storage_mode_encrypted"), "set_storage_mode_encrypted must be removed from lib.rs");
  assert.ok(!app.includes("set_storage_mode_encrypted") && !app.includes("data-storage-opt-in"), "opt-in button and invoke must be removed");
});

test("Issue #889: UI exposes storage mode, conversion, separate legacy delete, and backup confidentiality", () => {
  const requiredKeys = [
    "Standard upstream-compatible storage",
    "Velta-only encrypted storage",
    "Convert to upstream-compatible storage",
    "Previous encrypted profiles",
    "Delete old encrypted profiles",
    "Backup confidentiality: a passphrase encrypts the exported database, while attachments inside the TAR remain plaintext. For confidential backup storage, encrypt the whole archive externally (for example with age or GPG) or store it on encrypted media.",
  ];
  for (const k of requiredKeys) {
    assert.ok(app.includes(k), `app.js missing key: ${k}`);
    assert.ok(ru[k], `ru.json missing translation for: ${k}`);
    assert.ok(fr[k], `fr.json missing translation for: ${k}`);
  }
});

test("Issue #889: storage UI cards use Velta design system tokens (no hardcoded colors)", () => {
  assert.match(css, /\.ps-storage-card\s*\{[^}]*var\(--bg-reply\)[^}]*var\(--border\)[^}]*var\(--text\)/s);
  assert.match(css, /\.ps-storage-title\s*\{[^}]*var\(--text\)/s);
});

test("Issue #889: docs clarify backup confidentiality and standard storage", () => {
  assert.ok(plan.includes("attachments inside the TAR remain plaintext"));
  assert.ok(plan.includes("age") && plan.includes("GPG"));
  assert.ok(readme.includes("attachments inside the TAR remain plaintext"));
});

// ---- 12-21 code review of the migration (PR #890) --------------------------

test("Review #890: conversion quiesces core IO before exporting and resumes it on abort", () => {
  const mig = fs.readFileSync(path.join(root, "velta-app/src-tauri/src/standard_migration.rs"), "utf8");
  const stopAt = mig.indexOf('"stop_io_for_all_accounts"');
  const exportAt = mig.indexOf('"export_backup"');
  assert.ok(stopAt !== -1, "migration must quiesce core IO for the export window");
  assert.ok(exportAt !== -1, "migration exports backups");
  assert.ok(stopAt < exportAt, "IO must be stopped before the first export");
  assert.ok(mig.includes('"start_io_for_all_accounts"'), "aborted migration must resume core IO");
  assert.ok(mig.includes("resume_sidecar_io(&app).await;"), "abort and success paths resume IO");
});

test("Review #890: boot sweeps an interrupted cutover before any key decision", () => {
  const mig = fs.readFileSync(path.join(root, "velta-app/src-tauri/src/standard_migration.rs"), "utf8");
  assert.ok(mig.includes("fn sweep_interrupted_cutover"), "interrupted-cutover sweep exists");
  assert.ok(libRs.includes("sweep_interrupted_cutover(&accounts)"), "boot path runs the sweep");
  assert.ok(
    mig.includes("rollback_interrupted_cutover") && mig.includes("CutoverSweep::Completed"),
    "sweep completes or rolls back deterministically"
  );
});

test("Review #890: cutover archives BOTH key-wrap filename families", () => {
  const mig = fs.readFileSync(path.join(root, "velta-app/src-tauri/src/standard_migration.rs"), "utf8");
  for (const name of [
    '"dbkey.wrap"',
    '"dbkey.wrap.attempts"',
    '"dbkey.wrap.wait"',
    '"dbkey.wrap.hello"',
    '"dbkey.pin.wrap"',
    '"dbkey.pin.cnt"',
    '"dbkey.pin.wait"',
  ]) {
    assert.ok(mig.includes(name), `wrap family list missing ${name}`);
  }
  assert.ok(mig.includes("WRAP_FAMILY_FILES"), "single shared wrap-family list");
});

test("Review #890: message-count verification is device-message-aware, not slack-based", () => {
  const mig = fs.readFileSync(path.join(root, "velta-app/src-tauri/src/standard_migration.rs"), "utf8");
  assert.ok(mig.includes("get_chat_id_by_contact_id"), "counts the source device chat via RPC");
  assert.ok(mig.includes("get_message_ids"), "counts the source device chat via RPC");
  assert.ok(
    mig.includes("snap.msg_count - snap.device_msg_count"),
    "source count subtracts the actual device-message count"
  );
  assert.ok(!mig.includes("- 1).max(0)"), "no hardcoded exactly-one-device-message slack");
});

test("Issue #916: plaintext storage is retired — standard marker upgrades to encrypted, never boots keyless", () => {
  const dbKey = fs.readFileSync(path.join(root, "velta-app/src-tauri/src/db_key.rs"), "utf8");
  assert.ok(!dbKey.includes("root_dbs_open_keyless"), "no keyless standard boot branch remains");
  assert.ok(!dbKey.includes("starting keyless"), "startup never logs or takes a keyless standard path");
  assert.ok(dbKey.includes("upgrading legacy standard marker to velta-encrypted"));
  assert.ok(libRs.includes("PLAINTEXT_STORAGE_RETIRED"), "convert-to-standard command is refused");
  assert.ok(libRs.includes('"can_convert": false'), "status reports conversion to plaintext unavailable");
  assert.match(app, /convertBtn\.hidden = true;/, "UI never shows convert to standard storage");
});

test("Issue #916: storage mode resolves to VeltaEncrypted on all keyed platforms", () => {
  const core = fs.readFileSync(path.join(root, "packages/db-key-core/src/lib.rs"), "utf8");
  assert.ok(core.includes("pub fn resolve_storage_mode("));
  const krules = fs.readFileSync(
    path.join(root, "velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/core/StorageRules.kt"),
    "utf8",
  );
  assert.ok(krules.includes("else -> StorageBoot.Keyed"), "KMP legacy standard marker boots keyed for shim prepare");
  assert.ok(!krules.includes("StorageBoot.Keyless"), "KMP never boots a keyed platform keyless on standard");
  const corePlatform = fs.readFileSync(
    path.join(root, "velta-kmp/composeApp/src/androidMain/kotlin/org/velta/kmp/CorePlatform.kt"),
    "utf8",
  );
  assert.ok(corePlatform.includes("override fun storageConvertSupported(): Boolean = false"));
  assert.ok(
    corePlatform.includes("if (upgradesStorageMarker(parseStorageMode(readStorageMode()), convertingDir().isDirectory)) {"),
    "the marker is not rewritten while accounts.converting is still parked",
  );
});

test("Issue #916: KMP shim start_core runs pre-open DB prepare and core patch #20 passes DEK to open", () => {
  const shimLib = fs.readFileSync(path.join(root, "velta-kmp/native/rpc-shim/src/lib.rs"), "utf8");
  const prepAt = shimLib.indexOf("db_key::prepare(");
  const workerAt = shimLib.indexOf(".spawn(move || worker_main(");
  assert.ok(prepAt > 0, "shim runs db_key::prepare before starting core worker");
  assert.ok(workerAt > prepAt, "prepare runs before the core worker is spawned");
});
