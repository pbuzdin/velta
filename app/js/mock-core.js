// mock-core.js — simulates the deltachat-rpc-server JSON-RPC API (chatmail core).
// Swap `MockCore` for a real stdio/WebSocket transport speaking the same
// method names (get_all_accounts, get_chatlist_entries, get_message_ids, ...)
// to run against the real core.

import { pageBounds } from "./format.js";
import { normalizeChatRef } from "./chat-refs.js";
import { qrSvg } from "./qr-encode.js";
import { VELTA_WELCOME } from "./velta-strings.js";

// Demo OpenPGP-style fingerprint (40 hex) per address: stable, so the
// @mention codes (docs/mentions.md) and avatar tiles are deterministic.
export function mockFingerprint(addr) {
  let h = 2166136261 >>> 0, out = "";
  for (let r = 0; out.length < 40; r++) {
    for (const ch of `${r}:${addr}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
    out += h.toString(16).toUpperCase().padStart(8, "0");
  }
  return out.slice(0, 40);
}

// #1161: same formula as core's chat_ref_hex (first 4 bytes of
// SHA-256("velta-chat-ref:" + grpid)) via WebCrypto.
export async function mockChatRefHex(grpid) {
  if (!grpid) return "";
  const buf = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode("velta-chat-ref:" + grpid));
  return [...new Uint8Array(buf)].slice(0, 4).map(b => b.toString(16).padStart(2, "0")).join("");
}

const CONTACTS = [
  { id: 2, name: "Ada Byron", addr: "ada@nine.testrun.org", color: "#c6853f", online: true, verified: true, avatar: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%23c6853f'/%3E%3Cstop offset='1' stop-color='%23c65a8e'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' fill='url(%23g)'/%3E%3Ccircle cx='32' cy='24' r='11' fill='%23fff' opacity='.92'/%3E%3Cpath d='M12 56c2-12 10-17 20-17s18 5 20 17z' fill='%23fff' opacity='.92'/%3E%3C/svg%3E" },
  { id: 3, name: "Kenji Sato", addr: "kenji@nine.testrun.org", color: "#3f8fc6", online: false, lastSeen: Date.now() - 32 * 60000, verified: false, avatar: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%2311998e'/%3E%3Cstop offset='1' stop-color='%2338ef7d'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' fill='url(%23g)'/%3E%3Ccircle cx='32' cy='24' r='11' fill='%23fff' opacity='.92'/%3E%3Cpath d='M12 56c2-12 10-17 20-17s18 5 20 17z' fill='%23fff' opacity='.92'/%3E%3C/svg%3E" },
  { id: 4, name: "Mara Voss", addr: "mara@nine.testrun.org", color: "#6a5acd", online: true, verified: true },
  { id: 5, name: "Tariq Aziz", addr: "tariq@nine.testrun.org", color: "#4fae4f", online: false, lastSeen: Date.now() - 5 * 3600000, verified: false },
  { id: 6, name: "Lena Fischer", addr: "lena@nine.testrun.org", color: "#c65a8e", online: true, verified: false },
  { id: 7, name: "Delta Bot", addr: "bot@nine.testrun.org", color: "#7d8a99", online: true, verified: true, bot: true },
];

const LOREM = [
  "hey! did you see the new chatmail relay release?",
  "Yes!! message delivery is basically instant now 🚀",
  "Can you forward me the design doc when you get a chance?",
  "On my way, give me 10 minutes",
  "The nice thing is it's just email underneath — no phone number needed",
  "Exactly. Any SMTP server works, but chatmail relays are way faster",
  "lunch later? there's a new place near the office",
  "sure, 12:30 works for me",
  "I tested the webxdc app you sent, works flawlessly offline",
  "Check out this photo from the weekend hike",
  "voice messages on the train are a lifesaver honestly",
  "The group is getting big — should we pin the roadmap?",
  "Good idea, done 📌",
  "remember: everything here is end-to-end encrypted by default 🔒",
  "I sent the file, it's about 4 MB",
  "got it, thanks!",
  "see you tomorrow then 👋",
  "Haha that's perfect 😂",
  "Let me know when the APK build finishes",
  "CI passed, merging now ✅",
  "btw the sticker pack you made is amazing",
  "Ok final answer: we ship on Friday",
  "Can't believe how fast the sync is across devices now",
  "Multi-device just works — same account everywhere via relays",
];

// Demo images as inline SVG data URIs (#74): the chat view puts filePath
// straight into an <img src>, so the old bare CSS `linear-gradient(...)`
// strings rendered as broken images. Same color pairs, encoded like
// GROUP_AVATARS (data:image/svg+xml, %23 for #, single quotes inside).
const demoImg = (a, b) =>
  `data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 640 480'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%23${a}'/%3E%3Cstop offset='1' stop-color='%23${b}'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='640' height='480' fill='url(%23g)'/%3E%3C/svg%3E`;
const IMG_GRADIENTS = [
  demoImg("e96443", "904e95"),
  demoImg("396afc", "2948ff"),
  demoImg("11998e", "38ef7d"),
  demoImg("fc4a1a", "f7b733"),
  demoImg("8e2de2", "4a00e0"),
];

const REACTION_SET = ["👍", "❤️", "😂", "🎉", "😮", "👏"];

// Demo profile images (inline SVG data URIs) so the browser demo exercises
// the photo-avatar path — image avatars, not just initials tiles.
const GROUP_AVATARS = {
  13: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%23e96443'/%3E%3Cstop offset='1' stop-color='%23904e95'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' fill='url(%23g)'/%3E%3Cpath d='M14 40 10 54h14zM50 40l4 14H40zM32 16 18 44h28z' fill='%23fff' opacity='.92'/%3E%3Cpath d='M32 16l-7 14h14z' fill='%23fff' opacity='.55'/%3E%3C/svg%3E",
  15: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0' stop-color='%23396afc'/%3E%3Cstop offset='1' stop-color='%232948ff'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='64' height='64' fill='url(%23g)'/%3E%3Cpath d='M24 22 12 32l12 10M40 22l12 10-12 10' fill='none' stroke='%23fff' stroke-width='5' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E",
};

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ADMIN_GROUPS_DISABLED (#177): admin groups are archived since core 2.71.0;
// the demo shows every group as an ordinary group, like rpc-core.
const MOCK_ADMIN_GROUPS = false;

export class MockCore extends EventTarget {
  constructor() {
    super();
    this._wxdcUpdates = new Map(); // msgId -> status-update rows (demo group call)
    const rnd = mulberry32(20260808);
    this.rnd = rnd;
    // Delay before a 1:1 peer's MDN arrives (#59); tests shorten it.
    this.mdnDelay = () => 2600 + Math.random() * 4000;
    // The account-isolation contract (rpc-core.js) is keyed on these; the
    // mock must expose the same surface or guards like
    // `chatListInFlight?.epoch === epoch` misbehave (undefined === undefined).
    this.accountId = 1;
    this.accountEpoch = 0;
    // Fresh-mode: unconfigured demo account so the splash onboarding shows.
    if (typeof localStorage !== "undefined" && localStorage.getItem("velta-mock-fresh")) {
      this.account = {
        id: 1, addr: "not configured", displayName: "New account",
        color: "#5aa2e6", bio: "", relay: "", configured: false,
      };
    } else {
      this.account = {
        id: 1, addr: "you@nine.testrun.org", displayName: "You",
        color: "#5aa2e6", bio: "Velta user",
        relay: "nine.testrun.org",
        // A custom profile pic so the drawer avatar and the self sheet
        // exercise the photo path in demo mode.
        avatar: "data:image/svg+xml," + encodeURIComponent("<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='#5aa2e6'/><stop offset='1' stop-color='#7d6ee0'/></linearGradient></defs><rect width='64' height='64' fill='url(#g)'/><circle cx='32' cy='24' r='11' fill='#fff'/><path d='M12 56c2-12 10-17 20-17s18 5 20 17z' fill='#fff'/></svg>"),
      };
    }
    // Demo relay set for the Relays modal (issue #11 slices: demotion +
    // stale-transport hint are demoable without a real multi-relay account).
    this.relayDomains = this.account.relay ? [this.account.relay, "chat.vim.wtf"] : [];
    this.pausedRelays = []; // Velta #24 (#189): relays paused via the Relays modal
    this.contacts = CONTACTS;
    this._extraMembers = {}; // chatId → contact ids added via addChatMembers
    this._leftChats = new Set(); // chat ids the demo user has left
    this.msgSeq = 0;
    this._buildChats();
    this._simulateIncoming();
  }

  _emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  _buildChats() {
    const rnd = this.rnd;
    const now = Date.now();
    const mk = (over) => Object.assign({
      id: 0, name: "", kind: "single", contactId: null, memberCount: 0,
      pinned: false, muted: false, archived: false, verified: false,
      unread: 0, draft: null, encrypted: true, messages: [],
    }, over);

    this.chats = [
      mk({ id: 10, kind: "saved", name: "Saved Messages" }),
      mk({ id: 11, kind: "device", name: "Device Messages" }),
      mk({ id: 12, name: "Ada Byron", contactId: 2, pinned: true, verified: true, unread: 2 }),
      mk({ id: 13, name: "Weekend Crew 🏕", kind: "group", memberCount: 6, pinned: true, unread: 14, avatar: GROUP_AVATARS[13] }),
      mk({ id: 14, name: "Kenji Sato", contactId: 3, muted: true, unread: 5 }),
      mk({ id: 15, name: "Velta Devs", kind: "group", memberCount: 23, unread: 180, avatar: GROUP_AVATARS[15] }),
      mk({ id: 16, name: "Mara Voss", contactId: 4 }),
      mk({ id: 17, name: "News · Delta Chat", kind: "channel", chatType: "InBroadcast", canPost: false, memberCount: 12800, muted: true, unread: 31 }),
      mk({ id: 18, name: "Tariq Aziz", contactId: 5, archived: true }),
      mk({ id: 19, name: "Lena Fischer", contactId: 6, encrypted: false }),
      mk({ id: 20, name: "Family", kind: "group", memberCount: 4, archived: true }),
      mk({ id: 21, kind: "deaddrop", name: "Contact Requests", unread: 1 }),
      // A 1:1 bot chat so the #57 "Bots" category has a demo entry.
      mk({ id: 22, name: "Delta Bot", contactId: 7, muted: true }),
    ];

    for (const chat of this.chats) {
      if (chat.kind === "group") chat.grpid = "mock-grpid-" + chat.id;
    }

    // Per-chat message history. Chat 15 gets a huge history to showcase
    // the virtual scroller; others get a couple of screens worth.
    for (const chat of this.chats) {
      if (chat.kind === "deaddrop") {
        chat.messages = [this._mkMsg(chat, { from: 7, text: "unknown.sender@example.org wants to chat. Accept to move this to your chats.", ts: now - 3600e3 })];
        continue;
      }
      const count = chat.id === 15 ? 2400 : chat.id === 13 ? 240 : 36 + Math.floor(rnd() * 30);
      const span = chat.id === 15 ? 45 : 14; // days
      for (let i = 0; i < count; i++) {
        const ts = now - (rnd() * span * 86400e3);
        chat.messages.push(this._randomMsg(chat, ts));
      }
      chat.messages.sort((a, b) => a.ts - b.ts);
    }
    // The demo unread counters become per-message flags on the newest
    // incoming messages, so opening a chat lands on its first unread one.
    for (const chat of this.chats) {
      let left = chat.unread;
      for (let i = chat.messages.length - 1; i >= 0 && left > 0; i--) {
        const m = chat.messages[i];
        if (m.from !== 1 && m.kind !== "service") { m.unread = true; left--; }
      }
      chat.unread -= left;
    }
    // @mention demo (docs/mentions.md): coded mentions in and out, one of me.
    {
      const crew = this.chats.find(c => c.id === 13);
      const code = id => mockFingerprint(this.contacts.find(c => c.id === id).addr).slice(0, 4);
      crew.messages.push(
        this._mkMsg(crew, { from: 2, text: `@Kenji Sato (${code(3)}) can you bring the tent? @You are you in for Saturday?`, ts: now - 50e3 }),
        this._mkMsg(crew, { from: 1, text: `Count me in, @Ada Byron (${code(2)}) 🏕`, ts: now - 40e3 }),
      );
    }
    // Weekend Crew ships with disappearing messages on, so the info sheet
    // shows the row populated in demo mode.
    this.chats.find(c => c.id === 13).ephemeralTimer = 7 * 24 * 60 * 60;

    // A couple of concrete messages in the saved chat
    this.chats[0].messages = [
      this._mkMsg(this.chats[0], { from: 1, text: "Wi-Fi password: delta-2026!", ts: now - 86400e3 * 2, starred: true }),
      this._mkMsg(this.chats[0], { from: 1, text: "Ideas for the weekend:\n1. hike\n2. build a webxdc game\n3. sleep", ts: now - 86400e3 }),
    ];
    this.chats[1].messages = [
      this._mkMsg(this.chats[1], { kind: "service", text: "Messages are end-to-end encrypted.", ts: now - 86400e3 * 3 }),
      // What a freshly configured account shows (velta-strings.js).
      this._mkMsg(this.chats[1], { from: 2, text: VELTA_WELCOME, ts: now - 86400e3 * 3 + 60e3 }),
    ];
    // Read-more demo pair in the pinned 1:1 chat: a truncated original
    // (stored body exists → button) and a forwarded copy of a truncated
    // message (marker copied, no stored body → button must NOT render).
    // Reply-thread fixture: the trip plan (outgoing) and the edited one
    // (incoming) carry real quote ids, so both sides show the "N replies"
    // count and the round thread button (contrast + screenshots).
    const tripFullBody = "Trip plan: we take the morning train at 09:15, meet at platform 3, and bring the packing list, rain jackets, maps, tickets, chargers and snacks for the whole week.";
    const tripPlan = this._mkMsg(this.chats[2], { from: 1, text: "Trip plan: we take the morning train, and the long footer with the packing list got cut [...]", textTruncated: true, ts: now - 120e3, hasHtml: true });
    this._fullBodies = new Map([[tripPlan.id, tripFullBody]]);
    const editedHers = this._mkMsg(this.chats[2], { from: 2, fromVelta: true, edited: true, text: "Edited on her side", ts: now - 100e3, quote: { id: tripPlan.id, text: "Trip plan: the morning train", fromContact: { name: "You" } } });
    this.chats[2].messages.push(
      tripPlan,
      // Contrast fixtures (scripts/e2e-contrast.mjs): every dim in-bubble
      // label on both sides — forwarded, quoted, edited, reactions.
      this._mkMsg(this.chats[2], { from: 1, fwdFrom: "Ada Byron", text: "Forwarded from my side", ts: now - 110e3 }),
      editedHers,
      this._mkMsg(this.chats[2], { from: 1, edited: true, text: "Edited reply on mine", ts: now - 90e3, quote: { id: editedHers.id, text: "Edited on her side", fromContact: { name: "Ada Byron" } },
        reactions: [{ emoji: "👍", count: 2, mine: true }, { emoji: "🎉", count: 1, mine: false }] }),
      this._mkMsg(this.chats[2], { from: 2, fromVelta: true, text: "Reactions on hers", ts: now - 80e3, reactions: [{ emoji: "❤️", count: 1, mine: false }, { emoji: "👍", count: 1, mine: true }] }),
      this._mkMsg(this.chats[2], { from: 2, fwdFrom: "Pavel", text: "Forwarded — the original mail this was cut from lives on another device [...]", ts: now - 60e3, hasHtml: false }),
      // An HTML mail: simplified text in the bubble, formatted original behind
      // "Show Full Message…" — exercises the srcdoc iframe path with real markup.
      this._mkMsg(this.chats[2], { from: 2, text: "Release notes newsletter — open for the formatted table", ts: now - 30e3, hasHtml: true,
        html: "<html><head><style>body{font-family:system-ui;margin:16px;background:#14141c;color:#f2f2f5}h2{margin-top:0}td,th{border:1px solid #4a4f62;padding:6px 10px}</style></head><body><h2>Velta Release Notes</h2><table><tr><th>Version</th><th>Highlight</th></tr><tr><td>1.4.11</td><td>Auto-reconnect, browser CSP, shimmer, Show Full Message</td></tr><tr><td>1.4.10</td><td>Touch-safe drawer toggle</td></tr></table><p>The formatted original mail — the bubble shows only the simplified text.</p></body></html>" }),
    );
    // A webxdc app card: opens in the app (Tauri webxdc.localhost handler);
    // in a plain browser the manager explains instead of opening a dead frame.
    this.chats[2].messages.push(
      this._mkMsg(this.chats[2], { from: 2, viewtype: "webxdc", fileName: "poll.xdc", text: "", ts: now - 15e3 }),
    );
    this.chats[2].messages.sort((a, b) => a.ts - b.ts);
    // A live Velta group call (docs/agents/group-calls.md) in Weekend Crew:
    // the trusted built-in app (readWebxdcArchive serves its real bytes, so
    // the hash check passes), started by Mara, Kenji already in.
    const crew = this.chats.find((c) => c.id === 13);
    if (crew) {
      const gc = this._mkMsg(crew, { from: 4, viewtype: "webxdc", fileName: "group-call.xdc", text: "", ts: now - 5e3 });
      crew.messages.push(gc);
      crew.messages.sort((a, b) => a.ts - b.ts);
      const t = Date.now();
      const vc = (x) => ({ payload: { veltaCall: { vgc: 1, ...x } } });
      this._wxdcUpdates.set(gc.id, [
        { ...vc({ t: "meta", from: "mara@demo", sid: "meta", ts: t - 60e3, title: "Saturday hike plan", creatorName: "Mara Voss" }), document: "Saturday hike plan", serial: 1 },
        { ...vc({ t: "join", from: "mara@demo", sid: "m1", name: "Mara Voss", at: t - 55e3, ts: t - 55e3, rt: false }), serial: 2 },
        { ...vc({ t: "join", from: "kenji@demo", sid: "k1", name: "Kenji Sato", at: t - 30e3, ts: t - 30e3, rt: false }), serial: 3 },
      ]);
      this.groupCallMsgId = gc.id;
      // Demo/e2e: the others hang up (scripts/e2e-group-call-chat.mjs).
      if (typeof window !== "undefined") window.addEventListener("velta-demo-end-call", () => {
        for (const [from, sid] of [["mara@demo", "m1"], ["kenji@demo", "k1"]]) {
          this.sendWebxdcStatusUpdate(gc.id, JSON.stringify(vc({ t: "leave", from, sid, ts: Date.now() })), "");
        }
      });
    }

    // Bot chatter in Velta Devs (Delta Bot, contact 7 carries bot: true) —
    // showcases the bubble bot chip and the command chips together.
    const devs = this.chats.find(c => c.id === 15);
    if (devs) {
      devs.messages.push(
        this._mkMsg(devs, { from: 7, text: "Nightly build finished: all platforms green, APK and installers are on the release page.", ts: now - 45e3 }),
        this._mkMsg(devs, { from: 7, text: "Ask me /latest for the newest tag or /coverage for today's test report.", ts: now - 40e3 }),
      );
      devs.messages.sort((a, b) => a.ts - b.ts);
    }

    // A past call in the Ada chat (issue #8): renders as a Velta call card.
    const ada = this.chats.find(c => c.id === 12);
    if (ada) {
      ada.messages.push(this._mkMsg(ada, { from: 2, viewtype: "call", text: "", callDuration: 134, ts: now - 900e3 }));
      ada.messages.sort((a, b) => a.ts - b.ts);
    }
  }

  _randomMsg(chat, ts) {
    const rnd = this.rnd;
    const others = this.contacts.filter(c => !c.bot);
    const isOut = chat.kind === "channel" ? false : rnd() < 0.45;
    const from = isOut ? 1 : chat.contactId || others[Math.floor(rnd() * others.length)].id;
    const roll = rnd();
    const base = { from, ts };
    if (roll < 0.06) return this._mkMsg(chat, { ...base, viewtype: "image", text: rnd() < 0.6 ? LOREM[Math.floor(rnd() * LOREM.length)] : "", img: IMG_GRADIENTS[Math.floor(rnd() * IMG_GRADIENTS.length)] });
    if (roll < 0.09) return this._mkMsg(chat, { ...base, viewtype: "file", fileName: ["roadmap.pdf", "release-notes.md", "photo-pack.zip", "budget.ods"][Math.floor(rnd() * 4)], fileSize: 120e3 + Math.floor(rnd() * 8e6) });
    if (roll < 0.12) return this._mkMsg(chat, { ...base, viewtype: "voice", duration: 4 + Math.floor(rnd() * 48) });
    const m = this._mkMsg(chat, { ...base, text: LOREM[Math.floor(rnd() * LOREM.length)] });
    if (rnd() < 0.07 && chat.messages.length > 2) {
      const q = chat.messages[Math.floor(rnd() * chat.messages.length)];
      if (q && q.viewtype === "text") m.quote = { id: q.id, from: q.from, text: q.text };
    }
    if (rnd() < 0.08) {
      const n = 1 + Math.floor(rnd() * 2);
      m.reactions = [];
      for (let i = 0; i < n; i++) m.reactions.push({ emoji: REACTION_SET[Math.floor(rnd() * REACTION_SET.length)], count: 1 + Math.floor(rnd() * 4), mine: rnd() < 0.3 });
    }
    return m;
  }

  _mkMsg(chat, over) {
    const m = Object.assign({
      id: ++this.msgSeq,
      chatId: chat.id,
      kind: "msg",
      viewtype: "text",
      from: 1,
      text: "",
      ts: Date.now(),
      state: "read",
      starred: false,
      edited: false,
      quote: null,
      reactions: null,
      fwdFrom: null,
      textTruncated: false,
    }, over);
    // Own demo messages rest at "delivered" (single check) like the real
    // core before any MDN; incoming default to seen. A 1:1 peer demonstrably
    // read the fixture history, so those own messages default to "read"
    // (#59). Explicit state always wins (#53).
    if (over.state === undefined && m.from === 1) {
      m.state = chat.kind === "single" ? "read" : "delivered";
    }
    if (m.viewtype === "voice") {
      const r = mulberry32(m.id);
      m.wave = Array.from({ length: 32 }, () => 4 + Math.floor(r() * 22));
    }
    if (m.viewtype === "image") {
      // Deterministic pseudo-dimensions + file plumbing so the chat view's
      // image placeholder exercises the exact-aspect path (same as the real
      // core provides via dimensions_width/height).
      const r = mulberry32(m.id);
      m.dimensionsWidth = 640 + Math.floor(r() * 1920);
      m.dimensionsHeight = 480 + Math.floor(r() * 960);
      if (m.img) {
        m.filePath = m.img;
        m.downloadState = "Done";
        m.fileSize = 80e3 + Math.floor(r() * 3e6);
      }
    }
    return m;
  }

  _simulateIncoming() {
    // Live-feel: an incoming message every ~25s on the devs chat
    this._simTimer = setInterval(() => {
      const chat = this.chats.find(c => c.id === 13);
      const from = [2, 4, 6][Math.floor(Math.random() * 3)];
      const m = this._mkMsg(chat, { from, text: LOREM[Math.floor(Math.random() * LOREM.length)], ts: Date.now(), state: "received" });
      chat.messages.push(m);
      this._msgIndex = null;
      m.unread = true;
      chat.unread++;
      this._emit("incoming-msg", { chatId: chat.id, msg: this._decorate(m) });
    }, 25000);
  }

  // ---- JSON-RPC-shaped async API ----
  async getAccount() { return structuredClone(this.account); }
  async setDisplayName(name) {
    this.account.displayName = (name || "").trim() || "You";
  }
  async setSelfStatus(status) {
    this.account.selfStatus = (status || "").trim();
  }
  async getChatDescription(chatId) {
    return this.chats.find(c => c.id === chatId)?.description || "";
  }
  async setChatDescription(chatId, description) {
    const chat = this.chats.find(c => c.id === chatId);
    if (chat) chat.description = (description || "").trim();
  }
  async renameChat(chatId, name) {
    const chat = this.chats.find(c => c.id === chatId);
    const trimmed = (name || "").trim();
    if (chat && trimmed) chat.name = trimmed;
  }
  async setChatImage(chatId, path) {
    const chat = this.chats.find(c => c.id === chatId);
    if (chat) chat.avatar = path || null;
  }
  // Demo twins of the ephemeral-timer surface (seconds, 0 = off).
  async getChatEphemeralTimer(chatId) {
    return this.chats.find(c => c.id === chatId)?.ephemeralTimer || 0;
  }
  async setChatEphemeralTimer(chatId, seconds) {
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return;
    chat.ephemeralTimer = Math.max(0, seconds | 0);
    this._emit("chat-updated", { chatId });
  }
  // Demo twin of the timed mute (0 = unmute, -1 = forever, else seconds).
  async setChatMuted(chatId, seconds) {
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return;
    chat.muted = seconds !== 0;
    this._emit("chat-updated", { chatId });
  }
  // Demo core answers every send with instant delivery — nothing to reconcile.
  async reconcileSending() {}

  // Call state for demo call messages (viewtype "call"): completed with the
  // stored duration.
  async callState(msgId) {
    const m = this._msgById().get(msgId);
    if (m && m.viewtype === "call") return { kind: "Completed", duration: m.callDuration || 0 };
    throw new Error("not a call message");
  }

  // ---- Relay management demo surface (Relays modal works in demo mode) ----
  async listTransports() {
    return this.relayDomains.map(d => ({ addr: `you@${d}`, enabled: !this.pausedRelays.includes(d) }));
  }

  // Velta #24 (#189): pause/resume without deleting.
  async setTransportEnabled(addr, enabled) {
    const domain = String(addr).includes("@") ? addr.split("@")[1] : addr;
    if (enabled) this.pausedRelays = this.pausedRelays.filter(d => d !== domain);
    else if (!this.pausedRelays.includes(domain)) this.pausedRelays.push(domain);
    this._emit("transports-modified", {});
  }

  async listTransportStates() {
    return this.relayDomains.map(d => ({ addr: `you@${d}`, enabled: !this.pausedRelays.includes(d) }));
  }

  async setSendRelay(addr) {
    const domain = String(addr).includes("@") ? addr.split("@")[1] : addr;
    if (!this.relayDomains.includes(domain)) throw new Error("unknown relay");
    this.pausedRelays = this.pausedRelays.filter(d => d !== domain);
    this.relayDomains = [domain, ...this.relayDomains.filter(d => d !== domain)];
    this.account.addr = `you@${domain}`;
    this.account.relay = domain;
    this._emit("transports-modified", {});
  }

  async deleteTransport(addr) {
    const domain = String(addr).includes("@") ? addr.split("@")[1] : addr;
    if (this.relayDomains.length <= 1) throw new Error("your last relay cannot be removed");
    this.relayDomains = this.relayDomains.filter(d => d !== domain);
    if ((this.account.addr || "").endsWith("@" + domain)) {
      this.account.addr = `you@${this.relayDomains[0]}`;
      this.account.relay = this.relayDomains[0];
    }
    this._emit("transports-modified", {});
  }

  // Connectivity page in the shape parseConnectivityHtml expects: the first
  // (sending) relay is connected, every additional one renders as down —
  // which is what makes the stale-transport hint visible in demo mode.
  async getConnectivityHtml() {
    const li = (d, dot, text) => `<li class="transport"><b>${d}:</b> ${dot} ${text}<br></li>`;
    const [primary, ...rest] = this.relayDomains.length ? this.relayDomains : ["nine.testrun.org"];
    return `<html><body><h3>Connectivity</h3><ul>` +
      li(primary, '<span class="green dot"></span>', "Connected") +
      rest.map(d => li(d, '<span class="red dot"></span>', "Not connected")).join("") +
      `</ul></body></html>`;
  }

  // Resend: flip the own message back to pending and replay the delivery
  // timeline (mirrors the core's resend_messages: same message, new attempt).
  async resendMessage(msgId) {
    for (const chat of this.chats) {
      const m = chat.messages.find(x => x.id === msgId);
      if (!m) continue;
      if (m.from !== 1) throw new Error("only own messages can be resent");
      m.state = "pending";
      this._emit("msg-state", { chatId: chat.id, msgId, state: "pending" });
      this._emit("send-activity", { sending: true });
      setTimeout(() => { m.state = "sent"; this._emit("msg-state", { chatId: chat.id, msgId, state: "sent" }); }, 350);
      setTimeout(() => { m.state = "delivered"; this._emit("msg-state", { chatId: chat.id, msgId, state: "delivered" }); this._emit("send-activity", { sending: false }); }, 1200);
      return;
    }
    throw new Error("no such message");
  }

  async resetRelayKarma() {}

  async resendMessageVia(msgId, addr) {
    this._lastResendVia = addr || "";
    return this.resendMessage(msgId);
  }

  // ---- onboarding surface (mirrors rpc-core; demo mode is configured, so
  // the splash never shows — set localStorage "velta-mock-fresh" + reload to
  // get an unconfigured demo account and exercise the create flows) ----
  async configureWithCredentials() { await this._mockConfigure("nine.testrun.org"); }
  async configureWithQr() { await this._mockConfigure("nine.testrun.org"); }
  // Core-side auto onboarding: "fastest relay" is whatever the mock picked.
  async initTransports() { await this._mockConfigure("chat.vim.wtf"); }

  async _mockConfigure(relay) {
    for (const p of [1, 200, 450, 750, 1000]) {
      await new Promise(r => setTimeout(r, 250));
      this._emit("configure-progress", { progress: p });
    }
    this.account.configured = true;
    this.account.addr = `you@${relay}`;
    this.account.relay = relay;
    this.relayDomains = [relay];
  }

  async setAvatar(path) {
    // demo mode: no core blobdir — store the data URL directly
    if (path) this.account.avatar = path;
    else delete this.account.avatar;
  }
  async getContacts() { return structuredClone(this.contacts); }

  async getSystemInfo() {
    return { deltachat_core_version: "v" + "2.62.0-mock", sqlite_version: "", arch: "", level: "awesome" };
  }

  async getContact(contactId) {
    if (contactId === 1) {
      return { id: 1, name: this.account.displayName, addr: this.account.addr, color: this.account.color,
        avatar: this.account.avatar || null, online: true, verified: false, bot: false,
        status: this.account.selfStatus || "", lastSeen: Date.now() };
    }
    const c = this.contacts.find(x => x.id === contactId);
    if (!c) return null;
    return { id: c.id, name: c.name, addr: c.addr, color: c.color,
      avatar: c.avatar || null, online: !!c.online, verified: !!c.verified,
      bot: !!c.bot, status: c.status || "",
      lastSeen: c.lastSeen ?? (c.online ? Date.now() : Date.now() - 3600e3) };
  }

  async getChatList({ archived = false, query = "" } = {}) {
    const q = query.trim().toLowerCase();
    let list = this.chats.filter(c => !!c.archived === archived);
    if (q) list = list.filter(c => c.name.toLowerCase().includes(q));
    const rank = { saved: 3, device: 2, deaddrop: 1 };
    return list
      .map(c => {
        const last = c.messages[c.messages.length - 1];
        return {
          id: c.id, name: c.name, kind: c.kind, contactId: c.contactId,
          memberCount: c.memberCount, pinned: c.pinned, muted: c.muted,
          verified: c.verified, unread: c.unread, draft: c.draft,
          encrypted: c.encrypted, archived: c.archived,
          avatarColor: this._chatColor(c),
          avatar: c.avatar || this._contactAvatar(c),
          lastMsg: last ? this._msgSummary(last) : null,
          lastTs: last ? last.ts : 0,
          lastState: last && last.from === 1 ? last.state : null,
          lastFrom: last ? last.from : null,
        };
      })
      .sort((a, b) => (b.pinned - a.pinned) || ((rank[b.kind] || 0) - (rank[a.kind] || 0)) || (b.lastTs - a.lastTs));
  }

  _chatColor(c) {
    if (c.kind === "saved" || c.kind === "device") return null;
    if (c.contactId) return this.contacts.find(x => x.id === c.contactId)?.color || "#888";
    const colors = ["#c6853f", "#3f8fc6", "#6a5acd", "#4fae4f", "#c65a8e", "#7d8a99"];
    return colors[c.id % colors.length];
  }

  // 1:1 chats inherit the contact's photo, like the real core's chatlist item.
  _contactAvatar(c) {
    if (!c.contactId) return null;
    return this.contacts.find(x => x.id === c.contactId)?.avatar || null;
  }

  _msgSummary(m) {
    if (m.kind === "service") return m.text;
    switch (m.viewtype) {
      case "image": return "📷 " + (m.text || "Photo");
      case "file": return "📎 " + m.fileName;
      case "voice": return "🎤 Voice message";
      default: return m.text;
    }
  }

  /* -- audio calls (demo: outgoing mock "connects" after a short ring) -- */
  async placeOutgoingCall(chatId, placeCallInfo, hasVideo = false) {
    const id = (this._callId = (this._callId || 9000) + 1);
    setTimeout(() => {
      this._emit("outgoing-call-accepted", { msgId: id, chatId, acceptCallInfo: "mock-answer" });
    }, 2500);
    return id;
  }
  async acceptIncomingCall(msgId, acceptCallInfo) {}
  async endCall(msgId) {
    this._emit("call-ended", { msgId, chatId: null });
  }
  async callInfo(msgId) {
    return { sdpOffer: "mock-offer", hasVideo: false, state: "Ringing" };
  }
  async iceServers() { return []; }
  async getWebxdcInfo(msgId) {
    return { name: "Demo webxdc", icon: "", document: null, summary: "Demo webxdc app",
      sourceCodeUrl: "", internetAccess: false, selfAddr: "demo@localhost", selfName: "Demo user",
      isAppSender: true, isBroadcast: false, sendUpdateInterval: 1000, sendUpdateMaxSize: 0 };
  }
  async getWebxdcStatusUpdates(msgId, lastSerial) {
    return JSON.stringify((this._wxdcUpdates.get(Number(msgId)) || []).filter((u) => u.serial > (Number(lastSerial) || 0)));
  }
  async sendWebxdcStatusUpdate(msgId, updateStr, descr) {
    const rows = this._wxdcUpdates.get(Number(msgId)) || [];
    const serial = rows.length + 1;
    rows.push({ ...JSON.parse(updateStr), serial });
    this._wxdcUpdates.set(Number(msgId), rows);
    setTimeout(() => this._emit("webxdc-status-update", { msgId: Number(msgId), serial }), 0);
  }
  // Demo: the bytes of a built-in app instance (group calls' trust check).
  async readWebxdcArchive(msgId) {
    const m = await this.getMessage(Number(msgId));
    if (!/^group-call(-\d+)?\.xdc$/i.test(m?.fileName || "")) throw new Error("no archive in the demo");
    const res = await fetch(new URL("builtin/group-call.xdc", document.baseURI));
    return new Uint8Array(await res.arrayBuffer());
  }
  async sendWebxdcRealtimeData(msgId, data) {}
  async sendWebxdcRealtimeAdvertisement(msgId) {}
  async leaveWebxdcRealtime(msgId) {}
  async getWebxdcHref(infoMsgId) { return null; }

  async getChat(chatId) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return null;
    const contact = c.contactId ? this.contacts.find(x => x.id === c.contactId) : null;
    return {
      id: c.id, name: c.name, kind: c.kind, memberCount: c.memberCount,
      contactId: c.contactId, unread: c.unread || 0,
      encrypted: c.encrypted, verified: c.verified, muted: c.muted,
      pinned: c.pinned, archived: c.archived, contact,
      avatarColor: this._chatColor(c),
      avatar: c.avatar || this._contactAvatar(c),
    };
  }

  // #1161: mock counterparts of get_chat_ref / find_chat_by_ref.
  async getChatRef(chatId) {
    const c = this.chats.find(x => x.id === chatId && x.kind === "group" && !x.blocked);
    return c ? mockChatRefHex(c.grpid) : "";
  }

  async findChatByRef(ref) {
    const want = normalizeChatRef(ref);
    if (!want) return null;
    for (const c of this.chats) {
      if (c.kind !== "group" || c.blocked || !c.grpid) continue;
      if ((await mockChatRefHex(c.grpid)) === want) return c.id;
    }
    return null;
  }

  async findChatsByRefs(refs) {
    const want = new Set((Array.isArray(refs) ? refs : []).map(normalizeChatRef).filter(Boolean).slice(0, 256));
    const out = {};
    if (!want.size) return out;
    for (const c of this.chats) {
      if (c.kind !== "group" || c.blocked || !c.grpid) continue;
      const h = await mockChatRefHex(c.grpid);
      if (want.has(h) && !(h in out)) out[h] = c.id;
    }
    return out;
  }

  // Demo group membership — deterministic per chat (self is always a member)
  // so member counts and "chats in common" behave like the real core.
  // Demo QR: a real, scannable code (same encoder the real core path uses).
  async createQrSvg(text) {
    return qrSvg(text);
  }

  // Demo channels carry no posting rights — exercises the read-only
  // composer path in preview mode.
  // Demo twin of leave_group: the chat keeps its history, turns read-only
  // (canSend false) and drops the demo user from the member list.
  async leaveGroup(chatId) {
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return;
    this._leftChats.add(chatId);
    this._emit("chat-updated", { chatId });
  }

  async canSend(chatId) {
    if (this._leftChats.has(chatId)) return false; // left groups read-only
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return true;
    // Seeded channels are incoming (read-only). One we created is ours.
    if (chat.kind === "channel") return !!chat.canPost;
    return true;
  }

  // Demo twins of rpc-core.getConfig/setConfig: the real core persists
  // account config; demo keeps an in-memory map so drawer settings work.
  async getConfig(key) {
    return this._config?.[key] ?? null;
  }

  async setConfig(key, value) {
    this._config = this._config || {};
    if (value === null) delete this._config[key];
    else this._config[key] = String(value);
  }

  // Demo twins of rpc-core's #682 boot helpers (same write-elision contract;
  // the demo map needs no read cache — reads are free).
  async getConfigOnce(key) {
    return this.getConfig(key);
  }

  async syncConfig(key, value) {
    const v = value === null ? null : String(value);
    if ((await this.getConfig(key)) === v) return false;
    await this.setConfig(key, v);
    return true;
  }

  async getChatContactIds(chatId) {
    return (await this.getChatMembers(chatId)).map(m => m.id);
  }

  // #177 demo: "Velta Devs" (15) is an admin group run by contact 4, so the
  // non-admin view (badge, hidden edit controls) shows without a real core.
  async getGroupAdminId(chatId) {
    // ADMIN_GROUPS_DISABLED (#177): archived since core 2.71.0, like rpc-core.
    if (!MOCK_ADMIN_GROUPS) return null;
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat || chat.kind !== "group") return null;
    // ?mockadmin=7 (Delta Bot) or =1 (you) previews other admins in Velta Devs.
    const q = Number(globalThis.location?.search?.match(/[?&]mockadmin=(\d+)/)?.[1]);
    return chat.groupAdminId ?? ({ 15: q || 4 })[chat.id] ?? null;
  }

  async removeChatMember(chatId, contactId) {
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return;
    this._extraMembers[chatId] = (this._extraMembers[chatId] || []).filter(id => id !== contactId);
    (this._removedMembers ||= {})[chatId] = [...(this._removedMembers[chatId] || []), contactId];
    chat.memberCount = Math.max(1, (chat.memberCount || 1) - 1);
    this._emit("chat-updated", { chatId });
  }

  async getChatMembers(chatId) {
    const GROUP_MEMBERS = { 13: [2, 3, 4, 5, 6], 15: [2, 4, 6, 7], 20: [3, 6] };
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat || (chat.kind !== "group" && chat.kind !== "channel")) return [];
    const gone = new Set(this._removedMembers?.[chat.id] || []);
    const toContacts = ids => ids.filter(id => !gone.has(id)).map(id => {
      const c = this.contacts.find(x => x.id === id);
      return c && { id: c.id, name: c.name, addr: c.addr, color: c.color, avatar: c.avatar, online: c.online, lastSeen: c.lastSeen };
    }).filter(Boolean);
    if (chat.kind === "channel") {
      if (chat.chatType !== "OutBroadcast" && !chat.canPost) return [];
      return toContacts(this._extraMembers[chat.id] || []);
    }
    const self = { id: 1, name: this.account.displayName, color: this.account.color };
    return [self, ...toContacts((GROUP_MEMBERS[chat.id] || []).concat(this._extraMembers[chat.id] || []))];
  }

  // Demo twin of addChatMembers: extra members ride a side map so the
  // GROUP_MEMBERS fixture above stays untouched.
  async addChatMembers(chatId, contactIds) {
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return;
    const extra = (this._extraMembers[chatId] ||= []);
    for (const id of contactIds) {
      if (!extra.includes(Number(id))) extra.push(Number(id));
    }
    chat.memberCount = (chat.memberCount || 0) + contactIds.length;
    this._emit("chat-updated", { chatId });
  }

  async renameContact(contactId, name) {
    const c = this.contacts.find(x => x.id === Number(contactId));
    if (!c) return;
    c.name = name;
    // 1:1 chats take their name from the contact, like the real core.
    this.chats.forEach(ch => { if (ch.contactId === c.id && ch.kind === "single") ch.name = name; });
  }

  async blockContact(contactId, blocked) {
    const c = this.contacts.find(x => x.id === Number(contactId));
    if (!c) return;
    if (blocked) c.blocked = true; else delete c.blocked;
  }

  async getBlockedContactIds() {
    return this.contacts.filter(c => c.blocked).map(c => c.id);
  }

  async createChatByContactId(contactId) {
    contactId = Number(contactId);
    let chat = this.chats.find(c => c.contactId === contactId && c.kind === "single");
    if (chat) return chat.id;
    const contact = this.contacts.find(x => x.id === contactId);
    const id = Math.max(...this.chats.map(c => c.id)) + 1;
    chat = {
      id, name: contact ? contact.name : "?", kind: "single", contactId,
      memberCount: 0, pinned: false, muted: false, archived: false,
      verified: contact ? !!contact.verified : false, unread: 0, draft: null,
      encrypted: true, messages: [],
    };
    this.chats.push(chat);
    return id;
  }

  // Demo vCard for contacts (same contract as rpc-core).
  // Same text shape as core's get_contact_encryption_info.
  async getContactEncryptionInfo(contactId) {
    const c = this.contacts.find(x => x.id === Number(contactId));
    if (!c) throw new Error("no such contact");
    const g = f => f.match(/.{4}/g).join(" ");
    return `End-to-end encryption available.\n\nYou:\n${g(mockFingerprint(this.account.addr))}\n\n${c.name}:\n${g(mockFingerprint(c.addr))}\n\nRelays:\n${c.addr}`;
  }

  async getSelfDisplayName() { return this.account.displayName || ""; }

  async makeVcard(contactIds) {
    const c = this.contacts.find(x => x.id === Number(contactIds[0]));
    return `BEGIN:VCARD\nVERSION:4.0\nFN:${c ? c.name : "Demo"}\nEMAIL;PREF=1:${c ? c.addr : "demo@example.org"}\nEND:VCARD`;
  }

  // Second-device backup transfer — demo no-ops (same contract as rpc-core).
  // Like the real provide_backup: pending until a device takes the backup
  // (never, in demo) or stopOngoingProcess cancels it — resolving at once
  // made the pane report "Profile transferred" and close before the QR.
  provideBackup() {
    this._cancelProvide?.();
    return new Promise((_, reject) => {
      this._cancelProvide = () => { this._cancelProvide = null; reject(new Error("cancelled")); };
    });
  }
  // The real core returns the backup QR as an SVG card; demo draws a plain
  // QR of a demo DCBACKUP2 code so the second-device pane renders.
  async getBackupQrSvg() { return this.createQrSvg("DCBACKUP2:demo-second-device&demo"); }
  async getBackup() {}
  async stopOngoingProcess() { this._cancelProvide?.(); }
  async addAccountWithBackup() { return this.accountId; }
  async beginAcceptBackup() {
    return { targetId: this.accountId, prevId: this.accountId, created: false, pending: new Promise(() => {}), text: "DCACCEPT1:demo", svg: await this.createQrSvg("DCACCEPT1:demo") };
  }
  async abortAcceptBackup() {}
  async sendBackup() {}

  // #100 twin — the demo has exactly one profile, so the delete tab's
  // last-profile refusal is the only reachable path; same error as rpc-core.
  async deleteAccount() {
    throw new Error("the last remaining profile cannot be deleted here");
  }

  // #101 twin — nothing to quiesce with a single demo account, but the flag
  // round-trips so the Profile management checkbox works in demo mode.
  get syncOnlyActive() { return this._syncOnlyActive === true; }
  set syncOnlyActive(v) { this._syncOnlyActive = v === true; }
  async applySyncMode() {}

  // Paged history: newest-first pages, like scrolling up through time.
  // Original body for demo messages flagged hasHtml (Read more in the chat
  // view). Mirrors the core: forwarded copies (hasHtml false) get null.
  async getMessageHtml(msgId) {
    for (const c of this.chats) {
      const m = c.messages.find(x => x.id === msgId);
      if (m) {
        if (!m.hasHtml) return null;
        if (m.html) return m.html;
        return `<html><body><p>${m.text.replace(/\s?\[\.\.\.\]\s*$/, "")}</p>` +
          `<p>— the full original: the cut footer and sign-off live here; this is what "Read more" rehydrates.</p></body></html>`;
      }
    }
    return null;
  }

  async addDeviceMessage(label, text) {
    this._deviceLabels ||= new Set();
    if (this._deviceLabels.has(label)) return null;
    this._deviceLabels.add(label);
    const chat = this.chats.find(c => c.kind === "device");
    const m = this._mkMsg(chat, { from: 0, text, fromDevice: true });
    chat.messages.push(m);
    this._msgIndex = null;
    return m.id;
  }

  async getMessages(chatId, opts = {}) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return { messages: [], hasMore: false, hasNewer: false };
    const { start, end } = pageBounds(c.messages.map(m => m.id), opts);
    const slice = c.messages.slice(start, end).map(m => this._decorate(m));
    return { messages: slice, hasMore: start > 0, hasNewer: end < c.messages.length };
  }

  // Demo twin of rpc-core.getChatStorageBytes (#1011 core aggregate RPC):
  // sum of stored attachment fileSize bytes in this chat.
  async getChatStorageBytes(chatId, _opts = {}) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return 0;
    let total = 0;
    for (const m of c.messages) total += m.fileSize || 0;
    return total;
  }

  // Demo twin of rpc-core.getChatMedia (core viewtype names in, ids out,
  // oldest first like the core).
  async getChatMedia(chatId, types = []) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return [];
    const want = new Set(types.map(t => String(t).toLowerCase()));
    if (want.has("gif")) want.add("image");
    return c.messages.filter(m => m.kind !== "service" && want.has(m.viewtype)).map(m => m.id);
  }

  // Demo twin of rpc-core.getChatIdByContactId: read-only, null when the
  // profile has no 1:1 chat.
  async getChatIdByContactId(contactId) {
    return this.chats.find(c => c.contactId === contactId)?.id ?? null;
  }

  // Demo twin of rpc-core.getServerMetadata (VENDORISSUES #15): the sending
  // relay is a modern chatmail (calls, push, iroh), the rest stay unknown so
  // both flag states are visible in demo mode.
  async getServerMetadata() {
    const out = {};
    const d = this.relayDomains[0];
    if (d) {
      out[`you@${d}`] = {
        irohRelay: `https://iroh.${d}`, supportsPush: true, hasTurn: true,
        appVersions: null, comment: null, admin: null,
        canIdle: true, canCompress: true, maxSmtpRcptTo: 1000,
      };
    }
    return out;
  }

  async getMessagesByIds(ids = []) {
    const out = [];
    const index = this._msgById();
    for (const id of ids) {
      const m = index.get(id);
      if (m) out.push(this._decorate(m));
    }
    return out;
  }

  // Demo twins of rpc-core.markSeen / getFirstUnreadMessageId: per-message
  // unread flags, the chat counter follows them.
  async markSeen(chatId, ids) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c || !ids?.length) return;
    const set = new Set(ids);
    for (const m of c.messages) if (set.has(m.id)) m.unread = false;
    c.unread = c.messages.filter(m => m.unread).length;
    this._emit("chat-updated", { chatId });
  }

  async getFirstUnreadMessageId(chatId) {
    const c = this.chats.find(x => x.id === chatId);
    return c?.messages.find(m => m.unread)?.id ?? null;
  }

  // Velta #14 reply-thread queries, mirrored over the mock store (quote.id).
  // Single pass (#682): the old per-message `messages.some()` made this
  // O(n²) and dominated a 50k-message mock chat open.
  async getReplyCounts(chatId) {
    const chat = this.chats.find(c => c.id === chatId);
    const out = {};
    if (!chat) return out;
    const ids = new Set(chat.messages.map(m => m.id));
    for (const m of chat.messages) {
      const q = Number(m.quote?.id || 0);
      if (q && ids.has(q)) out[q] = (out[q] || 0) + 1;
    }
    return out;
  }

  async getReplyIds(chatId, messageId) {
    const chat = this.chats.find(c => c.id === chatId);
    return (chat?.messages || []).filter(m => Number(m.quote?.id || 0) === messageId).sort((a, b) => a.ts - b.ts || a.id - b.id).map(m => m.id);
  }

  // msgId → message, built on first lookup and dropped on every structural
  // change (push/delete below), so per-id lookups stay O(1) instead of
  // scanning every chat's history (#682 — the UI calls getMessage per
  // message in the pinned bar and the thread panel). First insert wins,
  // matching the old chats-in-order find().
  _msgById() {
    if (!this._msgIndex) {
      this._msgIndex = new Map();
      for (const chat of this.chats) {
        for (const m of chat.messages) {
          if (!this._msgIndex.has(m.id)) this._msgIndex.set(m.id, m);
        }
      }
    }
    return this._msgIndex;
  }

  async getMessage(msgId) {
    const m = this._msgById().get(msgId);
    return m ? this._decorate(m) : null;
  }

  // Demo twin of rpc-core.searchMessages: substring filter over stored texts,
  // newest first, capped at `limit` per call.
  async searchMessages(query, chatId = null, limit = 30, { signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    const q = query.trim().toLowerCase();
    if (q.length < 2) return [];
    const chats = chatId != null
      ? this.chats.filter(c => c.id === chatId)
      : this.chats;
    const hits = [];
    for (let i = chats.length - 1; i >= 0 && hits.length < limit; i--) {
      const c = chats[i];
      for (let j = c.messages.length - 1; j >= 0 && hits.length < limit; j--) {
        const m = c.messages[j];
        if (m.text && m.text.toLowerCase().includes(q)) hits.push(this._decorate(m));
      }
    }
    return hits;
  }

  // Demo twin of rpc-core.pinMessage (core 2.59+ pinned-messages API).
  async pinMessage(msgId, pinned) {
    for (const c of this.chats) {
      const m = c.messages.find(x => x.id === msgId);
      if (m) {
        m.isPinned = !!pinned;
        this._emit("pinned-changed", { chatId: c.id });
        return;
      }
    }
  }

  async getPinnedMessages(chatId) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return [];
    return c.messages.filter(m => m.isPinned).map(m => m.id);
  }

  _decorate(m) {
    const d = structuredClone(m);
    d.fromContact = m.from === 1
      ? { id: 1, name: this.account.displayName, color: this.account.color }
      : (this.contacts.find(c => c.id === m.from) || { id: m.from, name: "Unknown", color: "#888" });
    if (d.quote) d.quote.fromContact = d.quote.from === 1
      ? { name: this.account.displayName, color: this.account.color }
      : (this.contacts.find(c => c.id === d.quote.from) || { name: "Unknown", color: "#888" });
    return d;
  }

  async sendMessage(chatId, { text, quoteId = null, quotedText = null, viewtype = "text", file = null, extra = {} }) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) throw new Error("no chat");
    let quote = null;
    if (quoteId != null) {
      const q = c.messages.find(m => m.id === quoteId);
      if (q) quote = { id: q.id, from: q.from, text: this._msgSummary(q) };
    } else if (quotedText) {
      // Mirrors _mapQuote JustText (fragment quote without a message id).
      quote = { id: 0, from: 0, text: quotedText, fromContact: { name: "", color: "#888" } };
    }
    const over = { from: 1, text, viewtype, quote, ts: Date.now(), state: "pending", ...extra };
    if (file) { over.filePath = file; over.downloadState = "Done"; }
    const m = this._mkMsg(c, over);
    c.messages.push(m);
    this._msgIndex = null;
    this._emit("msg-sent", { chatId, msg: this._decorate(m) });
    // simulate network -> delivered. The double tick needs a recipient's
    // MDN (#53): in single chats the peer's client fetches mail a few
    // seconds later and returns one (#59) — anything already out advances
    // to "read" through the normal msg-state event. Groups never get an
    // invented receipt and rest at delivered (#53). The line/chip sending
    // marks ride the same send-activity event the real core emits
    // (rpc-core _trackSending).
    this._emit("send-activity", { sending: true });
    // #102 demo twin of the scheduler's SMTP retry: set
    // core._sendFailureMode = true (console) to hold sends pending and emit
    // the same Warning the real core logs; false again + resend to recover.
    if (this._sendFailureMode) {
      this._emit("diagnostic", { level: "warning", message: "send_smtp_messages failed: Failed to send message: Retry." });
      return m.id;
    }
    setTimeout(() => { m.state = "sent"; this._emit("msg-state", { chatId, msgId: m.id, state: "sent" }); this._emit("smtp-message-sent", {}); }, 350);
    setTimeout(() => { m.state = "delivered"; this._emit("msg-state", { chatId, msgId: m.id, state: "delivered" }); this._emit("send-activity", { sending: false }); }, 1200);
    if (c.kind === "single") {
      const mdn = setTimeout(() => {
        for (const om of c.messages) {
          if (om.from === 1 && (om.state === "delivered" || om.state === "sent")) {
            om.state = "read";
            this._emit("msg-state", { chatId, msgId: om.id, state: "read" });
          }
        }
      }, this.mdnDelay());
      mdn.unref?.();
    }
    // occasional auto-reply in single chats
    if (c.kind === "single" && Math.random() < 0.6) {
      const replyTimer = setTimeout(() => {
        const reply = this._mkMsg(c, { from: c.contactId, text: LOREM[Math.floor(Math.random() * LOREM.length)], ts: Date.now() });
        c.messages.push(reply);
        this._msgIndex = null;
        reply.unread = true;
        c.unread++;
        this._emit("incoming-msg", { chatId, msg: this._decorate(reply) });
      }, 3200 + Math.random() * 3000);
      replyTimer.unref?.();
    }
    return this._decorate(m);
  }

  async markRead(chatId) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return;
    for (const m of c.messages) m.unread = false;
    c.unread = 0;
    this._emit("chat-updated", { chatId });
  }

  async getMessageIds(chatId) {
    const c = this.chats.find(x => x.id === chatId);
    return c ? c.messages.map(m => m.id) : [];
  }

  async deleteMessages(chatId, ids) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return;
    c.messages = c.messages.filter(m => !ids.includes(m.id));
    this._msgIndex = null;
    this._emit("msgs-deleted", { chatId, ids });
    this._emit("chat-updated", { chatId });
  }

  // Demo twin of rpc-core.deleteMessagesOlderThan: same paging + chunking
  // over the mock store (pinned messages skipped).
  async deleteMessagesOlderThan(chatId, cutoffMs) {
    const chat = this.chats.find(c => c.id === chatId);
    if (!chat) return 0;
    const doomed = chat.messages.filter(m => !m.isPinned && (m.ts || 0) < cutoffMs).map(m => m.id);
    if (doomed.length) await this.deleteMessages(chatId, doomed);
    return doomed.length;
  }

  async deleteChat(chatId) {
    const idx = this.chats.findIndex(x => x.id === chatId);
    if (idx < 0) return;
    this.chats.splice(idx, 1);
    this._msgIndex = null;
    this._emit("chat-updated", { chatId });
  }

  async starMessages(fromChatId, ids) {
    const src = this.chats.find(x => x.id === fromChatId);
    const saved = this.chats.find(x => x.kind === "saved");
    if (!src || !saved) return;
    for (const id of ids) {
      const m = src.messages.find(x => x.id === id);
      if (m) {
        m.starred = true;
        const copy = this._mkMsg(saved, { ...structuredClone(m), id: undefined, originalMsgId: m.id, fwdFrom: m.from === 1 ? "You" : this._decorate(m).fromContact.name, ts: Date.now() });
        saved.messages.push(copy);
        this._msgIndex = null;
      }
    }
    this._emit("chat-updated", { chatId: fromChatId });
    this._emit("chat-updated", { chatId: saved.id });
  }

  async forwardMessages(fromChatId, ids, toChatId) {
    const src = this.chats.find(x => x.id === fromChatId);
    const dst = this.chats.find(x => x.id === toChatId);
    if (!src || !dst) return;
    for (const id of ids) {
      const m = src.messages.find(x => x.id === id);
      if (m) {
        const copy = this._mkMsg(dst, { ...structuredClone(m), id: undefined, from: 1, fwdFrom: m.from === 1 ? "You" : this._decorate(m).fromContact.name, ts: Date.now(), state: "sent", quote: null, reactions: null });
        dst.messages.push(copy);
        this._msgIndex = null;
      }
    }
    this._emit("chat-updated", { chatId: toChatId });
  }

  async addReaction(chatId, msgId, emoji) {
    const c = this.chats.find(x => x.id === chatId);
    const m = c?.messages.find(x => x.id === msgId);
    if (!m) return;
    m.reactions = m.reactions || [];
    const mine = m.reactions.find(r => r.mine);
    if (mine && mine.emoji === emoji) {
      m.reactions = m.reactions.filter(r => r !== mine);
    } else {
      if (mine) { mine.mine = false; mine.count--; if (mine.count <= 0) m.reactions = m.reactions.filter(r => r !== mine); }
      const r = m.reactions.find(x => x.emoji === emoji);
      if (r) { r.count++; r.mine = true; } else m.reactions.push({ emoji, count: 1, mine: true });
    }
    this._emit("msg-updated", { chatId, msg: this._decorate(m) });
  }

  async setReaction(chatId, msgId, emojis, note = null) {
    const c = this.chats.find(x => x.id === chatId);
    const m = c?.messages.find(x => x.id === msgId);
    if (!m) return;
    let list = (m.reactions || []).map(r => r.mine
      ? { ...r, mine: false, count: r.count - 1, notes: (r.notes || []).filter(n => !n.mine) }
      : r
    ).filter(r => r.count > 0);
    const noteEntry = note ? [{ contactId: 1, note: String(note).trim(), mine: true }] : [];
    for (const e of emojis || []) {
      const r = list.find(x => x.emoji === e);
      if (r) { r.count++; r.mine = true; r.notes = [...noteEntry, ...(r.notes || []).filter(n => !n.mine)]; }
      else list.push({ emoji: e, count: 1, mine: true, notes: noteEntry });
    }
    m.reactions = list;
    this._emit("msg-updated", { chatId, msg: this._decorate(m) });
  }

  async getMessageFullText(msgId) {
    const id = Number(msgId);
    for (const c of this.chats) {
      const m = c.messages.find(x => x.id === id);
      if (!m) continue;
      if (this._fullBodies?.has(id)) return this._fullBodies.get(id);
      return m.hasHtml ? null : m.text;
    }
    return null;
  }

  async editMessage(chatId, msgId, text) {
    const c = this.chats.find(x => x.id === chatId);
    const m = c?.messages.find(x => x.id === msgId);
    if (!m) return;
    m.text = text;
    m.edited = true;
    if (m.textTruncated) {
      // Core plain edit sets mime_modified = false and keeps edited text
      // untruncated on the sender side.
      m.hasHtml = false;
      m.textTruncated = false;
    }
    this._fullBodies?.delete(m.id);
    this._emit("msg-updated", { chatId, msg: this._decorate(m) });
  }

  async getStickers() {
    this._mockStickers ||= { "Demo": ["mock:😀", "mock:🦄", "mock:🚀", "mock:🐙", "mock:🍕", "mock:🌈", "mock:⚡", "mock:🍩"] };
    return structuredClone(this._mockStickers);
  }

  async saveSticker() { /* demo: nothing persisted */ }

  async setChatFlags(chatId, { pinned, muted, archived }) {
    const c = this.chats.find(x => x.id === chatId);
    if (!c) return;
    if (pinned !== undefined) c.pinned = pinned;
    if (muted !== undefined) c.muted = muted;
    if (archived !== undefined) c.archived = archived;
    this._emit("chat-updated", { chatId });
  }

  async createChat(name, contactIds, kind = "group") {
    const id = 100 + this.chats.length;
    // #177: an admin group is a group whose admin is this account.
    const adminGroup = kind === "admin-group";
    if (adminGroup) kind = "group";
    const chat = {
      id, name, kind, contactId: kind === "single" ? contactIds[0] : null,
      groupAdminId: adminGroup && MOCK_ADMIN_GROUPS ? 1 : null,
      chatType: kind === "channel" ? "OutBroadcast" : null,
      canPost: kind === "channel",
      memberCount: kind === "channel" ? (contactIds?.length || 0) : (contactIds?.length || 0) + 1, pinned: false, muted: false,
      archived: false, verified: false, unread: 0, draft: null, encrypted: true,
      messages: [this._mkMsg({ id }, { kind: "service", text: kind === "group" ? `Group "${name}" created` : kind === "channel" ? `Channel "${name}" created` : "Messages are end-to-end encrypted.", ts: Date.now() })],
    };
    this.chats.push(chat);
    this._msgIndex = null;
    if (kind === "group" || kind === "channel") this._extraMembers[id] = [...(contactIds || [])];
    this._emit("chat-updated", { chatId: id });
    return id;
  }
}
