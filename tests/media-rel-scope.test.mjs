// Native media/xfer/stage commands share ONE app-data component rule:
// media_rel_allowed via media_serve_allowed. The older prefix list
// (media_scope_roots containing all of accounts/) admitted dbkey.wrap,
// accounts.toml and dc.db; stage_upload's picked::check admitted all of
// AppLocalData. Behavioral coverage of the rule itself lives in lib.rs
// `media_scope_tests`; these guards pin the command wiring to it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const lib = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");

const fnBody = (head) => {
  const from = lib.indexOf(head);
  assert.ok(from >= 0, head);
  return lib.slice(from, lib.indexOf("\n}\n", from));
};

test("media scope commands use media_serve_allowed, not the removed prefix roots", () => {
  assert.doesNotMatch(lib, /fn media_scope_roots\b|fn media_roots\b|fn path_contained\b|fn xfer_path_allowed\b/);

  const scoped = fnBody("fn scoped_accounts_path(app: &tauri::AppHandle");
  assert.match(scoped, /media_serve_allowed\(&canon, &root, &\|_: &Path\| false\)/, "media-only: never pick-allowed inside AppLocalData");
  assert.ok(scoped.includes("app_local_data_dir(app)"), "scope root is AppLocalData");

  const canonical = fnBody("pub(crate) fn canonical_user_path(app: &tauri::AppHandle");
  assert.match(canonical, /media_serve_allowed\(&canon, &root, &\|p: &Path\| media_pick_evidence\(app, p\)\)/);
  assert.ok(canonical.includes("canon.is_file()"), "regular files only");

  for (const caller of [
    "async fn read_media_bytes(",
    "fn decrypted_open_copy(",
  ]) {
    assert.ok(fnBody(caller).includes("scoped_accounts_path("), `${caller} uses scoped_accounts_path`);
  }
  const xfer = readFileSync(new URL("../velta-app/src-tauri/src/xfer.rs", import.meta.url), "utf8");
  assert.equal([...xfer.matchAll(/crate::canonical_user_path\(&app, &path\)/g)].length, 2, "xfer_offer + xfer_file_size both gated");
});

test("stage_upload sources pass canonical_user_path, never picked::check alone", () => {
  const stage = fnBody("async fn stage_upload(app: tauri::AppHandle");
  assert.ok(stage.includes("let src = canonical_user_path(&app, &src)?;"));
  assert.ok(!stage.includes("picked::check"));
  assert.ok(stage.includes("std::fs::File::open(&src)"), "opens the canonicalized path it checked");
});
