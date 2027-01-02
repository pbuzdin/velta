// #1020: a webxdc app may put a small widget on its newest status update
// at payload.veltaWidget. Velta draws it on the app card and, for a poll
// vote or a checklist tick, sends the next widget through
// send_webxdc_status_update. Each host-sent widget also carries an `action`
// marker (`veltaWidget.action`: {aid, op, ...}); it is NEVER applied onto
// confirmed state with its client-supplied `from` (core status-update rows
// expose no sender id, so deltas are forgeable and replayable). Confirmed
// state folds only sanitized snapshots by serial. Optimistic local `pending`
// actions overlay our own unacked actions only and clear only when an
// update matches our `aid` AND the full action payload. The widget is
// labeled as Webxdc app content in a non-native frame because sender
// attribution is not available. The payload is untrusted: plain text only,
// hard size caps. `mine` never goes on the wire; own poll votes persist
// locally across reloads.

import { LruCache } from "./lru.js";
import { t } from "./i18n.js";

const LIMIT = { title: 80, label: 40, value: 24, score: 12, id: 24, options: 6, items: 8, rows: 6 };
const KINDS = new Set(["poll", "checklist", "score", "total"]);
const VOTES_KEY = "velta-webxdc-votes";
const MAX_SAVED_VOTES = 200;
const MAX_PENDING_PER_WIDGET = 64;

const cache = new LruCache({ maxItems: 100, maxBytes: 2 * 1024 * 1024, sizeOf: (v) => JSON.stringify(v?.widget || {}).length * 2 });
const votes = new Map(); // confirmed own poll option id per account:msg (also persisted locally)
const pending = new Map(); // account:msg -> Map(aid -> wireAction): optimistic local actions not yet read back
const lastSentAt = new Map(); // account:msg -> last successful send timestamp
const queues = new Map(); // account:msg -> Promise chain: spaces sends by sendUpdateInterval
const loads = new Map(); // account:msg -> Promise chain: serializes status-update folds
const coreWatchers = new WeakMap(); // core -> Set<WeakRef<host>> for one shared listener per core
let votesLoaded = false;
let epoch = 1;

function randomAid() {
  if (globalThis.crypto?.getRandomValues) {
    const bytes = new Uint8Array(8);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function widgetKey(accountId, msgId) {
  return `${accountId}:${msgId}`;
}

export function clearWidgets() {
  epoch++;
  cache.clear();
  votes.clear();
  votesLoaded = false;
  pending.clear();
  lastSentAt.clear();
  queues.clear();
  loads.clear();
}

function ensureVotesLoaded() {
  if (votesLoaded) return;
  votesLoaded = true;
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(VOTES_KEY) || "{}");
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v && v.length <= LIMIT.id) votes.set(k, v);
    }
  } catch { /* storage unavailable (sandbox / private mode / Node) */ }
}

function persistVotes() {
  try {
    const keys = [...votes.keys()].slice(-MAX_SAVED_VOTES);
    const out = {};
    for (const k of keys) { const v = votes.get(k); if (v) out[k] = v; }
    globalThis.localStorage?.setItem(VOTES_KEY, JSON.stringify(out));
  } catch { /* keep in-memory votes when storage is unavailable */ }
}

function setSavedVoteMemory(id, optionId) {
  ensureVotesLoaded();
  if (optionId) {
    votes.delete(id);
    votes.set(id, optionId);
    while (votes.size > MAX_SAVED_VOTES) votes.delete(votes.keys().next().value);
  } else votes.delete(id);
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

export function withLocalVote(widget, votedId) {
  if (!widget || widget.kind !== "poll") return widget;
  return {
    ...widget,
    options: widget.options.map((o) => ({ id: o.id, label: o.label, count: o.count, mine: votedId != null && o.id === votedId })),
  };
}

function voteDelta(widget, from, to) {
  if (widget?.kind !== "poll") return null;
  if (to != null && !widget.options.some((o) => o.id === to)) return null;
  const options = widget.options.map((o) => {
    const next = o.count - (from && o.id === from ? 1 : 0) + (to && o.id === to ? 1 : 0);
    return { id: o.id, label: o.label, count: countOf(next) };
  });
  return { widget: { ...widget, options }, vote: to ?? null };
}

export function applyPollVote(widget, votedId, optionId) {
  const id = String(optionId ?? "");
  if (!widget?.options?.some((o) => o.id === id)) return null;
  const nextVote = votedId === id ? null : id;
  const applied = voteDelta(widget, votedId || null, nextVote);
  return { widget: applied.widget, votedId: applied.vote };
}

function setChecklistDone(widget, id, done) {
  const items = widget.items.map((i) => (i.id === id ? { id: i.id, label: i.label, done } : { id: i.id, label: i.label, done: i.done }));
  return { ...widget, items, done: items.filter((i) => i.done).length, total: items.length };
}

export function applyChecklistToggle(widget, itemId) {
  const id = String(itemId ?? "");
  const item = widget?.items?.find((i) => i.id === id);
  if (!item || widget.kind !== "checklist") return null;
  return setChecklistDone(widget, id, !item.done);
}

/** Apply one explicit wire action delta to a clean widget (no `mine`). */
function applyDeltaAction(widget, action) {
  if (!widget || !action || typeof action !== "object" || Array.isArray(action)) return null;
  if (action.op === "vote") {
    const from = action.from != null ? String(action.from) : null;
    const to = action.to != null ? String(action.to) : null;
    return voteDelta(widget, from, to);
  }
  if (action.op === "toggle") {
    const id = String(action.id ?? "");
    if (widget.kind !== "checklist" || !widget.items.some((i) => i.id === id)) return null;
    return { widget: setChecklistDone(widget, id, action.done === true) };
  }
  return null;
}

function actionOf(update) {
  const a = update?.payload?.veltaWidget?.action;
  return a && typeof a === "object" && !Array.isArray(a) ? a : null;
}

/**
 * Fold one update into confirmed state: only the sanitized snapshot, never
 * the client-supplied `action.from` delta. Without core sender attribution a
 * delta can claim arbitrary `from`/`to` or be replayed to fabricate counts.
 */
function foldWidgetUpdate(widget, update) {
  const parsed = parseWidget(update);
  return parsed || widget || null;
}

function sameWireAction(a, p) {
  if (!a || !p || a.op !== p.op) return false;
  if (p.op === "vote") {
    return (a.from ?? null) === (p.from ?? null) && (a.to ?? null) === (p.to ?? null);
  }
  if (p.op === "toggle") {
    return String(a.id ?? "") === String(p.id ?? "") && (a.done === true) === (p.done === true);
  }
  return false;
}

/** Fold updates in array (serial) order onto startWidget; always returns {widget, serial}. */
export function widgetFromUpdates(updates, startWidget = null) {
  let widget = startWidget || null;
  let serial = 0;
  for (const update of updates || []) {
    serial = Math.max(serial, Number(update?.serial) || 0);
    widget = foldWidgetUpdate(widget, update);
  }
  return { widget, serial };
}

export function widgetSummary(widget) {
  if (!widget) return "";
  if (widget.kind === "poll") return clipText(widget.title || widget.options[0]?.label || "", LIMIT.title);
  if (widget.kind === "checklist") return `${widget.done}/${widget.total}`;
  if (widget.kind === "score") return clipText(widget.turn || widget.title || "", LIMIT.title);
  return clipText(widget.value || widget.title || "", LIMIT.title);
}

function foldPendingRaw(id) {
  const row = cache.get(id);
  if (!row?.widget) return null;
  let widget = row.widget;
  let vote = votes.get(id) ?? null;
  const pm = pending.get(id);
  if (pm) {
    for (const a of pm.values()) {
      const applied = applyDeltaAction(widget, a);
      if (applied) {
        widget = applied.widget;
        if (applied.vote !== undefined) vote = applied.vote;
      }
    }
  }
  return { widget, vote, serial: row.serial };
}

export function cachedWidget(accountId, msgId) {
  ensureVotesLoaded();
  const raw = foldPendingRaw(widgetKey(accountId, msgId));
  if (!raw) return null;
  return { serial: raw.serial, widget: withLocalVote(raw.widget, raw.vote) };
}

export function loadWidget(core, accountId, msgId, { refresh = false } = {}) {
  const id = widgetKey(accountId, msgId);
  if (!refresh && cache.has(id)) return Promise.resolve(cache.get(id));
  const prev = loads.get(id) || Promise.resolve();
  const ep = epoch;
  const job = prev.catch(() => {}).then(async () => {
    const before = cache.get(id);
    const since = refresh ? (before?.serial || 0) : 0;
    let updates = [];
    try { updates = JSON.parse(await core.getWebxdcStatusUpdates(Number(msgId), since)) || []; } catch { updates = []; }
    if (!Array.isArray(updates)) updates = [];
    if (ep !== epoch) return cache.get(id) || { widget: null, serial: since };
    const baseSerial = refresh ? (before?.serial || 0) : 0;
    const startWidget = refresh ? (before?.widget || null) : null;
    const folded = widgetFromUpdates(updates, startWidget);
    const row = { widget: folded.widget, serial: Math.max(baseSerial, folded.serial) };
    cache.set(id, row);
    const pm = pending.get(id);
    if (pm?.size) {
      const byAid = new Map();
      for (const u of updates) {
        const a = actionOf(u);
        if (typeof a?.aid !== "string" || a.aid.length > 64) continue;
        const expected = pm.get(a.aid);
        if (expected && sameWireAction(a, expected)) byAid.set(a.aid, a);
      }
      if (byAid.size) {
        let voteChanged = false;
        for (const [aid, a] of byAid) {
          pm.delete(aid);
          if (a.op === "vote" && row.widget?.kind === "poll") { setSavedVoteMemory(id, a.to ?? null); voteChanged = true; }
        }
        if (!pm.size) pending.delete(id);
        if (voteChanged) persistVotes();
      }
    }
    return row;
  });
  loads.set(id, job);
  return job.finally(() => { if (loads.get(id) === job) loads.delete(id); });
}

function dropPending(id, aid) {
  const pm = pending.get(id);
  if (!pm) return;
  pm.delete(aid);
  if (!pm.size) pending.delete(id);
}

/**
 * Optimistically stage a local vote/tick and enqueue its send. Sends are
 * serialized per instance and spaced by `interval` (sendUpdateInterval) —
 * rapid taps wait their turn instead of being dropped. Resolves true on send.
 */
export function sendWidgetAction(core, accountId, msgId, action, { interval = 1000, maxSize = 0, now, wait } = {}) {
  const id = widgetKey(accountId, msgId);
  ensureVotesLoaded();
  const cur = foldPendingRaw(id);
  if (!cur) return Promise.resolve(false);
  const existingPm = pending.get(id);
  if (existingPm && existingPm.size >= MAX_PENDING_PER_WIDGET) return Promise.resolve(false);
  const aid = randomAid();
  let wire = null;
  if (cur.widget.kind === "poll" && action?.op === "vote") {
    const optionId = String(action.id ?? "");
    if (!cur.widget.options.some((o) => o.id === optionId)) return Promise.resolve(false);
    wire = { aid, op: "vote", from: cur.vote ?? null, to: cur.vote === optionId ? null : optionId };
  } else if (cur.widget.kind === "checklist" && action?.op === "toggle") {
    const itemId = String(action.id ?? "");
    const item = cur.widget.items.find((i) => i.id === itemId);
    if (!item) return Promise.resolve(false);
    wire = { aid, op: "toggle", id: item.id, done: !item.done };
  } else return Promise.resolve(false);
  const applied = applyDeltaAction(cur.widget, wire);
  if (!applied) return Promise.resolve(false);
  const nextWidget = applied.widget;
  const body = JSON.stringify({ payload: { veltaWidget: { ...nextWidget, action: wire } }, summary: widgetSummary(nextWidget) });
  const maxBytes = Number(maxSize) || 0;
  if (maxBytes > 0 && new TextEncoder().encode(body).length > maxBytes) return Promise.resolve(false);

  let pm = pending.get(id);
  if (!pm) { pm = new Map(); pending.set(id, pm); }
  pm.set(aid, wire);

  const ep = epoch;
  const clock = typeof now === "function" ? now : now != null ? () => now : () => Date.now();
  const sleep = typeof wait === "function" ? wait : (ms) => new Promise((r) => setTimeout(r, ms));
  const gapMs = Math.max(0, Number(interval) || 0);
  const prevTail = queues.get(id) || Promise.resolve();
  const job = prevTail.catch(() => {}).then(async () => {
    if (ep !== epoch) return false;
    const last = lastSentAt.get(id);
    const delay = last != null ? Math.max(0, last + gapMs - clock()) : 0;
    if (delay > 0) await sleep(delay);
    if (ep !== epoch) return false;
    try {
      await core.sendWebxdcStatusUpdate(Number(msgId), body, null);
    } catch {
      // May have committed before a transport error, or failed outright:
      // pull committed updates first, then drop only an unacknowledged action.
      await loadWidget(core, accountId, msgId, { refresh: true }).catch(() => {});
      if (ep === epoch && pending.get(id)?.has(aid)) dropPending(id, aid);
      return false;
    }
    if (ep !== epoch) return false;
    lastSentAt.set(id, clock());
    // Real core stores the update before resolving; folding by serial acks
    // and removes it from pending in the same synchronous step.
    await loadWidget(core, accountId, msgId, { refresh: true }).catch(() => {});
    return true;
  });
  queues.set(id, job);
  return job.finally(() => { if (queues.get(id) === job) queues.delete(id); });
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
  host.setAttribute("data-untrusted", "true");
  host.append(line("webxdc-widget-source", t("Webxdc app")));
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

function ensureCoreWatcher(core) {
  if (typeof WeakRef === "undefined" || !core?.addEventListener || coreWatchers.has(core)) return;
  const refs = new Set();
  coreWatchers.set(core, refs);
  core.addEventListener("webxdc-status-update", (e) => {
    const msgId = Number(e?.detail?.msgId);
    for (const ref of [...refs]) {
      const host = ref.deref();
      if (!host || host._wxEpoch !== epoch) { refs.delete(ref); continue; }
      if (host._wxMsgId !== msgId) continue;
      // Keep cache (and detached cached rows' DOM) fresh; never abort on detach.
      loadWidget(core, host._wxAccountId, host._wxMsgId, { refresh: true })
        .then(() => host._wxPaint?.())
        .catch(() => {});
    }
  });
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
  const ep = epoch;
  host._wxAccountId = accountId;
  host._wxMsgId = msgId;
  host._wxEpoch = ep;
  const paint = () => {
    if (host._wxEpoch !== ep) return;
    const activeEl = typeof document !== "undefined" ? document.activeElement : null;
    const opts = host.querySelectorAll("button.webxdc-widget-opt");
    const focusedIdx = activeEl && host.contains?.(activeEl) ? [...opts].indexOf(activeEl) : -1;
    const row = cachedWidget(accountId, msgId);
    renderWidget(host, row?.widget || null, (action) => {
      const p = sendWidgetAction(core, accountId, msgId, action, limits() || {});
      paint(); // optimistic paint right away
      Promise.resolve(p).then(() => paint(), () => paint());
    });
    if (focusedIdx >= 0) host.querySelectorAll("button.webxdc-widget-opt")[focusedIdx]?.focus?.();
    if (host.isConnected && alive()) onHeight?.();
  };
  host._wxPaint = paint;
  ensureCoreWatcher(core);
  const refs = coreWatchers.get(core);
  if (refs && (host._wxRefEpoch !== ep || host._wxRefCore !== core)) {
    host._wxRefEpoch = ep;
    host._wxRefCore = core;
    if (refs.size > 128) for (const ref of [...refs]) { if (!ref.deref()) refs.delete(ref); }
    refs.add(new WeakRef(host));
  }
  paint();
  loadWidget(core, accountId, msgId).then(() => { if (host._wxEpoch === ep) paint(); }).catch(() => {});
}
