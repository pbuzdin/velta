import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_REACTION_WIRE_BYTES,
  MAX_REACTION_NOTE_CHARS,
  REACTION_NOTE_NBSP,
  utf8ByteLength,
  splitReactionChip,
  sanitizeReactionNote,
  reactionNoteBudget,
  clampReactionNote,
  encodeReactionWithNote,
  myReaction,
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

test("#852 encodeReactionWithNote and splitReactionChip roundtrip within 29 UTF-8 bytes", () => {
  const en = encodeReactionWithNote("👍", "  love   it  ");
  assert.equal(en, "👍\u00A0love\u00A0it");
  assert.ok(utf8ByteLength(en) <= MAX_REACTION_WIRE_BYTES);
  assert.deepEqual(splitReactionChip(en), { emoji: "👍", note: "love it" });

  // Cyrillic: 2 bytes per char; 4-byte emoji + 2-byte NBSP leaves 23 bytes = 11 Cyrillic chars
  const ru = encodeReactionWithNote("🔥", "супер круто");
  assert.equal(ru, "🔥\u00A0супер\u00A0круто");
  assert.equal(utf8ByteLength(ru), 28);
  assert.deepEqual(splitReactionChip(ru), { emoji: "🔥", note: "супер круто" });

  // Truncation at valid UTF-8 char boundary
  const ruTrunc = encodeReactionWithNote("🔥", "абвгдежзийклмноп");
  assert.equal(ruTrunc, "🔥\u00A0абвгдежзийк");
  assert.equal(utf8ByteLength(ruTrunc), 28);

  // Trailing NBSP stripped after truncation
  const trail = encodeReactionWithNote("👍", "abcdefghijklmnopqrstuv wx");
  assert.ok(!trail.endsWith(REACTION_NOTE_NBSP));
  assert.ok(utf8ByteLength(trail) <= MAX_REACTION_WIRE_BYTES);
});

test("#852 reactionNoteBudget and clampReactionNote track EN and Cyrillic counts", () => {
  // Default 4-byte baseline when no emoji selected yet: 29 - 4 - 2 = 23 bytes
  const base = reactionNoteBudget(null, "");
  assert.equal(base.maxNoteBytes, 23);
  assert.equal(base.remainingEn, 23);
  assert.equal(base.remainingRu, 11);

  // Typing "hi " uses 2 + 2 (NBSP) = 4 bytes -> 19 bytes left (19 EN, 9 RU)
  const typed = reactionNoteBudget("👍", "hi ");
  assert.equal(typed.remainingBytes, 19);
  assert.equal(typed.remainingEn, 19);
  assert.equal(typed.remainingRu, 9);

  // Typing 11 Cyrillic chars uses 22 bytes -> 1 byte left (1 EN, 0 RU)
  const cyr = reactionNoteBudget("🔥", "абвгдежзийк");
  assert.equal(cyr.remainingBytes, 1);
  assert.equal(cyr.remainingEn, 1);
  assert.equal(cyr.remainingRu, 0);

  // Clamping never splits a codepoint or surrogate pair
  assert.equal(clampReactionNote("🔥", "абвгдежзийклм"), "абвгдежзийк");
  assert.equal(clampReactionNote("👍", "a".repeat(30)), "a".repeat(23));
});

test("#852 reactionToggle encodes chip note, prefills, updates, and removes cleanly", () => {
  // Add reaction with note
  const r1 = reactionToggle(null, "🔥", "  Love this!  ");
  assert.deepEqual(r1.send, ["🔥"]);
  assert.equal(r1.note, "Love this!");
  assert.equal(r1.removing, false);
  assert.equal(r1.reactions[0].emoji, "🔥\u00A0Love\u00A0this!");
  assert.equal(myReaction(r1.reactions), "🔥");
  assert.equal(myReactionNote(r1.reactions), "Love this!");

  // Updating note on same emoji replaces chip
  const r2 = reactionToggle(r1.reactions, "🔥", "Updated note");
  assert.deepEqual(r2.send, ["🔥"]);
  assert.equal(r2.note, "Updated note");
  assert.equal(r2.removing, false);
  assert.equal(r2.reactions[0].emoji, "🔥\u00A0Updated\u00A0note");

  // Clearing note on same emoji keeps plain emoji
  const r3 = reactionToggle(r2.reactions, "🔥", "");
  assert.deepEqual(r3.send, ["🔥"]);
  assert.equal(r3.note, null);
  assert.equal(r3.removing, false);
  assert.equal(r3.reactions[0].emoji, "🔥");

  // Tapping same plain emoji again removes our reaction
  const r4 = reactionToggle(r3.reactions, "🔥");
  assert.deepEqual(r4.send, []);
  assert.equal(r4.note, null);
  assert.equal(r4.removing, true);
  assert.equal(r4.reactions, null);

  // Tapping a noted chip directly on the bubble removes it when it's ours
  const r5 = reactionToggle(r1.reactions, r1.reactions[0].emoji);
  assert.equal(r5.removing, true);
  assert.deepEqual(r5.send, []);
});

test("#852 legacy Chat-Reaction-Note header notes still prefill and format", () => {
  const legacy = [{ emoji: "🚀", count: 1, mine: true, notes: [{ contactId: 1, note: "Legacy note", mine: true }] }];
  assert.equal(myReaction(legacy), "🚀");
  assert.equal(myReactionNote(legacy), "Legacy note");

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
