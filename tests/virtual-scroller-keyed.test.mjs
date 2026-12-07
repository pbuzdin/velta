// __vsKeyed (Velta patch): setItems() with a new items array must reconcile
// mounted rows by item id instead of taking the stock "Rerender the list from
// scratch" path. Stock checks `state.items === prevState.items`, so every
// incremental prepend (_loadOlder) or append (_loadNewer, arrivals) detached
// every visible row and re-appended it, firing disconnected/connectedCallback
// on every custom element inside rows plus full subtree layout.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

function el(tag) {
  const node = {
    tagName: tag,
    childNodes: [],
    parent: null,
    _scrollTop: 0,
    clientHeight: 500,
    clientWidth: 400,
    offsetHeight: 500,
    offsetWidth: 400,
    clientTop: 0,
    rowHeight: 40,
    key: null,
    domInserts: 0,
    domRemoves: 0,
    classList: { contains() { return false; }, add() {}, remove() {} },
    listeners: {},
    appendChild(ch) {
      if (ch.parent) ch.parent.removeChild(ch);
      ch.parent = this;
      this.childNodes.push(ch);
      this.domInserts++;
      return ch;
    },
    removeChild(ch) {
      const i = this.childNodes.indexOf(ch);
      if (i < 0) throw new Error("not a child");
      this.childNodes.splice(i, 1);
      ch.parent = null;
      this.domRemoves++;
      return ch;
    },
    insertBefore(ch, ref) {
      if (ch.parent) ch.parent.removeChild(ch);
      const i = ref ? this.childNodes.indexOf(ref) : -1;
      ch.parent = this;
      this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, ch);
      this.domInserts++;
      return ch;
    },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    removeEventListener(type, fn) {
      const list = this.listeners[type] || [];
      const i = list.indexOf(fn);
      if (i >= 0) list.splice(i, 1);
    },
    get firstChild() { return this.childNodes[0] || null; },
    contentHeight() {
      const pad = (k) => parseFloat(this.style[k]) || 0;
      let h = pad("paddingTop") + pad("paddingBottom");
      for (const c of this.childNodes) h += c.rowHeight || 0;
      return h;
    },
    scrollTo(x, y) {
      if (x && typeof x === "object") y = x.top ?? 0;
      const max = Math.max(0, this.scrollHeight - this.clientHeight);
      this._scrollTop = Math.max(0, Math.min(Number.isFinite(y) ? y : max, max));
    },
    get scrollTop() { return this._scrollTop; },
    set scrollTop(v) { this._scrollTop = Number(v) || 0; },
    get scrollHeight() { return this.itemsEl ? this.itemsEl.contentHeight() : this.contentHeight(); },
    getBoundingClientRect() {
      if (this.tagName === "SCROLL") {
        return { top: 0, left: 0, width: 400, height: this.clientHeight, bottom: this.clientHeight, right: 400 };
      }
      if (this.tagName === "ITEMS") {
        const top = -(this.scrollParent?.scrollTop || 0);
        const h = this.contentHeight();
        return { top, left: 0, width: 400, height: h, bottom: top + h, right: 400 };
      }
      const h = this.rowHeight || 40;
      return { top: 0, left: 0, width: 400, height: h, bottom: h, right: 400 };
    },
  };
  node.style = {};
  return node;
}

globalThis.window = globalThis;
globalThis.document = {
  documentElement: { style: {} },
  getElementById() { return null; },
  createElement: (tag) => el(String(tag).toUpperCase()),
  addEventListener() {},
  removeEventListener() {},
  fullscreenElement: null,
};
globalThis.getComputedStyle = () => ({ zoom: "" });
window.getComputedStyle = globalThis.getComputedStyle;
window.addEventListener = () => {};
window.removeEventListener = () => {};
window.document = document;
globalThis.requestAnimationFrame = (fn) => {
  const id = setTimeout(() => fn(Date.now()), 0);
  id.unref?.();
  return id;
};
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

const VirtualScroller = createRequire(import.meta.url)("../app/vendor/virtual-scroller.js");

function mount(items) {
  const scroll = el("SCROLL");
  const itemsEl = el("ITEMS");
  scroll.itemsEl = itemsEl;
  itemsEl.scrollParent = scroll;
  let rendered = 0;
  const unmounted = [];
  const vs = new VirtualScroller(itemsEl, items, (item) => {
    rendered++;
    const row = el("ROW");
    row.key = item.key;
    row.ver = item.ver || 0;
    row.rowHeight = 40;
    return row;
  }, {
    getScrollableContainer: () => scroll,
    getItemId: (item) => item.key,
    updateItemElement: (_node, item, previousItem) => item === previousItem,
    getEstimatedItemHeight: () => 40,
    onItemUnmount: (node) => unmounted.push(node.key),
  });
  return { scroll, itemsEl, items, vs, stats: { get rendered() { return rendered; }, unmounted } };
}

const keys = (itemsEl) => itemsEl.childNodes.map((c) => c.key);

test("appending via setItems mounts only the new row without detaching existing rows", () => {
  const items = Array.from({ length: 80 }, (_, i) => ({ key: "m" + i }));
  const { scroll, itemsEl, vs, stats } = mount(items);
  for (let i = 0; i < 6; i++) { scroll.scrollTo(0, 1e9); vs.virtualScroller.updateLayout(); }

  const beforeNodes = new Map(itemsEl.childNodes.map((c) => [c.key, c]));
  const renderedBefore = stats.rendered;
  const insertsBefore = itemsEl.domInserts;
  const removesBefore = itemsEl.domRemoves;

  const more = items.concat([{ key: "m-new" }]);
  vs.setItems(more);
  scroll.scrollTo(0, 1e9);
  vs.virtualScroller.updateLayout();

  const after = keys(itemsEl);
  assert.ok(after.includes("m-new"), "new row mounted");
  const surviving = [...beforeNodes.keys()].filter((k) => after.includes(k));
  assert.ok(surviving.length >= beforeNodes.size - 1, "at most the boundary row scrolled out");
  for (const k of surviving) {
    const cur = itemsEl.childNodes.find((c) => c.key === k);
    assert.ok(cur === beforeNodes.get(k), `row ${k} kept exact same DOM node`);
  }
  assert.equal(stats.rendered - renderedBefore, 1, "only 1 new row built");
  assert.equal(itemsEl.domInserts - insertsBefore, 1, "only 1 DOM insert for the appended row");
  assert.ok(itemsEl.domRemoves - removesBefore <= 1, "at most 1 boundary row removed");
  vs.stop();
});

test("prepending at the top (_loadOlder) inserts only the older rows without detaching existing rows", () => {
  const items = Array.from({ length: 40 }, (_, i) => ({ key: "m" + i }));
  const { itemsEl, vs, stats } = mount(items);
  const beforeNodes = new Map(itemsEl.childNodes.map((c) => [c.key, c]));
  assert.equal(keys(itemsEl)[0], "m0");
  const renderedBefore = stats.rendered;
  const insertsBefore = itemsEl.domInserts;
  stats.unmounted.length = 0;

  const older = [{ key: "old0" }, { key: "old1" }, { key: "old2" }];
  vs.setItems(older.concat(items), { preserveScrollPositionOnPrependItems: true });

  const after = keys(itemsEl);
  assert.deepEqual(after.slice(0, 4), ["old0", "old1", "old2", "m0"], "older rows inserted before m0");
  const surviving = [...beforeNodes.keys()].filter((k) => after.includes(k));
  assert.ok(surviving.length > 0, "existing rows remain mounted");
  for (const k of surviving) {
    const cur = itemsEl.childNodes.find((c) => c.key === k);
    assert.ok(cur === beforeNodes.get(k), `row ${k} stayed mounted in place`);
    assert.ok(!stats.unmounted.includes(k), `row ${k} was never unmounted`);
  }
  assert.equal(stats.rendered - renderedBefore, older.length, "only prepended rows were rendered");
  assert.equal(itemsEl.domInserts - insertsBefore, older.length, "only prepended rows touched DOM");
  vs.stop();
});

test("removing a middle item unmounts only that row", () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ key: "m" + i }));
  const { itemsEl, vs, stats } = mount(items);
  const beforeNodes = new Map(itemsEl.childNodes.map((c) => [c.key, c]));
  const insertsBefore = itemsEl.domInserts;
  stats.unmounted.length = 0;

  const next = items.filter((it) => it.key !== "m5");
  vs.setItems(next);

  assert.ok(!keys(itemsEl).includes("m5"), "removed row gone");
  assert.deepEqual(stats.unmounted, ["m5"], "only m5 unmounted");
  assert.equal(itemsEl.domInserts - insertsBefore, 0, "zero DOM inserts for surviving rows");
  for (const [k, node] of beforeNodes) {
    if (k === "m5") continue;
    assert.ok(itemsEl.childNodes.find((c) => c.key === k) === node, `row ${k} kept exact node`);
  }
  vs.stop();
});

test("replacing one item object with same key swaps only that row", () => {
  const items = Array.from({ length: 15 }, (_, i) => ({ key: "m" + i, ver: 1 }));
  const { itemsEl, vs, stats } = mount(items);
  const beforeNodes = new Map(itemsEl.childNodes.map((c) => [c.key, c]));
  const renderedBefore = stats.rendered;
  stats.unmounted.length = 0;

  const next = items.map((it) => (it.key === "m3" ? { key: "m3", ver: 2 } : it));
  vs.setItems(next);

  const m3 = itemsEl.childNodes.find((c) => c.key === "m3");
  assert.equal(m3.ver, 2, "m3 updated");
  assert.ok(m3 !== beforeNodes.get("m3"), "m3 swapped");
  assert.equal(stats.rendered - renderedBefore, 1, "only m3 re-rendered");
  assert.deepEqual(stats.unmounted, ["m3"], "only old m3 unmounted");
  for (const [k, node] of beforeNodes) {
    if (k === "m3") continue;
    assert.ok(itemsEl.childNodes.find((c) => c.key === k) === node, `sibling ${k} untouched`);
  }
  vs.stop();
});

// Source pin: the keyed path must come from the upstream release, not a Velta patch.
test("keyed reconcile comes from virtual-scroller 1.16.5+", () => {
  const src = readFileSync(new URL("../app/vendor/virtual-scroller.js", import.meta.url), "utf8");
  assert.ok(!src.includes("__vsKeyed"), "drop the local keyed reconcile patch after upgrading the vendor");
  assert.match(src, /this\._getItemId=[a-zA-Z]/, "DOM adapter must capture getItemId for the keyed path");
  assert.match(src, /this\._updateItemElement=[a-zA-Z]/, "DOM adapter must capture updateItemElement for the keyed path");
  assert.ok(src.includes("_updateItemElement"), "upstream must own the update-or-create path");
  assert.ok(!src.includes("@@@@@@@"), "upstream 1.16.5 debug logging must be removed");
});
