import test from "node:test";
import assert from "node:assert/strict";
import { installChatViewGlobals } from "./helpers/fake-dom.mjs";

installChatViewGlobals();
const { attachmentProgressHtml, fileChipHtml } = await import("../app/js/chat-view.js");

test("outgoing media gets an accessible pending ring without inventing a percentage", () => {
  const html = attachmentProgressHtml({ viewtype: "image", state: "pending" }, true);
  assert.match(html, /class="msg-attachment-progress"/);
  assert.match(html, /role="status"/);
  assert.match(html, /aria-label="Sending…"/);
  assert.match(html, /msg-attachment-ring/);
  assert.doesNotMatch(html, /%/);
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
  assert.equal(attachmentProgressHtml({ viewtype: "text", state: "pending" }, true), "");
  assert.equal(attachmentProgressHtml({ viewtype: "image", state: "sent" }, true), "");
});
