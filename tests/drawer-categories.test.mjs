import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Drawer settings categories: the long Settings list folds into five
// collapsible <details name="drawer-cat"> groups; frequent actions stay
// one tap at the top, About Velta stays at the bottom.
const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");
const ui = read("app/js/ui.js");
const app = read("app/js/app.js");

const itemsStart = ui.indexOf('<div class="drawer-items">');
// End of the .drawer-items template block (4-space closing tag), independent
// of whether a .drawer-foot footer follows (removed by #1061).
const itemsEnd = ui.indexOf('\n    </div>', itemsStart);
assert.ok(itemsEnd > itemsStart, '.drawer-items closing tag found');
const items = ui.slice(itemsStart, itemsEnd);

const CATS = [
  ["appearance", "Appearance"],
  ["chats-media", "Chats & Media"],
  ["privacy-safety", "Privacy & Security"],
  ["network-relays", "Network & Relays"],
  ["account-sync", "Account & Sync"],
];

// Source of one category: from its data-drawer-cat="id" to the next category
// (or the About row after the last one).
function category(id) {
  const start = items.indexOf(`data-drawer-cat="${id}">`);
  assert.ok(start > 0, `category ${id} missing`);
  const next = items.indexOf('<details class="drawer-cat"', start);
  const about = items.indexOf('data-act="about"', start);
  return items.slice(start, next > 0 ? next : about);
}

test("top-level actions stay ungrouped, Scheduled messages moved up, About at the bottom", () => {
  const order = ['data-act="saved"', 'data-act="scheduled"', 'data-act="invite"', 'data-act="relays"', 'data-act="loop"', 'data-setting="dash"', '<div class="drawer-sec">${t("Settings")}</div>'];
  let last = -1;
  for (const marker of order) {
    const i = items.indexOf(marker);
    assert.ok(i > last, `${marker} out of order or missing`);
    last = i;
  }
  const firstCat = items.indexOf('<details class="drawer-cat"');
  assert.ok(last < firstCat, "top actions and Settings label precede the categories");
  const about = items.indexOf('data-act="about"');
  assert.ok(about > items.lastIndexOf("</details>"), "About Velta follows the last category");
  assert.equal((items.match(/data-act="scheduled"/g) || []).length, 1);
  assert.equal((items.match(/data-act="relays"/g) || []).length, 1);
  assert.equal((items.match(/data-act="about"/g) || []).length, 1);
  // The app-lock entry moved into the Privacy & Security category.
  const top = items.slice(0, firstCat);
  assert.ok(top.includes('data-act="relays"'), "relays is an ungrouped top action, not inside Network & Relays");
  assert.ok(!top.includes('data-act="privacy-security"'), "privacy-security is no longer a top action");
});

test("five categories are native exclusive accordions", () => {
  const tags = [...items.matchAll(/<details class="drawer-cat"([^>]*)>/g)].map(m => m[1]);
  assert.equal(tags.length, 5);
  for (const attrs of tags) assert.match(attrs, /\bname="drawer-cat"/);
  assert.deepEqual(tags.map(a => a.match(/data-drawer-cat="([^"]+)"/)[1]), CATS.map(([id]) => id));
  for (const [id, label] of CATS) {
    assert.ok(category(id).includes(`<span>${"${t(" + JSON.stringify(label) + ")}"}</span>`), `${id} labelled ${label}`);
    assert.ok(category(id).includes('<div class="drawer-cat-body">'), `${id} wraps its items`);
  }
  // Category summaries carry no data-act, so opening one never closes the drawer.
  for (const m of items.matchAll(/<details class="drawer-cat"[^>]*>\s*<summary([^>]*)>/g)) assert.doesNotMatch(m[1], /data-act/);
});

test("every setting sits in its approved category", () => {
  const placement = {
    appearance: ['data-theme-opts', 'data-toggle-amoled', 'data-header-opts', 'data-lang-opts', '${chatAppearanceHtml()}', 'data-scale-opts', 'data-bar-opts', 'data-cat-opts'],
    "chats-media": ['data-notify-opts', 'data-push-section', 'data-webpush-section', 'data-call-policy-opts', 'data-mq-opts', 'data-dl-opts', 'data-toggle="send-enter"', 'data-toggle="remember-scroll"', 'data-toggle="reaction-preview"'],
    "privacy-safety": ['data-act="privacy-security"', 'data-lp-opts', 'data-textonly-opts', 'data-toggle="strip-trackers"', 'data-toggle="read-receipts"', 'data-toggle="client-marker"'],
    "network-relays": ['data-act="proxy"', 'data-act="ws-transport"', 'data-act="ws-relays"', 'data-act="invite-domains"'],
    "account-sync": ['data-act="profile-management"', 'data-act="identity-backup"', 'data-toggle="multidevice"', 'data-md-note', 'data-toggle="newest-first"', 'data-act="export-settings"', 'data-toggle="low-battery"', 'data-toggle="demo"'],
  };
  for (const [id, markers] of Object.entries(placement)) {
    const src = category(id);
    for (const m of markers) {
      assert.ok(src.includes(m), `${m} should be in ${id}`);
      assert.equal(items.split(m).length - 1, 1, `${m} appears exactly once in the drawer`);
    }
  }
  const outside = items.slice(0, items.indexOf('<details class="drawer-cat"')) + items.slice(items.indexOf('data-act="about"'));
  for (const m of Object.values(placement).flat()) assert.ok(!outside.includes(m), `${m} leaked outside its category`);
});

test("rebuildDrawer carries the open category over to the new drawer", () => {
  const fn = app.slice(app.indexOf("function rebuildDrawer()"));
  const body = fn.slice(0, fn.indexOf("\n}\n"));
  const capture = body.indexOf('querySelector("details[data-drawer-cat][open]")');
  const destroy = body.indexOf("drawer?.destroy?.()");
  const build = body.indexOf("drawer = buildDrawer(");
  const restore = body.indexOf("cat.open = true");
  assert.ok(capture > 0 && capture < destroy, "open category captured before the old drawer is destroyed");
  assert.ok(restore > build, "open category restored on the rebuilt drawer");
});

test("the privacy category is titled Privacy & Security and its app-lock entry reads App lock & encryption…", () => {
  const src = category("privacy-safety");
  assert.ok(!items.includes("Privacy & Safety"), "old Privacy & Safety title is gone");
  assert.ok(!items.includes('t("Privacy & security…")'), "old top-level Privacy & security… label is gone");
  assert.match(src, /data-act="privacy-security">\$\{ICON\.shieldCheck\}<span>\$\{t\("App lock & encryption…"\)}<\/span>/);
  assert.ok(src.indexOf('data-act="privacy-security"') < src.indexOf("data-lp-opts"), "app-lock entry leads the category");
  assert.equal((items.match(/data-act="privacy-security"/g) || []).length, 1);
});

test("ru and fr translate all five category titles", () => {
  for (const lang of ["ru", "fr"]) {
    const pack = JSON.parse(read(`app/locales/${lang}.json`));
    for (const label of [...CATS.map(c => c[1]), "App lock & encryption…"]) {
      assert.equal(typeof pack[label], "string", `${lang}: ${label}`);
      assert.ok(pack[label].trim() && pack[label] !== label, `${lang}: ${label} translated`);
    }
  }
});

test("category styling is distinct from nested drawer spoilers and token-based", () => {
  const css = read("app/css/main.css");
  assert.match(css, /\.drawer-cat > summary \{/);
  assert.match(css, /\.drawer-cat-body \{/);
  const start = css.indexOf(".drawer-cat {");
  const block = css.slice(start, css.indexOf("}", css.indexOf('html[data-theme="brutal"] .drawer-cat-body')) + 1);
  assert.doesNotMatch(block.replace(/\/\*[\s\S]*?\*\//g, ""), /#[0-9a-f]{3,8}\b|rgba?\(/i, "category styles use design tokens only");
  const bodyRule = css.match(/\.drawer-cat-body \{([^}]*)\}/)[1];
  assert.doesNotMatch(bodyRule, /background/, "cat body keeps plain drawer surface so inner item tokens keep their AA background");
});
