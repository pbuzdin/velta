import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_REACTION_NOTE_CHARS,
  sanitizeReactionNote,
  myReactionNote,
  reactionToggle,
} from "../app/js/reactions.js";
import { messageInfoReactions } from "../app/js/format.js";
import { JsonRpcCore } from "../app/js/rpc-core.js";

test("#852 sanitizeReactionNote normalizes whitespace, control chars, and length", () => {
  assert.equal(sanitizeReactionNote(null), "");
  assert.equal(sanitizeReactionNote("   \n\r\t  "), "");
  assert.equal(sanitizeReactionNote("  hello\n\tworld\x07!  "), "hello world !");
  const over = "a".repeat(MAX_REACTION_NOTE_CHARS + 25);
  assert.equal(Array.from(sanitizeReactionNote(over)).length, MAX_REACTION_NOTE_CHARS);
});

test("#852 reactionToggle keeps new notes off chips and returns note text for message send", () => {
  // Add reaction with note: note is sent by core as a visible message, chip stays emoji-only
  const r1 = reactionToggle(null, "🔥", "  Love this!  ");
  assert.deepEqual(r1.send, ["🔥"]);
  assert.equal(r1.note, "Love this!");
  assert.equal(r1.removing, false);
  assert.equal(myReactionNote(r1.reactions), "");

  // Another note on same emoji keeps reaction and sends the note
  const r2 = reactionToggle(r1.reactions, "🔥", "Updated note");
  assert.deepEqual(r2.send, ["🔥"]);
  assert.equal(r2.note, "Updated note");
  assert.equal(r2.removing, false);
  assert.equal(myReactionNote(r2.reactions), "");

  // Tapping same emoji with no note removes our reaction
  const r3 = reactionToggle(r2.reactions, "🔥");
  assert.deepEqual(r3.send, []);
  assert.equal(r3.note, null);
  assert.equal(r3.removing, true);
  assert.equal(r3.reactions, null);
});

test("#852 rpc-core setReaction dispatches send_reaction_with_note only when note is present", async () => {
  const calls = [];
  const core = Object.create(JsonRpcCore.prototype);
  core.accountId = 1;
  core.accountEpoch = 0;
  core._call = async (...args) => { calls.push(args); return 0; };
  core._getDecoratedMessage = async () => null;
  core._emitAccount = () => {};

  await core.setReaction(7, 42, ["🚀"], "Ship it!");
  await core.setReaction(7, 42, ["👍"]);
  assert.deepEqual(calls, [
    ["send_reaction_with_note", 1, 42, ["🚀"], "Ship it!"],
    ["send_reaction", 1, 42, ["👍"]],
  ]);

  const mapped = core._mapReactions({
    reactions: [
      { emoji: "🚀", count: 1, isFromSelf: true, notes: [{ contactId: 1, note: "Ship it!", isFromSelf: true }] },
      { emoji: "👍", count: 2, isFromSelf: false },
    ],
  });
  assert.deepEqual(mapped, [
    { emoji: "🚀", count: 1, mine: true, notes: [{ contactId: 1, note: "Ship it!", mine: true }] },
    { emoji: "👍", count: 2, mine: false },
  ]);
});

test("#852 messageInfoReactions renders escaped reaction notes", () => {
  const html = messageInfoReactions({
    reactions: [{ emoji: "🔥", count: 1, isFromSelf: false }],
    reactionsByContact: { "42": ["🔥"] },
    notesByContact: { "42": "<script>wow</script>" },
    names: { "42": "Alice" },
  });
  assert.match(html, /Alice/);
  assert.match(html, /info-react-note/);
  assert.ok(html.includes("&lt;script&gt;wow&lt;/script&gt;"));
  assert.doesNotMatch(html, /<script>/);
});
