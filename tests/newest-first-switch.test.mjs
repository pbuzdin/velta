// #479: "Sync latest messages first" — a drawer switch (default on) backed by
// the Velta-owned core ui config ui.velta.fetch_newest_first. "0" makes core
// fetch a backlog oldest-first like upstream.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readSettings, applySettings, parseSettings, serializeSettings } from "../app/js/settings-transfer.js";
import fr from "../app/locales/fr.json" with { type: "json" };
import ru from "../app/locales/ru.json" with { type: "json" };

const src = f => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("drawer switch: default on, only an explicit 0 turns it off", () => {
  const ui = src("app/js/ui.js");
  assert.match(ui, /data-toggle="newest-first"\$\{localStorage\.getItem\("velta-newest-first"\) === "0" \? "" : " checked"\}/);
  assert.match(ui, /role="switch" data-toggle="newest-first"/);
  // the state word and the hint use the shared drawer row styles (design
  // tokens, same contrast as the neighbouring switches): no new CSS
  assert.match(ui, /<span class="ctx-state">\$\{t\(localStorage\.getItem\("velta-newest-first"\) === "0" \? "off" : "on"\)\}<\/span>/);
  assert.match(ui, /<div class="bar-opts-hint ctx-hint">\$\{escapeHtml\(t\(NEWEST_FIRST_HINT\)\)\}<\/div>/);
  assert.match(ui, /if \(on\) localStorage\.removeItem\("velta-newest-first"\);\s*\n\s*else localStorage\.setItem\("velta-newest-first", "0"\);/);
});

test("the switch is written to core and synced at boot, write-elided", () => {
  const app = src("app/js/app.js");
  assert.match(app, /core\.setConfig\?\.\("ui\.velta\.fetch_newest_first", on \? "1" : "0"\)/);
  assert.match(app, /core\.syncConfig\?\.\("ui\.velta\.fetch_newest_first", newestFirstValue\(\)\)/);
  assert.match(app, /function newestFirstValue\(\) \{ return localStorage\.getItem\("velta-newest-first"\) === "0" \? "0" : "1"; \}/);
  assert.match(app, /\["newest-first", "ui\.velta\.fetch_newest_first", "velta-newest-first", null\]/);
});

test("core reads the same key; unset or anything but 0 is on", () => {
  const quilt = src("tools/apply-core-patches.py");
  assert.match(quilt, /ui\.velta\.fetch_newest_first/);
  assert.match(quilt, /\.get_ui_config\(VELTA_NEWEST_FIRST_KEY\)/);
  assert.match(quilt, /!= Some\("0"\)/);
});

test("the switch travels in a settings export", () => {
  const mem = new Map([["velta-newest-first", "0"]]);
  const ls = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  assert.equal(readSettings(ls)["newest-first"], "off");
  assert.equal(readSettings({ getItem: () => null })["newest-first"], "on");
  const parsed = parseSettings(serializeSettings(ls, new Date(2026, 11, 4)));
  const dst = new Map();
  const dls = { getItem: k => dst.get(k) ?? null, setItem: (k, v) => dst.set(k, String(v)), removeItem: k => dst.delete(k) };
  applySettings(dls, parsed.values);
  assert.equal(dst.get("velta-newest-first"), "0");
});

test("strings are translated in fr and ru", () => {
  const hint = src("app/js/ui.js").match(/NEWEST_FIRST_HINT = "([^"]+)"/)[1];
  for (const k of ["Sync latest messages first", hint]) {
    assert.ok(fr[k] && fr[k] !== k, `fr: ${k}`);
    assert.ok(ru[k] && ru[k] !== k, `ru: ${k}`);
  }
});
