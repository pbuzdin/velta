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
  assert.ok(ctxRs.includes("Convert to upstream-compatible storage"));
  assert.ok(!ctxRs.includes("experimental database encryption"));
  assert.ok(patchesPy.includes("#889 Velta-specific encrypted storage guidance"));
});

test("Issue #889: Tauri backend registers storage mode and non-destructive migration commands", () => {
  for (const cmd of [
    "get_storage_status",
    "set_storage_mode_encrypted",
    "convert_to_standard_storage",
    "cancel_storage_migration",
    "delete_legacy_encrypted_profiles",
  ]) {
    assert.ok(libRs.includes(cmd), `missing Tauri command ${cmd}`);
  }
});

test("Issue #889: UI exposes storage mode, conversion, separate legacy delete, and backup confidentiality", () => {
  const requiredKeys = [
    "Standard upstream-compatible storage",
    "Velta-only encrypted storage",
    "Convert to upstream-compatible storage",
    "Switch to Velta-only encrypted storage",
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
