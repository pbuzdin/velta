import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals, installFakeDocument, installFakeFrames } from "./helpers/fake-dom.mjs";

installChatViewGlobals();
const { fileChipHtml } = await import("../app/js/chat-view.js");

test("outgoing media pending state carries no extra send-progress line", () => {
  // The "Sending…" line under the bubble (msg-attachment-progress) was
  // removed: pending is already signaled by the meta-row tick, transfer
  // sends carry the progress-bar card, and the line's removal path was
  // never wired, so it got stuck in the bubble after delivery.
  const html = fileChipHtml({ viewtype: "file", state: "pending", fileName: "a.zip", downloadState: "None" });
  assert.doesNotMatch(html, /msg-attachment-progress/);
});

test("incoming media replaces the download glyph while core download is in progress", () => {
  const html = fileChipHtml({
    viewtype: "file",
    downloadState: "InProgress",
    fileName: "movie.mkv",
    fileSize: 1234,
  });
  assert.match(html, /class="msg-file download-btn" aria-busy="true"/);
  assert.match(html, /aria-label="Receiving…"/);
  assert.match(html, /msg-attachment-ring/);
  assert.match(html, /Receiving…/);
});

test("ordinary text and settled attachments do not get a progress overlay", () => {
  assert.doesNotMatch(fileChipHtml({ viewtype: "file", downloadState: "Done", fileName: "a.zip" }), /msg-attachment-progress/);
  assert.doesNotMatch(fileChipHtml({ viewtype: "file", downloadState: "None", fileName: "a.zip" }), /msg-attachment-progress/);
});

// Regression: a live pending → delivered transition used to leave the
// "Sending…" line stuck in the bubble. onMsgState patched only the ticks
// and wrote item.msg.state in place, so the tail-refetch diff could never
// see the transition and nothing rebuilt the row. The line is gone, so no
// viewtype may emit it in any state — asserted on the built HTML string
// (the harness Element stub does not parse innerHTML into children).
test("attachment rows never render a send-progress line, in any state", async t => {
  const node = installFakeDocument();
  const frames = installFakeFrames();
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => timer(...args).unref());
  window.__TAURI__ = null;
  const { ChatView } = await import("../app/js/chat-view.js");
  const core = Object.assign(new EventTarget(), {
    accountId: "A", accountEpoch: 0,
    getChat: async id => ({ id, kind: "single", unread: 0, encrypted: true }),
    getMessages: async id => ({ messages: [], hasMore: true }),
    markRead: async () => {},
  });
  const view = new ChatView(core, { onChatsChanged: () => {}, onForward: () => {} });
  view._createScroller = function () { this.vs = { stop() {}, setItems() {}, onItemHeightDidChange() {} }; };
  view.startLive = () => {};
  t.after(() => view.close());

  await view.open(7);
  for (const viewtype of ["file", "image", "video"]) {
    const msg = { id: 10, chatId: 7, from: 1, text: "", ts: 1700000000000, viewtype, state: "pending", fileName: "a.zip", fromContact: { name: "Me" } };
    const item = { type: "msg", key: "m10", msg };
    view.msgIndex.set(10, item);
    const html = view._buildItem(item).innerHTML;
    assert.doesNotMatch(html, /msg-attachment-progress/, `${viewtype}: no send-progress line while pending`);
  }

  // The live transition itself stays wired: state flips on the item and
  // the row rebuild carries the new tick state, not a stale line.
  const item = view.msgIndex.get(10);
  view.onMsgState(7, 10, "delivered");
  assert.equal(item.msg.state, "delivered");
  assert.doesNotMatch(view._buildItem(item).innerHTML, /msg-attachment-progress/);
});
