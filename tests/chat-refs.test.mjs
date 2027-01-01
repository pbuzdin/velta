import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { findChatRefs, normalizeChatRef, chatRefToken } from "../app/js/chat-refs.js";

// #1161: "#C<8hex>" group mentions render as chips and open a group the user
// is already a member of, resolved account-wide by grpid hash.
globalThis.HTMLElement = class {};
globalThis.customElements = { get() {}, define() {} };
globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} };
globalThis.window = { addEventListener() {} };
const { renderMarkdown } = await import("../app/js/markdown.js");
const { MockCore } = await import("../app/js/mock-core.js");

const refs = s => findChatRefs(s).map(r => r.ref);

test("plain token, punctuation, case normalization and several tokens", () => {
  assert.deepEqual(refs("#C3f9a1c02"), ["3f9a1c02"]);
  assert.deepEqual(refs("see #C3F9A1C02, and (#cABCDEF12)."), ["3f9a1c02", "abcdef12"]);
});

test("wrong length, glued tokens and other ref prefixes stay plain", () => {
  assert.deepEqual(refs("#C3f9a1c0"), []);
  assert.deepEqual(refs("#C3f9a1c02f"), []);
  assert.deepEqual(refs("#C3f9a1c02zz"), []);
  assert.deepEqual(refs("a#C3f9a1c02"), []);
  assert.deepEqual(refs("/#C3f9a1c02"), []);
  assert.deepEqual(refs("#Czzzzzzzz"), []);
  assert.deepEqual(refs("#V3f9a1c02"), []);
  assert.deepEqual(refs("#m3f9a1c02"), []);
});

test("normalizeChatRef and chatRefToken match core rules (no bare c strip)", () => {
  assert.equal(normalizeChatRef("#C3F9A1C02"), "3f9a1c02");
  assert.equal(normalizeChatRef(" #c3f9a1c02 "), "3f9a1c02");
  assert.equal(normalizeChatRef("3F9A1C02"), "3f9a1c02");
  assert.equal(normalizeChatRef("c57f4222"), "c57f4222");
  assert.equal(normalizeChatRef("c57f4222d"), "");
  assert.equal(normalizeChatRef("#V3f9a1c02"), "");
  assert.equal(chatRefToken("3F9A1C02"), "#C3f9a1c02");
  assert.equal(chatRefToken("3f9a1c0"), "");
  assert.equal(chatRefToken(null), "");
});

test("renders a chip alongside #V and hashtags without cross-matching", () => {
  const html = renderMarkdown("go to #C57F4222D or #V3F9A1C02 or #velta");
  assert.match(html, /<button type="button" class="msg-ref chat-ref" data-chat-ref="57f4222d"[^>]*>#C57F4222D<\/button>/);
  assert.match(html, /data-msg-ref="3f9a1c02"/);
  assert.match(html, /data-hashtag="#velta"/);
  assert.doesNotMatch(renderMarkdown("#velta"), /data-chat-ref/);
  assert.doesNotMatch(renderMarkdown("#C57F4222D"), /data-hashtag|data-msg-ref/);
});

test("not inside URLs, markdown links, bare links or code spans", () => {
  for (const s of [
    "https://example.com/#C57f4222d",
    "https://example.com/x#C57f4222d",
    "[label](https://example.com/#C57f4222d)",
    "example.com/#C57f4222d",
    "`#C57f4222d`",
  ]) {
    assert.doesNotMatch(renderMarkdown(s), /data-chat-ref/, s);
  }
});

test("MockCore resolves #C tokens for groups only, round-trips to openable chat", async (t) => {
  const core = new MockCore();
  core._simTimer?.unref();
  t.after(() => clearInterval(core._simTimer));
  const groupId = 13;
  const hex = await core.getChatRef(groupId);
  assert.match(hex, /^[0-9a-f]{8}$/);
  assert.equal(chatRefToken(hex), chatRefToken(hex.toUpperCase()));
  const resolved = await core.findChatByRef("#C" + hex.toUpperCase());
  assert.equal(resolved, groupId);
  const chat = await core.getChat(resolved);
  assert.equal(chat.kind, "group");
  assert.equal(await core.getChatRef(12), "", "1:1 chats have no group reference");
  assert.equal(await core.findChatByRef("#V" + hex), null, "#V tokens never resolve a group");
  assert.equal(await core.findChatByRef("zzzzzzzz"), null);
});

test("chat-view chip branch resolves via findChatByRef and opens via onOpenChat", () => {
  const src = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  assert.match(src, /button\[data-chat-ref\]/);
  const fn = src.slice(src.indexOf("async _jumpToChatRef(ref)"));
  const body = fn.slice(0, fn.indexOf("\n  }\n"));
  assert.match(body, /this\.core\.findChatByRef\(ref\)/);
  assert.match(body, /this\.onOpenChat\?\.\(Number\(chatId\)\)/);
  assert.match(body, /Group not available on this device/);
});

test("group info sheet row, rpc-core wrappers and core RPC methods exist", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(app, /data-chat-ref-row/);
  assert.match(app, /core\.getChatRef\(chat\.id\)/);
  const rpc = readFileSync(new URL("../app/js/rpc-core.js", import.meta.url), "utf8");
  assert.match(rpc, /"get_chat_ref"/);
  assert.match(rpc, /"find_chat_by_ref"/);
  const api = readFileSync(new URL("../core/deltachat-jsonrpc/src/api.rs", import.meta.url), "utf8");
  assert.match(api, /async fn get_chat_ref\(/);
  assert.match(api, /async fn find_chat_by_ref\(/);
});

test("strings exist in ru and fr", () => {
  for (const lang of ["ru", "fr"]) {
    const pack = JSON.parse(readFileSync(new URL(`../app/locales/${lang}.json`, import.meta.url), "utf8"));
    for (const k of ["Group reference", "Group not available on this device", "Go to mentioned group"]) {
      assert.ok(pack[k], `${lang}: ${k}`);
    }
  }
});
