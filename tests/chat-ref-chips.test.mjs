import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  createChatRefResolver,
  chatRefChipModel,
  applyChatRefChip,
} from "../app/js/chat-refs.js";

// #1161 follow-up: resolved #C group chips render local avatar + name + #C token
// (B2), never sender-supplied labels; unresolved groups keep the plain token.

function fakeDoc() {
  const created = [];
  class El {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.attrs = {};
      this.dataset = {};
      this.classes = new Set();
      this.classList = {
        add: (...c) => c.forEach(x => this.classes.add(x)),
        remove: (...c) => c.forEach(x => this.classes.delete(x)),
        contains: c => this.classes.has(c),
      };
      this.className = "";
      this.title = "";
      this._text = "";
      this._innerHTMLWrites = [];
    }
    set textContent(v) { this._text = String(v); this.children = []; }
    get textContent() { return this._text; }
    set innerHTML(v) { this._innerHTMLWrites.push(String(v)); }
    appendChild(c) { this.children.push(c); return c; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
  }
  return {
    created,
    createElement(tag) { const el = new El(tag); created.push(el); return el; },
  };
}

function walk(el, fn) {
  fn(el);
  for (const c of el.children || []) walk(c, fn);
}

const findByClass = (root, cls) => {
  let hit = null;
  walk(root, (el) => { if (!hit && (el.classes?.has(cls) || el.className === cls)) hit = el; });
  return hit;
};

test("resolver shares in-flight calls, caches resolved names, and expires on TTL", async () => {
  let clock = 1000;
  let findCalls = 0;
  let getCalls = 0;
  const r = createChatRefResolver({
    now: () => clock,
    findChatByRef: async (hex) => { findCalls++; await Promise.resolve(); return hex === "57f4222d" ? 42 : null; },
    getChat: async (id) => { getCalls++; return { id, name: "Family chat", kind: "group", avatarColor: "#3f7fbf", avatar: "avatars/fam.jpg" }; },
    resolveAvatar: (p) => "blob:" + p,
  });

  const [a, b] = await Promise.all([r.lookup("57F4222D"), r.lookup("57f4222d")]);
  assert.deepEqual(a, { chatId: 42, name: "Family chat", color: "#3f7fbf", avatar: "blob:avatars/fam.jpg" });
  assert.equal(b, a);
  assert.equal(findCalls, 1, "concurrent lookups share one in-flight RPC");
  assert.equal(getCalls, 1);

  await r.lookup("57f4222d");
  assert.equal(findCalls, 1, "cached positive hit makes no RPC");
  clock += 30_000;
  await r.lookup("57f4222d");
  assert.equal(findCalls, 1, "still within positive TTL");
  clock += 31_000;
  await r.lookup("57f4222d");
  assert.equal(findCalls, 2, "expired positive entry refreshes");

  r.clear();
  const before = findCalls;
  await r.lookup("57f4222d");
  assert.equal(findCalls, before + 1, "clear() drops cached entries");
});

test("resolver negative-caches misses/errors briefly and never rejects or calls for bad hex", async () => {
  let clock = 0;
  let calls = 0;
  let mode = "missing";
  const r = createChatRefResolver({
    now: () => clock,
    findChatByRef: async () => {
      calls++;
      if (mode === "throw") throw new Error("rpc down");
      if (mode === "emptyName") return 7;
      return null;
    },
    getChat: async () => ({ name: "   ", avatarColor: "#111111" }),
  });

  assert.equal(await r.lookup("#V57f4222d"), null);
  assert.equal(await r.lookup("short"), null);
  assert.equal(calls, 0, "invalid hex never hits findChatByRef");

  assert.equal(await r.lookup("57f4222d"), null);
  await r.lookup("57f4222d");
  assert.equal(calls, 1, "negative result cached");
  clock += 10_000;
  await r.lookup("57f4222d");
  assert.equal(calls, 1, "still within negative TTL");
  clock += 6_000;
  await r.lookup("57f4222d");
  assert.equal(calls, 2, "negative TTL expires sooner than positive TTL");

  mode = "emptyName";
  assert.equal(await r.lookup("3f9a1c02"), null, "blank group name falls back to plain token chip");
  mode = "throw";
  assert.equal(await r.lookup("aabbccdd"), null, "RPC errors resolve null instead of rejecting");
});

test("applyChatRefChip builds avatar + name + #C with textContent only (hostile group name safe)", () => {
  const doc = fakeDoc();
  const btn = doc.createElement("button");
  btn.dataset.chatRef = "57f4222d";
  btn.textContent = "#C57F4222D";
  const hostile = '<img src=x onerror="alert(1)"> Family & "friends"';
  const model = chatRefChipModel({ chatId: 9, name: hostile, color: "#3f7fbf", avatar: "blob:ava" }, "57f4222d");

  assert.equal(applyChatRefChip(btn, model, doc), true);
  assert.equal(btn.classes.has("chat-ref-rich"), true);
  assert.equal(btn.children.length, 3);
  const nameEl = findByClass(btn, "chat-ref-name");
  const hashEl = findByClass(btn, "chat-ref-hash");
  const ava = doc.created.find(el => el.tagName === "velta-avatar");
  assert.ok(ava, "velta-avatar element created");
  assert.equal(ava.attrs.kind, "group");
  assert.equal(ava.attrs.name, hostile, "attribute set via setAttribute, not HTML string");
  assert.equal(ava.attrs.avatar, "blob:ava");
  assert.equal(nameEl.textContent, hostile);
  assert.equal(hashEl.textContent, "#C57f4222d");
  assert.match(btn.title, /Family/);
  assert.match(btn.title, /#C57f4222d/);
  assert.match(btn.attrs["aria-label"], /#C57f4222d/);
  for (const el of doc.created) assert.deepEqual(el._innerHTMLWrites, [], "no innerHTML writes");

  const countAfterFirst = doc.created.length;
  assert.equal(applyChatRefChip(btn, model, doc), false, "identical model is a no-op (idempotent)");
  assert.equal(doc.created.length, countAfterFirst, "no new DOM nodes created on repeat pass");

  const model2 = chatRefChipModel({ chatId: 9, name: "Renamed group", color: "#3f7fbf", avatar: "" }, "57f4222d");
  assert.equal(applyChatRefChip(btn, model2, doc), true, "name change updates key and re-renders");
  assert.equal(findByClass(btn, "chat-ref-name").textContent, "Renamed group");
});

test("unresolved chip stays plain (preserves typed token until hydrated rich), downgrades cleanly", () => {
  const doc = fakeDoc();
  const btn = doc.createElement("button");
  btn.dataset.chatRef = "57f4222d";
  btn.textContent = "#C57F4222D";

  assert.equal(applyChatRefChip(btn, chatRefChipModel(null, "57f4222d"), doc), true);
  assert.equal(btn.textContent, "#C57F4222D", "untouched plain chip keeps typed text");
  assert.equal(btn.children.length, 0);
  assert.equal(btn.classes.has("chat-ref-rich"), false);
  assert.equal(btn.title, "Group not available on this device");

  applyChatRefChip(btn, chatRefChipModel({ chatId: 3, name: "Group" }, "57f4222d"), doc);
  assert.equal(btn.classes.has("chat-ref-rich"), true);

  assert.equal(applyChatRefChip(btn, chatRefChipModel(null, "57f4222d"), doc), true);
  assert.equal(btn.classes.has("chat-ref-rich"), false, "downgraded chip drops rich class");
  assert.equal(btn.textContent, "#C57f4222d", "downgraded chip restores plain token");
  assert.equal(btn.children.length, 0);
});

test("CSS keeps 14ch bound + flex shrink and avoids alpha dimming on hash text", () => {
  const css = readFileSync(new URL("../app/css/main.css", import.meta.url), "utf8");
  const rule = (sel) => {
    const m = css.match(new RegExp(`${sel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`));
    return m ? m[1] : "";
  };
  const chip = rule(".msg-text .msg-ref.chat-ref-rich");
  assert.match(chip, /max-width:\s*100%/);
  assert.match(chip, /white-space:\s*nowrap/);
  assert.match(chip, /display:\s*inline-flex/);
  const name = rule(".msg-text .chat-ref-name");
  assert.match(name, /max-width:\s*14ch/);
  assert.match(name, /min-width:\s*0/);
  assert.match(name, /flex:\s*0 1 auto/);
  assert.match(name, /text-overflow:\s*ellipsis/);
  const hash = rule(".msg-text .chat-ref-hash");
  assert.match(hash, /flex:\s*none/);
  assert.doesNotMatch(hash, /opacity\s*:/, "hash text keeps full link-ink contrast");
});

test("context menu uses existing translated action labels in ru and fr", () => {
  const view = readFileSync(new URL("../app/js/chat-view.js", import.meta.url), "utf8");
  assert.match(view, /menuId: "chat-ref-open"/);
  assert.match(view, /menuId: "chat-ref-copy"/);
  for (const lang of ["ru", "fr"]) {
    const pack = JSON.parse(readFileSync(new URL(`../app/locales/${lang}.json`, import.meta.url), "utf8"));
    for (const k of ["Open group", "Copy", "Copied", "Couldn't copy", "Go to mentioned group", "Group not available on this device"]) {
      assert.ok(pack[k], `${lang}: ${k}`);
    }
  }
});
