import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { otherRelayChoices, stuckOutgoing } from "../app/js/relay-retry.js";

const transports = [
  { addr: "a@one.test" },
  { addr: "b@two.test" },
  { addr: "c@three.test" },
];

const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
const chatView = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
const html = readFileSync(new URL("../app/index.html", import.meta.url), "utf8");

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

test("the composer button is the oldest own send pending for 20s", () => {
  const now = 1_700_000_000_000;
  const items = [
    { type: "msg", msg: { id: 1, from: 1, state: "pending", ts: now - 5_000 } },
    { type: "msg", msg: { id: 2, from: 0, state: "pending", ts: now - 60_000 } },
    { type: "msg", msg: { id: 3, from: 1, state: "pending", ts: (now - 40_000) / 1000 } },
    { type: "msg", msg: { id: 4, from: 1, state: "failed", ts: now - 90_000 } },
    { type: "msg", msg: { id: 5, from: 1, state: "pending", ts: now - 25_000 } },
  ];
  assert.equal(stuckOutgoing(items, now)?.id, 3);
  assert.equal(stuckOutgoing(items, now, 60_000), null);
  assert.equal(stuckOutgoing([{ from: 1, state: "pending", ts: now - 19_000 }], now), null);
});

test("the composer button stays hidden until a send is stuck, then opens the dialog", () => {
  assert.match(html, /id="btn-other-relay"[^>]*hidden/);
  assert.match(html, /data-icon="wsTransport"/);
  assert.match(chatView, /const open = this\.chat && !this\.chat\.isP2p;\r?\n    const stuck = open \? stuckOutgoing\(this\.items, Date\.now\(\)\)/);
  assert.match(chatView, /if \(this\._stuckMsg\) this\._retryOtherRelay\(this\._stuckMsg\)/);
  assert.match(chatView, /New messages also go out through the relay you pick\./);
});

test("#856: the composer button hides only when the platform has no network", () => {
  // navigator.onLine separates "no network" (hide) from "relays refusing"
  // (show — picking another relay helps). get_connectivity cannot tell the
  // two apart, so it is not the gate; the 1s _stuckTimer picks up flips.
  assert.match(chatView, /const online = navigator\.onLine !== false;/);
  assert.match(chatView, /btn\.hidden = !stuck \|\| !online;/);
  assert.doesNotMatch(chatView, /_relayConnectivity/);
  assert.doesNotMatch(chatView, /_connectivity >= 2000/);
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
