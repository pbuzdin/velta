import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

function loadReconcile() {
  const code = src.slice(src.indexOf("function lisKeepItems("), src.indexOf("function renderChatList() {"));
  return new Function(`${code}\nreturn { reconcileListOrder };`)().reconcileListOrder;
}

class NodeEl {
  constructor(id) {
    this.id = id;
    this.parent = null;
    const owner = this;
    this.remove = () => {
      if (owner.parent) owner.parent.children.splice(owner.parent.children.indexOf(owner), 1);
      owner.parent = null;
    };
  }
}

class FakeList {
  constructor(nodes = []) {
    this.children = [];
    this.insertCalls = 0;
    this.appendCalls = 0;
    for (const n of nodes) this.appendChild(n);
  }
  insertBefore(node, ref) {
    this.insertCalls++;
    node.remove();
    const idx = ref ? this.children.indexOf(ref) : -1;
    this.children.splice(idx < 0 ? this.children.length : idx, 0, node);
    node.parent = this;
    return node;
  }
  appendChild(node) {
    this.appendCalls++;
    node.remove();
    this.children.push(node);
    node.parent = this;
    return node;
  }
}

test("LIS reconcile moves 1 node (not N-1) when top chat drops to bottom of 1000", () => {
  const reconcile = loadReconcile();
  const all = Array.from({ length: 1000 }, (_, i) => new NodeEl(i + 1));
  const list = new FakeList([all[999], ...all.slice(0, 999)]);
  list.insertCalls = 0;
  reconcile(list, all, null, list.children.slice());
  assert.deepEqual(list.children.map(n => n.id), Array.from({ length: 1000 }, (_, i) => i + 1));
  assert.ok(list.insertCalls <= 1, `expected <=1 insertBefore move, got ${list.insertCalls}`);
});

test("LIS reconcile preserves relative order with anchor and stale nodes across random permutations", () => {
  const reconcile = loadReconcile();
  let seed = 1234567;
  const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
  for (let trial = 0; trial < 200; trial++) {
    const pool = Array.from({ length: 40 }, (_, i) => new NodeEl(i));
    const stale = Array.from({ length: 5 }, (_, i) => new NodeEl(100 + i));
    const dom = [...pool.filter(() => rnd() < 0.7), ...stale.filter(() => rnd() < 0.5)];
    for (let i = dom.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [dom[i], dom[j]] = [dom[j], dom[i]];
    }
    const anchor = rnd() < 0.5 ? new NodeEl(-1) : null;
    if (anchor) dom.push(anchor);
    const list = new FakeList(dom);
    const items = pool.filter(() => rnd() < 0.6);
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
    reconcile(list, items, anchor, list.children.slice());
    const expected = [...items.map(n => n.id), ...(anchor ? [-1] : [])];
    assert.deepEqual(list.children.map(n => n.id), expected, `trial ${trial}`);
  }
});

function loadWatch({ state, ioClass, createItem, createGhost, hydrate, listView = "chats", docHidden = false, cache = null }) {
  const code = src.slice(src.indexOf("let chatItemGhostIO = null;"), src.indexOf("const CHAT_ITEM_FULL_ROWS = 40;"));
  const fn = new Function(
    "state", "IntersectionObserver", "createChatItem", "createChatItemGhost",
    "hydrateChatItems", "document", "listView", "chatItemCache",
    `${code}\nreturn { watchChatItemGhosts, observedCount: () => chatItemObserved.size };`,
  );
  return fn(state, ioClass, createItem, createGhost, hydrate, { hidden: docHidden }, listView, cache);
}

function makeDomRow(id, ghost = false) {
  const el = {
    id,
    tagName: ghost ? "DIV" : "VELTA-CHAT-ITEM",
    classes: new Set(ghost ? ["chat-item-ghost"] : []),
    classList: { contains(c) { return el.classes.has(c); } },
    getAttribute: () => String(id),
    parentList: null,
    replaceWith(next) {
      const l = el.parentList;
      const i = l.children.indexOf(el);
      l.children[i] = next;
      next.parentList = l;
    },
    remove() {
      const l = el.parentList;
      if (!l) return;
      const i = l.children.indexOf(el);
      if (i >= 0) l.children.splice(i, 1);
    },
  };
  return el;
}

test("persistent IntersectionObserver reconciles deltas without disconnect or N re-observes", () => {
  class IO {
    constructor(cb) { this.cb = cb; IO.instances.push(this); this.observeCalls = []; this.unobserveCalls = []; this.disconnects = 0; }
    observe(el) { this.observeCalls.push(el); }
    unobserve(el) { this.unobserveCalls.push(el); }
    disconnect() { this.disconnects++; }
  }
  IO.instances = [];
  const state = { chats: Array.from({ length: 100 }, (_, i) => ({ id: i + 1, name: `c${i + 1}` })), activeChatId: 1, pendingChatId: null };
  const hydrated = [];
  const ctx = loadWatch({
    state,
    ioClass: IO,
    createItem: (c) => makeDomRow(c.id, false),
    createGhost: (c) => makeDomRow(c.id, true),
    hydrate: (ids) => hydrated.push(ids),
  });

  const rows = state.chats.map((c, i) => makeDomRow(c.id, i >= 40));
  const list = { children: rows.slice() };
  for (const r of list.children) r.parentList = list;

  ctx.watchChatItemGhosts(list);
  const io = IO.instances[0];
  assert.equal(IO.instances.length, 1);
  assert.equal(io.observeCalls.length, 100);
  assert.equal(io.disconnects, 0);

  // Unchanged refresh: zero observer operations.
  ctx.watchChatItemGhosts(list);
  assert.equal(io.observeCalls.length, 100, "no re-observe of unchanged 100 rows");
  assert.equal(io.unobserveCalls.length, 0);
  assert.equal(io.disconnects, 0);
  assert.equal(IO.instances.length, 1, "observer instance reused");

  // One dirty row replaced: exactly one unobserve + one observe.
  const oldRow = list.children[0];
  const freshRow = makeDomRow(1, false);
  freshRow.parentList = list;
  list.children[0] = freshRow;
  ctx.watchChatItemGhosts(list);
  assert.equal(io.observeCalls.length, 101);
  assert.equal(io.unobserveCalls.length, 1);
  assert.deepEqual(io.unobserveCalls, [oldRow]);
  assert.deepEqual(io.observeCalls.at(-1), freshRow);
  assert.equal(io.disconnects, 0);

  // Ghost intersects → upgraded synchronously and observed as full row.
  const ghost50 = list.children[49];
  io.cb([{ target: ghost50, isIntersecting: true }]);
  const mounted50 = list.children[49];
  assert.equal(mounted50.tagName, "VELTA-CHAT-ITEM");
  assert.equal(ctx.observedCount(), 100);

  // Full row leaves margin → downgraded to ghost and still observed once.
  io.cb([{ target: mounted50, isIntersecting: false }]);
  assert.ok(list.children[49].classList.contains("chat-item-ghost"));
  assert.equal(ctx.observedCount(), 100);
  assert.equal(IO.instances.length, 1);
  assert.equal(io.disconnects, 0);

  // Windowed id-only ghost intersecting → batched hydrate request, not sync mount.
  state.chats[79] = { id: 80, ghost: true };
  const stubGhost = makeDomRow(80, true);
  stubGhost.parentList = list;
  list.children[79] = stubGhost;
  ctx.watchChatItemGhosts(list);
  io.cb([{ target: stubGhost, isIntersecting: true }]);
  assert.deepEqual(hydrated, [[80]]);
  assert.equal(ctx.observedCount(), 99, "windowed stub unobserved while batch fetch is in flight");

  // hydrateChatItems replaces fetched ghosts with rows and re-arms observation.
  const fetchedRow = makeDomRow(80, false);
  fetchedRow.parentList = list;
  list.children[79] = fetchedRow;
  ctx.watchChatItemGhosts(list);
  assert.equal(ctx.observedCount(), 100, "reconciled observed set matches live list rows after hydration");
  assert.equal(io.observeCalls.at(-1), fetchedRow);
});
