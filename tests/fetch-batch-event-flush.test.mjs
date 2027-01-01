import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #1193: non-fresh / non-important batch messages emit MsgsChanged, not
// IncomingMsg. #480 coalescing must still flush one MsgsChanged per changed
// chat instead of dropping those signals and leaving an open chat stale.
const ctx = readFileSync(new URL("../core/src/context.rs", import.meta.url), "utf8");
const tests = readFileSync(new URL("../core/src/imap/imap_tests.rs", import.meta.url), "utf8");
const ci = readFileSync(new URL("../.github/workflows/core-patches.yml", import.meta.url), "utf8");

test("#1193 coalescer tracks held MsgsChanged chat ids and flushes them", () => {
  assert.match(ctx, /msgs_changed: std::sync::Mutex<BTreeSet<u32>>/);
  assert.match(ctx, /pub\(crate\) fn velta_note_msgs_changed\(&self, chat: u32\)/);
  for (const sig of [
    "pub fn emit_msgs_changed_without_ids(&self) {",
    "pub fn emit_msgs_changed(&self, chat_id: ChatId, msg_id: MsgId) {",
    "pub fn emit_msgs_changed_without_msg_id(&self, chat_id: ChatId) {",
  ]) {
    const s = ctx.indexOf(sig);
    assert.ok(s >= 0, sig);
    const body = ctx.slice(s, ctx.indexOf("if self.velta_events_held()", s) + 180);
    assert.ok(body.includes("self.velta_note_msgs_changed("), sig);
  }
  const f = ctx.indexOf("pub(crate) fn velta_flush_coalesced_events");
  const body = ctx.slice(f, ctx.indexOf("pub fn emit_msgs_changed_without_ids", f));
  assert.ok(body.includes("self.emit_event(EventType::MsgsChanged {"), "flush emits MsgsChanged");
  assert.ok(body.includes("!fresh.contains_key(&chat)"), "fresh IncomingMsg chats not double-emitted");
  assert.ok(!body.includes("emit_msgs_changed_without_msg_id"), "no per-chat chatlist event fanout at flush");
});

test("#1193 regression tests are named test_velta_ for patched-module CI", () => {
  assert.match(tests, /async fn test_velta_fetch_batch_flushes_non_fresh_msgs_changed\(/);
  assert.match(ci, /test\(velta\)/);
});
