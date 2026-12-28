// #1020: a webxdc app may put a small widget on its newest status update
// at payload.veltaWidget. Velta draws it on the app card and, for a poll
// vote or a checklist tick, sends the whole next widget back through
// send_webxdc_status_update. Other clients ignore the key. The payload is
// untrusted: plain text only, hard size caps. `mine` never goes on the wire.

const LIMIT = { title: 80, label: 40, value: 24, score: 12, id: 24, options: 6, items: 8, rows: 6 };
const KINDS = new Set(["poll", "checklist", "score", "total"]);

const cache = new Map(); // account:msg -> { widget, serial }
const votes = new Map(); // account:msg -> option id | null
const sentAt = new Map();
const inflight = new Map();

export function widgetKey(accountId, msgId) {
  return `${accountId}:${msgId}`;
}

export function clearWidgets() {
  cache.clear();
  votes.clear();
  sentAt.clear();
  inflight.clear();
}

export function clipText(value, max) {
  return String(value ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

function countOf(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(9999, Math.floor(n));
}

function rowsOf(value) {
  return Array.isArray(value) ? value : [];
}

function takeIds(list, max, map) {
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= max) break;
    if (!item || typeof item !== "object") continue;
    const row = map(item, out.length);
    if (!row || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row);
  }
  return out;
}

function idOf(value, fallback) {
  return clipText(value, LIMIT.id) || String(fallback);
}

/** Latest valid widget, or null. `mine` on a poll option is ignored. */
export function parseWidget(update) {
  const raw = update?.payload?.veltaWidget;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const kind = String(raw.kind || "");
  if (!KINDS.has(kind)) return null;
  const title = clipText(raw.title, LIMIT.title);
  if (kind === "poll") {
    const options = takeIds(rowsOf(raw.options), LIMIT.options, (o, i) => {
      const label = clipText(o.label, LIMIT.label);
      if (!label) return null;
      return { id: idOf(o.id, i), label, count: countOf(o.count) };
    });
    if (!options.length) return null;
    return { kind, title, options };
  }
  if (kind === "checklist") {
    const items = takeIds(rowsOf(raw.items), LIMIT.items, (o, i) => {
      const label = clipText(o.label, LIMIT.label);
      if (!label) return null;
      return { id: idOf(o.id, i), label, done: o.done === true };
    });
    if (!items.length) return null;
    return { kind, title, items, done: items.filter((i) => i.done).length, total: items.length };
  }
  if (kind === "score") {
    const rows = takeIds(rowsOf(raw.rows), LIMIT.rows, (o, i) => {
      const label = clipText(o.label, LIMIT.label);
      if (!label) return null;
      return { id: idOf(o.id, i), label, score: clipText(o.score, LIMIT.score) };
    });
    if (!rows.length) return null;
    return { kind, title, rows, turn: clipText(raw.turn, LIMIT.label) };
  }
  const value = clipText(raw.value, LIMIT.value);
  if (!value) return null;
  return { kind, title, value, caption: clipText(raw.caption, LIMIT.label) };
}

export function widgetFromUpdates(updates) {
  let widget = null;
  let serial = 0;
  for (const update of updates || []) {
    const next = parseWidget(update);
    serial = Math.max(serial, Number(update?.serial) || 0);
    if (next) widget = next;
  }
  return widget ? { widget, serial } : null;
}

export function withLocalVote(widget, votedId) {
  if (!widget || widget.kind !== "poll") return widget;
  return {
    ...widget,
    options: widget.options.map((o) => ({ ...o, mine: votedId != null && o.id === votedId })),
  };
}

export function applyPollVote(widget, votedId, optionId) {
  const id = String(optionId ?? "");
  if (!widget?.options?.some((o) => o.id === id)) return null;
  const nextVote = votedId === id ? null : id;
  const options = widget.options.map((o) => {
    let count = o.count;
    if (votedId && o.id === votedId) count = Math.max(0, count - 1);
    if (nextVote && o.id === nextVote) count += 1;
    return { id: o.id, label: o.label, count };
  });
  return { widget: { ...widget, options }, votedId: nextVote };
}

export function applyChecklistToggle(widget, itemId) {
  const id = String(itemId ?? "");
  if (!widget?.items?.some((i) => i.id === id)) return null;
  const items = widget.items.map((i) => (i.id === id ? { ...i, done: !i.done } : { ...i }));
  return { ...widget, items, done: items.filter((i) => i.done).length, total: items.length };
}

export function widgetSummary(widget) {
  if (!widget) return "";
  if (widget.kind === "poll") return clipText(widget.title || widget.options[0]?.label || "", LIMIT.title);
  if (widget.kind === "checklist") return `${widget.done}/${widget.total}`;
  if (widget.kind === "score") return clipText(widget.turn || widget.title || "", LIMIT.title);
  return clipText(widget.value || widget.title || "", LIMIT.title);
}

export function cachedWidget(accountId, msgId) {
  const row = cache.get(widgetKey(accountId, msgId));
  if (!row?.widget) return null;
  return { serial: row.serial, widget: withLocalVote(row.widget, votes.get(widgetKey(accountId, msgId)) ?? null) };
}

export async function loadWidget(core, accountId, msgId, { refresh = false } = {}) {
  const id = widgetKey(accountId, msgId);
  if (!refresh && cache.has(id)) return cache.get(id);
  if (inflight.has(id)) return inflight.get(id);
  const job = (async () => {
    const since = refresh ? (cache.get(id)?.serial || 0) : 0;
    let updates = [];
    try {
      updates = JSON.parse(await core.getWebxdcStatusUpdates(Number(msgId), since)) || [];
    } catch { updates = []; }
    if (!Array.isArray(updates)) updates = [];
    let serial = Math.max(since, cache.get(id)?.serial || 0);
    let widget = cache.get(id)?.widget || null;
    for (const update of updates) {
      serial = Math.max(serial, Number(update?.serial) || 0);
      const next = parseWidget(update);
      if (next) widget = next;
    }
    const row = { widget, serial };
    cache.set(id, row);
    return row;
  })();
  inflight.set(id, job);
  try { return await job; } finally { inflight.delete(id); }
}

export async function sendWidgetAction(core, accountId, msgId, action, { interval = 1000, maxSize = 0, now = Date.now() } = {}) {
  const id = widgetKey(accountId, msgId);
  const row = cache.get(id);
  if (!row?.widget) return false;
  const prevVote = votes.has(id) ? votes.get(id) : undefined;
  let next = null;
  let vote = votes.get(id) ?? null;
  if (row.widget.kind === "poll" && action?.op === "vote") {
    const applied = applyPollVote(row.widget, vote, action.id);
    if (!applied) return false;
    next = applied.widget;
    vote = applied.votedId;
  } else if (row.widget.kind === "checklist" && action?.op === "toggle") {
    next = applyChecklistToggle(row.widget, action.id);
    if (!next) return false;
  } else return false;
  const body = JSON.stringify({ payload: { veltaWidget: next }, summary: widgetSummary(next) });
  if (maxSize > 0 && body.length > maxSize) return false;
  if (sentAt.has(id) && now - sentAt.get(id) < interval) return false;
  const prev = { widget: row.widget, serial: row.serial };
  sentAt.set(id, now);
  cache.set(id, { widget: next, serial: row.serial });
  if (next.kind === "poll") votes.set(id, vote);
  try {
    await core.sendWebxdcStatusUpdate(Number(msgId), body, null);
    return true;
  } catch {
    cache.set(id, prev);
    if (prevVote === undefined) votes.delete(id);
    else votes.set(id, prevVote);
    sentAt.delete(id);
    return false;
  }
}

function line(className, text) {
  const el = document.createElement("div");
  el.className = className;
  el.textContent = text;
  return el;
}

function actionButton(className, label, pressed, onClick) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.setAttribute("aria-pressed", String(!!pressed));
  const name = document.createElement("span");
  name.textContent = label;
  button.append(name);
  button.addEventListener("click", (e) => { e.stopPropagation(); onClick(); });
  return button;
}

/** Replace host contents. Every string from the app is a text node. */
export function renderWidget(host, widget, onAction) {
  host.replaceChildren();
  if (!widget) { host.hidden = true; return; }
  host.hidden = false;
  if (widget.title) host.append(line("webxdc-widget-title", widget.title));
  if (widget.kind === "poll") {
    for (const option of widget.options) {
      const button = actionButton("webxdc-widget-opt" + (option.mine ? " is-mine" : ""), option.label, option.mine, () => onAction({ op: "vote", id: option.id }));
      const count = document.createElement("span");
      count.className = "webxdc-widget-count";
      count.textContent = String(option.count);
      button.append(count);
      host.append(button);
    }
    return;
  }
  if (widget.kind === "checklist") {
    const bar = document.createElement("div");
    bar.className = "webxdc-widget-bar";
    bar.setAttribute("role", "progressbar");
    bar.setAttribute("aria-valuemin", "0");
    bar.setAttribute("aria-valuemax", String(widget.total));
    bar.setAttribute("aria-valuenow", String(widget.done));
    const fill = document.createElement("span");
    fill.style.width = `${widget.total ? Math.round((100 * widget.done) / widget.total) : 0}%`;
    bar.append(fill);
    host.append(bar, line("webxdc-widget-meta", `${widget.done}/${widget.total}`));
    for (const item of widget.items) {
      host.append(actionButton("webxdc-widget-opt" + (item.done ? " is-mine" : ""), item.label, item.done, () => onAction({ op: "toggle", id: item.id })));
    }
    return;
  }
  if (widget.kind === "score") {
    if (widget.turn) host.append(line("webxdc-widget-meta", widget.turn));
    for (const row of widget.rows) {
      const lineEl = document.createElement("div");
      lineEl.className = "webxdc-widget-row";
      const label = document.createElement("span");
      label.textContent = row.label;
      const score = document.createElement("span");
      score.className = "webxdc-widget-count";
      score.textContent = row.score;
      lineEl.append(label, score);
      host.append(lineEl);
    }
    return;
  }
  host.append(line("webxdc-widget-total", widget.value));
  if (widget.caption) host.append(line("webxdc-widget-meta", widget.caption));
}

export function mountWebxdcWidget(card, accountId, msgId, core, { alive = () => true, onHeight, limits = () => ({}) } = {}) {
  if (typeof document === "undefined" || !card) return;
  let host = card.querySelector(".webxdc-widget");
  if (!host) {
    host = document.createElement("div");
    host.className = "webxdc-widget";
    host.hidden = true;
    const before = card.querySelector(".webxdc-actions, .webxdc-start");
    if (before) before.before(host);
    else card.append(host);
  }
  const paint = () => {
    if (!alive()) return;
    const row = cachedWidget(accountId, msgId);
    renderWidget(host, row?.widget || null, (action) => {
      const lim = limits() || {};
      sendWidgetAction(core, accountId, msgId, action, lim).then((sent) => {
        if (sent && alive()) paint();
        onHeight?.();
      });
    });
    onHeight?.();
  };
  paint();
  loadWidget(core, accountId, msgId).then(() => { if (alive()) paint(); }).catch(() => {});
  if (host.dataset.watch === "1") return;
  host.dataset.watch = "1";
  const watch = new AbortController();
  core.addEventListener?.("webxdc-status-update", (e) => {
    if (!host.isConnected) {
      watch.abort();
      return;
    }
    if (Number(e?.detail?.msgId) !== Number(msgId)) return;
    loadWidget(core, accountId, msgId, { refresh: true }).then(() => {
      if (!alive() || !host.isConnected) {
        watch.abort();
        return;
      }
      paint();
    }).catch(() => {});
  }, { signal: watch.signal });
}
