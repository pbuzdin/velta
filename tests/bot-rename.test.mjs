import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";

const src = p => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const app = src("app/js/app.js");

// A bot renames with set_config("displayname"). The next message updates
// authname. display_name follows it, unless a local rename filled the name
// column — then the chat title must show authname. A cached first authname
// must not cover a chat title the core has already updated.

const BOT = {
  id: 42, displayName: "Old Bot Name", name: "Old Bot Name", address: "bot@example.org",
  color: "#888", authName: "New Bot Name", isBot: true, status: "",
};
const HUMAN = {
  id: 43, displayName: "Alice", name: "Alice", address: "alice@example.org",
  color: "#888", authName: "Alice Renamed Herself", isBot: false, status: "",
};

function probe() { return new JsonRpcCore({}); }

test("contact mapping: bots take the live authname, humans keep display_name", () => {
  const core = probe();
  const bot = core._mapContact(BOT);
  assert.equal(bot.name, "New Bot Name");
  assert.equal(bot.authName, "New Bot Name");
  assert.equal(bot.bot, true);
  const human = core._mapContact(HUMAN);
  assert.equal(human.name, "Alice"); // display_name wins — manual names keep priority
  assert.equal(human.authName, "Alice Renamed Herself");
});

test("chat list item: a bot 1:1 row shows the live name, humans the core name", () => {
  const core = probe();
  core._mapContact(BOT);
  core._mapContact(HUMAN);
  const item = c => core._mapChatListItem({
    id: 5, kind: "ChatListItem", name: c.name, chatType: "Single", dmChatContact: c.id,
    summaryStatus: 0, lastUpdated: 0,
  });
  assert.equal(item(BOT).name, "New Bot Name");
  assert.equal(item(HUMAN).name, "Alice");
});

test("getChat fallback: a bot 1:1 chat head shows the live name", async () => {
  const core = probe();
  core._mapContact(BOT);
  core.accountId = 7;
  class P extends JsonRpcCore {
    async _call(method, ...args) {
      if (method === "get_basic_chat_info") return { id: 5, name: "Old Bot Name", chatType: "Single", color: null, profileImage: null };
      if (method === "get_chat_contacts") return [42];
      if (method === "get_fresh_msg_cnt") return 0;
      return null;
    }
    _mapContact(c) { return super._mapContact(c); }
  }
  const p = new P();
  p._mapContact(BOT);
  p.accountId = 7;
  const chat = await p._getChatOnce(5);
  assert.equal(chat.name, "New Bot Name");
  assert.equal(chat.contactId, 42);
});

test("the bot-name cache is per-account: cleared on account change", async () => {
  const core = probe();
  core._mapContact(BOT);
  assert.equal(core._botNames.get(42), "New Bot Name");
  let ok = false;
  core._call = async method => { if (method === "get_selected_account_id") { ok = true; return 7; } return null; };
  await core._finishAccountChange(true); // failed transition reconciles the id, then clears
  assert.ok(ok);
  assert.equal(core._botNames.size, 0);
});

test("a cached first authname does not cover a chat title the core already updated", () => {
  const core = probe();
  core._mapContact({ ...BOT, displayName: "Old Bot Name", name: "Old Bot Name", authName: "Old Bot Name" });
  assert.equal(core._botNames.has(42), false); // display_name already is the live name
  const item = core._mapChatListItem({
    id: 5, name: "New Bot Name", chatType: "Single", dmChatContact: 42,
    summaryStatus: 0, lastUpdated: 0,
  });
  assert.equal(item.name, "New Bot Name");
});

test("the plain list fetches bot names, and a live rename reaches the open chat", () => {
  // The fetch sits above the All/Unread returns. It used to sit below them.
  const fn = app.slice(app.indexOf("function visibleChats"), app.indexOf("function setChatCategory"));
  // #682: the fetch is deferred to an idle slot so it never competes with
  // the first chat-list paint.
  assert.match(fn, /deferIdle\(\(\) => ensureContactBots\(\)\);/);
  const fetchAt = fn.indexOf("ensureContactBots()");
  const allAt = fn.indexOf('if (cat === "all")');
  assert.ok(fetchAt !== -1 && allAt !== -1 && fetchAt < allAt);
  assert.match(app, /from\?\.bot && from\.authName && applyLiveBotName\(from\.id, from\.authName\)/);
  assert.match(app, /if \(applyBotNameFromSender\(from\)\) renderChatList\(\)/);
  assert.match(app, /contact\.bot && contact\.name && contact\.name !== chat\.name\)/);
  assert.match(app, /chat-members-changed", ev => \{\s*\n\s*const chatId = ev\?\.detail\?\.chatId \|\| 0;\s*\n\s*ensureContactBots\(true\)\.then/);
});
