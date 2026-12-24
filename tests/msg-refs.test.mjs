import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #924: "#m<8hex>" message mentions render as chips that jump to the
// referenced message in the current chat.
import { findMessageRefs, messageRefToken } from "../app/js/msg-refs.js";

globalThis.HTMLElement = class {};
globalThis.customElements = { get() {}, define() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = { addEventListener() {} };
const { renderMarkdown } = await import("../app/js/markdown.js");

const refs = s => findMessageRefs(s).map(r => r.ref);

test("plain token, punctuation, several tokens", () => {
  assert.deepEqual(refs("#m3f9a1c02"), ["3f9a1c02"]);
  assert.deepEqual(refs("see #m3f9a1c02, and (#mABCDEF12)."), ["3f9a1c02", "abcdef12"]);
  assert.deepEqual(refs("#M3f9a1c02"), ["3f9a1c02"]);
});

test("uppercase hex is accepted and normalized", () => {
  assert.deepEqual(refs("#m3F9A1C02"), ["3f9a1c02"]);
  assert.equal(messageRefToken("3F9A1C02"), "#m3f9a1c02");
  assert.equal(messageRefToken("3f9a1c0"), "");
  assert.equal(messageRefToken(null), "");
});

test("wrong length or glued tokens stay plain", () => {
  assert.deepEqual(refs("#m3f9a1c0"), []);
  assert.deepEqual(refs("#m3f9a1c02f"), []);
  assert.deepEqual(refs("#m3f9a1c02zz"), []);
  assert.deepEqual(refs("a#m3f9a1c02"), []);
  assert.deepEqual(refs("/#m3f9a1c02"), []);
  assert.deepEqual(refs("#mzzzzzzzz"), []);
});

test("renders a focusable chip, not a hashtag", () => {
  const html = renderMarkdown("see #m3F9A1C02 please");
  assert.match(html, /<button type="button" class="msg-ref" data-msg-ref="3f9a1c02"/);
  assert.match(html, />#m3F9A1C02<\/button>/);
  assert.doesNotMatch(html, /data-hashtag/);
  assert.match(renderMarkdown("#velta"), /data-hashtag="#velta"/);
});

test("not inside URLs, markdown links, bare links or code spans", () => {
  for (const s of [
    "https://example.com/#m3f9a1c02",
    "https://example.com/x#m3f9a1c02",
    "[label](https://example.com/#m3f9a1c02)",
    "example.com/#m3f9a1c02",
    "`#m3f9a1c02`",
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

test("message menu offers Copy message mention outside local P2P chats", () => {
  const src = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  assert.match(src, /label: "Copy message mention"/);
  const rpc = readFileSync(new URL("../app/js/rpc-core.js", import.meta.url), "utf8");
  assert.match(rpc, /"get_message_ref"/);
  assert.match(rpc, /"find_message_by_ref"/);
});

test("strings exist in ru and fr", () => {
  for (const lang of ["ru", "fr"]) {
    const pack = JSON.parse(readFileSync(new URL(`../app/locales/${lang}.json`, import.meta.url), "utf8"));
    for (const k of ["Copy message mention", "Message not available on this device", "Go to mentioned message"]) {
      assert.ok(pack[k], `${lang}: ${k}`);
    }
  }
});

test("chip uses the mention ink on incoming and outgoing bubbles, no tint", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  const rule = css.slice(css.indexOf("\n.msg-text .msg-ref {"));
  assert.match(rule.slice(0, rule.indexOf("}")), /color: var\(--accent-text-in\)/);
  assert.match(rule.slice(0, rule.indexOf("}")), /background: none/);
  assert.match(css, /\.msg-row\.out \.msg-text \.msg-ref \{ color: var\(--out-link\)/);
  assert.match(css, /html\[data-theme="brutal"\] \.msg-row\.out \.msg-text \.msg-ref \{ color: var\(--nb-main-ink\)/);
});
