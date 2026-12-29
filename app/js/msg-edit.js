// Which messages offer "Edit" (caption/text edit via core send_edit_request).
// Mirrors core chat.rs send_edit_request guards: own (from SELF), not info,
// not HTML-modified (mime_modified), not a call, and non-empty original text
// (core refuses "Cannot add text"). Plain text shortened only for display
// (`truncated_text` set → `hasHtml` true, `fullText` carries full DB text) IS
// editable (#1095); prefill via `editPrefillText` so `[...]` is never saved.
// Core has no viewtype/time-window restriction beyond Call; we additionally
// exclude webxdc and stickers. Not P2P: local-chat ids are a different space.
export const EDITABLE_VIEWTYPES = new Set(["text", "image", "gif", "video", "audio", "voice", "file", "vcard"]);

export function canEditMsg(m, chat) {
  if (!m || chat?.isP2p) return false;
  if (m.from !== 1 || m.isInfo || m.kind === "info") return false;
  // HTML-modified mail (mime_modified) stays uneditable; display-only plain
  // truncation is editable only when core supplied the full text (fullText).
  if (m.hasHtml && typeof m.fullText !== "string") return false;
  if (!EDITABLE_VIEWTYPES.has(m.viewtype)) return false;
  return typeof m.text === "string" && m.text.trim() !== "";
}

export function editPrefillText(m) {
  return typeof m?.fullText === "string" ? m.fullText : (m?.text || "");
}
