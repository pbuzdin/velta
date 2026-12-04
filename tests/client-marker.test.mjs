// #659: "sent from Velta" hint. The core sets isFromVelta from the encrypted
// Chat-Velta-Client header; the UI shows a monochrome mark before the
// timestamp on incoming bubbles, and "Tell contacts I use Velta" stops it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";
import { P, ICON } from "../app/js/icons.js";
import { readSettings, applySettings, parseSettings, serializeSettings } from "../app/js/settings-transfer.js";
import fr from "../app/locales/fr.json" with { type: "json" };
import ru from "../app/locales/ru.json" with { type: "json" };

const src = f => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const raw = over => ({
  id: 5, chatId: 1, fromId: 2, timestamp: 1, sortTimestamp: 1, state: 10,
  viewType: "Text", sender: { id: 2, displayName: "Ada" }, text: "hi", ...over,
});

test("isFromVelta maps to fromVelta on incoming messages only", () => {
  const core = new JsonRpcCore();
  assert.equal(core._mapMessage(raw({ isFromVelta: true })).fromVelta, true);
  assert.equal(core._mapMessage(raw({ isFromVelta: false })).fromVelta, false);
  // Older cores / Delta Chat / ArcaneChat messages: no field, no mark.
  assert.equal(core._mapMessage(raw({})).fromVelta, false);
  // Own messages never show it.
  assert.equal(core._mapMessage(raw({ fromId: 1, isFromVelta: true, state: 26 })).fromVelta, false);
});

test("the mark sits before the timestamp, incoming only, labelled, no chip frame", () => {
  const cv = src("app/js/chat-view.js");
  assert.match(cv, /const veltaMark = m\.kind === "msg" && !out && m\.viewtype !== "sticker" && m\.fromVelta/);
  assert.match(cv, /\$\{veltaMark\}\$\{timeTag\(m\.ts, formatTime\(m\.ts\)\)\}/);
  assert.match(cv, /class="velta-mark" title="\$\{escapeAttr\(t\("Sent from Velta"\)\)\}">\$\{labelled\(VELTA_MARK_SVG, t\("Sent from Velta"\)\)\}/);
  assert.match(cv, /import \{ ICON, P, svg, labelled, VELTA_MARK_SVG \} from "\.\/icons\.js"/);
  const css = src("app/css/main.css");
  const rule = css.slice(css.indexOf(".msg-meta .velta-mark {"), css.indexOf(".msg-meta .velta-mark svg {") + 80);
  // Same color as the timestamp: no own color, no opacity, no border/background (not a badge).
  assert.doesNotMatch(rule, /color:|opacity|border|background/);
  assert.match(rule, /height: 0\.7em/);
});

test("the drawer switch carries the real brand mark, same as the meta row", () => {
  const ui = src("app/js/ui.js");
  // The row titled with CLIENT_MARKER_HINT renders VELTA_MARK_SVG (the logo
  // geometry), not an outline stand-in — the mark users see next to the
  // timestamp is the mark on the switch.
  assert.match(ui, /CLIENT_MARKER_HINT\)\)\}">\$\{VELTA_MARK_SVG\}<span>/);
  assert.match(ui, /import \{[^}]*VELTA_MARK_SVG[^}]*\} from "\.\/icons\.js"/);
  // No outline veltaMark glyph lingers in the icon set.
  assert.equal(P.veltaMark, undefined);
});

test("Tell contacts I use Velta: drawer switch, default on, core ui config", () => {
  const ui = src("app/js/ui.js");
  assert.match(ui, /data-toggle="client-marker"\$\{localStorage\.getItem\("velta-client-marker"\) === "0" \? "" : " checked"\}/);
  const app = src("app/js/app.js");
  assert.match(app, /core\.setConfig\?\.\("ui\.velta\.client_marker", on \? "1" : "0"\)/);
  // #682: the boot sync is write-elided (set_config only when the value differs).
  assert.match(app, /core\.syncConfig\?\.\("ui\.velta\.client_marker", clientMarkerValue\(\)\)/);
  assert.match(app, /function clientMarkerValue\(\) \{ return localStorage\.getItem\("velta-client-marker"\) === "0" \? "0" : "1"; \}/);
  // Core side: "0" stops the header, anything else sends it.
  const quilt = src("tools/apply-core-patches.py");
  assert.match(quilt, /get_ui_config\("ui\.velta\.client_marker"\)/);
  assert.match(quilt, /!= Some\("0"\)/);
});

test("the switch travels in a settings export", () => {
  const mem = new Map([["velta-client-marker", "0"]]);
  const ls = { getItem: k => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  assert.equal(readSettings(ls)["client-marker"], "off");
  const parsed = parseSettings(serializeSettings(ls, new Date(2026, 11, 1)));
  const dst = new Map();
  const dls = { getItem: k => dst.get(k) ?? null, setItem: (k, v) => dst.set(k, String(v)), removeItem: k => dst.delete(k) };
  applySettings(dls, parsed.values);
  assert.equal(dst.get("velta-client-marker"), "0");
});

test("strings are translated in fr and ru", () => {
  const hint = src("app/js/ui.js").match(/CLIENT_MARKER_HINT = "([^"]+)"/)[1];
  for (const k of ["Sent from Velta", "Tell contacts I use Velta", hint]) {
    assert.ok(fr[k], `fr: ${k}`);
    assert.ok(ru[k], `ru: ${k}`);
  }
});
