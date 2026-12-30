import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// A long-press on a chat photo must reach the message menu, not start the
// WebView's native image drag (Android carried the picture off to the
// browser's drag-and-drop). Same guard as inline links (#35) and the video
// poster (#139): opt the media <img> out of dragging, in CSS and template.

const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const chatView = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");

test("message photos opt out of native drag", () => {
  assert.match(css, /\.msg-image \.img-wrap img \{[^}]*-webkit-user-drag:\s*none/s);
  assert.match(chatView, /<img data-src="image" decoding="async" draggable="false"/);
});
