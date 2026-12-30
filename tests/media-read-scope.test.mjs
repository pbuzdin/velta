import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const rs = (p) => readFileSync(new URL(`../velta-app/src-tauri/src/${p}`, import.meta.url), "utf8");
const lib = rs("lib.rs");
const picked = rs("picked.rs");

const fnBody = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n}\n", from));
};

test("scoped_accounts_path restricts reads to media subdirectories (media_rel_allowed), never loose accounts root", () => {
  const body = fnBody(lib, "fn scoped_accounts_path(");
  assert.match(body, /media_rel_allowed\(/, "scoped_accounts_path must apply the media-only relative-path gate");
  assert.doesNotMatch(
    body,
    /if\s*!path_contained\(&media_roots\(app\)\?,\s*&canon\)/,
    "bare accounts root contains dbkey.wrap and dbkey.wrap.hello — must not be enough"
  );
});

test("picked::check does not treat the whole AppLocalData root as user-picked evidence", () => {
  const body = fnBody(picked, "pub fn check<R: tauri::Runtime>(");
  assert.match(body, /path_allowed_without_pick\(/, "check delegates to pure media/scope decision");
  assert.match(body, /outside_app_data\(path,[\s\S]*user_pick\(app,/, "user_pick consulted only outside AppLocalData");
  assert.doesNotMatch(
    body,
    /bases\.push\(d\);\s*\}\s*if\s*let\s*Ok\(d\)\s*=\s*app\.path\(\)\.app_cache_dir/,
    "old shape pushed app_local_data_dir straight into is_within bases"
  );
  const helper = fnBody(picked, "fn path_allowed_without_pick(");
  assert.match(helper, /local_media_allowed\(/, "internal AppLocalData passes must go through the media-only check");
  const localBranch = helper.indexOf("outside_app_data(path, local_data)");
  const plainBases = helper.indexOf("is_within(path, plain_bases)");
  assert.ok(localBranch >= 0 && plainBases > localBranch, "AppLocalData media-only branch returns before plain bases");
});

test("media_rel_allowed refuses key wraps, accounts.toml and databases directly under accounts root", () => {
  // Pure predicate unit coverage lives in Rust; source guard pins the helper stays shared.
  assert.match(lib, /pub\(crate\) fn media_rel_allowed\(rel: &Path\) -> bool/);
});

test("canonical_user_path and xfer_path_allowed refuse non-files and non-media own paths before is_pick", () => {
  const canon = fnBody(lib, "pub(crate) fn canonical_user_path(");
  assert.match(canon, /if !canon\.is_file\(\)/);
  const allowed = fnBody(lib, "pub(crate) fn xfer_path_allowed(");
  const scope = allowed.indexOf("path_in_media_scope(local_data, canon)");
  const ownRefuse = allowed.indexOf("if path_contained(own_data, canon)");
  const pick = allowed.indexOf("is_pick(canon)");
  assert.ok(scope >= 0 && ownRefuse > scope && pick > ownRefuse, "media scope -> own-data refusal -> is_pick order");
});
