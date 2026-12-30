import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relayCapabilityItems } from "../app/js/relay-card-model.js";

// The hidden Web tunnel chip (data-flag-w) must exist for every relay card so
// the C3 probe can reveal it, even when the relay advertised no other
// capability — without showing an empty Features row or Details box before
// the probe succeeds.
const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const src = app.slice(app.indexOf("const CAP_LABELS"), app.indexOf("const relayQuotaHtml"));
const relayDetailsHtml = new Function(
  "relayCapabilityItems", "escapeHtml", "escapeAttr", "t", "cleanRelayAdmin",
  src + "\nreturn relayDetailsHtml;",
)(relayCapabilityItems, escapeHtml, escapeHtml, (s, v) => (v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k]) : s), (a) => String(a || "").replace(/^mailto:/i, ""));

test("web chip: relay with no other capabilities still renders the hidden data-flag-w chip", () => {
  const html = relayDetailsHtml({}, null, false);
  assert.match(html, /data-flag-w hidden/);
  assert.match(html, /^<details class="relay-info" hidden>/, "Details stays hidden while only the hidden Web chip exists");
  assert.match(html, /<div class="relay-caps" hidden>/, "Features row stays hidden until the probe succeeds");
});

test("web chip: relay with no metadata at all still renders the hidden data-flag-w chip", () => {
  assert.match(relayDetailsHtml(null, null, false), /data-flag-w hidden/);
});

test("web chip: other details keep Details visible, Features row hidden until probe", () => {
  const html = relayDetailsHtml({ comment: "hello" }, null, false);
  assert.match(html, /^<details class="relay-info">/);
  assert.match(html, /<div class="relay-caps" hidden>/);
  assert.match(html, /data-flag-w hidden/);
});

test("web chip: advertised capabilities render the Features row and Details normally", () => {
  const html = relayDetailsHtml({ hasTurn: true }, null, false);
  assert.match(html, /^<details class="relay-info">/);
  assert.match(html, /<div class="relay-caps"><span>/);
  assert.match(html, /data-flag-w hidden/);
});

test("web chip: successful C3 probe reveals the chip, its Features row and Details", () => {
  const start = app.indexOf('const wEl = row.querySelector("[data-flag-w]")');
  const probe = app.slice(start, app.indexOf("[data-copy-addr]", start));
  assert.match(probe, /wEl\.hidden = false/);
  assert.match(probe, /wEl\.closest\("\.relay-caps"\)/);
  assert.match(probe, /capsEl\.hidden = false/);
  assert.match(probe, /wEl\.closest\("details\.relay-info"\)/);
  assert.match(probe, /infoEl\.hidden = false/);
});
