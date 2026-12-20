// Own-reaction toggle + optional short text note (#852). Delta Chat core keeps
// one reaction set per sender and send_reaction(msgId, list) REPLACES it:
// [] removes ours, [e] replaces it. Velta sends at most one emoji, like the
// official clients.

export const MAX_REACTION_NOTE_CHARS = 160;

export function sanitizeReactionNote(note) {
  if (note == null) return "";
  const cleaned = String(note).replace(/[\x00-\x1f\x7f\s]+/g, " ").trim();
  if (!cleaned) return "";
  return Array.from(cleaned).slice(0, MAX_REACTION_NOTE_CHARS).join("").trimEnd();
}

export function myReaction(reactions) {
  return (reactions || []).find(r => r && r.mine)?.emoji || null;
}

export function myReactionNote(reactions) {
  const mine = (reactions || []).find(r => r && r.mine);
  const hit = mine?.notes?.find(n => n && n.mine);
  return hit?.note || "";
}

function finalizeChip(chip) {
  if (Array.isArray(chip.notes) && chip.notes.length) return chip;
  const { notes: _drop, ...rest } = chip;
  return rest;
}

// Tapping the emoji we already sent removes it, UNLESS a new/different note was
// typed (in which case it updates our note on the same emoji). Any other emoji
// replaces our previous reaction. Returns the list + note to send and the
// optimistic chip list (null when empty).
export function reactionToggle(reactions, emoji, note = null) {
  const cleanNote = note == null ? "" : sanitizeReactionNote(note);
  const list = (reactions || []).map(r => ({
    ...r,
    ...(Array.isArray(r.notes) && r.notes.length ? { notes: r.notes.map(n => ({ ...n })) } : {}),
  }));
  const mine = list.find(r => r.mine);
  const prevNote = mine?.notes?.find(n => n.mine)?.note || "";
  const sameEmoji = !!mine && mine.emoji === emoji;
  const updatingNote = sameEmoji && !!cleanNote && cleanNote !== prevNote;
  const removing = sameEmoji && !updatingNote;
  let next = list;
  if (mine) {
    mine.mine = false;
    mine.count = (Number(mine.count) || 1) - 1;
    if (Array.isArray(mine.notes)) mine.notes = mine.notes.filter(n => !n.mine);
    next = next.filter(r => r.count > 0);
  }
  if (!removing) {
    const hit = next.find(r => r.emoji === emoji);
    const mineNoteEntry = cleanNote ? [{ contactId: 1, note: cleanNote, mine: true }] : [];
    if (hit) {
      hit.count = (Number(hit.count) || 0) + 1;
      hit.mine = true;
      const merged = [...mineNoteEntry, ...(hit.notes || []).filter(n => !n.mine)];
      if (merged.length) hit.notes = merged;
      else delete hit.notes;
    } else {
      next.push(mineNoteEntry.length
        ? { emoji, count: 1, mine: true, notes: mineNoteEntry }
        : { emoji, count: 1, mine: true });
    }
  }
  const finalized = next.map(finalizeChip);
  const sendNote = !removing && cleanNote ? cleanNote : null;
  return {
    send: removing ? [] : [emoji],
    note: sendNote,
    removing,
    reactions: finalized.length ? finalized : null,
  };
}
