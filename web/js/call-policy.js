export const CALL_POLICY_KEY = "velta-call-policy";
export const CALL_POLICIES = [
  ["off", "Off"],
  ["known", "Known contacts only"],
  ["everyone", "Everyone"],
];

export function normalizeCallPolicy(value) {
  return CALL_POLICIES.some(([mode]) => mode === value) ? value : "everyone";
}

export function callPolicy() {
  try { return normalizeCallPolicy(localStorage.getItem(CALL_POLICY_KEY)); }
  catch { return "everyone"; }
}

export function setCallPolicy(value) {
  const mode = normalizeCallPolicy(value);
  try {
    if (mode === "everyone") localStorage.removeItem(CALL_POLICY_KEY);
    else localStorage.setItem(CALL_POLICY_KEY, mode);
  } catch {}
  return mode;
}

export function callAllowedForChat(chat, mode = callPolicy()) {
  if (mode === "off") return false;
  if (!chat || chat.isP2p) return false;
  if (mode === "everyone") {
    return chat.kind === "deaddrop" || chat.isContactRequest ||
      (chat.kind === "single" && Number(chat.contactId) > 9);
  }
  return mode === "known" && chat.kind === "single" &&
    !chat.isContactRequest && Number(chat.contactId) > 9;
}

/**
 * Policy check by chat id, for the CallManager (incoming offers, outgoing
 * start). `loaded(id)` is the already-loaded chat (or undefined); `lookup(id)`
 * fetches it from the core. "off" blocks without a lookup. A chat that cannot
 * be resolved (lookup rejects, resolves null, or the core is stalled) is
 * ALLOWED: an offer from an unresolved chat must ring, not be declined in
 * silence (#754). Only a chat we actually know is judged by the policy.
 */
export async function callAllowedForChatId(chatId, { loaded, lookup, mode = callPolicy() }) {
  if (mode === "off") return false;
  const id = Number(chatId);
  let chat = loaded?.(id);
  if (!chat) {
    try { chat = await lookup?.(id); } catch { chat = null; }
  }
  if (!chat) return true;
  return callAllowedForChat(chat, mode);
}

