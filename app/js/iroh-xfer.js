import { t } from "./i18n.js";
// iroh-xfer.js — Velta Dash ("Dash"): automatic iroh file transfer for
// Velta ↔ Velta 1:1 chats (#470). Not Loop (local network) and not Beam
// (send to many); internal names stay "xfer". The engine is velta-app/src-tauri/src/xfer.rs (Tauri commands
// xfer_offer / xfer_fetch / xfer_withdraw); this module holds the policy and
// the message formats, pure so node tests cover them.
//
// Rule: a 1:1 attachment strictly over 6 MB goes over iroh when the setting
// is on (default) and the contact has proved it runs Velta with the transfer:
// core patch #31 records a Chat-Velta-Xfer header seen in a signed, encrypted
// message from them (ui.velta.xfer.peer.<id>). Everyone else — Delta Chat,
// unknown contacts — gets a normal email attachment. The ticket only names the chatmail relay's own advertised iroh
// relay — never n0's — and with none advertised the fetch is direct-only and
// falls back to email when the sender is unreachable.

export const THRESHOLD = 6 * 1024 * 1024;
export const TICKET_PREFIX = "VXFER1:";
export const FALLBACK_PREFIX = "VXFER-RESEND:";
/** Largest file the email fallback tries: chatmail's default 30 MiB message
 *  limit minus the encryption and base64 overhead (×~1.37). Bigger files get
 *  a clear error instead of a send the relay would bounce. */
export const EMAIL_MAX = 22 * 1024 * 1024;
/** How long a delivered offer stays up for the receiver's other devices. */
export const DELIVERED_GRACE_MS = 60 * 60 * 1000;
/** Account config key this device sets ("1"/"0"); core patch #31 then adds
 *  the capability header to its encrypted messages. */
export const CAPABILITY_KEY = "ui.velta.xfer";
export const peerCapabilityKey = (contactId) => `ui.velta.xfer.peer.${contactId}`;
const PREF = "velta-iroh-xfer";

/** On by default; "0" turns it off. */
export function irohXferEnabled(store = globalThis.localStorage) {
  try { return store?.getItem(PREF) !== "0"; } catch { return true; }
}
export function setIrohXferEnabled(on, store = globalThis.localStorage) {
  try { store?.setItem(PREF, on ? "1" : "0"); } catch {}
}

/** "iroh" or "email" for one attachment. `available`: the shell has xfer_* (Tauri). */
export function chooseRoute({ size, oneToOne, peerIsVelta, enabled, available }) {
  return enabled && available && oneToOne && peerIsVelta && Number(size) > THRESHOLD ? "iroh" : "email";
}

/**
 * The advertised iroh relay of the account's transport that sends, from
 * core's get_server_metadata ({addr: {irohRelay, …}} — camelCase over
 * JSON-RPC). Null when none: the transfer then runs direct-only. Only https
 * URLs are taken.
 */
export function advertisedRelay(metadata, addr) {
  const url = (m) => (m && (typeof m.irohRelay === "string" ? m.irohRelay : m.iroh_relay));
  const pick = (m) => { const u = url(m); return typeof u === "string" && /^https:\/\/[^\s/]+/.test(u) ? u : null; };
  if (!metadata || typeof metadata !== "object") return null;
  if (addr && metadata[addr]) return pick(metadata[addr]);
  for (const m of Object.values(metadata)) { const r = pick(m); if (r) return r; }
  return null;
}

/** The ticket's JSON, or null. Mirrors Ticket::decode's checks that matter to the UI. */
export function decodeTicket(s) {
  const raw = String(s || "").trim();
  if (!raw.startsWith(TICKET_PREFIX)) return null;
  try {
    const b64 = raw.slice(TICKET_PREFIX.length).replace(/-/g, "+").replace(/_/g, "/");
    const json = typeof atob === "function" ? atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "=")) : Buffer.from(b64, "base64").toString("binary");
    const tk = JSON.parse(decodeURIComponent(escape(json)));
    if (tk.v !== 1 || !/^[0-9a-f]{64}$/.test(tk.hash) || !Number.isSafeInteger(tk.size) || typeof tk.name !== "string") return null;
    return tk;
  } catch { return null; }
}

function fmtSize(n) {
  return n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
}

/** The ticket rides inside the dash-page link other apps render clickable:
 *  # not ? — the fragment (and the fetch secret in it) never reaches a
 *  server. The ticket is BASE64URL_NOPAD, so no extra escaping is needed. */
export const DASH_LINK_PREFIX = "https://velta.cc/dash/#transfer=";

/**
 * Text of the small encrypted message that replaces the attachment: a
 * readable line (what Delta Chat or any app without the transfer shows)
 * and the dash-page link with the ticket in its fragment. The wording is
 * in the sender's UI language (en/ru/fr). Velta never shows these lines —
 * see xferDisplayText.
 */
export function fileCardText({ name, size, ticket }) {
  return `${t("📦 {name} ({size}) was sent with Velta Dash, which sends files up to 2 GB straight between Velta apps.", { name, size: fmtSize(size) })}\n` +
    t("Open it in Velta, or get the file here: {link}", { link: DASH_LINK_PREFIX + ticket });
}

/** True when `text` is (or is a truncated summary of) a Dash offer or a
 *  resend request, including older wording that still said "Velta Beam". */
export function looksLikeXferExplainer(text) {
  const s = String(text || "");
  if (!s) return false;
  if (s.includes(TICKET_PREFIX) || s.includes(FALLBACK_PREFIX) || /velta\.cc\/dash/i.test(s)) return true;
  if (/sent with Velta Dash|envoyé avec Velta Dash|отправлено через Velta Dash/i.test(s)) return true;
  if (/If your app can't open this, the file follows by email/i.test(s)) return true;
  if (/Si votre application ne peut pas l'ouvrir/i.test(s)) return true;
  if (/Если ваше приложение не открывает это/i.test(s)) return true;
  if (/open ["“']Velta Beam["”'] to receive/i.test(s)) return true;
  return false;
}

function extractNameSize(text) {
  const pats = [
    /📎\s+(.+?)\s+·\s+(\d+(?:\.\d+)?\s*(?:MB|KB))\b/,
    /📦\s+(.+?)\s+\((\d+(?:\.\d+)?\s*(?:MB|KB))\)/,
    /Offering\s+(.+?)\s+\((\d+(?:\.\d+)?\s*(?:KB|MB))\)/i,
  ];
  for (const line of String(text || "").split("\n")) {
    for (const p of pats) {
      const m = p.exec(line);
      if (m) return { name: m[1].trim(), size: m[2] };
    }
  }
  return null;
}

/**
 * Short Velta-facing line for a Dash offer or resend request, or null if
 * `text` is an ordinary message. Hides the Delta Chat explainer and the
 * ticket in the card's other surfaces (notifications, chat list, quotes,
 * search, copy) and in older offers.
 */
export function xferDisplayText(text) {
  const card = parseFileCard(text);
  if (card) return t("📎 {name} · {size}", { name: card.name, size: fmtSize(card.size) });
  if (String(text || "").includes(FALLBACK_PREFIX)) return t("Asked for the email copy");
  if (looksLikeXferExplainer(text)) {
    const ex = extractNameSize(text);
    if (ex) return t("📎 {name} · {size}", { name: ex.name, size: ex.size });
    return t("Velta Dash");
  }
  return null;
}

/** Like xferDisplayText, but leaves ordinary messages unchanged. */
export function xferVisibleText(text) {
  return xferDisplayText(text) ?? String(text ?? "");
}

/** The VXFER1 token wherever it sits — bare on its own line (older sends)
 *  or inside the dash-page link's fragment. The token is BASE64URL_NOPAD,
 *  so [A-Za-z0-9_-] runs to the first other character. */
export function findTicket(text) {
  // Try every VXFER1 token in order and keep the first that decodes, so a
  // bogus earlier "VXFER1:zzzz" cannot hide the real ticket (bare-line or
  // link form).
  for (const m of String(text || "").matchAll(/VXFER1:[A-Za-z0-9_-]+/g)) {
    if (decodeTicket(m[0])) return m[0];
  }
  return null;
}

/** {name, size, ticket, tk} from a received message text, or null. */
export function parseFileCard(text) {
  const ticket = findTicket(text);
  const tk = ticket && decodeTicket(ticket);
  return tk ? { name: tk.name, size: tk.size, ticket, tk } : null;
}

/** Receiver → sender: "fetch failed, please mail it" (ticket hash). */
export function resendRequestText(hash) { return `${FALLBACK_PREFIX}${hash}`; }
export function parseResendRequest(text) {
  const m = /^VXFER-RESEND:([0-9a-f]{64})$/.exec(String(text || "").trim());
  return m ? m[1] : null;
}

/** UI line saying which path a file took. */
export function routeLabel(route) {
  return route === "iroh" ? t("Sent with Velta Dash") : t("Sent by email");
}

/** Brand: "Velta Dash" stays untranslated (like Velta Loop / Velta Beam). */
export const DASH = "Velta Dash";
export const SETTING_LABEL = () => t(DASH);
export const SETTING_HINT = () => t("Fast transfer for files over 6 MB, directly between devices. It starts with a Velta contact after you both exchange a message; email is the fallback.");

/**
 * Dash status of one chat, for the header badge and the explainer:
 *   null       — not applicable (group, self, local chat, PWA)
 *   "off"      — the setting is off
 *   "waiting"  — on, but the contact has not proved it runs Dash yet
 *   "on"       — on and proven: files over 6 MB go via Dash
 */
export function dashState({ kind, isP2p, contactId, shell, enabled, proven }) {
  if (!shell || kind !== "single" || isP2p || contactId == null || contactId === 1) return null;
  if (!enabled) return "off";
  return proven ? "on" : "waiting";
}

/** Explainer text per dashState (plain text, the caller escapes). */
export function dashExplainer(state) {
  if (state === "on") return t("Velta Dash is on with this contact: files over 6 MB go directly between devices, with email as a fallback.");
  if (state === "waiting") return t("Velta Dash is on, but not with this contact yet. Dash starts after you both exchange a message. Contacts on other apps get files by email.");
  return t("Velta Dash is off: files go by email.");
}

/**
 * Pre-send route for one attachment (shown under the composer before Send):
 *   {route: "dash"|"email"|"blocked", reason}
 * `health`: the shell's xfer_health ({relayConnected, relay}) or null when
 * not checked. Dash needs the endpoint up and, when a relay is advertised,
 * connected to it (a receiver on another network dials through it).
 */
export function planRoute({ size, oneToOne, proven, enabled, available, health = null }) {
  const n = Number(size) || 0;
  const mailable = n <= EMAIL_MAX;
  const dashWanted = available && enabled && oneToOne && proven && n > THRESHOLD;
  if (dashWanted) {
    const up = !health || (health.ready !== false && (!health.relay || health.relayConnected));
    if (up) return { route: "dash", reason: health && !health.relay ? "direct-only" : "ok" };
    const why = dashDownWhy(health);
    return mailable ? { route: "email", reason: "dash-down", why } : { route: "blocked", reason: "dash-down-too-big", why };
  }
  if (!mailable) return { route: "blocked", reason: "too-big" };
  return { route: "email", reason: n > THRESHOLD ? (emailReason({ size: n, oneToOne, proven, enabled, available }) || "policy") : "small" };
}

/** Why Dash is down, from xfer_health: "timeout" (the endpoint did not
 *  answer), "relay" (up, but not connected to the Dash relay a receiver on
 *  another network dials) or "error" (the endpoint could not start). */
export function dashDownWhy(health) {
  if (!health) return null;
  if (health.error === "timeout") return "timeout";
  if (health.ready === false) return "error";
  if (health.relay && !health.relayConnected) return "relay";
  return null;
}
function whyText(why) {
  if (why === "timeout") return t("it is not responding");
  if (why === "relay") return t("it can't reach your Dash relay");
  if (why === "error") return t("it couldn't start");
  return t("it is offline");
}

const MB = (n) => Math.round(n / 1048576);
/** One line for the composer: what will happen when the user taps Send. */
export function routeText(plan, peer = "") {
  if (!plan) return "";
  if (plan.route === "dash") {
    return plan.reason === "direct-only"
      ? t("Velta Dash: direct to {name} (same network only — your relay has no Dash relay)", { name: peer })
      : t("Velta Dash: direct to {name}", { name: peer });
  }
  if (plan.route === "blocked") {
    return plan.reason === "dash-down-too-big"
      ? t("Can't send: Velta Dash is unavailable ({why}) and the file is too big for email (max {n} MB)", { why: whyText(plan.why), n: MB(EMAIL_MAX) })
      : t("Too big to send by email (max {n} MB)", { n: MB(EMAIL_MAX) });
  }
  if (plan.reason === "dash-down") return t("Velta Dash is unavailable ({why}): sending by email (max {n} MB)", { why: whyText(plan.why), n: MB(EMAIL_MAX) });
  if (plan.reason === "small") return "";
  return t("Sending by email (max {n} MB)", { n: MB(EMAIL_MAX) });
}

/** The error for a Dash send that failed with a file too big for email:
 *  says Dash failed (and how), not just "too big". `error`: what the offer
 *  threw ("rpc timeout: xfer_offer" when the shell never answered). */
export function offerFailedText(error) {
  const msg = String(error?.message || error || "");
  return /rpc timeout/i.test(msg)
    ? t("Velta Dash didn't respond in time, and the file is too big for email (max {n} MB). Nothing was sent.", { n: MB(EMAIL_MAX) })
    : t("Velta Dash couldn't prepare the file ({error}), and it is too big for email (max {n} MB). Nothing was sent.", { error: msg || t("unknown error"), n: MB(EMAIL_MAX) });
}

/** Mail domains of a contact's addresses: chatmail serves its iroh relay at
 *  https://<domain>, so a fetch may dial the sender's own relay. */
export function peerDomains(addrs) {
  const out = new Set();
  for (const a of [].concat(addrs || [])) {
    const d = String(a || "").split("@")[1]?.trim().toLowerCase();
    if (d && /^[a-z0-9.-]+$/.test(d)) out.add(d);
  }
  return [...out];
}

/** Why a file over the threshold went by email, for the diagnostics log. */
export function emailReason({ size, oneToOne, proven, enabled, available }) {
  if (!(Number(size) > THRESHOLD)) return null;
  if (!available) return "no Dash here (PWA)";
  if (!enabled) return "Velta Dash is off";
  if (!oneToOne) return "not a 1:1 chat";
  if (!proven) return "contact has not proved Velta Dash yet (no Chat-Velta-Xfer seen — exchange one message)";
  return null;
}

/** A plain-object store over localStorage (the pending list survives restarts). */
export function jsonStore(key, store = globalThis.localStorage) {
  return {
    load() { try { const v = JSON.parse(store?.getItem(key) || "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; } },
    save(obj) { try { if (Object.keys(obj).length) store?.setItem(key, JSON.stringify(obj)); else store?.removeItem?.(key); } catch {} },
  };
}

/**
 * One send/receive API over two backends (#470, files):
 *   email: { sendFile(chatId, file), sendText(chatId, text) }   — core / chatmail
 *   iroh:  { offer(path, relay, name) -> ticket, fetch(ticket, relay) -> {path}|{error, code, email},
 *            withdraw(hash), status(hashes) -> {hash: {size, exp, delivered, path}|null} } | null
 *                                                               — xfer.rs (Tauri); null in the PWA
 *   relay(): the advertised iroh relay or null; enabled(): the setting.
 *   store: { load(), save(obj) } for the pending offers (jsonStore()).
 * The caller says whether the chat is 1:1 with a contact that can fetch.
 * Returns { send, receive, onResendRequest, sweep, pending, reload }.
 */
export function createTransport({ email, iroh, relay = async () => null, enabled = () => irohXferEnabled(), store = null, now = () => Date.now() }) {
  // hash -> {chatId, name, size, exp (s), path, deliveredAt?, selfMailed?};
  // kept until mailed, withdrawn after delivery or expiry.
  const pending = new Map();
  function reload() {
    pending.clear();
    for (const [h, p] of Object.entries(store?.load() || {})) if (/^[0-9a-f]{64}$/.test(h) && p && p.chatId != null) pending.set(h, p);
  }
  const save = () => store?.save(Object.fromEntries(pending));
  reload();

  async function send({ chatId, file, oneToOne, peerIsVelta }) {
    const route = chooseRoute({ size: file.size, oneToOne, peerIsVelta, enabled: enabled(), available: !!iroh });
    if (route === "email") { await email.sendFile(chatId, file); return { route, via: "policy" }; }
    try {
      const ticket = await iroh.offer(file.path, await relay(), file.name, file.size);
      const tk = decodeTicket(ticket);
      if (!tk) throw new Error("bad ticket");
      let path = file.path;
      try { path = (await iroh.status?.([tk.hash]))?.[tk.hash]?.path || path; } catch {}
      pending.set(tk.hash, { chatId, name: file.name, size: file.size, exp: tk.exp, path });
      save();
      await email.sendText(chatId, fileCardText({ name: file.name, size: file.size, ticket }));
      return { route: "iroh", hash: tk.hash, path };
    } catch (error) {
      // Could not offer: mail it right away — unless the relay would bounce
      // it. Then nothing is sent (no dead card for the receiver) and the
      // caller tells the user.
      if (Number(file.size) > EMAIL_MAX) return { route: "none", via: "offer-failed", tooBig: true, error };
      await email.sendFile(chatId, file);
      return { route: "email", via: "offer-failed", error };
    }
  }
  /** A received text: fetch a file card over iroh, or ask for the email copy
   *  (always in the PWA, which has no iroh). */
  async function receive({ chatId, text, peers = [], allowResend = true }) {
    const card = parseFileCard(text);
    if (!card) return null;
    // Asking for an email copy the relay would bounce helps nobody: say so.
    const mailable = Number(card.size) <= EMAIL_MAX;
    // The request for the email copy is a message into the chat: it goes out
    // only after an explicit user action (allowResend), never on arrival.
    if (!iroh) {
      if (!mailable) return { route: "none", tooBig: true, code: "no-iroh" };
      if (!allowResend) return { route: "email", needsAsk: true, code: "no-iroh" };
      await email.sendText(chatId, resendRequestText(card.tk.hash));
      return { route: "email", asked: true, code: "no-iroh" };
    }
    const r = await iroh.fetch(card.ticket, await relay(), peers);
    if (r && r.path) return { route: "iroh", path: r.path };
    if (r && r.email) {
      if (!mailable) return { route: "none", tooBig: true, error: r.error, code: r.code };
      if (!allowResend) return { route: "email", needsAsk: true, error: r.error, code: r.code };
      await email.sendText(chatId, resendRequestText(card.tk.hash));
      return { route: "email", asked: true, error: r.error, code: r.code };
    }
    return { route: "iroh", error: r?.error || "failed", code: r?.code, retry: true }; // broken stream / no space: no email
  }
  /** Mails one pending file to `toChat` (the stored copy when xfer.rs still
   *  has it). Returns {name} or {error: "too-big"|"missing"}. */
  async function mail(hash, p, toChat) {
    let path = p.path;
    try { const st = (await iroh?.status?.([hash]))?.[hash]; if (st?.path) path = st.path; } catch {}
    if (Number(p.size) > EMAIL_MAX) return { name: p.name, error: "too-big" };
    if (!path) return { name: p.name, error: "missing" };
    await email.sendFile(toChat, { path, name: p.name, size: p.size });
    return { name: p.name };
  }
  async function drop(hash) {
    pending.delete(hash);
    save();
    try { await iroh?.withdraw(hash); } catch {}
  }
  /**
   * Sender: someone asked for the email copy. Honoured only from the chat
   * the file went to, or from Saved Messages (`selfChatId`: the sender's own
   * other device, which has no iroh copy) — the file is mailed to the chat
   * that asked. Returns {name, chatId} | {error, name} | null (nothing matched).
   */
  async function onResendRequest({ text, chatId = null, selfChatId = null }) {
    const hash = parseResendRequest(text);
    const p = hash && pending.get(hash);
    if (!p) return null;
    const fromPeer = chatId == null || chatId === p.chatId;
    const fromSelf = !fromPeer && selfChatId != null && chatId === selfChatId;
    if (!fromPeer && !fromSelf) return null;
    if (fromSelf && p.selfMailed) return null;
    const r = await mail(hash, p, fromPeer ? p.chatId : selfChatId);
    if (r.error) { await drop(hash); return r; }
    if (fromPeer) await drop(hash);
    else { p.selfMailed = true; save(); }
    return { name: r.name, chatId: fromPeer ? p.chatId : selfChatId };
  }
  /**
   * Periodic and boot pass over the pending offers: an expired, undelivered
   * file goes out by email (or errors when too big); delivered offers are
   * withdrawn after DELIVERED_GRACE_MS (the receiver's other devices fetch in
   * the meantime); offers xfer.rs no longer has are dropped. Returns the
   * events: [{hash, name, chatId, action: "mailed"|"withdrawn"|"too-big"|"missing"}].
   */
  async function sweep() {
    if (!pending.size || !iroh?.status) return [];
    const hashes = [...pending.keys()];
    let st;
    try { st = (await iroh.status(hashes)) || {}; } catch { return []; }
    const out = [];
    const t = now();
    for (const hash of hashes) {
      const p = pending.get(hash);
      if (!p) continue;
      const s = st[hash];
      const ev = (action) => out.push({ hash, name: p.name, chatId: p.chatId, action });
      if (s === undefined) continue; // not asked / not answered: try later
      if (s === null) { await drop(hash); ev("missing"); continue; }
      if (s.path && p.path !== s.path) { p.path = s.path; save(); }
      if (s.delivered && !p.deliveredAt) { p.deliveredAt = t; save(); }
      const expired = Number(p.exp) * 1000 <= t;
      if (p.deliveredAt && (expired || t - p.deliveredAt >= DELIVERED_GRACE_MS)) { await drop(hash); ev("withdrawn"); continue; }
      if (expired) {
        const r = await mail(hash, { ...p, path: s.path || p.path }, p.chatId).catch(() => ({ error: "failed" }));
        if (r.error === "failed") continue; // core down: next sweep retries
        await drop(hash);
        ev(r.error || "mailed");
      }
    }
    return out;
  }
  return { send, receive, onResendRequest, sweep, pending, reload };
}

// ---- name/kind helpers for the Dash file card (#519) ----

// One-line filename with a kept extension: `.tar.gz` and `.tar.bz2` stay
// whole (the two-part allow-list), everything else keeps its last suffix.
// A leading-dot name (`.mp4`) is all base; no extension means the whole
// string is the base and the card end-ellipsizes it.
const MULTI_EXT = [".tar.gz", ".tar.bz2"];
const EXT_RE = /\.([A-Za-z0-9]{1,8})$/;
export function splitFileName(name) {
  const n = String(name || "");
  const lower = n.toLowerCase();
  for (const ext of MULTI_EXT) {
    if (lower.endsWith(ext) && n.length > ext.length) {
      return { base: n.slice(0, -ext.length), ext: n.slice(-ext.length) };
    }
  }
  const m = EXT_RE.exec(n);
  if (!m || m.index === 0) return { base: n || "file", ext: "" };
  return { base: n.slice(0, m.index), ext: m[0] };
}

const VIDEO = new Set(["mp4", "m4v", "mov", "webm", "mkv", "avi"]);
const AUDIO = new Set(["mp3", "m4a", "aac", "ogg", "opus", "wav", "flac"]);
const IMAGE = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "avif"]);
const ARCHIVE = new Set(["zip", "7z", "rar", "tar", "gz", "tgz", "bz2"]);
/** Closed enum for the card's type tile; never the raw extension. */
export function fileKind(name) {
  const ext = (EXT_RE.exec(String(name || ""))?.[1] || "").toLowerCase();
  if (VIDEO.has(ext)) return "video";
  if (AUDIO.has(ext)) return "audio";
  if (IMAGE.has(ext)) return "image";
  if (ARCHIVE.has(ext)) return "archive";
  return "file";
}
