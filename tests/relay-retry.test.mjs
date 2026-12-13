import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { otherRelayChoices } from "../app/js/relay-retry.js";

const transports = [
  { addr: "a@one.test" },
  { addr: "b@two.test" },
  { addr: "c@three.test" },
];

const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const chatView = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");

test("skips the relay that failed and paused relays", () => {
  const states = [
    { addr: "a@one.test", enabled: true },
    { addr: "b@two.test", enabled: false },
    { addr: "c@three.test", enabled: true },
  ];
  assert.deepEqual(otherRelayChoices(transports, states, "A@one.test"), ["c@three.test"]);
});

test("keeps every live relay when nothing has failed yet", () => {
  assert.deepEqual(otherRelayChoices(transports, [], ""), [
    "a@one.test",
    "b@two.test",
    "c@three.test",
  ]);
});

test("on touch the failed bubble's buttons are 44px, in a row under the bubble", () => {
  // Three stacked 30px buttons with 6px between them were 30px targets.
  const start = css.indexOf("@media (pointer: coarse) {", css.indexOf(".msg-fail-actions svg"));
  assert.ok(start > 0, "the touch block follows the fail-actions rules");
  const block = css.slice(start, css.indexOf("\n}\n", start));
  assert.match(block, /\.msg-fail-actions button \{ width: 44px; height: 44px;/);
  assert.match(block, /\.msg-row:not\(\.has-thread\) > \.msg-fail-actions \{/);
  assert.match(block, /flex-basis: 100%; flex-direction: row; justify-content: flex-end;/);
});

test("a Loop chat keeps two buttons; a relay chat gets the relay one", () => {
  // chat-view failActionButtons: the relay button sits between Retry and
  // Remove and is the only one gated on the chat type.
  const from = chatView.indexOf("function failActionButtons(chat) {");
  const fn = chatView.slice(from, chatView.indexOf("function failReason(error)", from));
  assert.ok(fn.includes('data-act="resend"'));
  assert.match(fn, /chat\?\.isP2p \? "" : `<button type="button" data-act="resend-via"/);
  assert.ok(fn.includes('data-act="fail-del"'));
  // The rendered row and the in-place update build the same bar.
  assert.equal(chatView.split("failActionButtons(this.chat)").length - 1, 2);
  assert.ok(chatView.includes('mediaAction.dataset.act === "resend-via") this._retryOtherRelay(m)'));
});
