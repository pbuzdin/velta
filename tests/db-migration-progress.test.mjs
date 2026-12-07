import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

test("desktop boot publishes database migration progress", () => {
  const db = read("velta-app/src-tauri/src/db_key.rs");
  const shell = read("velta-app/src-tauri/src/lib.rs");
  assert.match(db, /startup_with_progress/);
  assert.match(db, /prepare_all_with_progress/);
  assert.match(shell, /"db-migration"/);
  assert.match(shell, /startup_with_progress/);
});

test("splash paints migration progress with translated text", () => {
  const app = read("app/js/app.js");
  assert.match(app, /stage\s*!==?\s*"db-migration"|"db-migration"/);
  assert.match(app, /Encrypting profile…/);
  for (const locale of ["fr", "ru"]) {
    const pack = JSON.parse(read(`app/locales/${locale}.json`));
    assert.ok(pack["Encrypting profile… {done} of {total}"], locale);
  }
});
