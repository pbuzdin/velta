// Chat info storage-row size cache: uses the core's one-call
// get_chat_storage_bytes aggregation (#1011) via core.getChatStorageBytes and
// caches the result per (accountId, chatId) until relevant message events
// invalidate it. Single-flight per chat; bounded LRU storage (64 chats).
import { LruCache } from "./lru.js";

const cache = new LruCache({ maxItems: 64, maxBytes: Infinity, sizeOf: () => 0 });
const inflight = new Map();
const gens = new Map();
let allGen = 0;

// chatId falsy/0 (e.g. unknown-scope MsgsChanged) or missing accountId clears
// all entries and bumps allGen so in-flight computes do not write stale data.
export function invalidateChatStorageSize(chatId = 0, accountId = null) {
  if (chatId && accountId != null) {
    const key = `${accountId}:${chatId}`;
    cache.delete(key);
    gens.set(key, (gens.get(key) || 0) + 1);
  } else {
    cache.clear();
    allGen++;
  }
}

export async function getChatStorageSize(core, chatId, { onProgress = null, isCurrent = () => true } = {}) {
  const accountId = core.accountId;
  const key = `${accountId}:${chatId}`;
  if (cache.has(key)) return cache.get(key);
  if (inflight.has(key)) return inflight.get(key);

  const g0 = gens.get(key) || 0;
  const a0 = allGen;
  const work = (async () => {
    if (typeof core.getChatStorageBytes === "function") {
      return await core.getChatStorageBytes(chatId, { onProgress, isCurrent });
    }
    // Stubs/cores exposing only getMessages: previous 500-message page walk.
    let total = 0;
    let beforeId = null;
    let hasMore = true;
    while (hasMore) {
      if (!isCurrent()) return total;
      const page = await core.getMessages(chatId, { beforeId, limit: 500 });
      const msgs = page.messages || [];
      for (const m of msgs) total += m.fileSize || 0;
      onProgress?.(total);
      hasMore = !!page.hasMore && msgs.length > 0;
      beforeId = msgs.length ? Math.min(...msgs.map(m => m.id)) : null;
      if (beforeId == null) break;
    }
    return total;
  })();
  inflight.set(key, work);
  try {
    const total = await work;
    if (allGen === a0 && (gens.get(key) || 0) === g0) cache.set(key, total);
    return total;
  } finally {
    inflight.delete(key);
  }
}
