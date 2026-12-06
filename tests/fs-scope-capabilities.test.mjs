import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// The renderer's fs plugin access: writes only to resolve_upload_path targets
// (uploads/<name>), reads only of runtime-scoped user picks. No static scope
// may reach the app-data root, the account DBs or key wraps.
for (const name of ["default", "mobile"]) {
  test(`${name}.json scopes the fs plugin to uploads/ only`, () => {
    const cap = JSON.parse(readFileSync(new URL(`../velta-app/src-tauri/capabilities/${name}.json`, import.meta.url), "utf8"));
    const fs = cap.permissions.filter(p => (typeof p === "string" ? p : p.identifier).startsWith("fs:"));
    assert.deepEqual(fs, [
      "fs:deny-default",
      "fs:allow-read-file",
      { identifier: "fs:allow-write-file", allow: [{ path: "$APPLOCALDATA/uploads/*" }] },
    ]);
  });
}
