import test from "node:test";
import assert from "node:assert/strict";
// #294: local-chat.js → share-in.js → components.js needs HTMLElement.
import { installChatViewGlobals } from "./helpers/fake-dom.mjs";
installChatViewGlobals();

// The local-chat core wrapper rebuilds sendMessage options. With Loop (P2P)
// enabled it must still forward a web fragment reply's native quotedText to
// email chats, and keep the fragment visible as "> " lines in Loop chats and
// local groups, which have no native quoted_text.

globalThis.CustomEvent ??= class { constructor(type, opts = {}) { this.type = type; this.detail = opts.detail; } };
globalThis.localStorage = {
  getItem: k => (k === "velta-p2p" ? "1" : null),
  setItem: () => {},
  removeItem: () => {},
};
globalThis.window = globalThis;

const ME = "aaaa".repeat(16), BOB = "bbbb".repeat(16);
const GID = "11".repeat(16);
const member = (id, name) => ({ id, name, self: id === ME, online: true, introduced: false });
const engine = { log: [] };
globalThis.__TAURI__ = {
  event: { listen: async () => {} },
  core: {
    invoke: async (cmd, args = {}) => {
      engine.log.push({ cmd, args });
      switch (cmd) {
        case "p2p_status":
          return {
            name: "dev", nodeId: ME, nearby: [],
            peers: [{ id: BOB, name: "Bob", online: true, queued: 0, proto: 2 }],
            groups: [{ gid: GID, name: "Quad", creator: ME, epoch: 1, closed: false, removed: false, canManage: true,
              members: [member(ME, "Me"), member(BOB, "Bob")] }],
          };
        case "p2p_messages": return [];
        case "p2p_group_messages": return [];
        case "p2p_send": return { id: "e1" };
        case "p2p_group_send": return { id: "e2", seq: 2 };
        default: return null;
      }
    },
  },
};

const calls = [];
const inner = {
  accountEpoch: 1,
  async getChatList() { return []; },
  async getChat() { return null; },
  async sendMessage(id, opts) { calls.push({ id, opts }); return { id: 9, chatId: id, text: opts.text }; },
  dispatchEvent() {},
};
const lc = await import("../app/js/local-chat.js");
const core = lc.withLocalChat(inner);
await core.getChatList({});

test("local-chat wrapper forwards quotedText to email chats", async () => {
  calls.length = 0;
  await core.sendMessage(7, { text: "my reply", quoteId: null, quoteText: null, quotedText: "there" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.quotedText, "there", "fragment quote survives the wrapper");
  assert.equal(calls[0].opts.text, "my reply");
});

test("local-chat wrapper keeps fragment replies as > lines in Loop chats and local groups", async () => {
  engine.log.length = 0;
  await core.sendMessage("p2p:" + BOB, { text: "my reply", quotedText: "there\nfriend" });
  const p2p = engine.log.find(c => c.cmd === "p2p_send");
  assert.ok(p2p, "p2p_send called");
  assert.equal(p2p.args.text, "> there\n> friend\n\nmy reply");

  engine.log.length = 0;
  await core.sendMessage("p2pg:" + GID, { text: "group reply", quotedText: "there" });
  const grp = engine.log.find(c => c.cmd === "p2p_group_send");
  assert.ok(grp, "p2p_group_send called");
  assert.equal(grp.args.text, "> there\n\ngroup reply");
});
