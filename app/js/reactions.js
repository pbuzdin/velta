// Own-reaction toggle + optional short text note (#852). Delta Chat core keeps
// one reaction set per sender and send_reaction(msgId, list) REPLACES it:
// [] removes ours, [e] replaces it. Velta sends at most one emoji, like the
// official clients.
//
// Notes ride inside the RFC 9078 reaction token as `<emoji>\u00A0<note>`
// (total UTF-8 length <= 29 bytes, matching upstream Reaction::new's `< 30`
// byte rule and `split_ascii_whitespace`), so every Delta Chat client displays
// the note directly inside the reaction chip. Legacy Chat-Reaction-Note header
// notes are still read via `notes` for backward compatibility.

export const MAX_REACTION_WIRE_BYTES = 29;
export const REACTION_NOTE_NBSP = "\u00A0";
export const DEFAULT_REACTION_EMOJI_BYTES = 4;
export const MAX_REACTION_NOTE_CHARS = 160;

const UTF8 = new TextEncoder();

export function utf8ByteLength(str) {
  return str ? UTF8.encode(String(str)).length : 0;
}

export function splitReactionChip(raw) {
  const s = raw == null ? "" : String(raw);
  const idx = s.indexOf(REACTION_NOTE_NBSP);
  if (idx < 0) return { emoji: s, note: "" };
  return {
    emoji: s.slice(0, idx),
    note: s.slice(idx + 1).replace(/\u00A0/g, " "),
  };
}

export function sanitizeReactionNote(note) {
  if (note == null) return "";
  const cleaned = String(note).replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, MAX_REACTION_NOTE_CHARS).join("").trimEnd();
}

function isControlOrSpace(ch) {
  return /^[\x00-\x1f\x7f\s]$/.test(ch);
}

// Live UTF-8 byte budget for a reaction note given the selected emoji (or a
// 4-byte baseline before an emoji is picked). Returns remaining English (1 B)
// and Cyrillic (2 B) symbol counts.
export function reactionNoteBudget(emoji, note = "") {
  const base = emoji ? splitReactionChip(emoji).emoji : "";
  const emojiBytes = base ? utf8ByteLength(base) : DEFAULT_REACTION_EMOJI_BYTES;
  const maxNoteBytes = Math.max(0, MAX_REACTION_WIRE_BYTES - emojiBytes - 2);
  let usedBytes = 0;
  let prevSpace = true;
  for (const ch of String(note ?? "")) {
    if (isControlOrSpace(ch)) {
      if (!prevSpace) {
        usedBytes += 2; // space becomes U+00A0 (2 UTF-8 bytes)
        prevSpace = true;
      }
    } else {
      usedBytes += utf8ByteLength(ch);
      prevSpace = false;
    }
  }
  const remainingBytes = Math.max(0, maxNoteBytes - usedBytes);
  return {
    maxNoteBytes,
    usedBytes,
    remainingBytes,
    remainingEn: remainingBytes,
    remainingRu: Math.floor(remainingBytes / 2),
  };
}

// Clamps live note input so its encoded UTF-8 byte length fits within the
// 29-byte RFC 9078 budget without splitting a codepoint or surrogate pair.
export function clampReactionNote(emoji, note) {
  const { maxNoteBytes } = reactionNoteBudget(emoji, "");
  if (maxNoteBytes <= 0) return "";
  let out = "";
  let used = 0;
  let prevSpace = true;
  for (const ch of String(note ?? "")) {
    if (isControlOrSpace(ch)) {
      if (prevSpace) {
        out += ch;
      } else {
        if (used + 2 > maxNoteBytes) break;
        out += ch;
        used += 2;
        prevSpace = true;
      }
    } else {
      const len = utf8ByteLength(ch);
      if (used + len > maxNoteBytes) break;
      out += ch;
      used += len;
      prevSpace = false;
    }
  }
  return out;
}

// Mirrors core/src/reaction.rs encode_reaction_with_note byte-for-byte.
export function encodeReactionWithNote(emoji, note = null) {
  const cleanNote = note == null ? "" : sanitizeReactionNote(note);
  if (!cleanNote) return emoji == null ? "" : String(emoji);
  const base = splitReactionChip(emoji).emoji;
  if (!base) return "";
  const budget = Math.max(0, MAX_REACTION_WIRE_BYTES - utf8ByteLength(base) - 2);
  if (budget <= 0) return base;
  let encoded = "";
  let used = 0;
  for (const ch of cleanNote) {
    const outCh = ch === " " ? REACTION_NOTE_NBSP : ch;
    const len = utf8ByteLength(outCh);
    if (used + len > budget) break;
    encoded += outCh;
    used += len;
  }
  encoded = encoded.replace(/\u00A0+$/, "");
  if (!encoded) return base;
  return base + REACTION_NOTE_NBSP + encoded;
}

export function myReaction(reactions) {
  const raw = (reactions || []).find(r => r && r.mine)?.emoji || null;
  return raw ? splitReactionChip(raw).emoji : null;
}

export function myReactionNote(reactions) {
  const mine = (reactions || []).find(r => r && r.mine);
  if (!mine) return "";
  const inline = splitReactionChip(mine.emoji).note;
  if (inline) return inline;
  const hit = mine.notes?.find(n => n && n.mine);
  return hit?.note || "";
}

function finalizeChip(chip) {
  if (Array.isArray(chip.notes) && chip.notes.length) return chip;
  const { notes: _drop, ...rest } = chip;
  return rest;
}

// Tapping the exact same reaction+note removes our reaction; any other emoji
// or changed note replaces it. Returns what to send and optimistic chips.
export function reactionToggle(reactions, emoji, note = null) {
  const cleanNote = note == null ? "" : sanitizeReactionNote(note);
  const targetWire = cleanNote ? encodeReactionWithNote(emoji, cleanNote) : String(emoji || "");
  const targetSplit = splitReactionChip(targetWire);
  const list = (reactions || []).map(r => ({
    ...r,
    ...(Array.isArray(r.notes) && r.notes.length ? { notes: r.notes.map(n => ({ ...n })) } : {}),
  }));
  const mine = list.find(r => r.mine);
  const removing = !!mine && mine.emoji === targetWire;
  let next = list;
  if (mine) {
    mine.mine = false;
    mine.count = (Number(mine.count) || 1) - 1;
    if (Array.isArray(mine.notes)) mine.notes = mine.notes.filter(n => !n.mine);
    next = next.filter(r => r.count > 0);
  }
  if (!removing && targetWire) {
    const hit = next.find(r => r.emoji === targetWire);
    if (hit) {
      hit.count = (Number(hit.count) || 1) + 1;
      hit.mine = true;
    } else {
      next.push({ emoji: targetWire, count: 1, mine: true });
    }
  }
  const finalized = next.map(finalizeChip);
  const sendEmoji = targetSplit.note ? targetSplit.emoji : targetWire;
  const sendNote = !removing && targetSplit.note ? targetSplit.note : null;
  return {
    send: removing || !targetWire ? [] : [sendEmoji],
    note: sendNote,
    removing,
    reactions: finalized.length ? finalized : null,
  };
}
