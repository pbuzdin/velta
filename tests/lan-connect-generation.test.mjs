// B4: an overlapping/cancelled transfer_lan_connect must never overwrite a
// newer session in `pending`, and its late JS return must never cancel the
// newer session via transfer_lan_cancel. Pure counter behavior is tested in
// transfer.rs `tests`; these guards pin the lock/await/error wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const transfer = readFileSync(new URL("velta-app/src-tauri/src/transfer.rs", root), "utf8");
const app = readFileSync(new URL("app/js/app.js", root), "utf8");

const body = (src, head) => {
  const from = src.indexOf(head);
  assert.ok(from >= 0, head);
  return src.slice(from, src.indexOf("\n}\n", from));
};

test("transfer_lan_connect checks generation under pending lock and cancels its own late session", () => {
  const connect = body(transfer, "pub async fn transfer_lan_connect(");
  const bump = connect.indexOf("bump_connect_gen()");
  const prevTake = connect.indexOf("state.pending.lock().await.take()");
  const prevCancel = connect.indexOf("prev.cancel().await");
  const handshake = connect.indexOf("SenderSession::connect(");
  const guard = connect.indexOf("let mut guard = state.pending.lock().await;");
  const genCheck = connect.indexOf("!state.connect_gen_is_current(gen)");
  const ownCancel = connect.indexOf("session.cancel().await", genCheck);
  const store = connect.indexOf("*guard = Some(session)");

  assert.ok(bump > 0 && prevTake > bump && prevCancel > prevTake && handshake > prevCancel, "gen bumped before prev cancel + handshake");
  assert.ok(guard > handshake && genCheck > guard && ownCancel > genCheck && store > ownCancel, "gen checked under pending lock before storing");
  assert.ok(connect.indexOf("drop(guard);") > genCheck && connect.indexOf("drop(guard);") < ownCancel, "pending guard dropped before awaiting cancel");
  assert.ok(connect.includes('return Err("transfer connect superseded"'), "superseded connect returns Err so stale JS never cancels newer pending");
});

test("transfer_lan_cancel invalidates in-flight connects and never holds pending lock across cancel await", () => {
  const cancel = body(transfer, "pub async fn transfer_lan_cancel(");
  assert.ok(cancel.indexOf("bump_connect_gen()") < cancel.indexOf("state.pending.lock().await.take()"), "gen invalidated before taking pending");
  assert.match(cancel, /let pending = state\.pending\.lock\(\)\.await\.take\(\);\s*if let Some\(session\) = pending \{\s*session\.cancel\(\)\.await;/);
});

test("page swallows stale connect errors and stale connect results without calling transfer_lan_cancel for a newer session", () => {
  const start = app.indexOf('info = await inv("transfer_lan_connect"');
  assert.ok(start > 0);
  const block = app.slice(start, start + 450);
  // If Rust ever resolved a superseded connect as Ok, the page would still
  // cancel `pending` (now belonging to B) — Rust must return Err, which lands
  // in this catch branch and returns before any cancel or toast on stale seq.
  assert.ok(block.includes("if (seq !== lanSeq || modalClosed || !accountIsCurrent(epoch))"), "stale Ok path guarded");
  assert.match(block, /catch \(err\) \{\s*if \(seq !== lanSeq \|\| modalClosed \|\| !accountIsCurrent\(epoch\)\) return;/);
});
