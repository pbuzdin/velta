// chat-refs.js — "#C<8hex>" group chat references (#1161). Pure string logic.
//
// A token is "#C" followed by exactly 8 hex chars: the first 8 lowercase
// hex chars of SHA-256 over "velta-chat-ref:" + the group's grpid, which
// every member of the group stores identically (unlike the device-local
// chat id). Core computes and resolves it (get_chat_ref / find_chat_by_ref).
// Parsing accepts "#C" or "#c" with upper or lower case hex; bare "c" is
// never stripped as a prefix because "c" is itself a hex digit.
//
// Same boundaries as msg-refs.js so a token glued to a word, URL or path
// stays literal, and "#C…" never collides with "#V…" or hashtags.

const REF = /#c([0-9a-f]{8})/gi;
const BAD_BEFORE = /[\p{L}\p{M}\p{N}_&#/:.@\-=?%+]/u;
const WORD_AFTER = /[\p{L}\p{M}\p{N}_]/u;

// Non-overlapping [{ start, end, text, ref }] in order; ref is lowercase.
export function findChatRefs(seg) {
  const s = String(seg ?? "");
  const out = [];
  REF.lastIndex = 0;
  for (let m; (m = REF.exec(s)); ) {
    const i = m.index;
    const end = i + m[0].length;
    if (i > 0 && BAD_BEFORE.test(s[i - 1])) continue;
    if (end < s.length && WORD_AFTER.test(s[end])) continue;
    out.push({ start: i, end, text: m[0], ref: m[1].toLowerCase() });
  }
  return out;
}

// Normalize core input ("#C57F4222D", "#c57f4222d" or bare "57f4222d") to
// the 8 lowercase hex chars, or "" when invalid. Bare 8-hex accepted by core.
export function normalizeChatRef(ref) {
  const s = String(ref ?? "").trim().replace(/^#c/i, "").toLowerCase();
  return /^[0-9a-f]{8}$/.test(s) ? s : "";
}

// Canonical "#C<8hex>" token from a core reference, or "" when invalid.
export function chatRefToken(ref) {
  const hex = String(ref ?? "").trim().toLowerCase();
  return /^[0-9a-f]{8}$/.test(hex) ? "#C" + hex : "";
}
