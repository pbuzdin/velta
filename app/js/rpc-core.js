// rpc-core.js — drop-in replacement for MockCore that talks to the real
// deltachat core over a pluggable JSON-RPC transport:
//   • Tauri IPC (inside the desktop/Android Tauri shell)
// Same interface + events as mock-core.js, so app.js doesn't care which one is active.
//
// Method names, parameter order and response shapes follow
// deltachat-jsonrpc/src/api.rs and api/types/*.

import { STOCK_OVERRIDES, SUPPRESSED_DEVICE_LABELS } from "./velta-strings.js";
import { t } from "./i18n.js";
import { xferDisplayText, xferVisibleText } from "./iroh-xfer.js";
import { bytesFromBase64 } from "./app-browser.js";

let nextId = 1;

// Which category chip a chat belongs to in the chat-list bar (#57). "all" is
// the bar's unfiltered state and is never returned here. Special and request
// chats are "system"; a 1:1 chat is "bots" when its contact is a bot,
// "people" otherwise (unknown contact counts as people — the safe default).
// provide_backup / get_backup run for the whole transfer (minutes). The
// default 30 s timeout made the receiver skip start_io after a slow import
// and re-attached the sender proxy mid-transfer.
export const BACKUP_TRANSFER_TIMEOUT_MS = 60 * 60 * 1000;

export function chatCategoryOf(chat, isBot = () => false) {
  if (chat.kind === "saved" || chat.kind === "device" || chat.kind === "deaddrop") return "system";
  if (chat.kind === "group") return "groups";
  if (chat.kind === "channel") return "channels";
  if (chat.kind === "single") return isBot(chat.contactId) ? "bots" : "people";
  return "system";
}

// The Unread chip is orthogonal to the kind chips — any kind can be unread —
// so it filters across chatCategoryOf's buckets instead of being one of them.
export function chatIsUnread(chat) {
  return (chat.unread || 0) > 0;
}

// #83: low-battery marker — pure decision for the auto 🪫 reaction. While
// the phone reports low + unplugged, the marker lives on the latest outgoing
// message (cleared from the previous one); when the state ends (charger,
// healthy battery, feature off) the marker is removed. add/clear are null
// when nothing needs to happen.
export function batteryReactionPlan(sentMsgId, prevReactedId, lowActive) {
  if (lowActive) {
    if (sentMsgId === prevReactedId) return { add: null, clear: null };
    return { add: sentMsgId, clear: prevReactedId || null };
  }
  if (prevReactedId) return { add: null, clear: prevReactedId };
  return { add: null, clear: null };
}

// Category swipe step for a touch drag (#57): +1 next chip, -1 previous,
// 0 not a swipe. Axis-locked — the drag must travel the threshold
// horizontally AND stay clearly horizontal, so vertical list scrolling and
// the pull-to-refresh zone never trigger it.
export function swipeCategoryStep(dx, dy, threshold = 48) {
  if (Math.abs(dx) < threshold || Math.abs(dx) < Math.abs(dy) * 1.4) return 0;
  return dx < 0 ? 1 : -1;
}

// Groups and channels `contactId` is a member of. `contactIdsOf(chatId)`
// returns that chat's contact ids. `alive() === false` stops the walk so a
// closed sheet does not keep issuing RPCs. Callers must not pass
// getChatMembers: that loads the full chat and every contact.
export async function chatsInCommon(chats, contactId, contactIdsOf, alive = () => true) {
  const common = [];
  const want = Number(contactId);
  for (const c of chats || []) {
    if (!alive()) break;
    if (c?.kind !== "group" && c?.kind !== "channel") continue;
    if (c.id == null || c.id === "") continue;
    let ids;
    try { ids = await contactIdsOf(c.id); }
    catch { continue; }
    if (!alive()) break;
    if (Number.isFinite(want) && (ids || []).some(id => Number(id) === want)) common.push(c);
  }
  return common;
}

// Backstop for the event long-poll. The backend parks get_next_event until an
// event exists (no server-side timeout), so the ordinary 30 s RPC timeout must
// not apply — see _callEventPoll. Long enough that healthy polls rarely hit it
// (only truly quiet accounts), finite so a parked request can't outlive a
// dead connection indefinitely.
const EVENT_POLL_TIMEOUT_MS = 240_000;

// VENDORISSUES #11: the user's "Use for sending" relay (a transport addr).
// Velta-owned ui key read by core patch #11 — not configured_addr, which
// upstream #8711 removes. The flag marks the one-time configured_addr
// adoption as done for that account.
export const SEND_TRANSPORT_KEY = "ui.velta.send_transport";
export const SEND_TRANSPORT_MIGRATED_KEY = "ui.velta.send_transport_migrated";
const sameAddr = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
// The JSON-RPC server answers set/get_config for a key the core no longer
// knows with `unknown key "<key>"` (deltachat-jsonrpc api.rs).
const isUnknownConfigKey = err => /unknown key/i.test(String(err?.message || err));

import { debugLog, reportCheckpoint } from "./diagnostics.js";
import { pageBounds, channelAuthorId, isAvifAttachment } from "./format.js";
import { LruCache } from "./lru.js";
import { reencodeCoreQrSvg, brandCoreQrSvg, brandAnyQrSvg, qrSvg } from "./qr-encode.js";
import { rustLog, tauriInvoke } from "./tauri.js";

// Bounded (lru.js): message-id lists of the 20 most recently used chats, or
// 2 MB (8 bytes per id), whichever first. A miss re-asks get_message_ids;
// an evicted list is not pushed to (get()?.push), so nothing goes stale.
function newMsgIdCache() {
  return new LruCache({ maxItems: 20, maxBytes: 2 * 1024 * 1024,
    sizeOf: (ids) => (Array.isArray(ids) ? ids.length * 8 : 0) });
}


// ADMIN_GROUPS_DISABLED (#177): admin groups are disabled and archived since
// core 2.71.0 (archive/admin-groups/README.md); the core has no
// create_group_with_admin and FullChat has no groupAdminId. A request for an
// "admin-group" creates an ordinary group.
const ADMIN_GROUPS_RPC = false;

export class JsonRpcCore extends EventTarget {
  /**
   * transport: {
   *   name: string,                  // "tauri" | "android-webview" | "worker-wasm"
   *   send(line: string): void,      // deliver one JSON-RPC request line
   *   setReceiver(fn): Promise|void, // register handler for incoming lines
   * }
   */
  constructor(transport) {
    super();
    this.transport = transport;
    this.accountId = null;
    this.accountEpoch = 0;
    this._accountTransitionBusy = false;
    this.pending = new Map();     // rpc id -> {resolve, reject, onLate?}
    this.msgIdCache = newMsgIdCache();  // chatId -> [msgIds ascending]
    // contactId -> the bot's live authname. Core never renames a bot's
    // contact (Sender header => prevent_rename): displayname stays the
    // first-seen name forever, while authname tracks the bot's current
    // set_config("displayname") from every incoming message. Bots carry no
    // meaningful manual rename, so the UI shows authname for them.
    this._botNames = new Map();
    this._msgIdGen = 0; // bumped by every id-cache invalidation (see getMessageIds)
    this._sendingIds = new Set(); // msgIds handed to the core, not yet delivered/failed
    this._sendingBackstopTimer = null;
    // Latest known delivery state per outgoing msgId (MsgDelivered/MsgRead/
    // MsgFailed) — lets a just-inserted sent row reconcile past events.
    this._msgStateHints = new Map();
    this.eventPollTimeoutMs = EVENT_POLL_TIMEOUT_MS;
    this._eventPollMethod = "get_next_event_batch";
    // Emits chatlist-changed / chatlist-item-changed (see _handleCoreEvent):
    // app.js refreshes the chat list incrementally only for cores that do.
    this.chatlistEvents = true;
    this._eventChain = Promise.resolve(); // serializes core event handlers (arrival order)
    this._eventsQueued = 0;               // handlers queued or running on _eventChain
    this.slowRpcMs = 2000;                // "rpc slow:" log threshold
    this._timedOut = new Map();           // id -> {method, started} after a timeout
    this.eventHandlerStallMs = 2000;      // max time one slow handler holds the queue
    // Per-method RPC latency histogram (bench harness, #0): count/total/max
    // per method, recorded in _callWithTimeout's done(). Bounded by the number
    // of distinct RPC methods; the long-parked event poll is excluded.
    this._perf = new Map();
    this._onLine = this._onLine.bind(this);
  }

  _perfRecord(method, ms) {
    if (method === this._eventPollMethod) return;
    let e = this._perf.get(method);
    if (!e) this._perf.set(method, (e = { count: 0, total: 0, max: 0 }));
    e.count++;
    e.total += ms;
    if (ms > e.max) e.max = ms;
  }

  // Sorted slowest-first: [{method, count, total, max, avg}].
  perfSummary() {
    return [...this._perf.entries()]
      .map(([method, e]) => ({ method, count: e.count, total: e.total, max: e.max, avg: e.total / e.count }))
      .sort((a, b) => b.total - a.total);
  }

  _emit(name, detail) { this.dispatchEvent(new CustomEvent(name, { detail })); }

  _isCurrentAccount(epoch) {
    return epoch === this.accountEpoch && !this._accountTransitionBusy;
  }

  _emitAccount(name, detail, epoch) {
    if (this._isCurrentAccount(epoch)) this._emit(name, detail);
  }

  // Outgoing messages between send_msg and their MsgDelivered/MsgFailed event.
  // Drives the relay status line's sending dashes.
  _trackSending(msgId) {
    const wasEmpty = this._sendingIds.size === 0;
    this._sendingIds.add(msgId);
    this._emit("send-activity", { sending: true });
    if (wasEmpty) this._armSendingBackstop();
  }

  _untrackSending(msgId) {
    if (!this._sendingIds.delete(msgId)) return;
    if (this._sendingIds.size === 0) {
      clearTimeout(this._sendingBackstopTimer);
      this._emit("send-activity", { sending: false });
    } else {
      this._armSendingBackstop(); // keep covering the remaining ids
    }
  }

  // MsgDelivered/MsgFailed can be lost without the UI ever seeing them: the
  // Android background poller consumes events while the app is hidden
  // (AGENTS §9.2), a transport reconnect drops what was emitted mid-flight,
  // and a pending message deleted before delivery never delivers at all —
  // each left the sending dashes stuck on the relay status line. Two
  // defenses: reconcileSending() asks the core for the real state (wired to
  // visibility resume and reconnect in app.js), and a backstop force-clears
  // a set that stayed non-empty for `sendingBackstopMs` (instance knob for
  // tests; ceiling: a send legitimately pending longer loses its dashes).
  _armSendingBackstop() {
    clearTimeout(this._sendingBackstopTimer);
    this._sendingBackstopTimer = setTimeout(() => {
      if (!this._sendingIds.size) return;
      this._sendingIds.clear();
      this._emit("send-activity", { sending: false });
    }, this.sendingBackstopMs ?? 90000);
    this._sendingBackstopTimer?.unref?.();
  }

  // The Android background poller consumes core events while the page is
  // hidden (AGENTS §9.2), and those events carry the per-chat id-list
  // invalidations — resume refetches must not trust the cache (#411).
  invalidateAllChats() {
    this._msgIdGen++; // in-flight id fetches must not cache a pre-clear list
    this.msgIdCache.clear();
  }

  async reconcileSending() {
    if (!this._sendingIds.size || this._accountTransitionBusy) return;
    const accountId = this.accountId;
    const accountEpoch = this.accountEpoch;
    for (const msgId of [...this._sendingIds]) {
      if (!this._isCurrentAccount(accountEpoch)) return;
      let state = null;
      try {
        state = this._mapState((await this._call("get_message", accountId, msgId))?.state);
      } catch { /* gone — deleted before delivery */ }
      if (state !== "pending") this._untrackSending(msgId);
    }
  }

  _beginAccountChange() {
    if (this._accountTransitionBusy) throw new Error("account transition already in progress");
    this._accountTransitionBusy = true;
    this.accountEpoch++;
    this.msgIdCache = newMsgIdCache();
    this._msgStateHints.clear();
    this._callStateCache = new Map(); // call ids are per-account
    if (this._sendingIds.size) {
      this._sendingIds.clear();
      clearTimeout(this._sendingBackstopTimer);
      this._emit("send-activity", { sending: false });
    }
    this._emit("account-changing", { accountId: this.accountId, accountEpoch: this.accountEpoch });
  }

  async _finishAccountChange(failed) {
    try {
      if (failed) {
        // Selection can change in the core even when persisting it fails.
        this.accountId = await this._call("get_selected_account_id");
      }
    } catch (error) {
      this._emit("diagnostic", { level: "warning", message: `Could not reconcile selected account: ${error?.message || error}` });
    } finally {
      // Invalidate work started during the transition too, including A -> B -> A.
      this.accountEpoch++;
      this.msgIdCache = newMsgIdCache();
      this._botNames = new Map();
      this._accountTransitionBusy = false;
      this._emit("account-changed", { accountId: this.accountId, accountEpoch: this.accountEpoch });
    }
  }

  /* ---------------- low-level JSON-RPC over the transport ---------------- */

  async init() {
    await this.transport.setReceiver(this._onLine);

    // Fail fast during the handshake: a socket that accepted but doesn't
    // answer RPC within a few seconds is a broken/stale service — better to
    // fall back quickly than to hang the whole app on 30s timeouts.
    const ids = await this._callWithTimeout(10000, "get_all_account_ids");
    await this._applyVeltaStrings();
    if (ids.length === 0) {
      this.accountId = await this._callWithTimeout(4000, "add_account");
    } else {
      this.accountId = await this._callWithTimeout(4000, "get_selected_account_id");
      if (!this.accountId || !ids.includes(this.accountId)) this.accountId = ids[0];
    }
    await this._callWithTimeout(4000, "select_account", this.accountId);
    // #101 "sync only active profile": renderer-owned flag, persisted in
    // localStorage and read here because init() runs inside createCore
    // before app.js could set it. All for-all-accounts IO paths funnel
    // through _startIo so the flag holds everywhere.
    try { this.syncOnlyActive = localStorage.getItem("velta-sync-only-active") === "1"; } catch {}
    await this._startIo();
    this._pollEvents();
    await this._checkpointReported();
    return this;
  }

  // Re-establish the transport (e.g. after the service APK was restarted)
  // without dropping this core instance, so all UI listeners stay bound.
  async reconnect() {
    const { accountId, accountEpoch } = this;
    if (!this.transport.reconnect) return false;
    const ok = await this.transport.reconnect();
    if (!ok) return false;
    // fail all pending calls from the dead connection
    for (const { reject } of this.pending.values()) reject(new Error("reconnecting"));
    this.pending.clear();
    this._timedOut.clear(); // their late answers belong to the old connection
    await this.transport.setReceiver(this._onLine);
    // A restarted service is a fresh core process: stock overrides are gone.
    await this._applyVeltaStrings();
    if (!this._isCurrentAccount(accountEpoch)) return false;
    await this._call("select_account", accountId);
    await this._startIo();
    // #28: reconnect after a service restart re-arms IO unconditionally —
    // pause it again if the device still has no network.
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      await this._call("stop_io_for_all_accounts").catch(() => {});
    }
    this._invalidateChat(0, accountEpoch);
    return true;
  }

  // #101 "sync only active profile": when set, only the selected account
  // runs mail IO (background profiles are fully quiesced). The flag itself
  // is read from localStorage in init(); these helpers are the single funnel
  // so every IO path honors it.
  get syncOnlyActive() { return this._syncOnlyActive === true; }
  set syncOnlyActive(v) { this._syncOnlyActive = v === true; }

  async _startIo() {
    if (this.syncOnlyActive) await this._call("start_io", this.accountId);
    else await this._call("start_io_for_all_accounts");
  }

  // Applies the mode mid-session: ON quiesces every non-selected account
  // right away; OFF restarts IO for all accounts.
  async applySyncMode() {
    if (this.syncOnlyActive) {
      const ids = await this._call("get_all_account_ids").catch(() => []);
      await Promise.all(ids
        .filter(id => String(id) !== String(this.accountId))
        .map(id => this._call("stop_io", id).catch(() => {})));
    } else {
      await this._startIo();
    }
  }

  // #249: a stop that does not finish (IO tasks stuck behind a wedged DB)
  // must not keep the restart from trying a start; both are bounded.
  async restartIo({ stopTimeoutMs = 15000 } = {}) {
    try {
      await this._callWithTimeout(stopTimeoutMs, "stop_io_for_all_accounts");
    } catch (e) {
      this._emit("diagnostic", { level: "warning", message: `Core I/O stop did not finish: ${e?.message || e}; starting anyway` });
    }
    await this._startIo();
    await this._call("maybe_network");
    this._emit("diagnostic", { level: "info", message: "Core network I/O restarted" });
    return true;
  }

  // #28: airplane/offline — the core's IMAP/SMTP retry loops keep hammering a
  // dead network (retry storms in the log, battery drain). The webview's
  // connectivity signal reports false exactly in the cases that matter
  // (airplane mode, no interface), so the app pauses IO when it fires and
  // resumes — with a maybe_network nudge — when the network returns.
  // Optimistic link failures (interface up, router dead) still read online;
  // the core's own retry handling covers those.
  // Cheap reconnect nudge (no IO restart) for network-changed signals.
  async nudgeNetwork() {
    try { await this._call("maybe_network"); return true; } catch { return false; }
  }

  async setNetworkIo(on) {
    try {
      if (on) {
        await this._startIo();
        await this._call("maybe_network");
      } else {
        await this._call("stop_io_for_all_accounts");
      }
      this._emit("diagnostic", {
        level: "info",
        message: on ? "Network is back — core I/O resumed" : "No network — core I/O paused",
      });
      return true;
    } catch { return false; } // mock core / transient transport loss
  }

  _onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    // Android: an event batch the Rust background poller took off the core's
    // queue after the UI came back (or whose Rust waiter was gone) is
    // forwarded here as a notification instead of being dropped (#21/#22).
    // It is dispatched exactly like this core's own poll results.
    if (msg.id == null && msg.method === "velta_core_events") {
      this._dispatchPollResult(msg.params?.[0]);
      return;
    }
    if (msg.id != null && this._timedOut.has(msg.id)) {
      const { method, started } = this._timedOut.get(msg.id);
      this._timedOut.delete(msg.id);
      this._rpcLog(`rpc late: ${method} answered after ${Date.now() - started} ms`);
      return;
    }
    if (msg.id != null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      const { resolve, reject, onLate } = entry;
      this.pending.delete(msg.id);
      // onLate exists only for event-poll entries, and must run only when
      // the caller was already backstopped (entry.settled): those callers
      // are gone, so the late response is processed here instead of dropped.
      // A live poll entry is delivered through its resolve() below; running
      // the hook there too dispatched every single core event exactly twice.
      if (onLate && entry.settled) onLate(msg);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    }
  }

  _rpcLog(msg) { try { rustLog(msg); } catch {} }

  // Stall diagnostics (Refs #176): the oldest calls still waiting, so a
  // timeout line names what the core is busy with ("; oldest: m 29s, ...").
  // The event long poll parks by design and is left out.
  _inFlightSummary(max = 6) {
    const now = Date.now();
    const rows = [];
    for (const e of this.pending.values()) {
      if (!e.method || !e.started || e.method === this._eventPollMethod) continue;
      rows.push([e.method, now - e.started]);
    }
    if (!rows.length) return "";
    rows.sort((a, b) => b[1] - a[1]);
    return "; oldest: " + rows.slice(0, max).map(([m, ms]) => `${m} ${Math.round(ms / 100) / 10}s`).join(", ");
  }

  // Core watchdog (#240): the oldest unresolved call (event long poll
  // excluded — it parks by design), including client-timed-out calls still
  // awaiting a late response, or null.
  // opts (watchdog false positives): skip = Set of methods that are slow by
  // design (network/backup), since = ages count from here at most (app
  // resume: frozen timers must not age calls), forgetMs = a timed-out call
  // whose answer never came stops counting after this long.
  oldestInFlight(now = Date.now(), { skip = null, since = 0, forgetMs = Infinity } = {}) {
    let best = null;
    const live = [...this.pending.values()].map(e => [e, false]);
    const late = [...this._timedOut.values()].map(e => [e, true]);
    for (const [e, timedOut] of [...live, ...late]) {
      if (!e.method || !e.started || e.method === this._eventPollMethod) continue;
      if (skip?.has(e.method)) continue;
      if (timedOut && now - e.started >= forgetMs) continue;
      const ms = now - Math.max(e.started, since);
      if (!best || ms > best.ms) best = { method: e.method, ms };
    }
    return best;
  }

  _call(method, ...params) {
    return this._callWithTimeout(30000, method, ...params);
  }

  _callWithTimeout(timeoutMs, method, ...params) {
    return this._callWithSignal(timeoutMs, method, params, null);
  }

  // signal (optional): aborts only our local waiter (pending entry removed,
  // response id unregistered so a late answer is ignored). Unlike timeout,
  // an abort never moves the call to _timedOut and never touches _callEventPoll
  // entries (Refs #25, #176).
  _callWithSignal(timeoutMs, method, params, signal) {
    if (signal?.aborted) return Promise.reject(Object.assign(new Error("Aborted"), { name: "AbortError" }));
    const id = nextId++;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    const started = Date.now();
    return new Promise((resolve0, reject0) => {
      // Stall diagnostics (Refs #176): a call slower than slowRpcMs logs
      // "rpc slow: METHOD took N ms"; one that times out is remembered so
      // its late answer logs "rpc late: METHOD answered after N ms" (a
      // stalled core) — no late line means the answer was lost.
      let timer = 0;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const done = () => {
        cleanup();
        const ms = Date.now() - started;
        this._perfRecord(method, ms);
        if (ms >= this.slowRpcMs) this._rpcLog(`rpc slow: ${method} took ${ms} ms`);
      };
      const resolve = v => { done(); resolve0(v); };
      const reject = e => { done(); reject0(e); };
      const onAbort = () => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        cleanup();
        reject0(Object.assign(new Error("Aborted"), { name: "AbortError" }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve, reject, method, started });
      try {
        const result = this.transport.send(line);
        // Tauri IPC returns a promise; catch invoke errors immediately
        if (result && typeof result.then === "function") {
          result.catch(e => {
            if (this.pending.has(id)) {
              this.pending.delete(id);
              reject(e);
            }
          });
        }
      } catch (e) {
        this.pending.delete(id);
        reject(e);
        return;
      }
      if (signal?.aborted) { onAbort(); return; }
      timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          this._timedOut.set(id, { method, started });
          this._perfRecord(method, Date.now() - started);
          if (this._timedOut.size > 200) this._timedOut.delete(this._timedOut.keys().next().value);
          this._rpcLog(`rpc timeout: ${method} after ${Date.now() - started} ms (${this.pending.size} still pending${this._inFlightSummary()})`);
          cleanup();
          reject0(new Error("rpc timeout: " + method));
        }
      }, timeoutMs);
    });
  }

  // Long-poll get_next_event_batch. The backend parks the request until at
  // least one event exists and then returns everything already queued (up to
  // ~100 events), so a burst (startup, sync, a busy group) drains in one
  // round trip instead of one event per poll (issue #25: the old loop paid a
  // 250 ms pause per event, capping the UI at 4 events/s). A client-side
  // timeout that DELETED the pending entry would lose events: the backend
  // waiter stays parked, consumes the next batch, and its response arrives
  // for an id the frontend no longer expects. This call therefore uses the
  // long backstop (not the 30 s default) and keeps the entry registered after
  // the backstop fires — the late response is then dispatched via onLate
  // instead of dropped. Entries are cleared on reconnect() (dead socket, no
  // waiter will answer); a transport that wedges silently without dying can
  // accumulate one parked entry per backstop period, but can no longer lose
  // its events.
  _callEventPoll() {
    const id = nextId++;
    const method = this._eventPollMethod;
    const line = JSON.stringify({ jsonrpc: "2.0", id, method, params: [] });
    return new Promise((resolve, reject) => {
      this.pending.set(id, {
        resolve,
        reject,
        onLate: msg => this._dispatchPollResult(msg?.result),
      });
      try {
        const result = this.transport.send(line);
        if (result && typeof result.then === "function") {
          result.catch(e => {
            if (this.pending.has(id)) {
              this.pending.delete(id);
              reject(e);
            }
          });
        }
      } catch (e) {
        this.pending.delete(id);
        reject(e);
        return;
      }
      const backstop = setTimeout(() => {
        // Backstop only rejects the caller so the loop re-polls; the entry
        // stays registered to receive its late response. settled marks the
        // caller as gone so _onLine routes the late response through onLate
        // instead of the (already rejected) resolve.
        if (this.pending.has(id)) {
          this.pending.get(id).settled = true;
          reject(new Error(`rpc timeout: ${method}`));
        }
      }, this.eventPollTimeoutMs);
      backstop?.unref?.(); // Node test harnesses: a parked poll must not keep the process alive
    });
  }

  // Accepts a get_next_event_batch result (array, oldest first) or a single
  // get_next_event result (legacy fallback, test stubs). Returns the number of
  // events queued for dispatch.
  _dispatchPollResult(result) {
    if (!result) return 0;
    const list = Array.isArray(result) ? result : [result];
    this._prefetchIncomingBatch(list);
    for (const ev of list) {
      if (!ev?.event) continue;
      if (debugLog.enabled) debugLog(`event raw: ${JSON.stringify(ev).slice(0, 400)}`);
      this._queueCoreEvent(ev.event, ev.contextId ?? ev.context_id);
    }
    return list.length;
  }

  // Handlers run strictly in arrival order: each one starts after the
  // previous one settled, so e.g. an IncomingMsg's decorated "incoming-msg"
  // still lands before a later MsgDelivered for the same chat — the order the
  // old one-event-per-poll loop produced. A handler stuck on a slow RPC
  // (get_message decoration, 30 s timeout) only holds the queue for
  // eventHandlerStallMs; it keeps running and emits when it finishes.
  _queueCoreEvent(ev, contextId) {
    const run = () => {
      const handled = this._handleCoreEvent(ev, contextId).catch(() => {});
      let timer;
      const stall = new Promise(r => { timer = setTimeout(r, this.eventHandlerStallMs); timer?.unref?.(); });
      return Promise.race([handled, stall]).finally(() => {
        clearTimeout(timer);
        this._eventsQueued--;
      });
    };
    // Idle queue: start right away (synchronously, like the old direct
    // dispatch) so the handler's synchronous part runs in this tick.
    this._eventChain = this._eventsQueued++ ? this._eventChain.then(run, run) : run();
    return this._eventChain;
  }

  async _pollEvents() {
    if (this._polling) return; // don't start a second loop on reconnect
    // Android single reader (#40/#52): the shell owns get_next_event_batch.
    // It forwards every batch here as a velta_core_events notification while
    // the UI is visible and notifies natively while hidden, so the page must
    // not long-poll alongside it (the core's event queue has one reader per
    // parked request). The handshake fires after setReceiver() — init()
    // awaits it — so the shell cannot forward into an uninstalled listener,
    // and it learns the initial visibility in the same round trip so the
    // shell's first polls cannot notify while the app is foreground.
    try {
      const invoke = tauriInvoke();
      if (invoke && (await invoke("get_event_reader_mode")) === "rust") {
        await invoke("events_listener_ready", { visible: !document.hidden });
        return;
      }
    } catch {
      // Probe failed (desktop shell without the command, tests): keep the
      // JS poll — dual reader as before.
    }
    this._polling = true;
    // The core queues events; poll like deltachat-desktop does.
    // Event shape: { event: { kind: "IncomingMsg", chatId, msgId }, contextId }
    let failures = 0;
    for (;;) {
      let delay = 0;
      try {
        const count = this._dispatchPollResult(await this._callEventPoll());
        failures = 0;
        // An empty batch means the backend returned without events (event
        // channel closed) — don't spin on it.
        if (!count) delay = 250;
      } catch (error) {
        if (this._eventPollMethod === "get_next_event_batch" && /method not found|-32601|unknown method/i.test(String(error?.message || error))) {
          // Very old backend without the batch method: fall back to single
          // events (still without a per-event pause).
          this._eventPollMethod = "get_next_event";
          this._emit("diagnostic", { level: "warning", message: "Core has no get_next_event_batch; polling single events" });
          continue;
        }
        // While the transport is down (recovery is core.reconnect(), driven
        // from app.js) the poll fails fast on every iteration — log and
        // re-poll sparsely with a ramping delay, not 4x/second forever.
        failures++;
        if (failures === 1 || failures % 20 === 0) {
          this._emit("diagnostic", { level: "warning", message: `Event polling failed: ${error?.message || error}` });
        }
        delay = Math.min(250 * failures, 5000);
      }
      // Success: re-poll immediately — the backend parks the next request
      // until an event exists, so this does not busy-loop.
      if (delay) await new Promise(r => setTimeout(r, delay));
    }
  }

  async _handleCoreEvent(ev, contextId) {
    const { accountId, accountEpoch } = this;
    // deltachat-jsonrpc serializes event payloads with camelCase ("chatId"),
    // but hand-rolled transports may deliver snake_case — accept both.
    const chatId = ev.chatId ?? ev.chat_id;
    const msgId = ev.msgId ?? ev.msg_id;
    if (debugLog.enabled) debugLog(`event kind=${ev.kind} chatId=${chatId ?? "null"} msgId=${msgId ?? "null"}`);
    switch (ev.kind) {
      case "Info":
      case "Warning":
      case "Error":
      case "ImapConnected":
      case "SmtpConnected":
      case "SmtpMessageSent":
      case "ImapInboxIdle":
      case "ConnectivityChanged":
        if (ev.kind === "ConnectivityChanged") this._emitAccount("connectivity-changed", {}, accountEpoch);
        // #102: epoch-gated clear signal for the relay line's "sending
        // delayed" state (the diagnostic collapse drops the event kind).
        if (ev.kind === "SmtpMessageSent") this._emitAccount("smtp-message-sent", {}, accountEpoch);
        this._emit("diagnostic", {
          level: ev.kind === "Error" ? "error" : ev.kind === "Warning" ? "warning" : "info",
          message: ev.msg || ev.comment || ev.kind,
        });
        return;
    }
    // Unknown/foreign contexts must never invalidate chats or decorate messages.
    if (contextId == null || contextId !== accountId) return;
    if (ev.kind === "ConfigureProgress") {
      this._emit("configure-progress", { progress: ev.progress || 0, comment: ev.comment || "" });
      return;
    }
    if (ev.kind === "ImexProgress") {
      // Second-device backup transfer progress (0..1000; 1000 = done, 0 = failed).
      this._emit("imex-progress", { progress: ev.progress || 0 });
      return;
    }
    if (!this._isCurrentAccount(accountEpoch)) return;
    switch (ev.kind) {
      case "IncomingMsg":
      case "IncomingMsgBunch": {
        // IncomingMsgBunch carries no chat_id/msg_id — use 0 ("any chat").
        const cid = chatId || 0;
        this._invalidateChat(cid, accountEpoch);
        // Fallback signal so an open chat can reload its tail even if the
        // decorated fast-path below fails or carries no ids.
        this._emitAccount("msgs-changed", { chatId: cid }, accountEpoch);
        if (msgId) {
          const m = await this._getDecoratedMessage(msgId, accountId);
          if (m) this._emitAccount("incoming-msg", { chatId: m.chatId, msg: m }, accountEpoch);
        }
        break;
      }
      case "MsgsChanged": {
        const cid = chatId || 0;
        this._invalidateChat(cid, accountEpoch);
        this._emitAccount("msgs-changed", { chatId: cid }, accountEpoch);
        if (msgId) {
          const m = await this._getDecoratedMessage(msgId, accountId);
          if (m) this._emitAccount("msg-updated", { chatId: m.chatId, msg: m }, accountEpoch);
        }
        break;
      }
      case "ReactionsChanged":
        // #93: peer reactions arrive as this kind, never as MsgsChanged —
        // without it the open chat kept stale chips until restart. Core emits
        // ChatlistItemChanged separately for the chat-list preview line.
        this._invalidateChat(chatId || 0, accountEpoch);
        if (msgId) {
          const m = await this._getDecoratedMessage(msgId, accountId);
          if (m) {
            this._emitAccount("msg-updated", { chatId: m.chatId, msg: m }, accountEpoch);
            // #851: notice rows diff the new per-contact state (skips self);
            // snippet comes from the freshly fetched message.
            this._emitAccount("reactions-changed", { chatId: m.chatId, msgId }, accountEpoch);
          }
        }
        break;
      case "MsgDelivered":
        this._untrackSending(msgId);
        if (msgId) this._msgStateHints.set(msgId, "delivered");
        this._emitAccount("msg-state", { chatId, msgId, state: "delivered" }, accountEpoch);
        break;
      case "MsgRead":
      case "MsgReadCountChanged":
        if (msgId) this._msgStateHints.set(msgId, "read");
        this._emitAccount("msg-state", { chatId, msgId, state: "read" }, accountEpoch);
        break;
      case "MsgFailed":
        this._untrackSending(msgId);
        if (msgId) this._msgStateHints.set(msgId, "failed");
        this._emitAccount("msg-state", { chatId, msgId, state: "failed" }, accountEpoch);
        break;
      case "MsgDeleted": {
        // Explicitly deleted, expired (ephemeral) or hidden message. Was
        // unmapped before #69: remote/timer deletions never reached the UI,
        // and the core sends no MessageUnpinned when its tombstone REPLACE
        // silently clears a pin, so the pin tray kept the ghost.
        const cid = chatId || 0;
        this._invalidateChat(cid, accountEpoch);
        this._emitAccount("msgs-deleted", { chatId: cid, ids: msgId ? [msgId] : [] }, accountEpoch);
        this._emitAccount("msgs-changed", { chatId: cid }, accountEpoch);
        break;
      }
      case "TransportsModified":
        // Relay added/removed/sending changed; 2.60.0+ emits this on the
        // device that made the change too, not only on synced devices.
        this._emitAccount("transports-modified", {}, accountEpoch);
        break;
      case "PinnedMessagesChanged":
        // Fires on pin, unpin AND pin deletion (events.rs: "pinned message
        // is unpinned or deleted"); carries { chatId }.
        this._emitAccount("pinned-changed", { chatId }, accountEpoch);
        break;
      case "IncomingCall":
        // placeCallInfo carries the caller's SDP offer, but read the fresh
        // copy via callInfo() on accept — it is valid even if this event
        // was missed while the app was closed.
        this._emitAccount("incoming-call", {
          msgId: msgId,
          chatId: chatId,
          placeCallInfo: ev.placeCallInfo ?? ev.place_call_info ?? "",
          hasVideo: !!ev.hasVideo,
        }, accountEpoch);
        break;
      case "IncomingCallAccepted":
        // fromThisDevice: true is the echo of our own accept; false means
        // another of this account's devices accepted — stop ringing.
        this._emitAccount("incoming-call-accepted", {
          msgId: msgId,
          chatId: chatId,
          fromThisDevice: !!ev.fromThisDevice,
        }, accountEpoch);
        break;
      case "OutgoingCallAccepted":
        // The peer accepted our outgoing call; acceptCallInfo is the SDP answer.
        this._emitAccount("outgoing-call-accepted", {
          msgId: msgId,
          chatId: chatId,
          acceptCallInfo: ev.acceptCallInfo ?? ev.accept_call_info ?? "",
        }, accountEpoch);
        break;
      case "CallEnded":
        this._emitAccount("call-ended", { msgId: msgId, chatId: chatId }, accountEpoch);
        break;
      case "WebxdcStatusUpdate":
        // serial points at the newest known update — the webxdc manager
        // fetches everything newer than its own last serial.
        this._emitAccount("webxdc-status-update", {
          msgId: msgId,
          serial: ev.statusUpdateSerial ?? ev.status_update_serial ?? 0,
        }, accountEpoch);
        break;
      case "WebxdcInstanceDeleted":
        this._emitAccount("webxdc-instance-deleted", { msgId: msgId }, accountEpoch);
        break;
      case "WebxdcRealtimeData":
        // iroh gossip payload for an app that joined its realtime channel
        // (webxdc-manager relays it to the open frame). No sender field.
        this._emitAccount("webxdc-realtime-data", { msgId: msgId, data: ev.data || [] }, accountEpoch);
        break;
      case "ChatlistChanged":
      case "ChatlistItemChanged":
        // Fine-grained chat-list signals (issue #25), used by app.js to
        // refetch only what changed: ChatlistChanged = order/membership
        // (entries), ChatlistItemChanged = one item (chatId) or all (none).
        if (ev.kind === "ChatlistChanged") this._emitAccount("chatlist-changed", {}, accountEpoch);
        else this._emitAccount("chatlist-item-changed", { chatId: chatId || 0 }, accountEpoch);
        this._invalidateChat(chatId || 0, accountEpoch);
        break;
      case "ChatModified":
      case "MsgsNoticed":
        // ChatModified covers member add/remove (mention picker list).
        if (ev.kind === "ChatModified") this._emitAccount("chat-members-changed", { chatId: chatId || 0 }, accountEpoch);
        this._invalidateChat(chatId || 0, accountEpoch);
        break;
      case "ContactsChanged":
        this._emitAccount("chat-members-changed", { chatId: 0 }, accountEpoch);
        break;
    }
  }

  _invalidateChat(chatId, epoch) {
    if (!this._isCurrentAccount(epoch)) return;
    this._msgIdGen++;
    if (chatId) this.msgIdCache.delete(chatId);
    else this.msgIdCache.clear(); // 0 = unknown/any chat: drop all cached id lists
    this._emit("chat-updated", { chatId });
  }

  /* ---------------- mapping: core → UI shapes ---------------- */

  _chatKind(c) {
    if (c.isSelfTalk) return "saved";
    if (c.isDeviceTalk) return "device";
    if (c.isContactRequest) return "deaddrop";
    switch (c.chatType) {
      case "Group": return "group";
      case "Mailinglist":
      case "OutBroadcast":
      case "InBroadcast": return "channel";
      default: return "single";
    }
  }
  // ChatListItemFetchResult { kind: "ChatListItem", ...flat fields }
  _mapChatListItem(c) {
    const kind = this._chatKind(c);
    const lastType = c.lastMessageType;
    let lastMsg = [c.summaryText1, c.summaryText2].filter(Boolean).join(": ");
    // core's summaryText2 already embeds the media emoji ("📷 Photo", "📎 name – …") — don't prepend another
    if (lastType === "Image" || lastType === "Gif") lastMsg = c.summaryText2 || "📷 Photo";
    else if (lastType === "Voice" || lastType === "Audio") lastMsg = c.summaryText2 || "🎤 Voice message";
    else if (lastType === "Video") lastMsg = c.summaryText2 || "🎬 Video";
    else if (lastType === "File") lastMsg = c.summaryText2 || "📎 File";
    else if (lastType === "Sticker") lastMsg = c.summaryText2 || "Sticker";
    else {
      // Dash offers are text messages; core's summary is the Delta Chat
      // explainer (or a truncation of it). Show only the short Velta line.
      const body = xferDisplayText(c.summaryText2) || xferDisplayText(lastMsg);
      if (body) lastMsg = [c.summaryText1, body].filter(Boolean).join(": ");
    }
    const outgoing = c.summaryStatus >= 18 && c.summaryStatus <= 28;
    // Only when a local rename froze display_name. A cached authname must
    // not cover a chat title the core has already moved (see _mapContact).
    const botName = c.dmChatContact != null ? this._botNames.get(c.dmChatContact) : undefined;
    return {
      id: c.id,
      name: botName || c.name || "?",
      kind,
      chatType: c.chatType || null,
      contactId: c.dmChatContact ?? null,
      memberCount: 0,
      // Core 2.70 (#7756) renamed isPinned/isArchived/avatarPath; the old
      // names are deprecated but still sent.
      pinned: !!(c.pinned ?? c.isPinned),
      muted: !!c.isMuted,
      archived: !!(c.archived ?? c.isArchived),
      verified: false,
      // Core 2.71 (chatmail/core#9006) removed isEncrypted: every chat is
      // encrypted now, so a missing flag counts as encrypted (no open lock).
      encrypted: c.isEncrypted !== false,
      unread: c.freshMessageCounter ?? 0,
      draft: null,
      avatarColor: c.color || null,
      avatar: c.profileImage || c.avatarPath || null,
      lastMsg: lastMsg || null,
      lastTs: c.lastUpdated || 0, // core ChatListItem.lastUpdated is already ms
      lastFrom: outgoing ? 1 : null,
      lastState: outgoing ? this._mapState(c.summaryStatus) : null,
    };
  }

  _mapState(state) {
    // deltachat::message::MessageState
    if (state == null) return "sent";
    if (state === 18 || state === 19 || state === 20) return "pending"; // OutPreparing/OutDraft/OutPending
    if (state === 24) return "failed";                                  // OutFailed
    if (state === 26) return "delivered";                               // OutDelivered
    if (state === 28) return "read";                                    // OutMdnRcvd
    return "received";
  }

  // InFresh (10) / InNoticed (13): not seen yet. Same pair the core's
  // get_first_unread_message_of_chat treats as unread.
  _isUnreadState(state) {
    return state === 10 || state === 13;
  }

  _mapViewtype(v) {
    switch (v) {
      case "Image": case "Gif": return "image";
      case "Sticker": return "sticker"; // stickers float — renderer drops the bubble chrome
      case "Voice": return "voice";
      case "Audio": return "audio";
      case "Video": return "video";
      case "File": return "file";
      case "Vcard": return "vcard";
      case "Webxdc": return "webxdc";
      case "Call": return "call"; // issue #8: call-message cards
      default: return "text";
    }
  }

  _toCoreViewtype(v) {
    switch (v) {
      case "image": return "Image";
      case "video": return "Video";
      case "file": return "File";
      case "voice": return "Voice";
      case "audio": return "Audio";
      case "gif": return "Gif";
      case "sticker": return "Sticker";
      // #138: without this a .xdc went out as Text+file, so the core never
      // created a Webxdc message and get_webxdc_blob 404'd ("not found").
      case "webxdc": return "Webxdc";
      default: return "Text";
    }
  }

  _mapQuote(q) {
    if (!q) return null;
    const text = xferVisibleText(q.text || "");
    if (q.kind === "JustText") {
      return { id: 0, from: 0, text, fromContact: { name: "", color: "#888" } };
    }
    return {
      id: q.messageId ?? 0,
      from: 0,
      text,
      fromContact: { name: q.overrideSenderName || q.authorDisplayName || "", color: q.authorDisplayColor || "#888" },
    };
  }

  _mapContact(c) {
    // Cache an override only when a local rename froze display_name behind
    // authname. When they match, the core chat title is already the live
    // name — keeping the first authname here hides the rename.
    const shown = c.displayName || c.name || "";
    if (c.isBot && c.authName && c.authName !== shown) this._botNames.set(c.id, c.authName);
    else this._botNames.delete(c.id);
    return {
      id: c.id,
      authName: c.authName || "",
      name: (c.isBot && c.authName) ? c.authName : (c.displayName || c.name || c.address || "?"),
      addr: c.address,
      color: c.color || "#888",
      avatar: c.profileImage || null,
      // profile bio / status text (self contact 1 carries the selfstatus)
      status: c.status || "",
      // core 2.61.0: was_seen_recently became the freshness enum
      // ("Normal" | "RecentlySeen" | "Old"); lastSeen stays.
      online: c.freshness === "RecentlySeen",
      lastSeen: c.lastSeen ? c.lastSeen * 1000 : null, // core sends 0 = never seen
      bot: !!c.isBot, // core sends camelCase isBot on every ContactObject
    };
  }

  // A pre-message is viewtype Text plus a core suffix " [Image – 1.34 MiB]"
  // (en dash) until the file mail arrives. Promote it to the download card
  // the media branches already draw. Webxdc and vcards stay a file card
  // until the bytes exist — their own cards need the downloaded file.
  _presentPendingDownload(msg) {
    const state = msg.downloadState;
    if (!state || state === "Done" || state === "Undecipherable") return;
    if (msg.viewtype !== "text") return;
    const suffix = / \[([^\[\]\n]+?) – ([^\]\n]+)\]$/.exec(msg.text || "");
    const label = suffix ? suffix[1] : "";
    if (!suffix && !(msg.fileSize > 0) && !msg.fileName) return;
    if (suffix) msg.text = (msg.text || "").slice(0, suffix.index);
    const ext = String(msg.fileName || "").split(".").pop().toLowerCase();
    const byExt = {
      png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", bmp: "image", heic: "image", heif: "image", avif: "image",
      mp4: "video", mov: "video", mkv: "video", avi: "video", webm: "video",
      mp3: "audio", m4a: "audio", wav: "audio", flac: "audio", aac: "audio",
    }[ext];
    const byLabel = {
      image: "image", gif: "image", sticker: "sticker", video: "video",
      "voice message": "voice", audio: "audio",
    }[(label || "").toLowerCase()];
    msg.viewtype = byExt || byLabel || "file";
    if (!msg.fileName && label) msg.fileName = label;
  }

  // get_messages result -> mapped messages in `ids` order; ids that failed
  // to load are skipped. NB: MessageLoadResult uses serde rename_all
  // camelCase on its tag, so the variant arrives as "message" (NOT "Message").
  _mapLoaded(loaded, ids) {
    const out = [];
    for (const id of ids) {
      const entry = loaded[String(id)];
      if (entry?.kind === "message" || entry?.kind === "Message") out.push(this._mapMessage(entry));
    }
    return out;
  }

  _mapMessage(m) {
    // timestamp is when it was sent; receivedTimestamp is when this device got it (0 = unset).
    const sentTs = m.timestamp > 0 ? m.timestamp * 1000 : null;
    const receivedTs = m.receivedTimestamp > 0 ? m.receivedTimestamp * 1000 : null;
    if (m.isInfo) {
      return {
        id: m.id, chatId: m.chatId, kind: "service", viewtype: "text",
        from: 0, text: m.text || "", ts: (m.sortTimestamp || m.timestamp) * 1000,
        sentTs, receivedTs,
        state: "read", fromContact: { name: "", color: "#888" },
        unread: this._isUnreadState(m.state),
        systemType: m.systemMessageType || null,
        // WebxdcInfoMessage: parentId is the webxdc instance, webxdcHref the
        // optional start href from the update's `href` (tap opens the app).
        parentId: m.parentId ?? null,
        webxdcHref: m.webxdcHref || null,
        // Join/leave notices: actor (sender) and the added/removed member
        // (infoContactId); names are filled by _hydrateServicePeople.
        people: this._servicePeople(m),
        // #265: who posted an app's info line (own = SELF, id 1).
        webxdcSender: m.systemMessageType === "WebxdcInfoMessage" && (m.fromId === 1 || m.fromId > 9)
          ? { id: m.fromId, name: (m.sender?.isBot && m.sender?.authName) ? m.sender.authName : (m.sender?.displayName || "") } : null,
      };
    }
    const out = m.fromId === 1; // ContactId::SELF
    const sender = m.sender || {};
    let vt = this._mapViewtype(m.viewType);
    // AVIF arrives as a File (see isAvifAttachment): draw it as a photo.
    if (vt === "file" && isAvifAttachment({ fileMime: m.fileMime, fileName: m.fileName, filePath: m.file })) vt = "image";
    const msg = {
      id: m.id,
      chatId: m.chatId,
      kind: "msg",
      viewtype: vt,
      from: out ? 1 : 0,
      text: m.text || "",
      ts: (m.sortTimestamp || m.timestamp) * 1000,
      sentTs, receivedTs,
      state: this._mapState(m.state),
      // Core error text for failed sends (e.g. "5.3.4 message file too big")
      error: m.error || null,
      sentVia: m.sentVia || null,
      // Incoming and not yet seen — the chat view marks these seen as they
      // scroll into view (see ChatView._checkSeen).
      unread: !out && this._isUnreadState(m.state),
      starred: !!m.savedMessageId,
      // Set on the copy in Saved Messages. The original stays in its chat.
      originalMsgId: m.originalMsgId > 0 ? m.originalMsgId : null,
      edited: !!m.isEdited,
      quote: this._mapQuote(m.quote),
      reactions: this._mapReactions(m.reactions),
      fromDevice: m.fromId === 5, // ContactId::DEVICE (lang-cards.js trusts only this)
      fwdFrom: m.isForwarded ? (m.overrideSenderName || sender.displayName || "") : null,
      filePath: m.file || null,
      fileName: m.fileName || (m.file ? m.file.split("/").pop() : null),
      fileSize: m.fileBytes ?? null,
      fileMime: m.fileMime || null,
      downloadState: m.downloadState || "Done",
      // Core has_html(): mime_modified (HTML/original stored) or display-truncated
      // plain text (truncated_text preview). False on forwarded copies.
      hasHtml: !!m.hasHtml,
      // #1095: display-truncated plain text marker; full DB text is fetched on
      // demand via getMessageFullText only when Edit is tapped.
      textTruncated: m.textTruncated === true,
      // Core-reported pixel size of images (0 when unknown) — the chat view
      // uses these to reserve the exact image box before the file decodes.
      dimensionsWidth: m.dimensionsWidth > 0 ? m.dimensionsWidth : null,
      dimensionsHeight: m.dimensionsHeight > 0 ? m.dimensionsHeight : null,
      encrypted: m.showPadlock !== false, // padlock true = e2e-encrypted
      // #659: core patch flag from the encrypted Chat-Velta-Client header.
      // A hint (any client can set it), shown only on incoming bubbles.
      fromVelta: !out && !!m.isFromVelta,
      pinned: !!m.isPinned,
      img: null, // real blobs need blob-dir serving; placeholder for now
      duration: m.duration ? Math.round(m.duration / 1000) : undefined,
      // A bot or mailing list can set a per-message sender (core
      // overrideSenderName). That name replaces the contact name on this
      // bubble. The bot flag and avatar stay the contact's.
      fromContact: out
        ? { id: 1, name: "You", color: "#5aa2e6" }
        : Object.assign(this._mapContact(sender), m.overrideSenderName ? { name: m.overrideSenderName } : null),
    };
    if (vt === "voice" && msg.duration) {
      msg.wave = Array.from({ length: 32 }, () => 4 + Math.floor(Math.random() * 22));
    }
    this._presentPendingDownload(msg);
    return msg;
  }

  _mapReactions(r) {
    const list = r?.reactions;
    if (!Array.isArray(list) || !list.length) return null;
    return list.map(x => {
      const notes = Array.isArray(x.notes) && x.notes.length
        ? x.notes.map(n => ({ contactId: n.contactId, note: n.note, mine: !!n.isFromSelf }))
        : null;
      return notes
        ? { emoji: x.emoji, count: x.count, mine: !!x.isFromSelf, notes }
        : { emoji: x.emoji, count: x.count, mine: !!x.isFromSelf };
    });
  }

  // #1011: a batch with several IncomingMsg events fetches their messages
  // with one get_messages for the active account instead of one per event.
  // Entries are promises of the raw get_messages map; each is used once.
  _prefetchIncomingBatch(list) {
    const ids = new Set();
    for (const item of list) {
      const ev = item?.event;
      if (ev?.kind !== "IncomingMsg") continue;
      const msgId = ev.msgId ?? ev.msg_id;
      const accountId = item.contextId ?? item.context_id;
      if (msgId && accountId != null && accountId === this.accountId) ids.add(msgId);
    }
    // Only one batch's entries are live at a time: anything an account switch
    // or dropped event skipped falls back to get_message, not held forever.
    if (this._incomingBatch) this._incomingBatch.clear();
    if (ids.size < 2) return;
    const accountId = this.accountId;
    const promise = this._call("get_messages", accountId, [...ids]).catch(() => null);
    if (!this._incomingBatch) this._incomingBatch = new Map();
    for (const id of ids) this._incomingBatch.set(`${accountId}:${id}`, promise);
  }

  async _prefetchedMessage(msgId, accountId) {
    const key = `${accountId}:${msgId}`;
    const promise = this._incomingBatch?.get(key);
    if (!promise) return undefined;
    this._incomingBatch.delete(key);
    const loaded = await promise;
    const entry = loaded?.[String(msgId)];
    if (entry?.kind === "message" || entry?.kind === "Message") return entry;
    // Batch failed or the message did not load: fall back to get_message.
    return undefined;
  }

  async _getDecoratedMessage(msgId, accountId = this.accountId) {
    try {
      const m = (await this._prefetchedMessage(msgId, accountId)) ?? await this._call("get_message", accountId, msgId);
      const msg = this._mapMessage(m);
      await this._hydrateServicePeople([msg], accountId);
      return msg;
    } catch { return null; }
  }

  _servicePeople(m) {
    const t = m.systemMessageType;
    if (t !== "MemberAddedToGroup" && t !== "MemberRemovedFromGroup") return null;
    const people = [];
    if (m.fromId > 9) people.push({ id: m.fromId, name: m.sender?.displayName || "" });
    if (m.infoContactId > 9 && m.infoContactId !== m.fromId) people.push({ id: m.infoContactId, name: "" });
    return people.length ? people : null;
  }

  // Fills missing names in message.people with one get_contacts_by_ids call.
  // Best effort: a failed lookup leaves the notice as plain text.
  async _hydrateServicePeople(messages, accountId = this.accountId) {
    const missing = new Set();
    for (const msg of messages) for (const p of msg?.people || []) if (!p.name) missing.add(p.id);
    if (missing.size) {
      const byId = await this._call("get_contacts_by_ids", accountId, [...missing]).catch(() => ({}));
      for (const msg of messages) for (const p of msg?.people || []) {
        if (!p.name) {
          const c = byId?.[String(p.id)];
          // get_contacts_by_ids returns a ContactObject: isBot, not the mapped bot flag.
          const botAuth = (c?.isBot || c?.bot) && c?.authName;
          p.name = botAuth ? c.authName : (c?.displayName || c?.name || "");
        }
      }
    }
    for (const msg of messages) if (msg?.people) msg.people = msg.people.filter(p => p.name);
    return messages;
  }

  /* ---------------- MockCore-compatible API ---------------- */

  // Account-scoped promises return entry-account data even after a switch.
  // Callers must check accountEpoch before using results in the UI; the core
  // suppresses stale cache writes/events, but does not cancel source-account RPCs.
  // Velta wording for core's device-chat texts (velta-strings.js). Stock
  // strings are process-wide and in-memory, so this runs on every boot and
  // reconnect, before any configure can build the welcome message.
  async _applyVeltaStrings() {
    const stock = {};
    for (const [id, text] of Object.entries(STOCK_OVERRIDES)) stock[id] = t(text);
    try { await this._call("set_stock_strings", stock); }
    catch (e) { console.warn("set_stock_strings failed", e); }
  }

  // Before the first configure of an account: block core's Delta Chat
  // welcome photo. Configured accounts are left alone (their device chat
  // already has whatever it had; re-adding nothing is a no-op anyway).
  async _prepareFirstConfigure(accountId) {
    try {
      if (await this._call("is_configured", accountId)) return;
      for (const label of SUPPRESSED_DEVICE_LABELS) {
        await this._call("add_device_message", accountId, label, null);
      }
    } catch (e) { console.warn("device label prep failed", e); }
  }

  // Device-chat message under a unique label: core adds a label once per account.
  async addDeviceMessage(label, text) {
    return this._call("add_device_message", this.accountId, label, { text });
  }

  // Our own display name ("" when unset) — @mention matching (mentions.js).
  async getSelfDisplayName() {
    return (await this._call("get_config", this.accountId, "displayname")) || "";
  }

  async getAccount() {
    const { accountId } = this;
    const acc = await this._call("get_account_info", accountId);
    if (acc.kind === "Unconfigured") {
      return {
        id: accountId, addr: "not configured", displayName: "New account",
        color: "#5aa2e6", bio: "", relay: "", configured: false,
      };
    }
    // core 2.61.0: the Account object no longer carries `addr`. The sending
    // address is the user's "Use for sending" pin (VENDORISSUES #11), else
    // the core's configured_addr / first transport — see _sendAddr.
    let addr = "";
    try { await this._migrateSendTransport(accountId); } catch { /* retried next getAccount */ }
    try {
      addr = await this._sendAddr(accountId, { validate: true });
    } catch { /* unconfigured or transport hiccup — fall back to "" */ }
    const account = {
      id: accountId,
      addr,
      displayName: acc.displayName || addr || "Account",
      color: acc.color || "",
      bio: "",
      relay: addr.split("@")[1] || "",
      configured: true,
    };
    // get_account_info carries no profile color of its own — the self contact
    // (id 1) is the authoritative source for color and photo, so the drawer
    // avatar renders color-coded like every other avatar.
    try {
      const self = await this._call("get_contact", accountId, 1);
      if (!account.color) account.color = self.color || "#5aa2e6";
      account.avatar = self.profileImage || null;
    } catch {
      if (!account.color) account.color = "#5aa2e6";
      account.avatar = null;
    }
    return account;
  }

  // Every profile in the accounts file, for the drawer's account switcher.
  // IO for all accounts is already running (start_io_for_all_accounts at
  // init), so switching is just select_account + UI refresh.
  async getAllAccounts() {
    const current = this.accountId;
    const ids = await this._call("get_all_account_ids");
    const infos = await Promise.all(ids.map(id =>
      this._call("get_account_info", id).catch(() => null)
    ));
    // core 2.61.0: Account objects carry no `addr` — resolve the sending
    // address per account (pin, else configured_addr; 1-2 RPCs per row).
    const addrs = await Promise.all(ids.map(id =>
      this._sendAddr(id).catch(() => null)
    ));
    return infos
      .map((acc, i) => ({ acc, id: ids[i], addr: addrs[i] || "" }))
      .filter(({ acc }) => acc)
      .map(({ acc, id, addr }) => ({
        id,
        addr,
        name: acc.displayName || addr || `Account ${id}`,
        relay: addr.split("@")[1] || "",
        configured: acc.kind !== "Unconfigured",
        isCurrent: id === current,
      }));
  }

  // Selects another existing profile and re-points the whole UI at it.
  // Returns that account's snapshot, not a live selection. Both boundaries
  // advance accountEpoch; account-changed also fires when selection fails.
  async switchAccount(id) {
    // Drawer taps hand the id through a data attribute, i.e. always a string;
    // select_account expects u32. Normalize at the RPC boundary.
    id = Number(id);
    if (!Number.isInteger(id)) throw new Error(`Bad account id: ${id}`);
    this._beginAccountChange();
    let failed = true;
    const prevId = this.accountId;
    try {
      await this._call("select_account", id);
      // #101: stop the OLD account's IO only AFTER the switch committed —
      // a failed switch must leave IO running. The offline pause below
      // (reconnect) and restartIo funnel through _startIo elsewhere.
      if (this.syncOnlyActive && prevId !== id) {
        await this._call("stop_io", prevId).catch(() => {});
        await this._call("start_io", id).catch(() => {});
      }
      this.accountId = id;
      const account = await this.getAccount();
      failed = false;
      return account;
    } finally {
      await this._finishAccountChange(failed);
    }
  }

  // Core relay connectivity: 1000 not connected, 2000 connecting,
  // 3000 working, 4000 connected. Changes arrive as ConnectivityChanged
  // events ("connectivity-changed" here).
  async getConnectivity() {
    return this._call("get_connectivity", this.accountId);
  }

  // #100: permanently removes a profile (core deletes the account directory
  // and updates accounts.toml, reconciling the selection). Deleting the
  // selected account re-points the wrapper at the core's reconciled
  // selection — same epoch boundaries as switchAccount, so the UI refreshes
  // through the normal account-changed path. Returns the account snapshot
  // when the selection moved, null for background deletions.
  async deleteAccount(id) {
    id = Number(id);
    if (!Number.isInteger(id)) throw new Error(`Bad account id: ${id}`);
    this._beginAccountChange();
    let failed = true;
    try {
      await this._call("remove_account", id);
      if (String(this.accountId) !== String(id)) { failed = false; return null; }
      const ids = await this._call("get_all_account_ids");
      if (!ids.length) throw new Error("the last remaining profile cannot be deleted here");
      let selected = await this._call("get_selected_account_id").catch(() => null);
      if (!ids.includes(selected)) selected = ids[0];
      await this._call("select_account", selected);
      this.accountId = selected;
      // #101: the reconciled selection's IO may never have been started
      // (sync-only mode) — idempotent either way.
      await this._startIo();
      const account = await this.getAccount();
      failed = false;
      return account;
    } finally {
      await this._finishAccountChange(failed);
    }
  }
  // HTML overview listing each transport with its per-folder connectivity
  // dots — the only per-relay status the core exposes (parsed in app.js).
  async getConnectivityHtml() {
    return this._call("get_connectivity_html", this.accountId);
  }

  /* -- multi-transport relay management (desktop 2.47+ "Relays" UI) -- */

  // Published transports only; unpublished ones count as removed from the
  // user's point of view and must not be shown.
  async listTransports() {
    return this._call("list_transports", this.accountId);
  }

  // Returns { kind: "account"|"login", domain?|address? } for relay codes.
  async checkQr(qr) {
    return this._call("check_qr", this.accountId, qr);
  }

  // Adds a relay from a dcaccount:/dclogin: code. Runs the core's configure
  // (ConfigureProgress events flow as "configure-progress") and restarts I/O.
  async addTransportFromQr(qr) {
    await this._prepareFirstConfigure(this.accountId);
    return this._call("add_transport_from_qr", this.accountId, qr);
  }

  // Core-side auto onboarding (core 2.61.0 autorelay): probes the built-in
  // relay candidate pool and configures the first transport on the relay
  // that answers fastest; the profile then grows to ~3 relays in the
  // background (IMAP idle hooks). qr=null means "no relay name known".
  // ConfigureProgress events flow as "configure-progress", same as
  // configureWithQr. No-op if the account is already configured.
  async initTransports(qr = null) {
    await this._prepareFirstConfigure(this.accountId);
    // The core method itself ends with start_io() on success.
    await this._callWithTimeout(180000, "init_transports", this.accountId, qr);
  }

  // "Use for sending" (VENDORISSUES #11): pin `addr` as the transport the
  // SMTP loop tries first. The pin lives in the Velta-owned ui key
  // SEND_TRANSPORT_KEY (core patch #11 reads it in sorted_transports; ui.*
  // keys are stored verbatim, per device, not synced). A dead pin backs off
  // behind the most recently successful relay for 5 min, then is retried.
  //
  // configured_addr is still written on cores that have it (2.63: it is the
  // self-contact address and "primary" address the UI shows, and the core
  // validates that `addr` is a configured transport). Upstream #8711 removes
  // the key: set_config then fails with "unknown key" and we continue with
  // only the pin. The From header follows the transport actually used for
  // sending on both (2.63 renders queued mail with the bound transport).
  async setSendRelay(addr) {
    const accountId = this.accountId;
    try {
      await this._call("set_config", accountId, "configured_addr", addr);
    } catch (err) {
      if (!isUnknownConfigKey(err)) throw err;
    }
    await this._call("set_config", accountId, SEND_TRANSPORT_KEY, addr);
    // Unpause the chosen relay in core so a pool/pause disable cannot keep it
    // off while UI shows it as sender. Best effort on older cores.
    try { await this.setTransportEnabled(addr, true); } catch { /* old core */ }
  }

  // Removes the relay immediately (core 2.60.0+). The core refuses only to
  // remove the last relay, re-electing the sending transport as needed, and
  // sends keyupdate messages so contacts learn the new address set. A pin on
  // the removed relay is cleared (the core would ignore it anyway).
  async deleteTransport(addr) {
    const accountId = this.accountId;
    await this._call("delete_transport", accountId, addr);
    try {
      const pin = await this._call("get_config", accountId, SEND_TRANSPORT_KEY);
      if (pin && sameAddr(pin, addr)) await this._call("set_config", accountId, SEND_TRANSPORT_KEY, null);
    } catch { /* best effort: an unknown pin is ignored by the core */ }
  }

  // "Disable / Enable relay" (Velta patch #24, issue #189): pause a relay
  // without deleting it — sends exclude it immediately; running inbox loops
  // apply after a 0.5 s debounced restart (#1128). The paused list is a per-device ui.velta.* key.
  async setTransportEnabled(addr, enabled) {
    return this._call("set_transport_enabled", this.accountId, addr, enabled);
  }

  // Per-relay paused state. Old cores (pre-#24) lack the RPC — callers
  // feature-detect and treat a missing method as "all enabled".
  async listTransportStates() {
    return this._call("list_transport_states", this.accountId);
  }

  // The address Velta shows as "sending": the pin when it names a configured
  // transport, else configured_addr (cores before #8711), else the first
  // transport. `validate` checks the pin against list_transports (one more
  // RPC; getAccount uses it, the drawer list doesn't) and against the
  // transport enabled-state: core refuses to dial a paused pin
  // (velta_pinned_transport checks the disabled set), so the sending address
  // must not point at a disabled relay either — pin, configured_addr and first
  // transport fallbacks all skip paused transports (KMP twin: relaySendAddr,
  // RpcModels.kt). `validate: false` keeps the cheap pin read for the drawer.
  async _sendAddr(accountId, { validate = false } = {}) {
    const pin = await this._call("get_config", accountId, SEND_TRANSPORT_KEY).catch(() => null);
    if (pin && !validate) return pin;
    const states = validate
      ? await this._call("list_transport_states", accountId).catch(() => null)
      : null;
    const enabled = (addr) => !states?.some(s => sameAddr(s.addr, addr) && s.enabled === false);
    let transports = null;
    if (pin) {
      transports = await this._call("list_transports", accountId).catch(() => null);
      if (!transports || (transports.some(t => sameAddr(t.addr, pin)) && enabled(pin))) return pin;
    }
    let configured = null;
    try {
      configured = await this._call("get_config", accountId, "configured_addr");
      if (configured && enabled(configured)) return configured;
    } catch { /* #8711 core: unknown key */ }
    transports ||= await this._call("list_transports", accountId).catch(() => null);
    return transports?.find(t => enabled(t.addr))?.addr || configured || transports?.[0]?.addr || "";
  }

  // One-time migration to the ui-key pin (VENDORISSUES #11): before it, the
  // pin WAS configured_addr. If the user had moved sending to a non-first
  // relay, adopt that choice once; a first-transport configured_addr is the
  // core's default, not a choice, and is left unpinned (pure upstream order).
  async _migrateSendTransport(accountId) {
    if (this._sendPinMigrated?.has(accountId)) return;
    const done = await this._call("get_config", accountId, SEND_TRANSPORT_MIGRATED_KEY).catch(() => null);
    if (!done) {
      const pin = await this._call("get_config", accountId, SEND_TRANSPORT_KEY);
      if (!pin) {
        let configured = null;
        try { configured = await this._call("get_config", accountId, "configured_addr"); } catch { /* #8711 */ }
        if (configured) {
          const transports = await this._call("list_transports", accountId);
          if (transports.length > 1 && !sameAddr(transports[0].addr, configured)
              && transports.some(t => sameAddr(t.addr, configured))) {
            await this._call("set_config", accountId, SEND_TRANSPORT_KEY, configured);
          }
        }
      }
      await this._call("set_config", accountId, SEND_TRANSPORT_MIGRATED_KEY, "1");
    }
    (this._sendPinMigrated ||= new Set()).add(accountId);
  }

  /* -- audio calls (core 2.60+): encrypted signaling, client WebRTC -- */

  // place_call_info is the caller's SDP offer (raw SDP, non-trickle ICE —
  // candidates are gathered before the call is placed, so one message
  // carries the whole offer).
  async placeOutgoingCall(chatId, placeCallInfo, hasVideo = false) {
    return this._call("place_outgoing_call", this.accountId, chatId, placeCallInfo, hasVideo);
  }

  // accept_call_info is the callee's SDP answer.
  async acceptIncomingCall(msgId, acceptCallInfo) {
    return this._call("accept_incoming_call", this.accountId, msgId, acceptCallInfo);
  }

  // Cancels an outgoing call, declines an incoming one, or hangs up.
  async endCall(msgId) {
    return this._call("end_call", this.accountId, msgId);
  }

  // { sdpOffer, hasVideo, state } — sdpOffer is present even if the
  // incoming-call event was missed (e.g. the app was closed).
  async callInfo(msgId) {
    return this._call("call_info", this.accountId, msgId);
  }

  // State for call-message cards: { kind: Alerting|Active|Missed|Declined|
  // Canceled|Completed{duration} }. Cached per msgId — chat rows re-mount on
  // every scroll pass and a ended call's state is terminal. Cleared on
  // account switch (ids are per-account).
  async callState(msgId) {
    this._callStateCache = this._callStateCache || new Map();
    if (this._callStateCache.has(msgId)) return this._callStateCache.get(msgId);
    const info = await this.callInfo(msgId);
    const state = info?.state || null;
    this._callStateCache.set(msgId, state);
    return state;
  }

  // JSON string of relay-provided STUN/TURN servers for RTCPeerConnection.
  async iceServers() {
    const raw = await this._call("ice_servers", this.accountId);
    try { return JSON.parse(raw); } catch { return []; }
  }

  /* -- webxdc apps -- */

  // Base64 of one file inside the app archive (PWA chat-card icons).
  async getWebxdcBlob(msgId, path) {
    return this._call("get_webxdc_blob", this.accountId, msgId, path);
  }

  async getWebxdcInfo(msgId) {
    return this._call("get_webxdc_info", this.accountId, msgId);
  }

  // Returns the raw JSON string from the core: an array of updates, each
  // carrying payload + serial (+ max_serial). Parse on the caller side.
  async getWebxdcStatusUpdates(msgId, lastSerial) {
    return this._call("get_webxdc_status_updates", this.accountId, msgId, lastSerial);
  }

  async sendWebxdcStatusUpdate(msgId, updateStr, description = null) {
    return this._call("send_webxdc_status_update", this.accountId, msgId, updateStr, description);
  }

  async sendWebxdcRealtimeData(msgId, dataBytes) {
    return this._call("send_webxdc_realtime_data", this.accountId, msgId, dataBytes);
  }

  async sendWebxdcRealtimeAdvertisement(msgId) {
    return this._call("send_webxdc_realtime_advertisement", this.accountId, msgId);
  }

  async leaveWebxdcRealtime(msgId) {
    return this._call("leave_webxdc_realtime", this.accountId, msgId);
  }

  // Wasm PWA: the core lives in memory and reaches OPFS only through a
  // checkpoint (8 s interval, best-effort on hide). A reload right after
  // "Profile updated" dropped the change: the toast showed, the avatar was
  // gone after the reload, and peers never got it. Await a checkpoint after
  // changes the user expects to stick. No-op on Tauri / WS transports.
  async _persist() {
    await this._checkpointReported();
  }

  // checkpoint() with failures surfaced: a failing checkpoint means nothing
  // is being saved (quota/eviction) — report it instead of swallowing.
  _checkpointReported() {
    const cp = this.transport?.checkpoint?.();
    if (!cp) return;
    return cp.then(() => reportCheckpoint(true), (err) => reportCheckpoint(false, err));
  }

  async setDisplayName(name) {
    const trimmed = (name || "").trim();
    await this._call("set_config", this.accountId, "displayname", trimmed || null);
    await this._persist();
  }

  // path: absolute filesystem path the core can read (uploads/ dir), or null
  // to remove the picture. The core copies the file into its blobdir.
  async setAvatar(path) {
    await this._call("set_config", this.accountId, "selfavatar", path || null);
    await this._persist();
  }

  async getContacts() {
    const list = await this._call("get_contacts", this.accountId, 0, null);
    return list.map(c => this._mapContact(c));
  }

  // System-level info (no account needed): deltachat_core_version, sqlite, arch...
  async getSystemInfo() {
    return this._call("get_system_info");
  }

  // Retry delivery of a failed outgoing message: the core flips it back to
  // OutPending, re-queues it, and MsgDelivered/MsgFailed events follow.
  async resendMessage(msgId) {
    const result = await this._call("resend_messages", this.accountId, [msgId]);
    // Re-queued — the relay line spins again until the terminal event.
    this._trackSending(msgId);
    return result;
  }

  // #394: re-queue on one relay. Empty addr lets the core pick the next one.
  async resendMessageVia(msgId, addr) {
    const result = await this._call("resend_message_via", this.accountId, msgId, addr || "");
    this._trackSending(msgId);
    return result;
  }

  // #896: this device's relay scores and network salt.
  async resetRelayKarma() {
    return this._call("reset_relay_karma", this.accountId);
  }

  // Pin/unpin a message (core 2.59+ pinned-messages API; works in group and
  // private chats). MessagePinned/MessageUnpinned events arrive as
  // "pinned-changed".
  async pinMessage(msgId, pinned) {
    return this._call("set_pinned_message_state", this.accountId, msgId, !!pinned);
  }

  // All pinned message ids of a chat, in the core's order.
  async getPinnedMessages(chatId) {
    return this._call("get_pinned_messages", this.accountId, chatId);
  }

  async getContact(contactId) {
    const c = await this._call("get_contact", this.accountId, contactId);
    return this._mapContact(c);
  }

  // Chat/group/channel description (core 2.62+ get_chat_description).
  async getChatDescription(chatId) {
    return this._call("get_chat_description", this.accountId, chatId);
  }

  // Empty string clears. Core informs members via a status message on its own.
  async setChatDescription(chatId, description) {
    await this._call("set_chat_description", this.accountId, chatId, description ?? "");
  }

  // Own profile bio/status (config "selfstatus"; the self contact carries it
  // as Contact.status). null clears.
  async setSelfStatus(status) {
    await this._call("set_config", this.accountId, "selfstatus", (status || "").trim() || null);
    await this._persist();
  }

  // Group/channel name + picture. set_chat_profile_image with null removes
  // the image; promoted groups inform members core-side for both.
  async renameChat(chatId, name) {
    await this._call("set_chat_name", this.accountId, chatId, (name || "").trim());
  }

  async setChatImage(chatId, path) {
    await this._call("set_chat_profile_image", this.accountId, chatId, path || null);
    await this._persist();
  }

  // Disappearing-messages timer for a chat, in seconds (0 = off). Changing
  // it makes the core post its own system notice into the chat, so members
  // learn without extra UI work here.
  async getChatEphemeralTimer(chatId) {
    const t = await this._call("get_chat_ephemeral_timer", this.accountId, chatId);
    return t || 0;
  }

  async setChatEphemeralTimer(chatId, seconds) {
    const { accountId, accountEpoch } = this;
    await this._call("set_chat_ephemeral_timer", accountId, chatId, Math.max(0, seconds | 0));
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // Multi-line encryption info: own + the contact's OpenPGP fingerprint.
  async getContactEncryptionInfo(contactId) {
    return this._call("get_contact_encryption_info", this.accountId, contactId);
  }

  // Chat ids in chatlist order — (account_id, list_flags, query_string,
  // query_contact_id); list_flags 0x01 = DC_GCL_ARCHIVED_ONLY (issue #13
  // archived folder). NOT 0x02: that is DC_GCL_NO_SPECIALS and silently
  // returned the unarchived list, hiding every archived chat. Cheap (one
  // query, ids only) — use it where only order or a count is needed.
  async getChatListIds({ query = "", archived = false } = {}, accountId = this.accountId) {
    return this._call("get_chatlist_entries", accountId, archived ? 1 : null, query || null, null);
  }

  // Velta #14 reply-thread queries (core patch). Old cores reject the
  // unknown method — that flips _replyRpcUnavailable and callers fall back
  // to window-local counting (the chip then only shows for fully loaded
  // history). Transient errors return null without the permanent flag.
  async getReplyCounts(chatId) {
    if (this._replyRpcUnavailable) return null;
    try {
      return (await this._call("get_reply_counts", this.accountId, chatId)) || {};
    } catch (err) {
      if (/32601|not found/i.test(String(err?.message || err))) this._replyRpcUnavailable = true;
      return null;
    }
  }

  async getReplyIds(chatId, messageId) {
    if (this._replyRpcUnavailable) return null;
    try {
      return (await this._call("get_reply_ids", this.accountId, chatId, messageId)) || [];
    } catch (err) {
      if (/32601|not found/i.test(String(err?.message || err))) this._replyRpcUnavailable = true;
      return null;
    }
  }

  // Mapped chatlist items for the given ids: Map id -> chat, or id -> null
  // for entries that are not a plain chat (archive link) or failed to load.
  // The core loads rows in batched SQL per chunk; incremental callers fetch only what changed.
  async getChatListItems(ids, accountId = this.accountId) {
    const out = new Map();
    if (!ids.length) return out;
    const items = await this._call("get_chatlist_items_by_entries", accountId, ids);
    for (const id of ids) {
      const item = items?.[String(id)];
      if (item?.kind === "ChatListItem") {
        out.set(id, this._mapChatListItem(item));
      } else {
        if (item?.kind === "Error") rustLog(`getChatList item error: ${JSON.stringify(item)}`);
        out.set(id, null);
      }
    }
    return out;
  }

  async getChatList({ query = "", archived = false } = {}, accountId = this.accountId) {
    // Full-list consumers hydrate all rows in ONE get_chatlist_all call — no
    // 50-row get_chatlist_page pre-call plus an eager `missing` second round
    // trip. Cores without get_chatlist_all fall back once to
    // get_chatlist_entries + one batched get_chatlist_items_by_entries.
    // Method-not-found sticks. Incremental refresh stays on
    // getChatListIds + getChatListItems.
    if (!this._noChatListAll) {
      try {
        const raw = await this._call(
          "get_chatlist_all", accountId, archived ? 1 : null, query || null, null,
        );
        if (raw && Array.isArray(raw.ids)) {
          const rawItems = raw.items || {};
          const byId = new Map();
          const missing = [];
          for (const id of raw.ids) {
            const item = rawItems[id];
            if (item === undefined) {
              missing.push(id);
            } else if (item?.kind === "ChatListItem") {
              byId.set(id, this._mapChatListItem(item));
            } else {
              if (item?.kind === "Error") rustLog(`getChatList item error: ${JSON.stringify(item)}`);
              byId.set(id, null);
            }
          }
          if (missing.length) {
            const fetched = await this.getChatListItems(missing, accountId);
            for (const [id, chat] of fetched) byId.set(id, chat);
          }
          return raw.ids.map(id => byId.get(id)).filter(Boolean);
        }
      } catch (error) {
        const msg = String(error?.message || error);
        if (/method not found|-32601|unknown method|Unexpected RPC/i.test(msg)) {
          this._noChatListAll = true;
        } else {
          throw error;
        }
      }
    }
    const ids = await this.getChatListIds({ query, archived }, accountId);
    if (!ids.length) return [];
    // keep the core's order (ids are already sorted by the chatlist)
    const items = await this.getChatListItems(ids, accountId);
    return ids.map(id => items.get(id)).filter(Boolean);
  }

  // Channels the member cannot post in (and other read-only chats) — the
  // composer hides for these.
  async canSend(chatId) {
    return this._call("can_send", this.accountId, chatId);
  }

  // One get_chat per (account, chat) in flight: a re-tap after the 15 s
  // guard release (or a quick list re-render) joins the pending call instead
  // of queueing another 30 s request on a stalled core (request storm, #176).
  getChat(chatId) {
    const key = `${this.accountId}:${chatId}`;
    this._getChatInflight ??= new Map();
    const running = this._getChatInflight.get(key);
    if (running) return running;
    const p = this._getChatOnce(chatId).finally(() => {
      if (this._getChatInflight.get(key) === p) this._getChatInflight.delete(key);
    });
    this._getChatInflight.set(key, p);
    return p;
  }

  async _getChatOnce(chatId) {
    const { accountId } = this;
    // Just this chat's chatlist item (same shape as the list rows, works for
    // archived chats too) — this used to load and map the WHOLE chat list,
    // three times per chat open (issue #25).
    // A timeout means the core is stalled: falling back would chain three
    // more 30 s calls (minutes per tap, #176), so surface it instead.
    const items = await this.getChatListItems([chatId], accountId).catch(e => {
      if (String(e?.message).startsWith("rpc timeout")) throw e;
      return null;
    });
    const found = items?.get(chatId);
    if (found) return found;
    // fallback: minimal info when there is no chatlist item (special ids,
    // item errors)
    const info = await this._call("get_basic_chat_info", accountId, chatId).catch(() => null);
    if (!info) return null;
    // core 2.61.0: BasicChat no longer carries dmChatContact — derive the
    // single-chat contact from get_chat_contacts, or presence/bot hydration
    // (refreshChatHeadPresence) silently bails and cht-status stays empty.
    let contactId = null;
    if (info.chatType === "Single") {
      const ids = await this._call("get_chat_contacts", accountId, chatId).catch(() => []);
      contactId = ids.find(id => id > 9) ?? null; // skip reserved ids (SELF=1, info, …)
    }
    // The chat view opens at the first unread message when there is one.
    const unread = await this._call("get_fresh_msg_cnt", accountId, chatId).catch(() => 0);
    return {
      id: chatId, name: (contactId != null && this._botNames.get(contactId)) || info.name || "?", kind: this._chatKind(info), chatType: info.chatType || null,
      contactId, unread,
      encrypted: info.isEncrypted !== false, verified: false, muted: !!info.isMuted, pinned: !!info.pinned,
      archived: !!info.archived, avatarColor: info.color || null, avatar: info.profileImage || null, contact: null, memberCount: 0,
    };
  }

  // The chat's message ids, ascending. Cache-backed; used for page math and
  // by clear history, which needs ids only (never the full messages).
  async getMessageIds(chatId) {
    const { accountId, accountEpoch } = this;
    let ids = this.msgIdCache.get(chatId);
    if (!ids) {
      // An invalidation (IncomingMsg/MsgsChanged…) that lands while this
      // fetch is in flight means the answer may predate the new message:
      // return it, but do not cache it — caching it pinned a stale id list
      // that hid the new message from history (even across reopen) while
      // the chat list already showed it.
      const gen = this._msgIdGen;
      ids = await this._call("get_message_ids", accountId, chatId, false, false);
      if (this._isCurrentAccount(accountEpoch) && gen === this._msgIdGen) this.msgIdCache.set(chatId, ids);
    }
    return ids;
  }

  async _refreshMessageIdTail(chatId, limit = 256) {
    const cached = this.msgIdCache.get(chatId);
    if (!cached?.length) {
      this.msgIdCache.delete(chatId);
      return this.getMessageIds(chatId);
    }
    const { accountId, accountEpoch } = this;
    const gen = this._msgIdGen;
    const tail = await this._call("get_last_message_ids", accountId, chatId, limit);
    let ids;
    if (tail.length < limit) {
      ids = tail;
    } else {
      const suffixStart = Math.max(0, cached.length - limit);
      const suffix = new Map(cached.slice(suffixStart).map((id, index) => [id, suffixStart + index]));
      const overlap = tail.findIndex(id => suffix.has(id));
      if (overlap < 0) {
        ids = await this._call("get_message_ids", accountId, chatId, false, false);
      } else {
        ids = [...cached.slice(0, suffix.get(tail[overlap])), ...tail.slice(overlap)];
      }
    }
    if (this._isCurrentAccount(accountEpoch) && gen === this._msgIdGen) this.msgIdCache.set(chatId, ids);
    return ids;
  }

  // One page of a chat's history. Default: the newest `limit` messages;
  // beforeId: the page before it (paging up); afterId: the page after it
  // (paging down a window that does not reach the tail yet); aroundId: a
  // window starting `before` messages above it (opening a chat at its first
  // unread message or read marker). An anchor id that is not in the chat
  // falls back to the newest page. hasMore = older messages exist,
  // hasNewer = newer messages exist.
  // #799: one get_chat_history_page (ids + messages, no full id list) when
  // the core has it. Older cores throw method-not-found and take the
  // get_message_ids path below.
  async getMessages(chatId, { beforeId = null, afterId = null, aroundId = null, before = 10, limit = 40, fresh = false } = {}) {
    const { accountId, accountEpoch } = this;
    // Skip the await once the method is known missing, so an in-flight
    // getMessages still issues get_message_ids on the entry account before
    // a switch can land (same turn as the old path).
    if (!this._noChatHistoryPage) {
      const paged = await this._chatHistoryPage(chatId, { beforeId, afterId, aroundId, before, limit }, accountId);
      if (paged) {
        await this._hydrateServicePeople(paged.messages, accountId);
        return paged;
      }
    }
    // A missing-method answer can arrive after a switch. Stay on the account
    // this load started on, and do not write the new account's id cache.
    let ids;
    if (!this._isCurrentAccount(accountEpoch)) {
      ids = await this._call("get_message_ids", accountId, chatId, false, false);
    } else {
      ids = fresh
        ? await this._refreshMessageIdTail(chatId)
        : await this.getMessageIds(chatId);
    }
    let { start, end } = pageBounds(ids, { beforeId, afterId, aroundId, before, limit });
    let page = ids.slice(start, end);
    if (!page.length) return { messages: [], hasMore: start > 0, hasNewer: end < ids.length };
    let messages = this._mapLoaded(await this._call("get_messages", accountId, page), page);
    if (messages.length !== page.length && this._isCurrentAccount(accountEpoch)) {
      this.msgIdCache.delete(chatId);
      ids = await this.getMessageIds(chatId);
      ({ start, end } = pageBounds(ids, { beforeId, afterId, aroundId, before, limit }));
      page = ids.slice(start, end);
      messages = page.length
        ? this._mapLoaded(await this._call("get_messages", accountId, page), page)
        : [];
    }
    await this._hydrateServicePeople(messages, accountId);
    return { messages, hasMore: start > 0, hasNewer: end < ids.length };
  }

  // #799. null = this core has no get_chat_history_page; the caller uses
  // the full id list. A real RPC failure still throws.
  async _chatHistoryPage(chatId, { beforeId = null, afterId = null, aroundId = null, before = 10, limit = 40 } = {}, accountId = this.accountId) {
    if (this._noChatHistoryPage) return null;
    try {
      const raw = await this._call(
        "get_chat_history_page", accountId, chatId,
        beforeId ?? null, afterId ?? null, aroundId ?? null, null, before, limit,
      );
      const ids = raw?.ids || [];
      return {
        messages: this._mapLoaded(raw?.messages ?? {}, ids),
        hasMore: !!raw?.hasOlder,
        hasNewer: !!raw?.hasNewer,
      };
    } catch (error) {
      const msg = String(error?.message || error);
      if (/method not found|-32601|unknown method|Unexpected RPC/i.test(msg)) {
        this._noChatHistoryPage = true;
        return null;
      }
      throw error;
    }
  }

  // Gallery index for the chat info view: message ids of the given core
  // viewtypes (up to three, e.g. ["Image", "Gif", "Sticker"]), oldest first.
  async getChatMedia(chatId, types = []) {
    const [t1, t2 = null, t3 = null] = types;
    if (!t1) return [];
    return await this._call("get_chat_media", this.accountId, chatId, t1, t2, t3);
  }

  // Stored attachment bytes of a chat (#1011): one core aggregation RPC
  // instead of 500-message pages from the WebView. Falls back to paging on
  // cores without get_chat_storage_bytes (e.g. older bundled sidecars).
  async getChatStorageBytes(chatId, { onProgress = null, isCurrent = () => true } = {}) {
    const { accountId, accountEpoch } = this;
    if (!this._noChatStorageBytes) {
      try {
        const n = await this._call("get_chat_storage_bytes", accountId, chatId);
        return Number(n) || 0;
      } catch (error) {
        const msg = String(error?.message || error);
        if (!/method not found|-32601|unknown method|Unexpected RPC/i.test(msg)) throw error;
        this._noChatStorageBytes = true;
      }
    }
    let total = 0;
    let beforeId = null;
    let hasMore = true;
    while (hasMore) {
      if (!isCurrent() || !this._isCurrentAccount(accountEpoch)) break;
      const page = await this.getMessages(chatId, { beforeId, limit: 500 });
      const msgs = page.messages || [];
      for (const m of msgs) total += m.fileSize || 0;
      onProgress?.(total);
      hasMore = !!page.hasMore && msgs.length > 0;
      beforeId = msgs.length ? Math.min(...msgs.map(m => m.id)) : null;
      if (beforeId == null) break;
    }
    return total;
  }

  // ChatId of the 1:1 chat with the contact, or null when there is none.
  // Read-only — unlike get_by_contact_id it never creates the chat.
  async getChatIdByContactId(contactId) {
    return await this._call("get_chat_id_by_contact_id", this.accountId, contactId);
  }

  // Per-transport relay capabilities as advertised over IMAP METADATA
  // (VENDORISSUES #15): { [addr]: { irohRelay, supportsPush, hasTurn,
  // appVersions, comment, admin } }. Transports the core has not connected
  // to yet are absent from the map; old cores lack the method entirely.
  async getServerMetadata() {
    return await this._call("get_server_metadata", this.accountId);
  }

  // Mapped messages for explicit ids (one get_messages round trip; callers
  // batch). Order follows `ids`; ids that failed to load are skipped.
  async getMessagesByIds(ids = []) {
    const { accountId } = this;
    if (!ids.length) return [];
    const loaded = await this._call("get_messages", accountId, ids);
    return this._mapLoaded(loaded ?? {}, ids);
  }

  // Core fulltext search (SQLite FTS) over message text — every chat type,
  // groups included. With chatId: that chat only; without: all chats.
  // Returns mapped messages, newest first, at most `limit` (capped at 1000).
  // #1214: bounded core RPC returns one SQL LIMIT page; older cores fall back
  // to search_messages. `signal` aborts local waiters and skips stale get_messages.
  async searchMessages(query, chatId = null, limit = 30, { signal } = {}) {
    const { accountId } = this;
    const n = Number(limit);
    const max = Number.isFinite(n) ? Math.max(1, Math.min(n, 1000)) : 30;
    const send = (method, params) => signal
      ? this._callWithSignal(30000, method, params, signal)
      : this._call(method, ...params);
    if (!this._noSearchBounded) {
      try {
        const ids = await send("search_messages_bounded", [accountId, query, chatId, max]);
        return await this._searchPageMessages(accountId, (ids || []).slice(0, max), send, signal);
      } catch (error) {
        if (signal?.aborted || error?.name === "AbortError") throw error;
        const msg = String(error?.message || error);
        if (!/method not found|-32601|unknown method|Unexpected RPC/i.test(msg)) throw error;
        this._noSearchBounded = true;
      }
    }
    const ids = await send("search_messages", [accountId, query, chatId]);
    // Fallback cores: chat results are oldest-first, global results newest-first.
    const list = ids || [];
    const page = chatId != null ? list.slice(-max).reverse() : list.slice(0, max);
    return await this._searchPageMessages(accountId, page, send, signal);
  }

  async _searchPageMessages(accountId, page, send, signal) {
    if (signal?.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    if (!page.length) return [];
    const loaded = await send("get_messages", [accountId, page]);
    return this._mapLoaded(loaded ?? {}, page);
  }

  // accountId: scheduled messages (scheduled.js) send for the profile they
  // were written in, which need not be the selected one.
  async sendMessage(chatId, { text = "", quoteId = null, quotedText = null, viewtype = "text", file = null, filename = null, accountId: forAccount = null } = {}) {
    const { accountEpoch } = this;
    const accountId = forAccount ?? this.accountId;
    const otherAccount = accountId !== this.accountId;
    // BOTH casings for the fields whose JSON name differs between core
    // builds: the deployed sidecar accepts snake_case (`viewtype`,
    // `quoted_message_id`) — serde silently IGNORES the camelCase forms
    // there, so a sticker sent as `viewType` became File→Image (the
    // "stickers send as images" bug) and quote ids would drop. Newer
    // cores with `rename_all = camelCase` read the camelCase forms and
    // ignore these snake ones. Send both; each build reads its own.
    const data = { text: text || "", quotedMessageId: quoteId ?? null, quoted_message_id: quoteId ?? null };
    // Native fragment quote (MessageData.quoted_text → set_quote_text, m.quote JustText).
    // "> " body lines get mimefactory's blank-line guard so they stay in text, never m.quote.
    if (quotedText) {
      data.quotedText = quotedText;
      data.quoted_text = quotedText;
    }
    if (viewtype && viewtype !== "text") {
      const coreType = this._toCoreViewtype(viewtype);
      data.viewType = coreType;
      data.viewtype = coreType;
    }
    if (file) {
      data.file = file;
      if (filename) {
        data.filename = filename;
        data["fileName"] = filename; // legacy casing some builds exposed — harmless extra
      }
    }
    const msgId = await this._call("send_msg", accountId, chatId, data);
    this._trackSending(msgId);
    // A sent file is now a blob in the account dir: save it soon, but do
    // not hold the send on the OPFS write.
    if (file) this._persist();
    // #83: low-battery marker — best-effort hook installed by app.js; a
    // failure here must never surface as a send error.
    if (this._batteryGate && !otherAccount) {
      try { this._batteryGate(chatId, msgId); } catch { /* ignore */ }
    }
    if (!otherAccount && this._isCurrentAccount(accountEpoch)) this.msgIdCache.get(chatId)?.push(msgId);

    // Outgoing media messages start in OutPreparing (18). Wait briefly until the
    // core has finished copying/processing the blob so get_message returns the
    // correct viewType and file path instead of plain text.
    const raw = await this._waitForPreparedMessage(msgId, accountId);
    const msg = raw ? this._mapMessage(raw) : await this._getDecoratedMessage(msgId, accountId);
    if (msg) {
      // A fast relay can fire MsgDelivered before the row is even inserted
      // (chat-view then drops the msg-state event for the unknown row) —
      // reconcile here so the pending spinner doesn't stick spinning.
      msg.state = this._msgStateHints.get(msgId) ?? msg.state;
      this._msgStateHints.delete(msgId);
      if (!otherAccount) this._emitAccount("msg-sent", { chatId, msg }, accountEpoch);
    }
    return msg;
  }

  async _waitForPreparedMessage(msgId, accountId = this.accountId, timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const m = await this._call("get_message", accountId, msgId);
        // 18 = OutPreparing. Keep polling while the blob is still being copied.
        if (m.state !== 18) {
          rustLog(`sendMessage prepared id=${msgId} state=${m.state} viewType=${m.viewType}`);
          return m;
        }
      } catch (e) {
        rustLog(`sendMessage prepare poll error: ${e}`);
      }
      await new Promise(r => setTimeout(r, 250));
    }
    rustLog(`sendMessage prepare timeout for id=${msgId}`);
    return null;
  }

  // Original (unsimplified) mail body of a message as HTML, or null when the
  // message has none. Messages received with a cut footer/quote end in
  // " [...]" in their text — the full version lives here.
  async getMessageHtml(msgId) {
    return this._call("get_message_html", this.accountId, msgId);
  }

  async getMessage(msgId) {    const m = await this._call("get_message", this.accountId, msgId);
    const msg = this._mapMessage(m);
    await this._hydrateServicePeople([msg]);
    return msg;
  }

  // #924: 8 hex chars of SHA-256(rfc724_mid) for "#V<8hex>" message
  // mentions, or "" when the message has no Message-ID.
  async getMessageRef(msgId) {
    const { accountId } = this;
    const ref = await this._call("get_message_ref", accountId, msgId);
    return typeof ref === "string" ? ref : "";
  }

  // #924: local id of the message in `chatId` with this reference, or null.
  async findMessageByRef(chatId, ref) {
    const { accountId } = this;
    const id = await this._call("find_message_by_ref", accountId, chatId, String(ref ?? ""));
    return Number(id) > 0 ? Number(id) : null;
  }

  // #1161: bare 8 hex of SHA-256("velta-chat-ref:" + grpid) for "#C<8hex>"
  // group mentions, or "" for a non-group/blocked chat without a ref.
  async getChatRef(chatId) {
    const { accountId } = this;
    const ref = await this._call("get_chat_ref", accountId, chatId);
    return typeof ref === "string" ? ref : "";
  }

  // #1161: local id of the group in this account matching this reference, or null.
  async findChatByRef(ref) {
    const { accountId } = this;
    const id = await this._call("find_chat_by_ref", accountId, String(ref ?? ""));
    return Number(id) > 0 ? Number(id) : null;
  }

  // #1161 batch: resolves up to 256 refs in one RPC. Returns plain object
  // mapping lowercase 8-hex -> local chat id for found groups only.
  async findChatsByRefs(refs) {
    if (!Array.isArray(refs) || !refs.length) return {};
    const { accountId } = this;
    const res = await this._call("find_chats_by_refs", accountId, refs.map(String).slice(0, 256));
    return res && typeof res === "object" ? res : {};
  }

  // #1095: full DB plain text for Edit prefill, fetched on demand only for
  // display-truncated rows (`textTruncated`); null for HTML-modified mail.
  async getMessageFullText(msgId) {
    const { accountId } = this;
    const full = await this._call("get_message_full_text", accountId, Number(msgId));
    return typeof full === "string" ? full : null;
  }

  // RFC 724 Message-ID and IMAP server locations. Not on the message object.
  async getMessageInfo(msgId) {
    const { accountId } = this;
    const info = await this._call("get_message_info_object", accountId, msgId);
    return {
      rfc724Mid: info?.rfc724Mid || "",
      serverUrls: Array.isArray(info?.serverUrls) ? info.serverUrls : [],
    };
  }

  async downloadFullMessage(msgId) {
    await this._call("download_full_message", this.accountId, msgId);
  }

  // HTTP GET through the core (account proxy + cache). On PWA the wasm worker
  // hands raw bytes over postMessage (#799 step 2); other transports carry
  // base64 (without padding) inside the JSON-RPC line and decode it here.
  // Page fetch cannot reach https: under the CSP.
  async getHttpResponse(url, timeoutMs = 30000) {
    if (typeof this.transport?.httpResponseBytes === "function") {
      return this.transport.httpResponseBytes(this.accountId, String(url), timeoutMs);
    }
    const res = await this._callWithTimeout(timeoutMs, "get_http_response", this.accountId, String(url));
    return { bytes: bytesFromBase64(res?.blob), mimetype: res?.mimetype || "" };
  }

  // Accept a contact request — unblocks the chat so it becomes a normal
  // conversation and the contact can be replied to.
  async acceptChat(chatId) {
    const { accountId, accountEpoch } = this;
    await this._call("accept_chat", accountId, chatId);
    this._invalidateChat(chatId, accountEpoch);
    this._emitAccount("chat-updated", { chatId: 0 }, accountEpoch);
  }

  async blockChat(chatId) {
    const { accountId, accountEpoch } = this;
    await this._call("block_chat", accountId, chatId);
    this._emitAccount("chat-updated", { chatId: 0 }, accountEpoch);
  }

  async markRead(chatId) {
    const { accountId, accountEpoch } = this;
    try {
      // One call, no id list (#47): core marks every fresh message noticed,
      // which clears the badge, without shipping up to 100k ids. Rows
      // actually shown are marked seen (read receipts) by the chat view's
      // per-visible-row markSeen.
      await this._call("marknoticed_chat", accountId, chatId);
    } catch { /* nothing to mark */ }
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // Mark just these messages seen (read receipts go out for them, the chat's
  // fresh counter drops by as many) — the chat view calls this for rows that
  // actually scrolled into view, so a half-read chat keeps its badge.
  async markSeen(chatId, ids) {
    const { accountId, accountEpoch } = this;
    if (!ids?.length) return;
    try {
      await this._call("markseen_msgs", accountId, ids);
    } catch { /* nothing to mark */ }
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // Id of the first message after the last seen one (the "Unread messages"
  // line), or null when the chat is fully read.
  async getFirstUnreadMessageId(chatId) {
    return (await this._call("get_first_unread_message_of_chat", this.accountId, chatId)) ?? null;
  }

  // options.forAll: also ask the other chat members' devices to delete the
  // messages (core: delete_messages_for_all — sends an encrypted Chat-Delete
  // request). The core only accepts that for self-sent, encrypted messages
  // from a single chat and rejects otherwise, which the caller surfaces.
  async deleteMessages(chatId, ids, { forAll = false } = {}) {
    const { accountId, accountEpoch } = this;
    await this._call(forAll ? "delete_messages_for_all" : "delete_messages", accountId, ids);
    if (!this._isCurrentAccount(accountEpoch)) return;
    const cache = this.msgIdCache.get(chatId);
    if (cache) this.msgIdCache.set(chatId, cache.filter(id => !ids.includes(id)));
    this._emitAccount("msgs-deleted", { chatId, ids }, accountEpoch);
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // Remove the chat itself. deleteMessages only drops rows and leaves the
  // chat in the list (issue #34). The core emits ChatDeleted plus
  // ChatlistChanged; this drops the cached id list for the chat we removed.
  // Deletes every message in the chat older than `cutoffMs` (epoch ms),
  // skipping pinned messages. Pages newest→oldest collecting ids (once a
  // page is entirely older than the cutoff everything beyond is too, but
  // the ids are still needed), then deletes in chunks. Returns the count.
  async deleteMessagesOlderThan(chatId, cutoffMs, { onProgress = () => {} } = {}) {
    const { accountEpoch } = this;
    const ids = [];
    let beforeId = null;
    let hasMore = true;
    while (hasMore) {
      if (!this._isCurrentAccount(accountEpoch)) return 0;
      const page = await this.getMessages(chatId, { beforeId, limit: 500 });
      if (!this._isCurrentAccount(accountEpoch)) return 0;
      const msgs = page.messages || [];
      for (const m of msgs) {
        if (m.pinned) continue;
        if ((m.ts || 0) < cutoffMs) ids.push(m.id);
      }
      hasMore = !!page.hasMore && msgs.length > 0;
      // Pages are oldest→newest: chain from the SMALLEST id (the last/newest
      // id would re-return the same window forever).
      beforeId = msgs.length ? Math.min(...msgs.map(m => m.id)) : null;
      if (beforeId == null) break;
    }
    const CHUNK = 800;
    let deleted = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      if (!this._isCurrentAccount(accountEpoch)) return deleted;
      const chunk = ids.slice(i, i + CHUNK);
      await this.deleteMessages(chatId, chunk);
      deleted += chunk.length;
      onProgress(deleted, ids.length);
    }
    return deleted;
  }

  async deleteChat(chatId) {
    const { accountId, accountEpoch } = this;
    await this._call("delete_chat", accountId, chatId);
    if (!this._isCurrentAccount(accountEpoch)) return;
    this.msgIdCache.delete(chatId);
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  async starMessages(chatId, ids) {
    const { accountId, accountEpoch } = this;
    await this._call("save_msgs", accountId, ids);
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  async forwardMessages(fromChatId, ids, toChatId) {
    const { accountId, accountEpoch } = this;
    await this._call("forward_messages", accountId, ids, toChatId);
    this._emitAccount("chat-updated", { chatId: toChatId }, accountEpoch);
  }

  // get_message_reactions plus display names for message info (#122).
  // Self (contact 1) is named by the caller. Returns null when nobody reacted.
  async getMessageReactions(msgId) {
    const raw = await this._call("get_message_reactions", this.accountId, msgId);
    if (!raw?.reactions?.length) return null;
    const by = raw.reactionsByContact || {};
    const ids = Object.keys(by).map(Number).filter(id => id > 1);
    const names = {};
    if (ids.length) {
      const contacts = await this._call("get_contacts_by_ids", this.accountId, ids).catch(() => ({}));
      for (const id of ids) {
        const c = contacts?.[id] ?? contacts?.[String(id)];
        if (c) names[String(id)] = this._mapContact(c).name;
      }
    }
    return { reactions: raw.reactions, reactionsByContact: by, notesByContact: raw.notesByContact || {}, names };
  }

  async addReaction(chatId, msgId, emoji, note = null) {
    const { accountId, accountEpoch } = this;
    if (note) await this._call("send_reaction_with_note", accountId, msgId, [emoji], note);
    else await this._call("send_reaction", accountId, msgId, [emoji]);
    const m = await this._getDecoratedMessage(msgId, accountId);
    if (m) this._emitAccount("msg-updated", { chatId, msg: m }, accountEpoch);
  }

  // send_reaction replaces our whole set: [] removes it, [e] replaces it.
  // Send a reaction (or [] to clear) with optional short text note (#852; <= 29-byte RFC 9078 chip).
  async setReaction(chatId, msgId, emojis, note = null) {
    const { accountId, accountEpoch } = this;
    const list = Array.isArray(emojis) ? emojis : [];
    if (list.length && note) await this._call("send_reaction_with_note", accountId, msgId, list, note);
    else await this._call("send_reaction", accountId, msgId, list);
    const m = await this._getDecoratedMessage(msgId, accountId);
    if (m) this._emitAccount("msg-updated", { chatId, msg: m }, accountEpoch);
  }

  async clearReaction(msgId) {
    const { accountId } = this;
    await this._call("send_reaction", accountId, msgId, []);
  }

  async editMessage(chatId, msgId, text) {
    const { accountId, accountEpoch } = this;
    await this._call("send_edit_request", accountId, msgId, text);
    const m = await this._getDecoratedMessage(msgId, accountId);
    if (m) this._emitAccount("msg-updated", { chatId, msg: m }, accountEpoch);
  }

  // Sticker folder per account: { collection: [file paths] } (DC desktop's
  // misc_* prototyping API — the picker and "Save sticker" ride it).
  async getStickers() {
    return this._call("misc_get_stickers", this.accountId);
  }

  async saveSticker(msgId, collection = "Default") {
    await this._call("misc_save_sticker", this.accountId, msgId, collection);
  }

  async setChatFlags(chatId, { pinned, muted, archived }) {
    const { accountId, accountEpoch } = this;
    if (pinned !== undefined || archived !== undefined) {
      const visibility = archived ? "Archived" : pinned ? "Pinned" : "Normal";
      await this._call("set_chat_visibility", accountId, chatId, visibility);
    }
    if (muted !== undefined) {
      // MuteDuration is an internally tagged enum on the wire (#[serde(tag =
      // "kind")]): a bare "Forever" string fails deserialization, so the
      // corner-menu Mute died silently (#52 mute-gate device run).
      await this._call("set_chat_mute_duration", accountId, chatId, muted ? { kind: "Forever" } : { kind: "NotMuted" });
    }
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // Timed mute (the info-sheet dialog): 0 = unmute, -1 = forever, else
  // seconds from now — MuteDuration::Until counts seconds the core adds to
  // "now" at apply time. The core emits ChatModified, so the chat list and
  // the notifications state refresh through the usual event path.
  async setChatMuted(chatId, seconds) {
    const { accountId, accountEpoch } = this;
    const duration = seconds === 0 ? { kind: "NotMuted" } : seconds < 0 ? { kind: "Forever" } : { kind: "Until", duration: seconds };
    await this._call("set_chat_mute_duration", accountId, chatId, duration);
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  async createChat(name, contactIds, kind = "group") {
    const { accountId, accountEpoch } = this;
    let chatId;
    if (kind === "single") {
      chatId = await this._call("create_chat_by_contact_id", accountId, contactIds[0]);
    } else if (kind === "channel") {
      // Outgoing broadcast. Recipients join later via the invite QR.
      chatId = await this._call("create_broadcast", accountId, name);
    } else if (kind === "admin-group" && ADMIN_GROUPS_RPC) {
      // #177 (core quilt #19): group ID = our fingerprint + ":" + random id;
      // only we may add/remove members or edit the group.
      chatId = await this._call("create_group_with_admin", accountId, name);
      for (const cid of contactIds) {
        await this._call("add_contact_to_chat", accountId, chatId, cid);
      }
    } else {
      chatId = await this._call("create_group_chat", accountId, name, false);
      for (const cid of contactIds) {
        await this._call("add_contact_to_chat", accountId, chatId, cid);
      }
    }
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
    return chatId;
  }

  // Add contacts to an existing group. Idempotent core-side for contacts
  // already in; the core informs the group via its own system message.
  async addChatMembers(chatId, contactIds) {
    const { accountId, accountEpoch } = this;
    for (const cid of contactIds) {
      await this._call("add_contact_to_chat", accountId, chatId, cid);
    }
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // #177: the admin of an admin group removes a member. The core refuses
  // for anyone else (and every receiving core ignores a forged removal).
  async removeChatMember(chatId, contactId) {
    const { accountId, accountEpoch } = this;
    await this._call("remove_contact_from_chat", accountId, chatId, contactId);
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // #177: contact id of an admin group's admin (1 = this account), null for
  // regular groups and on cores without quilt #19 (field absent).
  async getGroupAdminId(chatId) {
    // ADMIN_GROUPS_DISABLED (#177): archived since core 2.71.0 — every
    // group is an ordinary group; skip the FullChat round-trip.
    if (!ADMIN_GROUPS_RPC) return null;
    const full = await this._call("get_full_chat_by_id", this.accountId, chatId);
    const id = full?.groupAdminId;
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  // Leave a group / unsubscribe from a channel: removes SELF and, for
  // promoted groups, informs the members via the core's own status message.
  async leaveGroup(chatId) {
    const { accountId, accountEpoch } = this;
    await this._call("leave_group", accountId, chatId);
    this._emitAccount("chat-updated", { chatId }, accountEpoch);
  }

  // --- onboarding: configure the account (not in MockCore) ---
  async configureWithCredentials(addr, password, accountId = this.accountId) {
    const { accountEpoch } = this;
    // JSON-RPC EnteredLoginParam is flat camelCase. `password` is required
    // at the top level; the nested imap/smtp object is the core's internal
    // struct and serde rejects it with "missing field `password`". Empty
    // server fields are omitted so chatmail autoconfig fills them in.
    await this._prepareFirstConfigure(accountId);
    await this._call("add_transport", accountId, { addr, password });
    await this._checkpointReported();
    this._emitAccount("chat-updated", { chatId: 0 }, accountEpoch);
  }

  async configureWithQr(qrContent, accountId = this.accountId) {
    // Account creation involves network round trips + key generation — allow 3 min.
    await this._callWithTimeout(180000, "set_config_from_qr", accountId, qrContent);
    // The account was unconfigured when init() started IO, so start it now.
    await this._call("start_io", accountId);
    await this._checkpointReported();
  }

  async startIo() {
    await this._call("start_io", this.accountId);
  }

  // Membership ids only. The profile's common-chats walk uses this;
  // getChatMembers loads the full chat and every contact.
  async getChatContactIds(chatId) {
    return (await this._call("get_chat_contacts", this.accountId, chatId)) || [];
  }

  // Group members as mapped contacts (empty list for 1:1 chats).
  async getChatMembers(chatId) {
    const { accountId } = this;
    const full = await this._call("get_full_chat_by_id", this.accountId, chatId);
    // Keep self (ContactId::SELF = 1) in groups so the member count and list
    // include this account; owned channels (OutBroadcast) list only subscribers,
    // and other reserved ids (info, archived link, …) are always skipped.
    const ids = (full.contactIds || []).filter(id => id > 9 || (id === 1 && full.chatType !== "OutBroadcast"));
    if (!ids.length) return [];
    const byId = await this._call("get_contacts_by_ids", accountId, ids);
    return ids.map(id => byId[String(id)]).filter(Boolean).map(c => this._mapContact(c));
  }

  async getConfig(key) {
    return (await this._call("get_config", this.accountId, key)) ?? null;
  }

  async setConfig(key, value) {
    await this._call("set_config", this.accountId, key, value === null ? null : String(value));
    // Keep the once-per-boot read cache honest for later readers.
    if (this._cfgOnce?.scope === this._cfgScope()) {
      this._cfgOnce.map.set(key, value === null ? null : String(value));
    }
  }

  // #682 boot hygiene: per-account read cache for config keys the boot path
  // touches more than once (drawer sync runs on every rebuildDrawer). One
  // get_config per key per account epoch; concurrent readers share the
  // in-flight promise. Only for keys written through setConfig — a core-side
  // writer (imex flipping bcc_self, proxy.rs rewriting proxy_url) would
  // leave the cache stale.
  _cfgScope() { return `${this.accountId}:${this.accountEpoch}`; }

  async getConfigOnce(key) {
    const scope = this._cfgScope();
    if (this._cfgOnce?.scope !== scope) this._cfgOnce = { scope, map: new Map() };
    const map = this._cfgOnce.map;
    if (!map.has(key)) {
      map.set(key, this.getConfig(key).catch(err => {
        map.delete(key); // a failed read must not pin
        throw err;
      }));
    }
    return map.get(key);
  }

  // Write-eliding config sync (#682): reads the current value once and calls
  // set_config only when it actually differs — on a phone every set_config
  // is an fsync, and the boot sync used to write every key on every boot and
  // every drawer rebuild. Returns true when a write happened.
  async syncConfig(key, value) {
    const v = value === null ? null : String(value);
    if (await this.getConfigOnce(key) === v) return false;
    await this.setConfig(key, value);
    return true;
  }

  // VENDORISSUES #23: profiles configured before the opt-in flip carry
  // autorelay=1 from upstream's init_transports default. One-time per
  // account: turn it off. The Relays modal writes the config directly after
  // that, and the per-account marker keeps this from re-running once the
  // user has opted back in. Returns true when it flipped the value.
  async migrateAutorelayDefault() {
    const KEY = "velta-autorelay-default";
    let markers = {};
    try { markers = JSON.parse(localStorage.getItem(KEY) || "{}") || {}; } catch {}
    if (markers[this.accountId]) return false;
    let flipped = false;
    try {
      if (String(await this.getConfigOnce("autorelay")) === "1") {
        await this.setConfig("autorelay", "0");
        flipped = true;
      }
    } catch { return false; } // core unavailable — retry on the next open
    markers[this.accountId] = 1;
    try { localStorage.setItem(KEY, JSON.stringify(markers)); } catch {}
    return flipped;
  }

  async renameContact(contactId, name) {
    await this._call("change_contact_name", this.accountId, contactId, name);
  }

  async blockContact(contactId, blocked) {
    await this._call(blocked ? "block_contact" : "unblock_contact", this.accountId, contactId);
  }

  async getBlockedContactIds() {
    const blocked = await this._call("get_blocked_contacts", this.accountId);
    const arr = Array.isArray(blocked) ? blocked : Object.values(blocked || {});
    return arr.map(c => c.id).filter(id => id != null);
  }

  // Issue #132: the one author of an incoming channel (InBroadcast), or null
  // (outgoing channel = we are the author, mailing lists, unknown).
  async getChannelAuthorId(chatId) {
    const { accountId } = this;
    const info = await this._call("get_basic_chat_info", accountId, chatId).catch(() => null);
    if (info?.chatType !== "InBroadcast") return null;
    const ids = await this._call("get_chat_contacts", accountId, chatId).catch(() => []);
    return channelAuthorId(info.chatType, ids);
  }

  // Returns the chat id of the existing (or newly created) DM chat.
  async createChatByContactId(contactId) {
    return this._call("create_chat_by_contact_id", this.accountId, contactId);
  }

  // Parses a vCard attachment file (core-side path, e.g. a message's filePath).
  // Returns the contacts in their original order ({ addr, displayName, key, … }).
  async parseVcard(path) {
    return this._call("parse_vcard", path);
  }

  // Imports contacts from a vCard file (core-side path). Returns the ids of
  // the created/modified contacts in the order they appear in the vCard.
  async importVcard(path) {
    return this._call("import_vcard", this.accountId, path);
  }

  // Returns a vCard (text) containing the contacts with the given ids — the
  // canonical shareable form of a contact (this core has no contact QRs).
  async makeVcard(contactIds) {
    return this._call("make_vcard", this.accountId, contactIds);
  }

  // SecureJoin invite QR for this account (chatId=null) or a group chat.
  // Returns { text, svg, link }. Core 2.73.0 removed the deprecated
  // get_chat_securejoin_qr_code_svg; the invite screens redraw the branded
  // square from the link (invite-domains.js), so svg is a local fallback.
  async getInviteQr(chatId = null) {
    const text = await this._call("get_chat_securejoin_qr_code", this.accountId, chatId);
    return { text, svg: brandAnyQrSvg(qrSvg(text)), link: text };
  }

  // Renders arbitrary text (e.g. a local-chat invite ticket) as a QR SVG.
  // Core 2.70 takes the account first (#8977: it looks the text up to draw
  // an avatar or icon overlay, which brandCoreQrSvg swaps for the Velta logo).
  async createQrSvg(text) {
    return brandCoreQrSvg(reencodeCoreQrSvg(await this._call("create_qr_svg", this.accountId, text), text));
  }

  // Join a 1:1 or group chat from an i.delta.chat invite link / QR text.
  // The handshake runs in background; returns the chat to open.
  async secureJoin(qr) {
    const { accountId, accountEpoch } = this;
    const chatId = await this._call("secure_join", accountId, qr);
    this._invalidateChat(0, accountEpoch);
    return chatId;
  }

  // Add a profile from a dcaccount: / relay invite link.
  // Configures the current account if it's still empty, otherwise creates
  // a new account on the relay and switches to it. A failed configure on a
  // freshly created account selects the previous account back — the core
  // keeps the stray account selected otherwise (#99).
  // Returns the configured account ID. Uses the same two epoch boundaries
  // as switchAccount, including when configuring the existing empty profile.
  async addAccountWithQr(qrContent) {
    const prevId = this.accountId;
    let { accountId } = this;
    if (!/^dcaccount:/i.test(qrContent) && !/^https?:\/\//i.test(qrContent)) {
      throw new Error("not a relay invite link");
    }
    this._beginAccountChange();
    let failed = true;
    try {
      const acc = await this._call("get_account_info", accountId);
      if (acc.kind !== "Unconfigured") {
        accountId = await this._call("add_account");
        await this._call("select_account", accountId);
        this.accountId = accountId;
      }
      await this.configureWithQr(qrContent, accountId);
      failed = false;
      return accountId;
    } catch (err) {
      if (accountId !== prevId) {
        try { await this._call("select_account", prevId); } catch { /* reconcile below */ }
      }
      throw err;
    } finally {
      await this._finishAccountChange(failed);
    }
  }

  // Relay invite (/i/claim credentials, invite-cards.js): same account
  // handling as addAccountWithQr — the empty current profile is reused,
  // otherwise a new one is added and selected back on failure (#99). The
  // shell's SOCKS5/WebSocket proxy is applied to the new profile before
  // its first connection (proxy_reapply; no-op where unsupported).
  async addAccountWithCredentials(addr, password) {
    const prevId = this.accountId;
    let { accountId } = this;
    this._beginAccountChange();
    let failed = true;
    try {
      const acc = await this._call("get_account_info", accountId);
      if (acc.kind !== "Unconfigured") {
        accountId = await this._call("add_account");
        await this._call("select_account", accountId);
        this.accountId = accountId;
      }
      await this._proxyReapply();
      await this._prepareFirstConfigure(accountId);
      await this._callWithTimeout(180000, "add_transport", accountId, { addr, password });
      await this._call("start_io", accountId);
      await this._checkpointReported();
      failed = false;
      return accountId;
    } catch (err) {
      if (accountId !== prevId) {
        try { await this._call("select_account", prevId); } catch { /* reconcile below */ }
      }
      throw err;
    } finally {
      await this._finishAccountChange(failed);
    }
  }

  // ---- second-device setup (backup transfer over the LAN) ----

  // Old device: offer this account's backup until a remote device retrieves
  // it. The call blocks server-side for the whole transfer — don't await it
  // in a timeout-sensitive path; completion arrives via ImexProgress.
  async provideBackup() {
    return this._withoutShellProxy(() => this._callWithTimeout(BACKUP_TRANSFER_TIMEOUT_MS, "provide_backup", this.accountId));
  }

  // Keep this device's SOCKS5/WebSocket proxy out of backups and
  // second-device transfers: a loopback listener or LAN address may not
  // exist on the receiving device. No-op where the shell is unavailable.
  async _withoutShellProxy(run) {
    const invoke = tauriInvoke();
    const accountId = this.accountId;
    let detached = false;
    if (invoke) {
      try { await invoke("proxy_backup_begin", { accountId }); detached = true; } catch { /* no shell proxy support */ }
    }
    try {
      return await run();
    } finally {
      if (detached) invoke("proxy_backup_end", { accountId }).catch(() => {});
    }
  }

  // After a restore or a received transfer: let the shell fix the new
  // profile's proxy now (a stale proxy from the source device would
  // otherwise block its mail until the shell's next periodic pass).
  _proxyReapply() {
    return tauriInvoke()?.("proxy_reapply")?.catch(() => {});
  }

  // The backup QR. Core 2.73.0 removed the deprecated get_backup_qr_svg
  // (the 515x630 design card). get_backup_qr still blocks until the provider
  // is ready; create_qr_svg draws the square, and brandCoreQrSvg puts the
  // Velta logo in the centre.
  async getBackupQrSvg() {
    const text = await this._call("get_backup_qr", this.accountId);
    const svg = await this._call("create_qr_svg", this.accountId, text);
    return brandCoreQrSvg(reencodeCoreQrSvg(svg, text));
  }

  // Empty device: listen and show a DCACCEPT QR. The phone scans it and
  // pushes its profile. Same account switch as beginBackupImport — the
  // import has to land in an unconfigured profile. `pending` is the
  // listener; the QR is ready when this returns.
  async beginAcceptBackup() {
    const prevId = this.accountId;
    this._beginAccountChange();
    let failed = true;
    let targetId = this.accountId;
    let created = false;
    try {
      const acc = await this._call("get_account_info", this.accountId);
      if (acc.kind !== "Unconfigured") {
        targetId = await this._call("add_account");
        created = true;
        await this._call("select_account", targetId);
        this.accountId = targetId;
      }
      await this._call("stop_io", targetId).catch(() => {});
      const pending = this._callWithTimeout(BACKUP_TRANSFER_TIMEOUT_MS, "accept_backup", targetId);
      pending.then(async () => {
        await this._proxyReapply();
        if (!this.syncOnlyActive || String(this.accountId) === String(targetId)) {
          await this._call("start_io", targetId).catch(() => {});
        }
        if (String(this.accountId) === String(targetId)) {
          this._emit("account-changed", { accountId: this.accountId, accountEpoch: this.accountEpoch });
        }
      }).catch(() => {});
      const [svg, text] = await Promise.all([
        this._call("get_accept_backup_qr_svg", targetId),
        this._call("get_accept_backup_qr", targetId),
      ]);
      failed = false;
      return {
        targetId, prevId, created, pending,
        text,
        svg: text ? reencodeCoreQrSvg(svg, text) : svg,
      };
    } catch (err) {
      try { await this._call("stop_ongoing_process", targetId); } catch { /* not listening */ }
      if (created) {
        try { await this._call("select_account", prevId); this.accountId = prevId; } catch { /* reconcile below */ }
        try { await this._call("remove_account", targetId); } catch { /* stray empty profile */ }
      } else if (this.accountId !== prevId) {
        try { await this._call("select_account", prevId); } catch { /* reconcile below */ }
      }
      throw err;
    } finally {
      await this._finishAccountChange(failed);
    }
  }

  // Give up a receive-QR listener and, if we created an empty profile for
  // it, return to the previous one.
  async abortAcceptBackup({ targetId, prevId, created }) {
    try { await this._call("stop_ongoing_process", targetId); } catch { /* already finished */ }
    if (!created || String(this.accountId) !== String(targetId)) return;
    await this.switchAccount(prevId);
    try { await this._call("remove_account", targetId); } catch { /* stray empty profile */ }
  }

  // Phone: push this profile to a desktop that is showing a DCACCEPT QR.
  // The shell proxy is left out of the copy, same as provideBackup.
  async sendBackup(qrContent) {
    return this._withoutShellProxy(() =>
      this._callWithTimeout(BACKUP_TRANSFER_TIMEOUT_MS, "send_backup", this.accountId, String(qrContent || "").trim()));
  }

  // Full-profile backup export (ImexMode::ExportBackup): writes messages,
  // contacts and keys into <destination>/<file>.tar. Progress rides
  // "imex-progress" (0..1000).
  async exportBackup(destination, passphrase = null) {
    await this._withoutShellProxy(() => this._callWithTimeout(180000, "export_backup", this.accountId, destination, passphrase));
  }

  // Fully encrypted backup (ImexMode::ExportEncryptedBackup, #1179): database
  // and attachments encrypted with passphrase; import via importBackup.
  async exportEncryptedBackup(destination, passphrase) {
    await this._withoutShellProxy(() => this._callWithTimeout(180000, "export_encrypted_backup", this.accountId, destination, passphrase));
  }

  // New device: receive a profile from another device's backup QR. Imports
  // into a fresh account (reuses the current one if still unconfigured) and
  // starts IO on it. The transfer itself runs fire-and-forget — it can take
  // minutes; track it via imex-progress events. Same two epoch boundaries
  // as addAccountWithQr, including the select-back on failure (#99).
  async addAccountWithBackup(qrContent) {
    // Never two get_backup calls at once (second scan during an import).
    if (this.backupReceiveRunning) throw new Error("A profile transfer is already running");
    const prevId = this.accountId;
    this._beginAccountChange();
    let failed = true;
    try {
      const acc = await this._call("get_account_info", this.accountId);
      let targetId = this.accountId;
      if (acc.kind !== "Unconfigured") {
        targetId = await this._call("add_account");
        await this._call("select_account", targetId);
        this.accountId = targetId;
      }
      // get_backup does not start IO (core api.rs). Do it once the import
      // lands, then refresh so the relay line leaves "no relay configured" (#118).
      this.backupReceiveRunning = true;
      this._callWithTimeout(BACKUP_TRANSFER_TIMEOUT_MS, "get_backup", targetId, qrContent).finally(() => { this.backupReceiveRunning = false; }).then(async () => {
        await this._proxyReapply();
        if (!this.syncOnlyActive || String(this.accountId) === String(targetId)) {
          await this._call("start_io", targetId).catch(() => {});
        }
        if (String(this.accountId) === String(targetId)) {
          this._emit("account-changed", { accountId: this.accountId, accountEpoch: this.accountEpoch });
        }
      }).catch(() => {});
      failed = false;
      return targetId;
    } catch (err) {
      if (this.accountId !== prevId) {
        try { await this._call("select_account", prevId); } catch { /* reconcile below */ }
      }
      throw err;
    } finally {
      await this._finishAccountChange(failed);
    }
  }

  // Restore a profile from a local backup file (tar) into the current
  // account. The core rejects this when the account is already configured
  // ("Cannot import backups to accounts in use") — use beginBackupImport
  // to land the file in a fresh profile. Fire-and-forget on the wire;
  // track it via imex-progress events (1000 = done, 0 = failed).
  async importBackup(path) {
    const res = await this._call("import_backup", this.accountId, path, null);
    this._proxyReapply();
    return res;
  }

  // File import when a profile already exists. The core only accepts the
  // tar into an unconfigured account, so a configured profile gets a new
  // one selected first (same epoch boundaries as addAccountWithBackup).
  // Returns before the import finishes — it can take minutes. `pending`
  // rejects with the core error; imex-progress is the other completion
  // signal. On setup failure the fresh profile is removed and the previous
  // one selected back.
  async beginBackupImport(path, passphrase = null) {
    const prevId = this.accountId;
    this._beginAccountChange();
    let failed = true;
    let targetId = this.accountId;
    let created = false;
    try {
      const acc = await this._call("get_account_info", this.accountId);
      if (acc.kind !== "Unconfigured") {
        targetId = await this._call("add_account");
        created = true;
        await this._call("select_account", targetId);
        this.accountId = targetId;
      }
      await this._call("stop_io", targetId).catch(() => {});
      // ponytail: 10 min ceiling. A backup still moving past it needs a
      // longer timeout; imex-progress remains the live signal either way.
      const pending = this._callWithTimeout(600000, "import_backup", targetId, path, passphrase || null);
      failed = false;
      return { targetId, prevId, created, pending };
    } catch (err) {
      if (created) {
        try { await this._call("select_account", prevId); this.accountId = prevId; } catch { /* reconcile below */ }
        try { await this._call("remove_account", targetId); } catch { /* stray empty profile */ }
      } else if (this.accountId !== prevId) {
        try { await this._call("select_account", prevId); } catch { /* reconcile below */ }
      }
      throw err;
    } finally {
      await this._finishAccountChange(failed);
    }
  }

  // Cancels the current account's ongoing process (backup provide/receive).
  async stopOngoingProcess() {
    return this._call("stop_ongoing_process", this.accountId);
  }

  // ---- V2.5 identity backup (spike days 17–20) ----
  // Self-keys imex over the worker's memfs: paths are DIRECTORIES of armored
  // key files (not tars), reached from the UI via the transport file
  // passthrough (readCoreFile/readCoreFileList/writeCoreFile). Restore
  // order matters: configure BEFORE import_self_keys (the import marks the
  // account configured and would short-circuit a later configure).

  // Fresh unconfigured account to receive a restored identity; returns the id.
  async addAccount() {
    return this._call("add_account");
  }

  async exportSelfKeys(accountId, dir, passphrase) {
    return this._callWithTimeout(120_000, "export_self_keys", accountId, dir, passphrase);
  }

  async importSelfKeys(accountId, dir, passphrase) {
    return this._callWithTimeout(120_000, "import_self_keys", accountId, dir, passphrase);
  }
}
