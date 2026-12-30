import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Relays modal details: metadata from get_server_metadata, quota from connectivity,
// all relay-supplied strings escaped and never links (#1129 layout).
const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
const model = readFileSync(new URL("../app/js/relay-card-model.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");

test("relay details: admin/comment from get_server_metadata, mailto stripped, escaped, never links", () => {
  const fn = app.slice(app.indexOf("const relayDetailsHtml"), app.indexOf("const relayQuotaHtml"));
  assert.match(fn, /meta\?\.comment/);
  assert.match(fn, /cleanRelayAdmin\(meta\?\.admin\)/);
  assert.match(fn, /escapeHtml\(comment\)/);
  assert.match(fn, /escapeHtml\(t\("Admin: \{admin\}", \{ admin \}\)\)/);
  assert.doesNotMatch(fn, /<a\b/, "relay-supplied strings are never links");
  assert.match(app, /relayDetailsHtml\(meta, vm\.score, relaySupportsPush\(tr\.addr\)\)/);
  assert.match(model, /replace\(\/\^mailto:\/i, ""\)/);
});

test("relay quota: native <meter> with token fill and printed rounded label + percent", () => {
  assert.match(app, /<meter class="relay-quota-meter"/);
  assert.match(app, /escapeHtml\(q\.label\)/);
  assert.match(app, /\(\$\{q\.pct\}%\)/);
  assert.match(css, /\.relay-quota-meter \{[^}]*accent-color: var\(--text-dim\)/);
  assert.match(css, /::-webkit-meter-bar \{[^}]*background: var\(--bg-hover\)/);
  assert.match(model, /export function formatRelayQuota/);
});

test("relay #16: canIdle state in model, recipient limit + compression in details, text chips", () => {
  assert.match(model, /typeof m\?\.canIdle === "boolean" \? m\.canIdle : null/);
  assert.match(app, /meta\?\.maxSmtpRcptTo/);
  assert.match(app, /meta\?\.canCompress === true/);
  assert.match(app, /relayCapabilityItems\(meta, pushKnown\)/);
  const quilt = readFileSync(new URL("../tools/apply-core-patches.py", import.meta.url), "utf8");
  for (const f of ["pub can_idle: Option<bool>,", "pub can_compress: Option<bool>,", "pub max_smtp_rcpt_to: Option<u32>,"]) assert.ok(quilt.includes(f), f);
});

test("relay details in the modal never reuse the relay line's absolutely positioned .relay-detail", () => {
  const quotaFn = app.slice(app.indexOf("const relayQuotaHtml"), app.indexOf("async function openRelaysModal"));
  assert.match(quotaFn, /class="relay-meta relay-quota"/);
  assert.doesNotMatch(quotaFn, /class="relay-detail[" ]/, ".relay-detail is position:absolute (chat-list relay chips)");
  assert.match(css, /\.relay-meta \{[^}]*var\(--text-dim\)/);
  assert.doesNotMatch(css, /\.relay-meta[^{]*\{[^}]*position:\s*absolute/);
});
