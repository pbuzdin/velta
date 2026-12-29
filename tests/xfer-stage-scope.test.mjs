// stage_upload copies any accepted source into uploads/ (which is inside
// media_scope_roots). Gating only read_media_bytes/xfer_offer while letting
// stage_upload use picked::check (all of AppLocalData) lets a caller copy
// accounts/dbkey.wrap into uploads/ and read it back decrypted.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const lib = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");

const body = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n}\n", from));
};

test("stage_upload gates src through canonical_user_path and opens the checked path", () => {
  const stage = body(lib, "async fn stage_upload(app: tauri::AppHandle");
  assert.ok(stage.includes("let src = canonical_user_path(&app, &src)?;"), "src checked by canonical_user_path");
  assert.ok(!stage.includes("picked::check"), "blanket AppLocalData picked::check not used for stage_upload");
  assert.ok(stage.includes("std::fs::File::open(&src)"), "opens the canonicalized path that was checked");
});

test("canonical_user_path refuses non-files and excludes own dirs before pick evidence", () => {
  const canon = body(lib, "pub(crate) fn canonical_user_path(app: &tauri::AppHandle");
  assert.ok(canon.includes("canon.is_file()"), "regular files only");
  assert.ok(canon.includes("xfer_path_allowed(&canon, &local, &accounts, &own"), "passes local, accounts and own_data roots");

  const allowed = body(lib, "pub(crate) fn xfer_path_allowed(");
  const scope = allowed.indexOf("if path_in_media_scope(local_data, accounts, canon)");
  const ownRefuse = allowed.indexOf("if path_contained(own_data, canon)");
  const pick = allowed.indexOf("is_pick(canon)");
  assert.ok(scope > 0 && ownRefuse > scope && pick > ownRefuse, "media scope first, own-data refusal before is_pick");
});
