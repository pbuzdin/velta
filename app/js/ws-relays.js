// PWA websocket relays. The wasm core has one tunnel base, set once at boot
// (wss://<domain>, C3 websockify on that relay). The baked
// window.VELTA_PWA.wsProxyUrl stays the default until a domain is chosen here.
import { invoke, tauriInvoke } from "./tauri.js";
import { shellProxy } from "./shell-proxy.js";
const LIST_KEY = "velta-ws-relays";
const ACTIVE_KEY = "velta-ws-relay";
// Optional full wss URL per host. Bare-host installs keep using the old keys.
const URLS_KEY = "velta-ws-relay-urls";
// Invite tokens per relay host ({host: token}), from velta://ws?…&t= links.
// Sent as the WebSocket subprotocol "tok.<token>" (browsers cannot set
// headers on a WebSocket, and a query string would land in access logs).
const TOKENS_KEY = "velta-ws-relay-tokens";
// This browser's device id per proxy host (invites minted with --uses N
// count devices, not sockets). Random, never derived from anything else.
const DEVICES_KEY = "velta-ws-devices";
export const WS_SUBPROTOCOL = "velta.v1";

// #795: a local proxy on this device is stored as its full loopback URL
// (ws://127.0.0.1:PORT, ws://localhost:PORT, ws://[::1]:PORT), port kept.
// Plain ws:// is accepted for loopback only; everything else stays wss://.
export function isLoopbackHost(h) {
  const host = String(h || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return true;
  const p = host.split(".");
  return p.length === 4 && p[0] === "127" && p.every((x) => /^\d{1,3}$/.test(x) && +x <= 255);
}

/** Canonical ws:// loopback URL, or null. Accepts ws://loopback[:port][/path]
 *  and a bare loopback host with an explicit port (127.0.0.1:8641). */
export function canonicalLocalRelay(raw) {
  let s = String(raw || "").trim();
  if (!s || s.length > 512 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  let scheme = false;
  if (/^ws:\/\//i.test(s)) { scheme = true; s = s.slice(5); }
  else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return null;
  if (/[?#@\\]/.test(s)) return null;
  const slash = s.indexOf("/");
  const authority = (slash < 0 ? s : s.slice(0, slash)).toLowerCase();
  const path = slash < 0 ? "" : s.slice(slash).replace(/\/+$/, "");
  if (path && (!/^\/[A-Za-z0-9/._~-]+$/.test(path) || path.includes("//") || /\/\.\.(\/|$)/.test(path))) return null;
  let host, port = "";
  const m6 = authority.match(/^\[([0-9a-f:.]+)\](?::(\d*))?$/);
  if (m6) { host = m6[1]; port = m6[2] ?? ""; if (authority.endsWith(":")) return null; }
  else {
    const i = authority.lastIndexOf(":");
    if (i >= 0) { host = authority.slice(0, i); port = authority.slice(i + 1); if (!port) return null; }
    else host = authority;
  }
  host = host.replace(/\.$/, "");
  if (!isLoopbackHost(host)) return null;
  // Without ws:// only an explicit port marks a local proxy.
  if (!scheme && !port) return null;
  if (port && !/^\d{1,5}$/.test(port)) return null;
  const p = port ? +port : 80;
  if (!(p > 0 && p < 65536)) return null;
  const hostOut = host === "::1" ? "[::1]" : host;
  return `ws://${hostOut}${p === 80 ? "" : `:${p}`}${path}`;
}

/** True when a relay list entry is a local loopback proxy URL. */
export function isLocalRelay(id) {
  return typeof id === "string" && id.startsWith("ws://") && canonicalLocalRelay(id) === id;
}

/** A relay list entry: a local loopback URL, else a bare remote host. */
export function normalizeRelayId(raw) {
  const local = canonicalLocalRelay(raw);
  if (local) return local;
  if (/^ws:\/\//i.test(String(raw || "").trim())) return null;
  return normalizeHost(raw);
}

/** Storage key for a relay's invite token and device id: host for remote
 *  relays, host:port for local ones, so local proxies on different ports
 *  (and a remote relay) never share an invite. */
export function relayAuthKey(id) {
  const local = canonicalLocalRelay(id);
  if (local) {
    try {
      const u = new URL(local);
      return `${u.hostname}:${u.port || "80"}`;
    } catch { return ""; }
  }
  return normalizeHost(id) || "";
}

export function normalizeHost(raw) {
  let s = String(raw || "").trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").split(/[/?#]/)[0].replace(/:\d+$/, "");
  return /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(s) ? s : null;
}

function bakedProxyUrl() {
  const url = window.VELTA_PWA?.wsProxyUrl;
  return typeof url === "string" ? url.replace(/\/+$/, "") : "";
}

function bakedHost() {
  const url = bakedProxyUrl();
  if (!url) return "";
  try { return normalizeHost(new URL(url).hostname) || ""; }
  catch { return normalizeHost(url) || ""; }
}

function storedList() {
  dropStalePageHost();
  try {
    const list = JSON.parse(localStorage.getItem(LIST_KEY) || "null");
    if (!Array.isArray(list)) return null;
    const hosts = [];
    for (const item of list) {
      const host = normalizeRelayId(item);
      if (host && !hosts.includes(host)) hosts.push(host);
    }
    return hosts;
  } catch {
    return null;
  }
}

// A PWA served by its relay has no baked proxy (the dist must not carry a
// private hostname). The page host is that tunnel until the user picks one,
// but only in dists built with --same-origin-proxy (a static host such as
// velta.cc can't tunnel WebSockets).
function sameOriginProxy() {
  return window.VELTA_PWA?.sameOriginProxy === true;
}

function rawPageHost() {
  try { return normalizeHost(globalThis.location?.hostname) || ""; }
  catch { return ""; }
}

function pageHost() {
  if (!sameOriginProxy()) return "";
  try { return normalizeHost(globalThis.location?.hostname) || ""; }
  catch { return ""; }
}

// Older builds saved the page host as a relay. Without --same-origin-proxy
// drop it, unless an invite token shows it was configured on purpose.
function dropStalePageHost() {
  if (sameOriginProxy()) return;
  const host = rawPageHost();
  if (!host) return;
  let list;
  try { list = JSON.parse(localStorage.getItem(LIST_KEY) || "null"); } catch { return; }
  const stale = (h) => !isLocalRelay(normalizeRelayId(h) || "") && normalizeHost(h) === host;
  if (!Array.isArray(list) || !list.some(stale)) return;
  if (wsRelayToken(host)) return;
  localStorage.setItem(LIST_KEY, JSON.stringify(list.filter((h) => !stale(h))));
  if (localStorage.getItem(ACTIVE_KEY) === host) localStorage.removeItem(ACTIVE_KEY);
  setWsRelayUrl(host, "");
  setWsRelayToken(host, "");
}

export function listWsRelays() {
  const stored = storedList();
  if (stored && stored.length) return stored;
  const baked = bakedHost();
  if (baked) return [baked];
  const page = pageHost();
  return page ? [page] : [];
}

export function activeWsRelay() {
  const list = listWsRelays();
  const stored = localStorage.getItem(ACTIVE_KEY);
  if (stored && list.includes(stored)) return stored;
  return list[0] || "";
}

function relayUrls() {
  try {
    const v = JSON.parse(localStorage.getItem(URLS_KEY) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

function storedProxyUrl(host) {
  if (isLocalRelay(host)) return host;
  const raw = relayUrls()[host];
  if (typeof raw !== "string") return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "wss:" || normalizeHost(u.hostname) !== host || u.username || u.password || u.search || u.hash) return "";
    return raw.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/** Save a canonical full proxy URL for a host (including an nginx path). */
export function setWsRelayUrl(host, url) {
  const local = canonicalLocalRelay(host);
  if (local) return !url || canonicalLocalRelay(url) === local;
  const h = normalizeHost(host);
  if (!h) return false;
  const all = relayUrls();
  if (!url) delete all[h];
  else {
    let u;
    try { u = new URL(url); } catch { return false; }
    if (u.protocol !== "wss:" || normalizeHost(u.hostname) !== h || u.username || u.password || u.search || u.hash) return false;
    const clean = url.replace(/\/+$/, "");
    if (clean === `wss://${h}`) delete all[h];
    else all[h] = clean;
  }
  localStorage.setItem(URLS_KEY, JSON.stringify(all));
  return true;
}

// Untouched installs keep the baked URL, including a non-wss dev proxy.
export function wsProxyUrl() {
  const active = activeWsRelay();
  if (isLocalRelay(active)) return active;
  const custom = storedProxyUrl(active);
  if (custom) return custom;
  const stored = storedList();
  const selected = localStorage.getItem(ACTIVE_KEY);
  if (stored && selected && stored.includes(selected)) return `wss://${selected}`;
  const baked = bakedProxyUrl();
  if (baked) return baked;
  if (stored?.[0]) return `wss://${stored[0]}`;
  const page = pageHost();
  return page ? `wss://${page}` : null;
}

function tokens() {
  try {
    const v = JSON.parse(localStorage.getItem(TOKENS_KEY) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export function wsRelayToken(host) {
  const tok = tokens()[relayAuthKey(host)];
  return typeof tok === "string" && /^[A-Za-z0-9_.-]{1,1024}$/.test(tok) ? tok : "";
}

export function setWsRelayToken(host, token) {
  const h = relayAuthKey(host);
  if (!h) return;
  const all = tokens();
  if (token) all[h] = String(token);
  else delete all[h];
  localStorage.setItem(TOKENS_KEY, JSON.stringify(all));
}

/** The invite token for the proxy wsProxyUrl() points at ("" when none). */
/** The relay list entry a proxy URL belongs to (local URL or remote host). */
function relayIdForUrl(url) {
  const local = canonicalLocalRelay(url);
  if (local) return local;
  const u = new URL(url);
  return u.protocol === "ws:" ? "" : normalizeHost(u.hostname) || "";
}

export function wsProxyToken(url = wsProxyUrl()) {
  try { const id = url ? relayIdForUrl(url) : ""; return id ? wsRelayToken(id) : ""; }
  catch { return ""; }
}

/** Mirrors valid_device in ws_transport.rs and the bridge. */
export function validWsDevice(d) {
  return typeof d === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(d);
}

/** This browser's stable device id for a proxy host (created on first use). */
export function wsRelayDevice(host) {
  const h = relayAuthKey(host);
  if (!h) return "";
  let all = {};
  try {
    const v = JSON.parse(localStorage.getItem(DEVICES_KEY) || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) all = v;
  } catch { /* rewritten below */ }
  if (validWsDevice(all[h])) return all[h];
  const b = crypto.getRandomValues(new Uint8Array(16));
  all[h] = btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  localStorage.setItem(DEVICES_KEY, JSON.stringify(all));
  return all[h];
}

/** The device id for the proxy wsProxyUrl() points at ("" without an invite). */
export function wsProxyDevice(url = wsProxyUrl()) {
  try { const id = url ? relayIdForUrl(url) : ""; return id && wsProxyToken(url) ? wsRelayDevice(id) : ""; }
  catch { return ""; }
}

/** Subprotocols for a WebSocket to `url`: the invite (and device id) when we hold one. */
export function wsProtocolsFor(url) {
  const tok = wsProxyToken(url);
  return tok ? [WS_SUBPROTOCOL, `tok.${tok}`, `dev.${wsProxyDevice(url)}`] : undefined;
}

function write(list, active) {
  localStorage.setItem(LIST_KEY, JSON.stringify(list));
  if (active) localStorage.setItem(ACTIVE_KEY, active);
}

export function addWsRelay(raw) {
  const host = normalizeRelayId(raw);
  if (!host) return null;
  const list = listWsRelays();
  if (!list.includes(host)) write([...list, host], activeWsRelay());
  return host;
}

export function editWsRelay(from, raw) {
  const next = normalizeRelayId(raw);
  const list = listWsRelays();
  if (!next || !list.includes(from)) return null;
  if (next !== from && list.includes(next)) return null;
  const active = activeWsRelay() === from ? next : activeWsRelay();
  const custom = storedProxyUrl(from);
  write(list.map((h) => (h === from ? next : h)), active);
  if (next !== from) {
    const tok = wsRelayToken(from);
    setWsRelayToken(from, ""); if (tok) setWsRelayToken(next, tok);
    setWsRelayUrl(from, "");
    if (custom && !isLocalRelay(next)) { const u = new URL(custom); u.hostname = next; setWsRelayUrl(next, u.href); }
  }
  return next;
}

export function removeWsRelay(host) {
  const list = listWsRelays();
  if (!list.includes(host) || list.length < 2) return false;
  const next = list.filter((h) => h !== host);
  write(next, activeWsRelay() === host ? next[0] : activeWsRelay());
  setWsRelayToken(host, "");
  setWsRelayUrl(host, "");
  return true;
}

export function useWsRelay(host) {
  const list = listWsRelays();
  if (!list.includes(host)) return false;
  write(list, host);
  return true;
}

// Browser probe for a relay's C3 mail-tunnel capability (wasm patch 0007):
// the core resolves names over wss://<host>/dns/<host> and a capable relay
// answers with a JSON array of IPs, then may close. Anything else — 404,
// origin-gate 403, an HTML error page, silence — means this PWA cannot
// tunnel mail there (relays gate browser origins, so "capable" here always
// means "capable from THIS app's origin", which is what matters).
function probeDns(url) {
  return new Promise((resolve) => {
    let done = false;
    let ws = null;
    let timer = null;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      resolve(v);
    };
    timer = setTimeout(() => finish(false), 5000);
    try { const protos = wsProtocolsFor(url); ws = protos ? new WebSocket(url, protos) : new WebSocket(url); }
    catch { return finish(false); }
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return finish(false);
      try {
        const v = JSON.parse(ev.data);
        // Non-empty: [] is a relay that will not dial this name.
        finish(Array.isArray(v) && v.length > 0);
      }
      catch { finish(false); }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

// The relay's own /dns/<itself>. A capable relay answers with a JSON IP array.
// In the Tauri shells (desktop + Android) the probe runs in Rust
// (probe_c3_relay, c3_probe.rs) with no browser Origin: relays gate browser
// origins, so the WebView's own socket (tauri origin) is refused even by
// capable relays. The PWA keeps the browser probe — there "capable from this
// origin" is exactly the question.
export function probeC3Relay(host) {
  if (tauriInvoke()) {
    // Through the configured proxy; no proxy reader yet or an unusable proxy
    // means no probe (false), never a direct one.
    return shellProxy()
      .then((proxy) => invoke("probe_c3_relay", { host, proxy }))
      .then((v) => v === true, () => false);
  }
  const local = canonicalLocalRelay(host);
  if (local) return probeDns(`${local}/dns/${new URL(local).hostname.replace(/^\[|\]$/g, "")}`);
  const h = normalizeHost(host);
  return h ? probeDns(`${storedProxyUrl(h) || `wss://${h}`}/dns/${h}`) : Promise.resolve(false);
}

// Whether the active tunnel will resolve some other mail host. Stock
// chatmail has no tunnel; create-account and autopick use this to stay on
// the page's proxy instead of switching to a host that cannot answer.
export function probeDnsVia(proxyHost, name) {
  const raw = String(proxyHost || "");
  let proxy = "";
  let base = "";
  if (raw.includes("://")) {
    try {
      const u = new URL(raw);
      const local = canonicalLocalRelay(raw);
      if (local) { proxy = local; base = local; }
      else {
        proxy = normalizeHost(u.hostname) || "";
        if (u.protocol === "wss:" && !u.username && !u.password && !u.search && !u.hash) base = raw.replace(/\/+$/, "");
      }
    } catch { /* rejected below */ }
  } else {
    proxy = normalizeHost(raw) || "";
    if (proxy) base = storedProxyUrl(proxy) || `wss://${proxy}`;
  }
  const host = normalizeHost(name);
  if (!proxy || !base || !host) return Promise.resolve(false);
  return probeDns(`${base}/dns/${host}`);
}

// ---- #795: Test button for the PWA "WebSocket relays" list ----

/** Chrome's Local Network Access permission for loopback targets:
 *  "granted" | "denied" | "prompt", or "unsupported" where the browser has
 *  no such permission (older Chrome, Firefox, Safari). Never throws. */
export async function loopbackPermissionState(nav = globalThis.navigator) {
  try {
    if (!nav?.permissions?.query) return "unsupported";
    const st = await nav.permissions.query({ name: "loopback-network" });
    return ["granted", "denied", "prompt"].includes(st?.state) ? st.state : "unsupported";
  } catch {
    return "unsupported";
  }
}

/** Map what a relay test observed to one result state:
 *  ok | invite-refused | device-limit | permission-denied | timeout | unreachable | bad-answer */
export function mapRelayTestResult(obs = {}) {
  if (obs.answered) return "ok";
  if (obs.opened) return "bad-answer";
  if (obs.deviceLimit) return "device-limit";
  if (obs.inviteRefused) return "invite-refused";
  if (obs.permission === "denied") return "permission-denied";
  if (obs.timedOut) return "timeout";
  return "unreachable";
}

function relayBaseFor(id) {
  if (isLocalRelay(id)) return id;
  const h = normalizeHost(id);
  return h ? storedProxyUrl(h) || `wss://${h}` : "";
}

/** The mail host a relay test asks /dns/ for: the relay itself when it is a
 *  remote host (deployed proxies allowlist their own name), else the page's
 *  current remote relay, else the caller's fallback. */
export function relayTestName(id, fallback = "") {
  if (!isLocalRelay(id)) return normalizeHost(id) || "";
  for (const r of [activeWsRelay(), ...listWsRelays(), bakedHost()]) {
    if (r && !isLocalRelay(r) && normalizeHost(r)) return normalizeHost(r);
  }
  return normalizeHost(fallback) || "example.com";
}

// A refused handshake (401/403) looks like an unreachable proxy to the
// WebSocket API, which hides the HTTP status. A plain HTTP GET to the same
// loopback port gets the bridge's refusal status back; it is readable only
// when the response is not opaque, so failures here just mean "unknown".
async function refusalStatus(base, timeoutMs) {
  if (typeof fetch !== "function") return 0;
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(base.replace(/^ws/, "http") + "/", { signal: ctl?.signal, cache: "no-store" });
    return res?.status || 0;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

/** Test one relay from the page (a user click, so the browser may ask for
 *  local network access). Resolves to a mapRelayTestResult state. */
export async function testWsRelay(id, { timeoutMs = 6000, name = "" } = {}) {
  const base = relayBaseFor(id);
  if (!base) return "unreachable";
  const local = isLocalRelay(id);
  const permission = local ? await loopbackPermissionState() : "unsupported";
  const target = `${base}/dns/${name || relayTestName(id)}`;
  const obs = await new Promise((resolve) => {
    let done = false;
    let ws = null;
    let opened = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws?.close(); } catch {}
      resolve(v);
    };
    const timer = setTimeout(() => finish({ opened, timedOut: true }), timeoutMs);
    try {
      const protos = wsProtocolsFor(base);
      ws = protos ? new WebSocket(target, protos) : new WebSocket(target);
    } catch {
      return finish({ opened });
    }
    ws.onopen = () => { opened = true; };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return finish({ opened: true });
      try { finish({ opened: true, answered: Array.isArray(JSON.parse(ev.data)) }); }
      catch { finish({ opened: true }); }
    };
    ws.onerror = () => finish({ opened });
    ws.onclose = () => finish({ opened });
  });
  if (local && !obs.answered && !obs.opened) {
    const st = await refusalStatus(base, 3000);
    if (st === 401) obs.inviteRefused = true;
    if (st === 403) obs.deviceLimit = true;
  }
  obs.permission = permission;
  return mapRelayTestResult(obs);
}
