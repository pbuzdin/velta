import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { canEditMsg, editPrefillText } from "../app/js/msg-edit.js";
import { MockCore } from "../app/js/mock-core.js";

const own = (o) => ({ from: 1, viewtype: "text", text: "hi", ...o });
const rs = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("own media messages with a caption are editable", () => {
  for (const vt of ["text", "image", "gif", "video", "audio", "voice", "file", "vcard"])
    assert.equal(canEditMsg(own({ viewtype: vt }), {}), true, vt);
});

test("core guards mirrored: not self, info, html, empty caption, call, webxdc, sticker, p2p", () => {
  assert.equal(canEditMsg(own({ from: 5 }), {}), false);
  assert.equal(canEditMsg(own({ isInfo: true }), {}), false);
  assert.equal(canEditMsg(own({ hasHtml: true }), {}), false);
  assert.equal(canEditMsg(own({ viewtype: "image", text: "" }), {}), false);
  assert.equal(canEditMsg(own({ viewtype: "image", text: "  " }), {}), false);
  for (const vt of ["call", "webxdc", "sticker"]) assert.equal(canEditMsg(own({ viewtype: vt }), {}), false, vt);
  assert.equal(canEditMsg(own(), { isP2p: true }), false);
});

test("#1095 display-truncated plain text is editable and prefills full text, never [...]", async () => {
  const m = own({ hasHtml: true, text: "cut preview [...]", fullText: "full body without cut" });
  assert.equal(canEditMsg(m, {}), true);
  assert.equal(editPrefillText(m), "full body without cut");
  assert.equal(editPrefillText(own({ text: "normal" })), "normal");
  assert.equal(canEditMsg(own({ hasHtml: true, fullText: null }), {}), false, "HTML-modified without fullText stays uneditable");

  // Real demo fixture + mock editMessage round trip.
  const mock = new MockCore();
  mock._simTimer?.unref();
  const chat = mock.chats[2];
  const tp = chat.messages.find((x) => x.from === 1 && x.hasHtml && x.fullText);
  assert.ok(tp, "demo has a display-truncated own plain message fixture");
  assert.equal(canEditMsg(tp, chat), true);
  assert.ok(editPrefillText(tp) !== tp.text && !editPrefillText(tp).includes("[...]"), "prefill is full text, not [...] preview");
  const editedText = editPrefillText(tp).replace("morning train", "evening train");
  await mock.editMessage(chat.id, tp.id, editedText);
  const after = chat.messages.find((x) => x.id === tp.id);
  assert.equal(after.text, editedText);
  assert.equal(after.edited, true);
  assert.equal(after.hasHtml, false, "plain edit clears display truncation/HTML flag on sender like core");
  assert.equal(after.fullText, null);
  assert.equal(canEditMsg(after, chat), true, "edited plain text remains editable again");
  assert.equal(await mock.getMessageHtml(tp.id), null);

  // Real HTML fixture (hasHtml true without fullText) still offers no Edit.
  const htmlMsg = chat.messages.find((x) => x.hasHtml && x.from !== 1);
  assert.ok(htmlMsg && !canEditMsg(htmlMsg, chat), "non-editable HTML/other message still has no Edit");
});

test("chat-view uses canEditMsg for menu and edit entry; no text-only gate", () => {
  const src = rs("app/js/chat-view.js");
  assert.match(src, /import \{ canEditMsg, editPrefillText \} from "\.\/msg-edit\.js";/);
  assert.match(src, /if \(canEditMsg\(m, this\.chat\)\) items\.push\(\{ label: "Edit"/);
  assert.match(src, /this\.pendingMedia \|\| !canEditMsg\(item\.msg, this\.chat\)/);
  assert.match(src, /input\.value = editPrefillText\(item\.msg\);/);
  assert.doesNotMatch(src, /input\.value = item\.msg\.text;/);
  assert.doesNotMatch(src, /m\.viewtype === "text" && m\.text\) items\.push\(\{ label: "Edit"/);
  assert.match(src, /m\.viewtype, m\.downloadState, m\.text, m\.state, m\.edited/);
  assert.match(rs("app/js/rpc-core.js"), /fullText: typeof m\.fullText === "string" \? m\.fullText : null,/);
});

test("core quilt #1095 gates HTML edit by mime_modified and exposes full_text", () => {
  const chatRs = rs("core/src/chat.rs");
  const fn = chatRs.slice(chatRs.indexOf("pub async fn send_edit_request"), chatRs.indexOf("pub(crate) async fn save_text_edit_to_db"));
  assert.match(fn, /Cannot add text/);
  assert.doesNotMatch(fn, /Viewtype::(Image|Video|File|Gif|Voice|Audio)/);
  assert.match(fn, /ensure!\(!original_msg\.mime_modified, "Cannot edit HTML messages"\);/);
  assert.doesNotMatch(fn, /ensure!\(!original_msg\.has_html\(\)/);
  assert.match(rs("core/src/html.rs"), /pub fn untruncated_plain_text\(&self\) -> Option<&str> \{/);
  assert.match(rs("core/src/html.rs"), /async fn test_velta_edit_truncated_plain_text/);
  const typesRs = rs("core/deltachat-jsonrpc/src/api/types/message.rs");
  assert.match(typesRs, /full_text: Option<String>,/);
  assert.match(typesRs, /full_text: message\.untruncated_plain_text\(\)\.map\(str::to_owned\),/);
});
