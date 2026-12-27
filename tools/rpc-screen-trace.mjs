// rpc-screen-trace.mjs — deterministic RPC screen tracer for issue #799.
//
// Drives the REAL JsonRpcCore public methods (app/js/rpc-core.js) over a fake
// transport and answers from a scripted fake core in two modes:
//   "new" — implements the #799 aggregate paging methods
//           get_chatlist_page / get_chat_history_page;
//   "old" — answers those two with JSON-RPC error -32601 "Method not found",
//           so the client takes its get_chatlist_entries +
//           get_chatlist_items_by_entries / get_message_ids + get_messages
//           fallbacks (rpc-core.js:1770, 1944).
// The failed probe itself is a round trip, so old-mode counts include it.
//
// Scenarios follow the real call sites:
//   chat-list full load        core.getChatList({})            (app.js:1543)
//   incremental refresh        core.getChatListIds({}) + core.getChatListItems([id])
//                              — the dirty path in app.js:1905-1913, with the
//                              changed chat moved to the top (order dirty)
//   open chat at newest page   core.getMessages(chatId, { limit: 50 })
//                              (chat-view.js:7414 / 1717, task asks for 50)
//   5 older pages              core.getMessages(chatId, { beforeId, limit: 50 })
//                              (chat-view.js:2568 / 7550) — on the same core as
//                              the open above, opening page excluded from stats
//   jump to first unread       core.getFirstUnreadMessageId(chatId) then
//                              core.getMessages(chatId, { aroundId, before: 10,
//                              limit: 60 }) — the chat-open anchor path
//                              (chat-view.js:1073 + 1086)
//
// Bytes are UTF-8 lengths (Buffer.byteLength) of the JSON lines actually sent
// through the fake transport in each direction. JSON.parse ms = median of 20
// repetitions of parsing every response of the scenario, warm pass first.
//
// Run: node tools/rpc-screen-trace.mjs

import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { JsonRpcCore } from "../app/js/rpc-core.js";

export const ACCOUNT = 1;
export const CHAT = 10;
// Fixed epoch seconds so every generated timestamp (and byte count) is stable.
const BASE_TS = 1_767_000_000;

const NOT_FOUND = Object.assign(new Error("Method not found"), { code: -32601 });

/* ---------------- deterministic fake data ---------------- */

// Message shapes follow what _mapMessage reads (rpc-core.js:1045-1129) and
// the existing fixtures (tests/read-tracking.test.mjs:85-86): the variant tag
// is lowercase "message" (serde rename_all camelCase, rpc-core.js:1034-1035).
const PREVIEWS = [
  "Rehearsal moved to 20:00 — bring the stand",
  "Sure, see you at the cafe in ten",
  "Photo of the whiteboard from the sprint review",
  "Can you resend the invoice as a pdf?",
  "Train is delayed again, I will be late",
  "Here are the notes from this morning's call",
  "Lunch on Friday? There is a new ramen place",
  "Deploy is done, monitoring looks clean",
];

function previewOf(i) {
  return PREVIEWS[Math.abs(i) % PREVIEWS.length];
}

// One ChatListItemFetchResult carrying every field the wire sends
// (ChatListItemFetchResult::ChatListItem in
// core/deltachat-jsonrpc/src/api/types/chat_list.rs). The client maps a
// subset (JsonRpcCore._mapChatListItem); isEncrypted is gone since core
// 2.71, and both the 2.70 names and the deprecated ones are sent.
function chatListItem(i) {
  const outgoing = i % 3 === 0;
  const pinned = i === 1 || i === 2;
  return {
    kind: "ChatListItem",
    id: i,
    name: `Contact ${i}`,
    avatarPath: null,
    profileImage: null,
    color: "#8467c7",
    chatType: "Single",
    lastUpdated: BASE_TS * 1000 - i * 60_000,
    summaryText1: "",
    summaryText2: previewOf(i),
    summaryStatus: outgoing ? 26 : i % 17 === 0 ? 10 : 16,
    isGroup: false,
    freshMessageCounter: i % 17 === 0 ? (i % 5) + 1 : 0,
    isSelfTalk: false,
    isDeviceTalk: false,
    isSendingLocation: false,
    isSelfInGroup: false,
    isArchived: false,
    archived: false,
    isPinned: pinned,
    pinned,
    isMuted: i % 23 === 0,
    isContactRequest: false,
    dmChatContact: 100 + i,
    freshness: "Fresh",
    lastMessageType: "Text",
    lastMessageId: i,
  };
}

// A chat-list world: every id's item plus the chatlist order with the
// changed chat (the one that just received a message) moved to the top,
// matching what get_chatlist_entries / get_chatlist_page would answer.
function makeChatWorld(chatCount) {
  const items = {};
  for (let i = 1; i <= chatCount; i++) items[String(i)] = chatListItem(i);
  const changedId = chatCount; // newest message lands on the last chat
  items[String(changedId)] = {
    ...items[String(changedId)],
    freshMessageCounter: 1,
    summaryStatus: 10,
    summaryText2: "This is the message that just arrived",
    lastUpdated: BASE_TS * 1000 + 30_000,
  };
  const rest = [];
  for (let i = 1; i <= chatCount; i++) if (i !== changedId) rest.push(i);
  return { kind: "chats", chatCount, items, changedId, order: [changedId, ...rest] };
}

// One MessageObject carrying every field the wire sends
// (core/deltachat-jsonrpc/src/api/types/message.rs), nested ContactObject
// included. The variant tag arrives lowercase ("message",
// JsonRpcCore._mapLoaded). Text messages only: the file, media and webxdc
// fields are null / 0 exactly as the core sends them for text.
function coreMessage(world, id) {
  const n = world.count;
  const outgoing = id % 2 === 0;
  const fresh = id > n - 500; // the last 500 are InFresh (10), rest InSeen (16)
  const ts = BASE_TS - (n - id) * 120;
  const fromId = outgoing ? 1 : 42;
  return {
    kind: "message",
    id,
    chatId: world.chatId,
    fromId,
    quote: null,
    parentId: null,
    text: previewOf(id),
    isEdited: false,
    hasLocation: false,
    hasHtml: false,
    viewType: "Text",
    state: outgoing ? 26 : fresh ? 10 : 16,
    error: null,
    sentVia: null,
    timestamp: ts,
    sortTimestamp: ts,
    receivedTimestamp: outgoing ? 0 : ts,
    hasDeviatingTimestamp: false,
    subject: "",
    isInfo: false,
    isForwarded: false,
    isBot: false,
    isFromVelta: false,
    systemMessageType: "Unknown",
    infoContactId: null,
    duration: 0,
    dimensionsHeight: 0,
    dimensionsWidth: 0,
    overrideSenderName: null,
    sender: {
      id: fromId,
      address: outgoing ? "me@example.org" : "contact42@example.org",
      color: outgoing ? "#5aa2e6" : "#c76c4a",
      authName: outgoing ? "Me" : "Contact 42",
      status: "",
      displayName: outgoing ? "Me" : "Contact 42",
      name: "",
      profileImage: null,
      isBlocked: false,
      lastSeen: 0,
      freshness: "Fresh",
      isBot: false,
    },
    file: null,
    fileMime: null,
    fileBytes: 0,
    fileName: null,
    webxdcHref: null,
    downloadState: "Done",
    originalMsgId: null,
    savedMessageId: null,
    isPinned: false,
    reactions: null,
    vcardContact: null,
  };
}

// A message world: the id list (the get_message_ids answer) plus messages
// materialized on demand — only pages are ever sent over the wire.
function makeMessageWorld(count, chatId = CHAT) {
  const ids = new Array(count);
  for (let i = 0; i < count; i++) ids[i] = i + 1;
  return { kind: "messages", chatId, count, ids, firstUnread: count - 500 };
}

/* ---------------- scripted fake core ---------------- */

// Window math mirrors the client's pageBounds (app/js/format.js:11-30) so the
// new-mode aggregate returns exactly the window the fallback slices locally.
function pageWindow(world, { beforeId = null, afterId = null, aroundId = null, before = 10, limit = 40 } = {}) {
  const ids = world.ids;
  const n = ids.length;
  if (aroundId != null) {
    const idx = ids.indexOf(aroundId);
    if (idx >= 0) {
      const end = Math.min(n, Math.max(0, idx - before) + limit);
      return { start: Math.max(0, end - limit), end };
    }
  } else if (afterId != null) {
    const idx = ids.indexOf(afterId);
    if (idx < 0) return { start: n, end: n };
    return { start: idx + 1, end: Math.min(n, idx + 1 + limit) };
  }
  let end = n;
  if (beforeId != null) {
    const idx = ids.indexOf(beforeId);
    if (idx >= 0) end = idx;
  }
  return { start: Math.max(0, end - limit), end };
}

function makeHandlers(mode, world) {
  const old = mode === "old";
  const h = {
    // get_chatlist_entries(account_id, list_flags, query, contact_id)
    // (client call rpc-core.js:1691)
    get_chatlist_entries: ([accountId, listFlags]) => {
      if (accountId !== ACCOUNT) throw new Error(`unexpected account ${accountId}`);
      return world.order;
    },
    // get_chatlist_items_by_entries(account_id, ids) (rpc-core.js:1724)
    get_chatlist_items_by_entries: ([accountId, ids]) =>
      Object.fromEntries(ids.map(id => [String(id), world.items[String(id)]])),
  };
  if (world.kind === "chats") {
    // get_chatlist_page(account_id, list_flags, query, contact_id)
    // (client call rpc-core.js:1758-1760)
    h.get_chatlist_page = () => {
      if (old) throw NOT_FOUND;
      return { ids: world.order, items: world.items };
    };
  } else {
    h.get_first_unread_message_of_chat = ([accountId, chatId]) => world.firstUnread;
    // get_message_ids(account_id, chat_id, from_id, further) (rpc-core.js:1846)
    h.get_message_ids = () => world.ids;
    // get_messages(account_id, ids) -> { "id": MessageLoadResult } (rpc-core.js:1913)
    h.get_messages = ([accountId, ids]) =>
      Object.fromEntries(ids.map(id => [String(id), coreMessage(world, id)]));
    // get_chat_history_page(account_id, chat_id, before_id, after_id,
    // around_id, from_id, before, limit) (client call rpc-core.js:1932-1935)
    h.get_chat_history_page = ([accountId, chatId, beforeId, afterId, aroundId, fromId, before, limit]) => {
      if (old) throw NOT_FOUND;
      const { start, end } = pageWindow(world, { beforeId, afterId, aroundId, before, limit });
      const ids = world.ids.slice(start, end);
      return {
        ids,
        messages: Object.fromEntries(ids.map(id => [String(id), coreMessage(world, id)])),
        hasOlder: start > 0,
        hasNewer: end < world.count,
      };
    };
  }
  return h;
}

// The fake transport records every outgoing line and answers synchronously
// from the scripted handlers (same pattern as tests/rpc-perf.test.mjs:11-27,
// but keeps the raw lines so bytes can be counted). A synchronous answer is
// safe: _callWithTimeout registers the pending entry before transport.send
// (rpc-core.js:496-498), and _onLine resolves it (rpc-core.js:423-434).
function makeTransport(mode, world) {
  const handlers = makeHandlers(mode, world);
  const requests = []; // { method, bytes }
  const responses = []; // { method, bytes, text }
  const receiver = { fn: null };
  return {
    requests,
    responses,
    setReceiver(fn) { receiver.fn = fn; },
    send(line) {
      const req = JSON.parse(line);
      requests.push({ method: req.method, bytes: Buffer.byteLength(line, "utf8") });
      let text;
      try {
        const result = handlers[req.method](req.params ?? []);
        text = JSON.stringify({ jsonrpc: "2.0", id: req.id, result });
      } catch (error) {
        if (!error || error.code !== NOT_FOUND.code) throw error;
        text = JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: NOT_FOUND.code, message: NOT_FOUND.message } });
      }
      responses.push({ method: req.method, bytes: Buffer.byteLength(text, "utf8"), text });
      receiver.fn(text);
    },
    // Drop the recorded traffic without touching core state (used to exclude
    // a warm-up phase from the stats, e.g. the page the "5 older pages"
    // scenario loads "from").
    resetMetrics() {
      requests.length = 0;
      responses.length = 0;
    },
  };
}

/* ---------------- drivers (real public client methods) ---------------- */

const drivers = {
  // a — full chat-list load (app.js:1543).
  async chatListFull({ core }) {
    const chats = await core.getChatList({});
    if (!chats.length) throw new Error("chat list came back empty");
    return { chats: chats.length };
  },
  // d — incremental chat-list refresh, 1 changed chat that moved to the top:
  // the dirty-order path in app.js:1905-1913 (getChatListIds + getChatListItems
  // for the changed ids only). Public methods; no get_chatlist_page involved.
  async chatListRefresh({ core, world }) {
    const ids = await core.getChatListIds({});
    const fetched = await core.getChatListItems([world.changedId]);
    if (ids[0] !== world.changedId) throw new Error("changed chat not at the top");
    if (!fetched.get(world.changedId)) throw new Error("changed chat item missing");
    return { ids: ids.length, changed: fetched.size };
  },
  // b — open a chat at its newest page, 50 messages (chat-view.js:7414/1717
  // pattern; the task asks for 50 rather than the UI's 40).
  async chatOpenNewest({ core, world }) {
    const page = await core.getMessages(world.chatId, { limit: 50 });
    if (page.messages.length !== 50) throw new Error(`expected 50 messages, got ${page.messages.length}`);
    if (!page.hasMore || page.hasNewer) throw new Error("newest page must be hasMore=true hasNewer=false");
    return { messages: page.messages.length, hasMore: page.hasMore, hasNewer: page.hasNewer };
  },
  // c — load 5 older pages from the newest one: same core, so the old mode
  // still holds the warm id cache from the open (its real cost profile).
  // The opening page is a warm-up and excluded from the stats.
  async chatOlderPages({ core, world, transport }) {
    let page = await core.getMessages(world.chatId, { limit: 50 });
    transport.resetMetrics();
    let loaded = 0;
    for (let i = 0; i < 5; i++) {
      page = await core.getMessages(world.chatId, { beforeId: page.messages[0].id, limit: 50 });
      if (page.messages.length !== 50) throw new Error(`page ${i + 1} short: ${page.messages.length}`);
      loaded += page.messages.length;
    }
    return { loaded };
  },
  // e — jump to the first unread message: the chat-open anchor flow
  // (chat-view.js:1073 getFirstUnreadMessageId, then :1086 getMessages with
  // { aroundId, before: 10, limit: 60 }).
  async chatJumpUnread({ core, world }) {
    const anchor = await core.getFirstUnreadMessageId(world.chatId);
    const page = await core.getMessages(world.chatId, anchor != null ? { aroundId: anchor, before: 10, limit: 60 } : { limit: 60 });
    if (anchor != null && !page.messages.some(m => m.id === anchor)) {
      throw new Error(`anchor ${anchor} not in the returned window`);
    }
    return { anchor, messages: page.messages.length };
  },
};

/* ---------------- measurement ---------------- */

// JsonRpcCore over the fake transport, wired like the existing tests
// (tests/rpc-perf.test.mjs:18-23): entry account set, backstop shortened so
// answered calls leave no 30 s timer alive.
function makeCore(transport) {
  const core = new JsonRpcCore(transport);
  core.accountId = ACCOUNT;
  core._call = (m, ...p) => core._callWithTimeout(150, m, ...p);
  transport.setReceiver(core._onLine);
  return core;
}

async function runScenario({ mode, world, driver }) {
  const transport = makeTransport(mode, world);
  const core = makeCore(transport);
  const detail = await drivers[driver]({ core, world, transport });
  const perMethod = {};
  let requestBytes = 0;
  let responseBytes = 0;
  let largest = null;
  for (const r of transport.requests) {
    perMethod[r.method] = (perMethod[r.method] || 0) + 1;
    requestBytes += r.bytes;
  }
  for (const r of transport.responses) {
    responseBytes += r.bytes;
    if (!largest || r.bytes > largest.bytes) largest = { bytes: r.bytes, method: r.method };
  }
  return {
    roundTrips: transport.requests.length,
    perMethod,
    requestBytes,
    responseBytes,
    largest,
    responses: transport.responses.map(r => r.text),
    detail,
  };
}

// Median over `reps` passes of JSON.parse across every response text
// (one warm pass first); each pass parses all responses once.
function measureParseMs(texts, reps = 20) {
  const parseAll = () => { for (const t of texts) JSON.parse(t); };
  parseAll();
  const times = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    parseAll();
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  const mid = reps / 2;
  return (times[mid - 1] + times[mid]) / 2;
}

/* ---------------- report ---------------- */

const num = n => n.toLocaleString("en-US");
const perMethodText = perMethod =>
  Object.entries(perMethod).map(([m, n]) => `${m} x${n}`).join(", ");

const SCENARIOS = [
  { name: "chat list full load, 200 chats", world: makeChatWorld(200), driver: "chatListFull" },
  { name: "chat list full load, 5000 chats", world: makeChatWorld(5000), driver: "chatListFull" },
  { name: "refresh, 1 changed chat (5000)", world: makeChatWorld(5000), driver: "chatListRefresh" },
  { name: "open chat, newest 50 of 50000", world: makeMessageWorld(50_000), driver: "chatOpenNewest" },
  { name: "5 older pages x50 (50000)", world: makeMessageWorld(50_000), driver: "chatOlderPages" },
  { name: "jump to first unread (50000)", world: makeMessageWorld(50_000), driver: "chatJumpUnread" },
];

function printTable(rows) {
  const header = ["scenario", "mode", "round trips", "calls per method", "request bytes", "response bytes", "JSON.parse ms (median of 20)", "largest response"];
  const cells = rows.map(r => [
    r.name,
    r.mode,
    String(r.roundTrips),
    perMethodText(r.perMethod),
    num(r.requestBytes),
    num(r.responseBytes),
    r.parseMs.toFixed(3),
    `${num(r.largest.bytes)} (${r.largest.method})`,
  ]);
  const width = header.map((h, i) => Math.max(h.length, ...cells.map(c => c[i].length)));
  const l = (s, w) => s.padEnd(w);
  const rgt = (s, w) => s.padStart(w);
  const align = [l, l, rgt, l, rgt, rgt, rgt, l];
  console.log(header.map((h, i) => align[i](h, width[i])).join(" | "));
  console.log(width.map(w => "-".repeat(w)).join("-+-"));
  for (const c of cells) console.log(c.map((s, i) => align[i](s, width[i])).join(" | "));
}

async function main() {
  const rows = [];
  for (const s of SCENARIOS) {
    for (const mode of ["new", "old"]) {
      const m = await runScenario({ mode, world: s.world, driver: s.driver });
      const parseMs = measureParseMs(m.responses, 20);
      rows.push({ name: s.name, mode, ...m, parseMs });
    }
  }
  console.log("RPC screen trace — real JsonRpcCore over a scripted fake core (issue #799)");
  console.log(`node ${process.version}; fixed deterministic data; bytes = UTF-8 length of the JSON lines through the fake transport`);
  console.log(`modes: new = get_chatlist_page / get_chat_history_page implemented; old = both answer -32601 "Method not found" (the probe round trip is counted)`);
  console.log("");
  printTable(rows);
  console.log("");
  console.log("scenario notes:");
  console.log("- full load drives core.getChatList({}) (app.js:1543; rpc-core.js:1737).");
  console.log("- refresh drives the incremental dirty path: core.getChatListIds({}) + core.getChatListItems([changedId]) (app.js:1905-1913) — no get_chatlist_page in either mode; the changed chat moved to the top (order dirty).");
  console.log("- open/newest drives core.getMessages(chatId, { limit: 50 }) (chat-view.js:7414/1717).");
  console.log("- older pages drives 5 x core.getMessages(chatId, { beforeId, limit: 50 }) (chat-view.js:2568/7550) on the same core as the open, opening page excluded (old mode: id cache warm from the open).");
  console.log("- jump drives core.getFirstUnreadMessageId(chatId) then core.getMessages(chatId, { aroundId, before: 10, limit: 60 }) (chat-view.js:1073+1086).");
  console.log("- all fake data is plain text messages (no service notices), so _hydrateServicePeople issues no extra round trip in any scenario.");
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();

// Engine pieces, exported for tests/rpc-screen-trace.test.mjs.
export { makeChatWorld, makeMessageWorld, runScenario, measureParseMs };
