// #1020: payload.veltaWidget on the app card. Behavioral tests over the real
// state machine (no DOM): rate spacing, reload-persistent `mine`, delta merge,
// rollback and limits. `mine` never goes on the wire.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseWidget, applyPollVote, applyChecklistToggle, widgetSummary, withLocalVote,
  sendWidgetAction, loadWidget, clearWidgets, cachedWidget, widgetFromUpdates, clipText,
} from "../app/js/webxdc-widget.js";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const origLS = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

function memStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(String(k)) ? m.get(String(k)) : null),
    setItem: (k, v) => m.set(String(k), String(v)),
    removeItem: (k) => m.delete(String(k)),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}

test.beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, writable: true, value: memStorage() });
  clearWidgets();
});

test.after(() => {
  clearWidgets();
  if (origLS) Object.defineProperty(globalThis, "localStorage", origLS);
  else delete globalThis.localStorage;
});

function poll(extra = {}) {
  return {
    kind: "poll",
    title: "Lunch",
    options: [
      { id: "a", label: "Soup", count: 1 },
      { id: "b", label: "Salad", count: 0 },
    ],
    ...extra,
  };
}

// Mirrors core: serials are global row ids, reads return id > last_known_serial
// in ascending order, and a successful send stores the row before resolving.
function coreWith(updates, fail = null) {
  return {
    updates: JSON.parse(JSON.stringify(updates)),
    sent: [],
    fail,
    async getWebxdcStatusUpdates(_msgId, lastSerial = 0) {
      return JSON.stringify(this.updates.filter((u) => (u.serial || 0) > (Number(lastSerial) || 0)));
    },
    async sendWebxdcStatusUpdate(msgId, body, desc) {
      this.sent.push({ msgId, body, desc });
      if (this.fail) await this.fail(msgId, body, desc, this);
      const serial = this.updates.reduce((m, u) => Math.max(m, u.serial || 0), 0) + 1;
      this.updates.push({ ...JSON.parse(body), serial });
    },
  };
}

test("unknown kind and an empty poll are not widgets", () => {
  assert.equal(parseWidget({ payload: { veltaWidget: { kind: "chart", title: "X" } } }), null);
  assert.equal(parseWidget({ payload: { veltaWidget: { kind: "poll", options: [] } } }), null);
  assert.equal(parseWidget({ payload: {} }), null);
  assert.equal(parseWidget(null), null);
});

test("caps drop the 7th option and clip title and label", () => {
  const options = Array.from({ length: 7 }, (_, i) => ({ id: String(i), label: "x".repeat(50), count: i }));
  const widget = parseWidget({
    payload: { veltaWidget: { kind: "poll", title: "t".repeat(100), options } },
  });
  assert.equal(widget.options.length, 6);
  assert.equal(widget.title.length, 80);
  assert.equal(widget.options[0].label.length, 40);
});

test("control characters collapse to spaces and mine is ignored", () => {
  const nul = String.fromCharCode(0), lf = String.fromCharCode(10);
  const widget = parseWidget({
    payload: {
      veltaWidget: {
        kind: "poll",
        title: `a${nul}b${lf}c`,
        options: [{ id: "a", label: "Soup", count: 2, mine: true }],
      },
    },
  });
  assert.equal(widget.title, "a b c");
  assert.equal("mine" in widget.options[0], false);
  assert.equal(widget.options[0].count, 2);
  assert.equal(clipText("x" + nul + "y"), "x y");
});

test("a poll vote moves the count and the same option clears it", () => {
  const first = applyPollVote(poll(), null, "b");
  assert.equal(first.votedId, "b");
  assert.deepEqual(first.widget.options.map((o) => o.count), [1, 1]);
  const local = withLocalVote(first.widget, first.votedId);
  assert.equal(local.options[1].mine, true);
  assert.equal(local.options[0].mine, false);
  const cleared = applyPollVote(first.widget, "b", "b");
  assert.equal(cleared.votedId, null);
  assert.deepEqual(cleared.widget.options.map((o) => o.count), [1, 0]);
  assert.equal(applyPollVote(poll(), null, "missing"), null);
});

test("a checklist tick recomputes done and total", () => {
  const widget = parseWidget({
    payload: {
      veltaWidget: {
        kind: "checklist",
        title: "Pack",
        items: [
          { id: "1", label: "Tent", done: true },
          { id: "2", label: "Map", done: 1 },
        ],
      },
    },
  });
  assert.equal(widget.done, 1);
  assert.equal(widget.total, 2);
  const next = applyChecklistToggle(widget, "2");
  assert.equal(next.done, 2);
  assert.equal(next.items[1].done, true);
  assert.equal(widgetSummary(next), "2/2");
});

test("score and total accept no action", async () => {
  const score = {
    kind: "score", title: "Game", turn: "Ada",
    rows: [{ id: "ada", label: "Ada", score: "10" }],
  };
  const core = coreWith([{ serial: 1, payload: { veltaWidget: score } }]);
  await loadWidget(core, 1, 4);
  assert.equal(await sendWidgetAction(core, 1, 4, { op: "vote", id: "ada" }, { now: 1 }), false);
  assert.equal(core.sent.length, 0);
  assert.equal(cachedWidget(1, 4).widget.kind, "score");

  clearWidgets();
  const total = { kind: "total", title: "Bill", value: "12", caption: "owed" };
  const core2 = coreWith([{ serial: 1, payload: { veltaWidget: total } }]);
  await loadWidget(core2, 1, 5);
  assert.equal(await sendWidgetAction(core2, 1, 5, { op: "toggle", id: "x" }, { now: 1 }), false);
  assert.equal(cachedWidget(1, 5).widget.value, "12");
});

test("the sent body is the next widget with a delta and without mine or an info line", async () => {
  const core = coreWith([{ serial: 3, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 7, 9);
  const ok = await sendWidgetAction(core, 7, 9, { op: "vote", id: "a" }, { interval: 1000 });
  assert.equal(ok, true);
  const body = JSON.parse(core.sent[0].body);
  assert.equal(body.info, undefined);
  assert.equal(body.summary, "Lunch");
  assert.equal(body.payload.veltaWidget.options[0].count, 2);
  assert.equal(body.payload.veltaWidget.options.some((o) => "mine" in o), false);
  assert.equal(body.payload.veltaWidget.action.op, "vote");
  assert.equal(body.payload.veltaWidget.action.from, null);
  assert.equal(body.payload.veltaWidget.action.to, "a");
  assert.equal(typeof body.payload.veltaWidget.action.aid, "string");
  assert.equal(core.sent[0].desc, null);
  assert.equal(cachedWidget(7, 9).widget.options[0].mine, true);
  assert.equal(cachedWidget(7, 9).widget.options[0].count, 2, "no double-count after ack");
});

test("votes inside sendUpdateInterval wait and both send, never dropped", async () => {
  const core = coreWith([{ serial: 1, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 1, 9);
  let t = 5000;
  const waits = [];
  const opts = { interval: 1000, now: () => t, wait: async (ms) => { waits.push(ms); t += ms; } };
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "b" }, opts), true);
  assert.equal(core.sent.length, 1);
  assert.deepEqual(waits, []);

  t = 5300;
  const second = sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }, opts);
  // Optimistic state is already visible before the interval elapses.
  assert.deepEqual(cachedWidget(1, 9).widget.options.map((o) => o.count), [2, 0]);
  assert.equal(cachedWidget(1, 9).widget.options[0].mine, true);
  assert.equal(await second, true);
  assert.deepEqual(waits, [700], "second send waited for the remaining interval");
  assert.equal(core.sent.length, 2);
  assert.deepEqual(cachedWidget(1, 9).widget.options.map((o) => o.count), [2, 0]);
});

test("two quick checklist ticks both apply and both send", async () => {
  const list = {
    kind: "checklist", title: "Pack",
    items: [{ id: "1", label: "Tent", done: false }, { id: "2", label: "Map", done: false }],
  };
  const core = coreWith([{ serial: 1, payload: { veltaWidget: list } }]);
  await loadWidget(core, 1, 30);
  let t = 1000;
  const waits = [];
  const opts = { interval: 1000, now: () => t, wait: async (ms) => { waits.push(ms); t += ms; } };
  const s1 = await sendWidgetAction(core, 1, 30, { op: "toggle", id: "1" }, opts);
  t = 1200;
  const p2 = sendWidgetAction(core, 1, 30, { op: "toggle", id: "2" }, opts);
  assert.equal(cachedWidget(1, 30).widget.done, 2, "second tick visible immediately");
  assert.equal(await p2, true);
  assert.equal(s1, true);
  assert.deepEqual(waits, [800]);
  assert.equal(core.sent.length, 2);
  assert.deepEqual(cachedWidget(1, 30).widget.items.map((i) => i.done), [true, true]);
});

test("an oversized body is refused by UTF-8 bytes before state changes", async () => {
  const base = poll({ title: "Обед", options: [{ id: "a", label: "Суп", count: 1 }, { id: "b", label: "Салат", count: 0 }] });
  const core = coreWith([{ serial: 1, payload: { veltaWidget: base } }]);
  await loadWidget(core, 1, 9);
  await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" });
  const sentLen = core.sent[0].body.length;
  const byteLen = new TextEncoder().encode(core.sent[0].body).length;
  assert.ok(byteLen > sentLen, "non-ASCII body is larger in bytes than UTF-16 units");

  clearWidgets();
  const core2 = coreWith([{ serial: 1, payload: { veltaWidget: base } }]);
  await loadWidget(core2, 1, 9);
  const before = JSON.stringify(cachedWidget(1, 9).widget);
  assert.equal(await sendWidgetAction(core2, 1, 9, { op: "vote", id: "a" }, { maxSize: sentLen }), false);
  assert.equal(core2.sent.length, 0);
  assert.equal(JSON.stringify(cachedWidget(1, 9).widget), before);

  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }, { maxSize: 8 }), false);
});

test("a failed send rolls back only itself and keeps remote updates that arrived meanwhile", async () => {
  const core = coreWith([{ serial: 1, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 1, 9);
  core.fail = async (_m, _b, _d, self) => {
    self.updates.push({
      serial: 10,
      payload: { veltaWidget: poll({ title: "Remote", options: [{ id: "a", label: "Soup", count: 5 }, { id: "b", label: "Salad", count: 0 }] }) },
    });
    throw new Error("rpc");
  };
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "b" }), false);
  assert.equal(core.sent.length, 1);
  assert.equal(cachedWidget(1, 9).widget.title, "Remote");
  assert.deepEqual(cachedWidget(1, 9).widget.options.map((o) => o.count), [5, 0]);
  assert.equal(cachedWidget(1, 9).widget.options.some((o) => o.mine), false);

  core.fail = null;
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "b" }, { interval: 60000 }), true, "failed attempt does not impose a rate-limit wait");
  assert.deepEqual(cachedWidget(1, 9).widget.options.map((o) => o.count), [5, 1]);
});

test("mine survives reload from local storage and retract after reload decrements", async () => {
  const core = coreWith([{ serial: 1, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 1, 9);
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }), true);
  assert.equal(cachedWidget(1, 9).widget.options[0].count, 2);

  clearWidgets(); // in-memory state gone, localStorage kept (page reload)
  await loadWidget(core, 1, 9);
  assert.equal(cachedWidget(1, 9).widget.options[0].count, 2);
  assert.equal(cachedWidget(1, 9).widget.options[0].mine, true);

  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }), true, "tap retracts instead of voting again");
  assert.equal(cachedWidget(1, 9).widget.options[0].count, 1);
  assert.equal(cachedWidget(1, 9).widget.options.every((o) => !o.mine), true);

  clearWidgets();
  await loadWidget(core, 1, 9);
  assert.equal(cachedWidget(1, 9).widget.options[0].count, 1);
  assert.equal(cachedWidget(1, 9).widget.options.every((o) => !o.mine), true);

  const storedVotes = JSON.parse(globalThis.localStorage.getItem("velta-webxdc-votes") || "{}");
  assert.equal(Object.keys(storedVotes).length, 0, "retracted vote removed from persisted storage");
});

test("vote state also works when localStorage is unavailable", async () => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); } } });
  const core = coreWith([{ serial: 1, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 1, 9);
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }), true);
  assert.equal(cachedWidget(1, 9).widget.options[0].mine, true);
  clearWidgets();
  await loadWidget(core, 1, 9);
  assert.equal(cachedWidget(1, 9).widget.options[0].mine, false);
});

test("confirmed folds ignore sender-supplied from/toggle deltas and fold snapshots by serial", () => {
  const basePoll = { serial: 1, payload: { veltaWidget: poll({ options: [{ id: "a", label: "Soup", count: 5 }, { id: "b", label: "Salad", count: 0 }] }) } };
  const forgedVote = {
    serial: 2,
    payload: {
      veltaWidget: {
        ...poll({ options: [{ id: "a", label: "Soup", count: 5 }, { id: "b", label: "Salad", count: 1 }] }),
        action: { aid: "f1", op: "vote", from: "b", to: "a" },
      },
    },
  };
  const out = widgetFromUpdates([basePoll, forgedVote]).widget;
  assert.deepEqual(out.options.map((o) => o.count), [5, 1], "snapshot counts kept; forged from=b delta not applied onto prior state");

  const decoyKind = {
    serial: 3,
    payload: {
      veltaWidget: {
        kind: "checklist",
        title: "Other",
        items: [{ id: "x", label: "X", done: false }],
        action: { aid: "f2", op: "vote", from: "a", to: "b" },
      },
    },
  };
  const list = { kind: "checklist", title: "Pack", items: [{ id: "1", label: "Tent", done: false }, { id: "2", label: "Map", done: false }] };
  const snapOnly = { serial: 4, payload: { veltaWidget: { ...list, action: { aid: "f3", op: "toggle", id: "1", done: true } } } };
  const foldedList = widgetFromUpdates([{ serial: 1, payload: { veltaWidget: list } }, snapOnly]).widget;
  assert.equal(foldedList.items[0].done, false, "checklist action.toggle.done not applied over snapshot");
  assert.equal(foldedList.items[1].done, false);
  assert.equal(widgetFromUpdates([{ serial: 1, payload: { veltaWidget: list } }, decoyKind]).widget.kind, "checklist");
});

test("aid is random 64-bit hex and forged ack with mismatched action cannot clear pending", async () => {
  const base = { serial: 1, payload: { veltaWidget: poll() } };
  let storedBody = null;
  const core = {
    updates: [base],
    sent: [],
    async getWebxdcStatusUpdates(_msgId, lastSerial = 0) {
      return JSON.stringify(this.updates.filter((u) => (u.serial || 0) > lastSerial));
    },
    async sendWebxdcStatusUpdate(_msgId, body) {
      this.sent.push({ body });
      storedBody = body;
      // Do not store: simulate no committed update visible yet.
    },
  };
  await loadWidget(core, 1, 777);
  assert.equal(await sendWidgetAction(core, 1, 777, { op: "vote", id: "a" }, { interval: 0 }), true);
  const sentWidget = JSON.parse(storedBody).payload.veltaWidget;
  const aid = sentWidget.action.aid;
  assert.match(aid, /^[0-9a-f]{16}$/, "aid is 64-bit random hex, not timestamp/sequence");

  // Optimistic action survives loadWidget refresh while no ack exists.
  await loadWidget(core, 1, 777, { refresh: true });
  assert.equal(cachedWidget(1, 777).widget.options[0].count, 2);
  assert.equal(cachedWidget(1, 777).widget.options[0].mine, true);

  // Attacker replays the observed aid with a DIFFERENT action payload.
  const mismatched = {
    serial: 2,
    payload: {
      veltaWidget: {
        ...poll({ options: [{ id: "a", label: "Soup", count: 0 }, { id: "b", label: "Salad", count: 9 }] }),
        action: { aid, op: "vote", from: "b", to: null },
      },
    },
  };
  core.updates = [base, mismatched];
  await loadWidget(core, 1, 777, { refresh: true });
  assert.equal(cachedWidget(1, 777).widget.options[0].count, 1, "mismatched aid reuse did not clear pending action");
  assert.equal(cachedWidget(1, 777).widget.options[0].mine, true, "local vote not saved from forged mismatched action");

  // Real matching update acks and removes pending without double counting.
  core.updates = [base, { ...JSON.parse(storedBody), serial: 3 }];
  await loadWidget(core, 1, 777, { refresh: true });
  assert.deepEqual(cachedWidget(1, 777).widget.options.map((o) => o.count), [2, 0]);
  assert.equal(cachedWidget(1, 777).widget.options[0].mine, true);
  assert.equal(cachedWidget(1, 777).widget.options[1].count, 0, "forged b=9 snapshot replaced by newer real snapshot");

  // Distinct aids across many sends.
  const aids = new Set([aid]);
  clearWidgets();
  const core2 = coreWith([base]);
  await loadWidget(core2, 1, 778);
  for (let i = 0; i < 40; i++) {
    await sendWidgetAction(core2, 1, 778, { op: "vote", id: i % 2 ? "a" : "b" }, { interval: 0 });
    aids.add(JSON.parse(core2.sent.at(-1).body).payload.veltaWidget.action.aid);
  }
  assert.equal(aids.size, 41, "every send generates a fresh aid");
});

test("plain snapshot updates still replace state and action fallback handles unknown ids", () => {
  const base = { serial: 1, payload: { veltaWidget: poll() } };
  const badDelta = {
    serial: 2,
    payload: { veltaWidget: { ...poll({ title: "Snap" }), action: { op: "vote", from: null, to: "missing" } } },
  };
  const out = widgetFromUpdates([base, badDelta]);
  assert.equal(out.widget.title, "Snap", "invalid delta falls back to the update's snapshot");
  assert.equal(out.serial, 2);
  const snapOnly = widgetFromUpdates([{ serial: 1, payload: { veltaWidget: poll({ title: "Full" }) } }]);
  assert.equal(snapOnly.widget.title, "Full");
});

test("load keeps the last widget and the highest serial", async () => {
  const core = coreWith([
    { serial: 2, payload: { veltaWidget: poll() } },
    { serial: 5, payload: { note: "no widget" } },
  ]);
  const row = await loadWidget(core, 3, 8);
  assert.equal(row.serial, 5);
  assert.equal(row.widget.title, "Lunch");
  core.updates = [{ serial: 7, payload: {} }];
  const again = await loadWidget(core, 3, 8, { refresh: true });
  assert.equal(again.serial, 7);
  assert.equal(again.widget.kind, "poll");
  assert.equal(widgetFromUpdates([{ serial: 4, payload: { x: 1 } }]).widget, null);
  const picked = widgetFromUpdates([
    { serial: 1, payload: { veltaWidget: poll({ title: "Old" }) } },
    { serial: 9, payload: { veltaWidget: { kind: "nope" } } },
  ]);
  assert.equal(picked.widget.title, "Old");
  assert.equal(picked.serial, 9);
});

test("a non-array update page does not throw", async () => {
  const core = { async getWebxdcStatusUpdates() { return "{}"; } };
  const row = await loadWidget(core, 1, 2);
  assert.equal(row.widget, null);
  assert.equal(row.serial, 0);
});

test("clearWidgets during an in-flight load prevents stale cache writes", async () => {
  let release;
  const core = {
    async getWebxdcStatusUpdates() {
      return new Promise((r) => { release = () => r(JSON.stringify([{ serial: 1, payload: { veltaWidget: poll() } }])); });
    },
  };
  const p = loadWidget(core, 1, 44);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(typeof release, "function");
  clearWidgets();
  release();
  await p;
  assert.equal(cachedWidget(1, 44), null);
});

test("the renderer builds text nodes, never aborts on detach and card rebinds cached rows", () => {
  const widget = src("app/js/webxdc-widget.js");
  const chat = src("app/js/chat-view.js");
  assert.equal(widget.includes("innerHTML"), false);
  assert.match(widget, /textContent/);
  assert.doesNotMatch(widget, /!host\.isConnected[\s\S]{0,80}abort/);
  assert.match(widget, /WeakRef/);
  assert.match(chat, /mountWebxdcWidget\(/);
  assert.match(chat, /cached\.querySelector\?\.\("\.webxdc-widget"\)\?\._wxPaint/);
  assert.match(chat, /GROUP_CALL_FILE_RE\.test\(m\.fileName/);
});
