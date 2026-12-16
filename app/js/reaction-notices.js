// reaction-notices.js — in-chat "Name reacted 😉 to …" service lines (#851).
// One notice per (message, reactor): re-taps and emoji changes update the
// existing notice and move it to the bottom; a fully removed reaction drops
// the notice. Rows render only in the affected chat; the core never sees
// this — the store mirrors the reactions table's per-contact state and is
// gated by the drawer switch (velta-reaction-notices, absent = on).

import { t } from "./i18n.js";

const MAX_PER_ACCOUNT = 100; // prune oldest across all chats

export const noticesEnabled = () =>
  typeof localStorage === "undefined" || localStorage.getItem("velta-reaction-notices") !== "0";

// First line of the message, ~48 chars; files fall back to their name.
export function snippetFor(msg) {
  const raw = String(msg?.text || msg?.fileName || "").trim();
  const line = raw.split("\n", 1)[0];
  return line.length > 48 ? line.slice(0, 48).trimEnd() + "…" : line;
}

export class ReactionNotices {
  // One instance per account (rpc-core owns the lifecycle); storage is the
  // shared localStorage, namespaced by account like the rest of the app.
  constructor(accountId) {
    this.accountId = String(accountId);
    this.key = `velta-reaction-notices:${this.accountId}`;
    this.byChat = new Map(); // chatId -> Map("msgId:contactId" -> notice)
    this._load();
  }

  _load() {
    try {
      const raw = JSON.parse(localStorage.getItem(this.key) || "{}");
      for (const [chatId, list] of Object.entries(raw)) {
        this.byChat.set(Number(chatId), new Map(list.map(n => [n.msgId + ":" + n.contactId, n])));
      }
    } catch { /* corrupted store: start empty */ }
  }

  _save() {
    const out = {};
    let all = [];
    for (const [chatId, map] of this.byChat) all.push(...map.values());
    // Cap across the whole account: drop the oldest, then rebuild the maps.
    all = all.sort((a, b) => b.ts - a.ts).slice(0, MAX_PER_ACCOUNT);
    const keep = new Set(all.map(n => n.msgId + ":" + n.contactId));
    for (const [chatId, map] of this.byChat) {
      const next = new Map([...map].filter(([, n]) => keep.has(n.msgId + ":" + n.contactId)));
      if (next.size) out[chatId] = [...next.values()];
      else this.byChat.delete(chatId);
      map.clear();
      for (const [, n] of next) map.set(n.msgId + ":" + n.contactId, n);
    }
    try { localStorage.setItem(this.key, JSON.stringify(out)); } catch { /* quota: notices are disposable */ }
  }

  noticesForChat(chatId) {
    return [...(this.byChat.get(Number(chatId))?.values() || [])].sort((a, b) => a.ts - b.ts);
  }

  // Diff one message's current per-contact reaction state into the store.
  // `reactions` is core.getMessageReactions()'s result ({reactionsByContact,
  // names}); contact 1 (self) never produces a notice. Returns whether
  // anything changed.
  syncFrom(chatId, msgId, snippet, reactions) {
    if (!noticesEnabled()) return false;
    const chatIdN = Number(chatId);
    const by = reactions?.reactionsByContact || {};
    const names = reactions?.names || {};
    let map = this.byChat.get(chatIdN);
    if (!map) { map = new Map(); this.byChat.set(chatIdN, map); }
    const wanted = new Map();
    for (const [cid, emojis] of Object.entries(by)) {
      const contactId = Number(cid);
      if (contactId === 1 || !Array.isArray(emojis) || !emojis.length) continue;
      wanted.set(msgId + ":" + contactId, {
        msgId, chatId: chatIdN, contactId,
        name: names[String(contactId)] || names[cid] || t("Unknown"),
        emoji: emojis.join(""),
        ts: Date.now(),
        snippet,
      });
    }
    let changed = false;
    for (const [key, next] of wanted) {
      const cur = map.get(key);
      if (!cur || cur.emoji !== next.emoji) { map.set(key, { ...cur, ...next, ts: Date.now() }); changed = true; }
    }
    for (const key of [...map.keys()]) {
      if (!wanted.has(key) && key.startsWith(msgId + ":")) { map.delete(key); changed = true; }
    }
    if (changed) this._save();
    return changed;
  }
}
