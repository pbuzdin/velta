// #1022: one user-pinned webxdc per account+chat. Session memory only —
// closing the chat tears the frame down; opening that chat puts it back.
// A new pin in the same chat replaces the previous one.

const docks = new Map();

export function dockKey(accountId, chatId) {
  return `${accountId}:${chatId}`;
}

export function rememberDock(accountId, chatId, msgId, name) {
  if (accountId == null || chatId == null || !Number(msgId)) return;
  docks.set(dockKey(accountId, chatId), { msgId: Number(msgId), name: String(name || "") });
}

export function forgetDock(accountId, chatId) {
  if (accountId == null || chatId == null) return;
  docks.delete(dockKey(accountId, chatId));
}

export function dockFor(accountId, chatId) {
  return docks.get(dockKey(accountId, chatId)) || null;
}

export function clearDocks() {
  docks.clear();
}
