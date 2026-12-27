// msg-refs.js — "#V<8hex>" message mentions (#924). Pure string logic.
//
// A token is "#V" followed by exactly 8 hex chars: the first 8 lowercase
// hex chars of SHA-256 over the message's RFC 5322 Message-ID, which every
// member of a chat stores identically (unlike the device-local msg id).
// Core computes and resolves it (get_message_ref / find_message_by_ref), so
// every client agrees. Parsing accepts upper or lower case hex and legacy
// "#m<8hex>" tokens from master test builds.
//
// Boundaries: the "#" must not be glued to a preceding letter, digit, "_"
// or one of & # / : . @ - = ? % + (so "a#V…", "/#V…" stay literal), and
// the 8 hex chars must not be followed by a letter, digit or "_". URLs and
// `code` spans never reach this scanner: markdown.js holds them first and
// only scans the text between.
const REF = /#[vVmM]([0-9a-fA-F]{8})/g;
const BAD_BEFORE = /[\p{L}\p{M}\p{N}_&#/:.@\-=?%+]/u;
const WORD_AFTER = /[\p{L}\p{M}\p{N}_]/u;

// Non-overlapping [{ start, end, text, ref }] in order; ref is lowercase.
export function findMessageRefs(seg) {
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

// Canonical token for a core reference ("3F9A1C02" -> "#V3f9a1c02"), or ""
// when the value is not 8 hex chars.
export function messageRefToken(ref) {
  const s = String(ref ?? "").trim().toLowerCase();
  return /^[0-9a-f]{8}$/.test(s) ? "#V" + s : "";
}
