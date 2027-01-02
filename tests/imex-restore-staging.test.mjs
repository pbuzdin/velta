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
