// Drawer version footer removed; versions and UI stack live in About Velta.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fr from "../app/locales/fr.json" with { type: "json" };
import ru from "../app/locales/ru.json" with { type: "json" };

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const ui = read("app/js/ui.js");
const css = read("app/css/main.css");

const drawer = ui.slice(ui.indexOf("export function buildDrawer("), ui.indexOf("export function showInvite("));
const banner = ui.slice(ui.indexOf("function renderUpdateBanner()"), ui.indexOf("async function inAppApkUpdate"));
const about = ui.slice(ui.indexOf("async function showAbout("), ui.indexOf("async function showAbout(") + 9000);

test("drawer no longer renders the pinned version footer", () => {
  assert.ok(drawer.includes('<div class="drawer-items">'));
  assert.doesNotMatch(ui, /drawer-foot|drawer-ver|data-versions/);
  assert.doesNotMatch(css, /\.drawer-foot|\.drawer-ver/);
  assert.doesNotMatch(drawer, /data-v="(app|core|tauri|sw)"/);
});

test("update banner still attaches to #drawer, after the scrolling items", () => {
  assert.match(banner, /const drawer = document\.getElementById\("drawer"\);/);
  assert.match(banner, /if \(!drawer \|\| drawer\.querySelector\("\.update-banner"\)\) return;/);
  assert.match(banner, /drawer\.appendChild\(banner\);/);
  assert.doesNotMatch(banner, /\.before\(/);
  // Only rendered while an update is available.
  assert.match(banner, /if \(!updateInfo\) return;/);
  // Drawer is a flex column and .drawer-items takes the free space, so an
  // appended banner sits pinned at the bottom.
  assert.match(css, /\.drawer \{[^}]*display: flex; flex-direction: column;/s);
  assert.match(css, /\.drawer-items \{[^}]*flex: 1;/);
  assert.match(drawer, /renderUpdateBanner\(\);/);
});

test("About Velta shows Velta, Velta Core, runtime and Vanilla Web Components", () => {
  assert.match(about, /const version = await getAppVersion\(\);/);
  assert.match(about, /<span class="v">Velta \$\{escapeHtml\(version\)\}<\/span>/);
  assert.match(about, /Velta Core <span data-v="core">\$\{CORE_VERSION\}<\/span>/);
  assert.doesNotMatch(about, /deltachat-core-rust/);
  assert.match(about, /data-about-tauri hidden><span class="k">Tauri<\/span>/);
  assert.match(about, /getTauriVersion\(\)\.then\(\(v\) => \{\s*if \(!row\) return;\s*if \(!v\) \{ row\.remove\(\); return; \}/);
  assert.match(about, /t\("Service worker"\)/);
  assert.match(about, /data-about-sw-ver/);
  assert.match(about, /const sw = await getSwVersion\(\);/);
  assert.match(about, /navigator\.serviceWorker\?\.ready\.then\(\(\) => paint\(\)\)/);
  assert.match(about, /t\("not registered"\)/);
  assert.match(about, /t\("chatmail relays \(IMAP\/SMTP\)"\)/);
  assert.match(about, /t\("OpenPGP, end-to-end"\)/);
  assert.match(about, /t\("Vanilla Web Components"\)/);
  assert.doesNotMatch(ui, /Progressive web components/);
  // Tauri row only in Tauri, service worker row only outside it.
  assert.match(about, /\$\{tauri\s*\? `<div class="info-row" data-about-tauri hidden>/);
  assert.match(about, /: `<div class="info-row" data-about-sw>/);
});

test("Vanilla Web Components is translated in ru and fr", () => {
  assert.equal(ru["Vanilla Web Components"], "Ванильные веб-компоненты");
  assert.equal(fr["Vanilla Web Components"], "Composants web vanilla");
  for (const k of ["Service worker", "not registered", "UI stack", "Core", "App"]) {
    assert.ok(ru[k] && fr[k], k);
  }
});
