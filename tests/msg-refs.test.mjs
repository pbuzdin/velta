import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #924: "#V<8hex>" message mentions render as mention-style pills that jump
// to the referenced message in the current chat.
import { findMessageRefs, messageRefToken } from "../app/js/msg-refs.js";

globalThis.HTMLElement = class {};
globalThis.customElements = { get() {}, define() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = { addEventListener() {} };
const { renderMarkdown } = await import("../app/js/markdown.js");

const refs = s => findMessageRefs(s).map(r => r.ref);

test("plain token, punctuation, several tokens", () => {
  assert.deepEqual(refs("#V3f9a1c02"), ["3f9a1c02"]);
  assert.deepEqual(refs("see #V3f9a1c02, and (#VABCDEF12)."), ["3f9a1c02", "abcdef12"]);
  assert.deepEqual(refs("#v3f9a1c02"), ["3f9a1c02"]);
});

test("legacy #m tokens from master test builds still parse", () => {
  assert.deepEqual(refs("#m3f9a1c02"), ["3f9a1c02"]);
  assert.deepEqual(refs("#M3f9a1c02"), ["3f9a1c02"]);
});

test("uppercase hex is accepted and normalized; canonical token uses #V", () => {
  assert.deepEqual(refs("#V3F9A1C02"), ["3f9a1c02"]);
  assert.equal(messageRefToken("3F9A1C02"), "#V3f9a1c02");
  assert.equal(messageRefToken("3f9a1c0"), "");
  assert.equal(messageRefToken(null), "");
});

test("wrong length or glued tokens stay plain", () => {
  assert.deepEqual(refs("#V3f9a1c0"), []);
  assert.deepEqual(refs("#V3f9a1c02f"), []);
  assert.deepEqual(refs("#V3f9a1c02zz"), []);
  assert.deepEqual(refs("a#V3f9a1c02"), []);
  assert.deepEqual(refs("/#V3f9a1c02"), []);
  assert.deepEqual(refs("#Vzzzzzzzz"), []);
  assert.deepEqual(refs("#Vitalik"), []);
});

test("renders a focusable chip, not a hashtag", () => {
  const html = renderMarkdown("see #V3F9A1C02 please");
  assert.match(html, /<button type="button" class="msg-ref" data-msg-ref="3f9a1c02"/);
  assert.match(html, /title="Go to mentioned message"/);
  assert.match(html, /aria-label="Go to mentioned message #V3F9A1C02"/);
  assert.match(html, /<svg class="msg-ref-ico"[^>]*aria-hidden="true"[^>]*>.*<\/svg>#V3F9A1C02<\/button>/);
  assert.doesNotMatch(html, /data-hashtag/);
  assert.match(renderMarkdown("#velta"), /data-hashtag="#velta"/);
  assert.doesNotMatch(renderMarkdown("#Vitalik"), /data-msg-ref/);
});

test("not inside URLs, markdown links, bare links or code spans", () => {
  for (const s of [
    "https://example.com/#V3f9a1c02",
    "https://example.com/x#V3f9a1c02",
    "[label](https://example.com/#V3f9a1c02)",
    "example.com/#V3f9a1c02",
    "`#V3f9a1c02`",
  ]) {
    assert.doesNotMatch(renderMarkdown(s), /data-msg-ref/, s);
  }
});

test("chip click resolves in the current chat and jumps or toasts", () => {
  const src = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  assert.match(src, /button\[data-msg-ref\]/);
  const fn = src.slice(src.indexOf("async _jumpToMessageRef(ref)"));
  const body = fn.slice(0, fn.indexOf("\n  }\n"));
  assert.match(body, /this\.core\.findMessageByRef\(session\.chatId, ref\)/);
  assert.match(body, /this\._jumpToMessage\(Number\(id\)\)/);
  assert.match(body, /Message not available on this device/);
});

test("message menu offers Copy message link outside local P2P chats", () => {
  const src = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  assert.match(src, /label: "Copy message link"/);
  const rpc = readFileSync(new URL("../app/js/rpc-core.js", import.meta.url), "utf8");
  assert.match(rpc, /"get_message_ref"/);
  assert.match(rpc, /"find_message_by_ref"/);
});

test("strings exist in ru and fr", () => {
  for (const lang of ["ru", "fr"]) {
    const pack = JSON.parse(readFileSync(new URL(`../app/locales/${lang}.json`, import.meta.url), "utf8"));
    for (const k of ["Copy message link", "Message not available on this device", "Go to mentioned message"]) {
      assert.ok(pack[k], `${lang}: ${k}`);
    }
  }
});

test("chip is a mention-sized outline pill on the bare bubble, no underline", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  const rule = css.slice(css.indexOf("\n.msg-text .msg-ref {"));
  const body = rule.slice(0, rule.indexOf("}"));
  assert.match(body, /color: var\(--accent-text-in\)/);
  assert.match(body, /background: transparent/);
  assert.match(body, /box-shadow: inset 0 0 0 1px/);
  assert.match(body, /text-decoration: none/);
  assert.match(body, /border-radius: \.45em/);
  assert.doesNotMatch(body, /underline/);
  assert.match(css, /\.msg-row\.out \.msg-text \.msg-ref \{ color: var\(--out-link\); \}/);
  assert.match(css, /html\[data-theme="brutal"\] \.msg-text \.msg-ref \{ box-shadow: inset 0 0 0 1\.5px currentColor; border-radius: 4px; \}/);
  assert.match(css, /\.msg-text \.msg-ref \.msg-ref-ico \{[^}]*display: inline-block[^}]*width: \.82em/);
  assert.match(css, /\.msg-text \.msg-ref:hover \{ box-shadow: inset 0 0 0 1\.5px currentColor; \}/);
});
