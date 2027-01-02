import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #1174: failed restore into an unconfigured encrypted profile used to delete
// its DB and reopen with an empty key; stage in a separate context and commit
// through the live pool only after staging succeeds.
const imex = readFileSync(new URL("../core/src/imex.rs", import.meta.url), "utf8");
const tool = readFileSync(new URL("../tools/apply-core-patches.py", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/core-patches.yml", import.meta.url), "utf8");
const start = imex.indexOf("pub(crate) async fn import_backup_stream");
const region = imex.slice(start, imex.indexOf(" * Export backup", start));

test("restore stages before committing to the live pool and never reopens live DB with empty key", () => {
  assert.ok(start >= 0);
  for (const id of [
    "#1174 import ContextBuilder (imex.rs)",
    "#1174 import_backup doc failure note (imex.rs)",
    "#1174 stage restore and commit to live pool (imex.rs)",
    "#1174 failed restore encryption regression tests (imex.rs)",
  ]) assert.ok(tool.includes(`id="${id}"`), id);
  // #1200/#1201: staging DB is encrypted with an ephemeral random passphrase.
  assert.ok(region.includes(".open(&staging, staging_passphrase.as_str().to_string())"));
  assert.ok(!region.includes('.open(&staging, "".to_string())'));
  assert.ok(region.includes("staging.sql.close().await"));
  assert.ok(region.includes(".import(staging_db, staging_passphrase.to_string())"));
  assert.ok(region.includes("context.attachment_migration.lock()"));
  assert.doesNotMatch(region, /context\.sql\.open\(context, ""\.to_string\(\)\)/);
  assert.doesNotMatch(region, /fs::remove_file\(context\.sql\.dbfile/);
});

test("imex regression tests run under CI patched-module nextest filter", () => {
  assert.match(imex, /async fn test_velta_failed_import_keeps_encryption_and_retry/);
  assert.match(imex, /async fn test_velta_failed_import_keeps_original_db_and_blobs/);
  assert.match(ci, /test\(velta\)/);
});


test("unpack uses only unpack_in result, regular files only, rejects duplicate basenames", () => {
  assert.match(region, /if !f\.header\(\)\.entry_type\(\)\.is_file\(\) \{/);
  assert.match(region, /let Some\(unpacked\) = f[\s\S]{0,80}\.unpack_in\(unpack_dir\)/);
  assert.ok(!region.includes("unpack_dir.join(&path)"), "never join raw header path");
  assert.ok(!region.includes("f.path()"), "no raw header path used for filesystem paths");
  assert.match(region, /seen_names\.insert\(name\.clone\(\)\)/);
  assert.match(region, /unpacked_db_path = Some\(unpacked\.clone\(\)\)/);
});

test("commit renames colliding live blobs aside and rolls back on any failure; no post-commit migrations", () => {
  assert.match(region, /let mut moved_aside: Vec<\(PathBuf, PathBuf\)>/);
  assert.match(region, /let mut installed: Vec<PathBuf>/);
  assert.match(region, /fs::rename\(&to, &aside\)/);
  assert.match(region, /for \(aside, to\) in moved_aside\.iter\(\)\.rev\(\)/);
  assert.match(region, /for path in installed\.iter\(\)\.rev\(\)/);
  assert.doesNotMatch(region, /added_blobs/);
  assert.doesNotMatch(region, /migrated\?/);
  assert.doesNotMatch(region, /run_migrations\(context\)/);
});

test("wasm restore uses separate MemVfs staging Context with pre-staged rollback snapshots", () => {
  assert.match(imex, /#\[cfg\(target_arch = "wasm32"\)\]\s*async fn import_backup_stream_wasm/);
  assert.match(imex, /ContextBuilder::new\(PathBuf::from\(&staging_db_name\)\)/);
  assert.match(imex, /import_backup_stream_inner\(context, staging, backup_file/);
  assert.match(imex, /let live_bytes = wasm_vacuum_snapshot_to_bytes\(&context\.sql, work_dir\)/);
  assert.match(imex, /context\.sql\.import\(&live_rollback_shim, String::new\(\)\)/);
  assert.match(imex, /sql::wasm_sqlite_drop\(&staging_db_name\)/);
  for (const name of [
    "test_velta_unpack_ignores_traversal_and_symlink_entries",
    "test_velta_unpack_rejects_duplicate_blob_basenames",
    "test_velta_commit_rollback_restores_overwritten_blobs_on_db_failure",
  ]) assert.ok(imex.includes(`async fn ${name}`), name);
});


test("browser wasm e2e covers failed-import non-destruction of live DB and pool", () => {
  const e2e = readFileSync(new URL("../scripts/e2e-velta-wasm-backup.mjs", import.meta.url), "utf8");
  for (const s of [
    "'backup_version', '999999'",
    "Foreign Backup Name",
    "CREATE TABLE other_tbl",
    "Live Original Name",
    "futureLiveName === 'Live Original Name'",
    "nocfgLiveName === 'Live Original Name'",
  ]) assert.ok(e2e.includes(s), s);
});

test("commit bumps schema_version cookie non-fallibly after sql.import for pooled schema reload", () => {
  const cStart = region.indexOf("async fn commit_staged_backup(");
  assert.ok(cStart >= 0);
  const commitFn = region.slice(cStart, region.indexOf("async fn import_backup_stream_wasm", cStart));
  assert.ok(commitFn.includes("PRAGMA schema_version"));
  assert.ok(commitFn.includes("cur.wrapping_add(1)"));
  const bumpIdx = commitFn.indexOf("PRAGMA schema_version");
  const emitIdx = commitFn.indexOf("emit_event(EventType::ImexProgress(999))");
  assert.ok(bumpIdx > 0 && emitIdx > bumpIdx, "cookie bump runs after commit and before progress 999");
});
