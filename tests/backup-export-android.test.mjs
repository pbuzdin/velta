import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { backupExportDiagnostic } from "../app/js/diagnostics.js";

const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

test("Android backup export asks where to save instead of the private exports dir", () => {
  assert.match(app, /plugin:dialog\|save/);
  assert.match(app, /publish_backup/);
  assert.doesNotMatch(app, /\/exports"/);
});

// v1.4.66 shipped no Windows/macOS build: publish_backup's helpers are
// Android-only, and the desktop publish_backup is an error stub. Desktop
// export must keep the folder picker + core export and never reach it.
test("desktop backup export uses the folder picker + core export, never publish_backup", () => {
  const start = app.indexOf('exportBtn.addEventListener("click"');
  assert.ok(start !== -1, "export click handler present");
  const end = app.indexOf("/* -- delete profile", start);
  const handler = app.slice(start, end === -1 ? undefined : end);
  // The save-dialog URI is only ever filled on Android (and not the PWA).
  assert.match(handler, /if \(onAndroid && !pwaExport\) \{[\s\S]*?androidUri = typeof picked === "string"/);
  assert.deepEqual(handler.match(/androidUri = [^;]*/g),
    ['androidUri = ""', 'androidUri = typeof picked === "string" ? picked : ""'],
    "androidUri starts empty and is assigned only in the Android branch");
  // publish_backup sits inside the androidUri branch only.
  const branch = handler.indexOf("} else if (androidUri) {");
  const desktop = handler.indexOf("} else {", branch);
  const publish = handler.indexOf('invoke("publish_backup"');
  assert.ok(branch !== -1 && desktop !== -1 && publish > branch && publish < desktop,
    "publish_backup only in the Android branch");
  assert.equal((app.match(/publish_backup/g) || []).length, 1, "no other publish_backup caller");
  // Desktop: core writes straight into the folder picked via plugin:dialog|open.
  assert.match(handler.slice(desktop), /^\} else \{\s*await core\.exportBackup\(dest, pass \|\| null\);/);
  assert.match(app, /shell\("plugin:dialog\|open", \{ options: \{ directory: true/);
});

test("Android capability grants the save dialog the backup export calls", () => {
  const mobile = JSON.parse(readFileSync(new URL("../velta-app/src-tauri/capabilities/mobile.json", import.meta.url), "utf8"));
  const perms = mobile.permissions.map(p => (typeof p === "string" ? p : p.identifier));
  assert.ok(perms.includes("dialog:allow-save") || perms.includes("dialog:default"), "dialog save permitted on Android");
});

test("export failures go to Diagnostics with the step and the full error", () => {
  const start = app.indexOf('exportBtn.addEventListener("click"');
  const handler = app.slice(start, app.indexOf("/* -- import backup", start));
  assert.match(handler, /exportStage = "core export";[\s\S]*core\.exportBackup\(dir/);
  assert.match(handler, /exportStage = "save to chosen file";[\s\S]*invoke\("publish_backup"/);
  assert.match(handler, /diagnosticsSink\.append\("error", backupExportDiagnostic\(exportStage, err\)\)/);
});

test("backupExportDiagnostic keeps the stage, code and cause chain", () => {
  assert.equal(
    backupExportDiagnostic("save to chosen file", "openOutputStream: java.io.FileNotFoundException: denied"),
    "backup export failed at save to chosen file: openOutputStream: java.io.FileNotFoundException: denied");
  const err = new Error("outer", { cause: Object.assign(new TypeError("inner"), { code: 7 }) });
  assert.equal(backupExportDiagnostic("core export", err),
    "backup export failed at core export: outer <- caused by: TypeError: inner (code 7)");
  assert.equal(backupExportDiagnostic("core export", { message: "rpc", code: -1 }),
    "backup export failed at core export: rpc (code -1)");
  assert.equal(backupExportDiagnostic("export", null), "backup export failed at export: unknown error");
});

// A local ref per 64 KiB chunk is never freed on a Rust-attached JNI thread,
// so a big backup ran the Java heap out at 99% ("Java exception was thrown").
test("content-URI copy reuses one byte[] and names the Java exception", () => {
  const rs = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");
  const start = rs.indexOf("fn copy_path_to_content_uri_inner");
  const body = rs.slice(start, rs.indexOf("// Android save dialog returns a content URI", start));
  assert.ok(start !== -1);
  assert.doesNotMatch(body, /byte_array_from_slice/);
  assert.match(body, /new_byte_array\(CHUNK as i32\)/);
  assert.match(body, /set_byte_array_region\(&jbuf, 0/);
  assert.match(body, /"\(\[BII\)V"/);
  assert.match(body, /jni_error_text\(env, "openOutputStream", e\)/);
  assert.match(rs, /fn jni_error_text[\s\S]*?exception_occurred\(\)[\s\S]*?exception_clear\(\)[\s\S]*?getCause/);
});
