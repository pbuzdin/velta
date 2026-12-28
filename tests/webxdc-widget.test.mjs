// #1020: payload.veltaWidget on the app card. The host draws the newest
// valid widget and, for a vote or a tick, sends the whole next widget.
// `mine` stays local. No DOM in these tests.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseWidget, applyPollVote, applyChecklistToggle, widgetSummary, withLocalVote,
  sendWidgetAction, loadWidget, clearWidgets, cachedWidget, widgetFromUpdates,
} from "../app/js/webxdc-widget.js";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test.beforeEach(() => clearWidgets());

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

function coreWith(updates, send = async () => {}) {
  return {
    updates,
    sent: [],
    async getWebxdcStatusUpdates() { return JSON.stringify(this.updates); },
    async sendWebxdcStatusUpdate(msgId, body, desc) {
      this.sent.push({ msgId, body, desc });
      return send(msgId, body, desc);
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
  const widget = parseWidget({
    payload: {
      veltaWidget: {
        kind: "poll",
        title: "a\u0000b\nc",
        options: [{ id: "a", label: "Soup", count: 2, mine: true }],
      },
    },
  });
  assert.equal(widget.title, "a b c");
  assert.equal("mine" in widget.options[0], false);
  assert.equal(widget.options[0].count, 2);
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

test("the sent body is the next widget without mine or an info line", async () => {
  const core = coreWith([{ serial: 3, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 7, 9);
  const ok = await sendWidgetAction(core, 7, 9, { op: "vote", id: "a" }, { now: 1000, interval: 1000 });
  assert.equal(ok, true);
  const body = JSON.parse(core.sent[0].body);
  assert.equal(body.info, undefined);
  assert.equal(body.summary, "Lunch");
  assert.equal(body.payload.veltaWidget.options[0].count, 2);
  assert.equal(body.payload.veltaWidget.options.some((o) => "mine" in o), false);
  assert.equal(core.sent[0].desc, null);
  assert.equal(cachedWidget(7, 9).widget.options[0].mine, true);
});

test("a second vote inside the interval does not change the cache", async () => {
  const core = coreWith([{ serial: 1, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 1, 9);
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "b" }, { now: 5000, interval: 1000 }), true);
  const snap = JSON.stringify(cachedWidget(1, 9).widget);
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }, { now: 5500, interval: 1000 }), false);
  assert.equal(core.sent.length, 1);
  assert.equal(JSON.stringify(cachedWidget(1, 9).widget), snap);
});

test("an oversized body is refused before the cache changes", async () => {
  const core = coreWith([{ serial: 1, payload: { veltaWidget: poll() } }]);
  await loadWidget(core, 1, 9);
  const before = JSON.stringify(cachedWidget(1, 9).widget);
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }, { now: 1, maxSize: 8 }), false);
  assert.equal(core.sent.length, 0);
  assert.equal(JSON.stringify(cachedWidget(1, 9).widget), before);
});

test("a failed send rolls back and the next try is allowed", async () => {
  const core = coreWith(
    [{ serial: 1, payload: { veltaWidget: poll() } }],
    async () => { throw new Error("rpc"); },
  );
  await loadWidget(core, 1, 9);
  const before = JSON.stringify(cachedWidget(1, 9).widget);
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }, { now: 10, interval: 1000 }), false);
  assert.equal(core.sent.length, 1);
  assert.equal(JSON.stringify(cachedWidget(1, 9).widget), before);
  assert.equal(cachedWidget(1, 9).widget.options[0].mine, false);
  core.sendWebxdcStatusUpdate = async (msgId, body, desc) => {
    core.sent.push({ msgId, body, desc });
  };
  assert.equal(await sendWidgetAction(core, 1, 9, { op: "vote", id: "a" }, { now: 10, interval: 1000 }), true);
  assert.equal(cachedWidget(1, 9).widget.options[0].count, 2);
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
  assert.equal(widgetFromUpdates([{ serial: 4, payload: { x: 1 } }]), null);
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

test("the renderer builds text nodes and the card mounts the widget", () => {
  const widget = src("app/js/webxdc-widget.js");
  const chat = src("app/js/chat-view.js");
  assert.equal(widget.includes("innerHTML"), false);
  assert.match(widget, /textContent/);
  assert.match(chat, /mountWebxdcWidget\(/);
  assert.match(chat, /GROUP_CALL_FILE_RE\.test\(m\.fileName/);
});
