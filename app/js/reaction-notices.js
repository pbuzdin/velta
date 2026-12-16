// reaction-notices.js — in-chat "Name reacted 😉 to …" service lines (#851).
// One notice per (message, reactor): an emoji change updates that row and
// moves it to the bottom; the same emoji leaves the row put; a fully removed
// reaction drops it. Persisted per account as ids + emoji only — names and
// message text are resolved at render, and a row older than a day is dropped.

import { t } from "./i18n.js";

const MAX_PER_ACCOUNT = 100; // prune oldest across all chats
const NOTICE_TTL_MS = 24 * 60 * 60 * 1000;

export const noticesEnabled = () =>
  typeof localStorage === "undefined" || localStorage.getItem("velta-reaction-notices") !== "0";

// First line of the message, ~48 chars; files fall back to their name.
// Render-time only: the store does not keep this.
export function snippetFor(msg) {
  const raw = String(msg?.text || msg?.fileName || "").trim();
  const line = raw.split("\n", 1)[0];
  return line.length > 48 ? line.slice(0, 48).trimEnd() + "…" : line;
}

const kept = (n) => ({
  msgId: n.msgId, chatId: n.chatId, contactId: n.contactId, emoji: n.emoji, ts: n.ts,
});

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
    let dirty = false;
    const now = Date.now();
    try {
      const raw = JSON.parse(localStorage.getItem(this.key) || "{}");
      for (const [chatId, list] of Object.entries(raw)) {
        const map = new Map();
        for (const n of list || []) {
          if (!n || now - Number(n.ts) >= NOTICE_TTL_MS) { dirty = true; continue; }
          if (n.name || n.snippet) dirty = true;
          const row = kept(n);
          map.set(row.msgId + ":" + row.contactId, row);
        }
        if (map.size) this.byChat.set(Number(chatId), map);
        else dirty = true;
      }
    } catch { dirty = true; }
    if (dirty) this._save();
  }

  _save() {
    const now = Date.now();
    const out = {};
    let all = [];
    for (const map of this.byChat.values()) all.push(...map.values());
    all = all.filter(n => now - n.ts < NOTICE_TTL_MS).sort((a, b) => b.ts - a.ts).slice(0, MAX_PER_ACCOUNT);
    const keep = new Set(all.map(n => n.msgId + ":" + n.contactId));
    for (const [chatId, map] of this.byChat) {
      const next = new Map([...map].filter(([key, n]) => keep.has(key) && now - n.ts < NOTICE_TTL_MS));
      if (next.size) out[chatId] = [...next.values()].map(kept);
      else this.byChat.delete(chatId);
      map.clear();
      for (const [key, n] of next) map.set(key, kept(n));
    }
    try { localStorage.setItem(this.key, JSON.stringify(out)); } catch { /* quota: notices are disposable */ }
  }

  noticesForChat(chatId) {
    const now = Date.now();
    return [...(this.byChat.get(Number(chatId))?.values() || [])]
      .filter(n => now - n.ts < NOTICE_TTL_MS)
      .sort((a, b) => a.ts - b.ts);
  }

  // Diff one message's current per-contact reaction state into the store.
  // `reactions` is core.getMessageReactions()'s result. Contact 1 (self)
  // never produces a notice. Same emoji keeps ts (the row stays put).
  // Returns whether anything changed.
  syncFrom(chatId, msgId, reactions) {
    if (!noticesEnabled()) return false;
    const chatIdN = Number(chatId);
    const by = reactions?.reactionsByContact || {};
    const now = Date.now();
    let map = this.byChat.get(chatIdN);
    if (!map) { map = new Map(); this.byChat.set(chatIdN, map); }
    const wanted = new Map();
    for (const [cid, emojis] of Object.entries(by)) {
      const contactId = Number(cid);
      if (contactId === 1 || !Array.isArray(emojis) || !emojis.length) continue;
      wanted.set(msgId + ":" + contactId, {
        msgId, chatId: chatIdN, contactId, emoji: emojis.join(""), ts: now,
      });
    }
    let changed = false;
    for (const [key, next] of wanted) {
      const cur = map.get(key);
      if (!cur || cur.emoji !== next.emoji) { map.set(key, next); changed = true; }
    }
    for (const key of [...map.keys()]) {
      if (!wanted.has(key) && key.startsWith(msgId + ":")) { map.delete(key); changed = true; }
    }
    if (changed) this._save();
    return changed;
  }
}
