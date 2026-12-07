import test from "node:test";
import assert from "node:assert/strict";
import { CALL_POLICY_KEY, CALL_POLICIES, callPolicy, setCallPolicy, callAllowedForChat, callAllowedForChatId } from "../app/js/call-policy.js";
import { readFileSync } from "node:fs";

const store = new Map();
globalThis.localStorage = {
  getItem: key => store.get(key) ?? null,
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key),
};

test("call policy persists off and known; everyone is the clean default", () => {
  assert.deepEqual(CALL_POLICIES, [["off", "Off"], ["known", "Known contacts only"], ["everyone", "Everyone"]]);
  assert.equal(callPolicy(), "everyone");
  assert.equal(setCallPolicy("known"), "known");
  assert.equal(callPolicy(), "known");
  assert.equal(setCallPolicy("off"), "off");
  assert.equal(callPolicy(), "off");
  setCallPolicy("everyone");
  assert.equal(store.has(CALL_POLICY_KEY), false);
});

test("known contacts allow accepted 1:1 chats; everyone also allows contact requests", () => {
  const accepted = { kind: "single", contactId: 12, isContactRequest: false, isP2p: false };
  const request = { kind: "deaddrop", contactId: 13, isContactRequest: true, isP2p: false };
  assert.equal(callAllowedForChat(accepted, "known"), true);
  assert.equal(callAllowedForChat(request, "known"), false);
  assert.equal(callAllowedForChat(request, "everyone"), true);
  assert.equal(callAllowedForChat(accepted, "off"), false);
  assert.equal(callAllowedForChat({ ...accepted, isP2p: true }, "everyone"), false);
  assert.equal(callAllowedForChat({ ...accepted, contactId: 1 }, "everyone"), false);
});

test("drawer exposes one policy and the app blocks stale call buttons and manager calls", () => {
  const ui = readFileSync(new URL("../app/js/ui.js", import.meta.url), "utf8");
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(ui, /data-call-policy-opts/);
  assert.match(ui, /velta-call-policy-changed/);
  assert.match(app, /callAllowedForChat\(chat\)/);
  assert.match(app, /canCall: callAllowed/);
});

test("callAllowedForChatId: unresolved chats ring; known chats follow the policy (#754)", async () => {
  const accepted = { kind: "single", contactId: 12, isContactRequest: false, isP2p: false };
  const group = { kind: "group", contactId: null };
  const throws = async () => { throw new Error("rpc timeout"); };
  // lookup fails / returns nothing: allowed, except when calls are off
  assert.equal(await callAllowedForChatId(3, { lookup: throws, mode: "known" }), true);
  assert.equal(await callAllowedForChatId(3, { lookup: async () => null, mode: "everyone" }), true);
  assert.equal(await callAllowedForChatId(3, { mode: "known" }), true, "no lookup available");
  assert.equal(await callAllowedForChatId(3, { lookup: throws, mode: "off" }), false, "off never rings");
  // "off" does not even look the chat up
  let looked = 0;
  await callAllowedForChatId(3, { lookup: async () => { looked++; return accepted; }, mode: "off" });
  assert.equal(looked, 0);
  // a loaded chat wins over the lookup and is judged by the policy
  assert.equal(await callAllowedForChatId(3, { loaded: () => accepted, lookup: throws, mode: "known" }), true);
  assert.equal(await callAllowedForChatId(3, { loaded: () => group, lookup: throws, mode: "known" }), false);
  assert.equal(await callAllowedForChatId(3, { lookup: async () => group, mode: "everyone" }), false);
  assert.equal(await callAllowedForChatId("12", { loaded: id => (id === 12 ? accepted : undefined), mode: "known" }), true, "ids are numbers");
});
