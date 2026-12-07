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

