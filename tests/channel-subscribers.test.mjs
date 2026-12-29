import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";
import { MockCore } from "../app/js/mock-core.js";

const read = (p) => readFileSync(new URL("../" + p, import.meta.url), "utf8");

test("rpc-core getChatMembers excludes SELF and reserved ids on OutBroadcast, keeps SELF on Group", async () => {
  const mkCore = (chatType, contactIds) => {
    const c = new JsonRpcCore({});
    c.accountId = 1;
    c._call = async (method, _acc, arg) => {
      if (method === "get_full_chat_by_id") return { id: arg, chatType, contactIds };
      if (method === "get_contacts_by_ids") {
        const out = {};
        for (const id of arg) out[String(id)] = { id, displayName: "User " + id, address: "u" + id + "@ex.test" };
        return out;
      }
      throw new Error("unexpected " + method);
    };
    return c;
  };

  const outChannel = mkCore("OutBroadcast", [1, 5, 11, 12]);
  assert.deepEqual((await outChannel.getChatMembers(10)).map(m => m.id), [11, 12]);

  const emptyChannel = mkCore("OutBroadcast", []);
  assert.deepEqual(await emptyChannel.getChatMembers(10), []);

  const group = mkCore("Group", [1, 5, 11, 12]);
  assert.deepEqual((await group.getChatMembers(20)).map(m => m.id), [1, 11, 12]);
});

test("web channel header and info sheet show subscriber count for owned channels and hide for InBroadcast", () => {
  const app = read("app/js/app.js");
  const open = app.slice(app.indexOf('if (chat.kind === "channel" && core.canSend)'), app.indexOf("refreshChatHeadPresence(chatId);"));
  assert.ok(open.includes("chat.canSend = !!can;"));
  assert.ok(open.includes("replaceChatHead(chat);"));
  assert.ok(!open.includes("chat.readOnly = !can;"));

  const info = app.slice(app.indexOf("async function showChatInfo("), app.indexOf("async function openChatMediaItem("));
  assert.ok(info.includes('const showRoster = chat.kind === "group" || (chat.kind === "channel" && chat.chatType !== "InBroadcast" && !chat.readOnly && chat.canSend !== false);'));
  assert.ok(info.includes('const rosterLabel = chat.kind === "channel" ? t("Subscribers") : t("Members");'));
  assert.ok(info.includes("if (showRoster && core.getChatMembers)"));
  assert.ok(info.includes("chatNavigation === navAtOpen"), "header update must check chat navigation generation");
});

test("mock owned channel keeps its selected subscribers without self in roster or header count", async () => {
  const core = new MockCore();
  core._simTimer?.unref();
  try {
    const id = await core.createChat("Three Subs", [2, 3, 4], "channel");
    assert.equal(core.chats.find(c => c.id === id).memberCount, 3);
    assert.deepEqual((await core.getChatMembers(id)).map(m => m.id), [2, 3, 4]);

    const gid = await core.createChat("Group", [2, 3], "group");
    assert.equal(core.chats.find(c => c.id === gid).memberCount, 3);
    assert.deepEqual((await core.getChatMembers(gid)).map(m => m.id).sort(), [1, 2, 3]);

    assert.deepEqual(await core.getChatMembers(17), [], "incoming channel has no subscriber roster in mock");
  } finally {
    clearInterval(core._simTimer);
  }
});

test("locales include Subscribers and singular/plural subscriber counts", () => {
  for (const lang of ["ru", "fr"]) {
    const pack = JSON.parse(read(`app/locales/${lang}.json`));
    assert.ok(pack["Subscribers"], `${lang} missing Subscribers`);
    assert.ok(pack["1 subscriber"], `${lang} missing 1 subscriber`);
    assert.ok(pack["{n} subscribers"], `${lang} missing {n} subscribers`);
  }
});
