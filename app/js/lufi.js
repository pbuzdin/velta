// lufi.js — "Large file" (#138): upload to a Lufi server (default
// upload.disroot.org), end-to-end encrypted, and share the link.
//
// Wire format = Lufi 0.07 web client (lufi-up.js / lufi-down.js), so a
// recipient without Velta opens the link in any browser and the Lufi page
// decrypts it:
//   - the file is cut into 750 000-byte slices;
//   - each slice is base64'd (btoa of the binary string) and encrypted with
//     sjcl.encrypt(key, b64) — SJCL defaults: AES-128-CCM, PBKDF2-SHA256
//     10 000 iterations, 64-bit tag; the key is a 32-byte random base64
//     string that only ever lives in the URL fragment (#key);
//   - a WebSocket text frame per slice: JSON(meta) + "XXMOJOXX" +
//     JSON.stringify(sjclJsonString) — the payload is double-encoded on
//     purpose, lufi-down.js does JSON.parse then sjcl.decrypt;
//   - the server answers each slice with {success, j, parts, short, token,
//     delay, created_at, ...}; slices 2..n carry id=short.
//   - link: <server>/r/<short>#<key>; delete: POST <server>/d/<short>/<token>
//     with _format=json (the JSON route skips the CSRF check).
// One salt per file (random) lets SJCL's cachedPbkdf2 derive the key once
// instead of per slice; every slice still gets a fresh random IV. The
// download page reads salt/iv from each slice's JSON, so this is invisible
// to it.
//
// Transport is injected (the Tauri shell owns the socket so it can go
// through the account proxy — fail closed, like link
// previews). This module is pure logic + storage and runs under node.

import sjcl from "../vendor/sjcl.js";
import { stripTagsToText } from "./html-text.js";
import { t } from "./i18n.js";

export const LUFI_SLICE = 750000;
export const DEFAULT_LUFI_SERVER = "https://upload.disroot.org";
const SERVER_KEY = "velta-lufi-server";

function store() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

// https only, no query/fragment, no trailing slash; sub-path installs keep
// their path ("https://host/lufi"). Throws on anything else.
export function normalizeLufiServer(input) {
  let s = String(input ?? "").trim();
  if (!s) return DEFAULT_LUFI_SERVER;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = "https://" + s;
  let u;
  try { u = new URL(s); } catch { throw new Error(t("Not a valid server URL")); }
  if (u.protocol !== "https:") throw new Error("The Lufi server must use https://");
  if (u.username || u.password) throw new Error(t("Server URL must not contain credentials"));
  return (u.origin + u.pathname).replace(/\/+$/, "");
}

export function lufiServer() {
  try { return normalizeLufiServer(store()?.getItem(SERVER_KEY) || ""); } catch { return DEFAULT_LUFI_SERVER; }
}
export function setLufiServer(url) {
  const v = normalizeLufiServer(url);
  if (v === DEFAULT_LUFI_SERVER) store()?.removeItem(SERVER_KEY);
  else store()?.setItem(SERVER_KEY, v);
  return v;
}

export const lufiWsUrl = (server) => server.replace(/^https:/, "wss:") + "/upload";
export const lufiDownloadUrl = (server, short, key) => `${server}/r/${short}#${key}`;
export const lufiDeleteUrl = (server, short, token) => `${server}/d/${short}/${token}`;

export function partCount(size) {
  return Math.max(1, Math.ceil(Number(size) / LUFI_SLICE));
}

function randomBytes(n, rand) {
  const b = new Uint8Array(n);
  (rand || ((a) => globalThis.crypto.getRandomValues(a)))(b);
  return b;
}
// Lufi's SJCL build ships no bytes codec — go through hex.
const bits = (bytes) => sjcl.codec.hex.toBits(Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""));

// Same shape as Lufi's genRandomKey: base64 of 8 random 32-bit words.
export function genLufiKey(rand) {
  return sjcl.codec.base64.fromBits(bits(randomBytes(32, rand)), 0);
}

// Effective expiry cap for a file of `size` bytes, in days (0 = no limit),
// mirroring Lufi's upload(): the largest delay_for_size threshold <= size
// wins, else max_delay.
export function lufiMaxDelay(config, size) {
  const max = Number(config?.max_delay ?? 0) || 0;
  const table = config?.delay_for_size;
  let cap = null;
  if (table && typeof table === "object") {
    const keys = Object.keys(table).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
    for (const k of keys) if (Number(size) >= k) cap = Number(table[k]);
  }
  if (cap != null && cap > 0) return max > 0 ? Math.min(cap, max) : cap;
  return max;
}

// Expiry choices (days) for the picker + the default one.
export function lufiDelayChoices(config, size) {
  const max = lufiMaxDelay(config, size);
  let list = [1, 7, 30, 90, 365];
  if (max > 0) list = list.filter(d => d < max).concat([max]);
  else list = list.concat([0]); // 0 = never expires
  list = [...new Set(list)];
  const def = Number(config?.default_delay) || 1;
  const pick = max > 0 ? Math.min(def, max) : def;
  const dflt = list.includes(pick) ? pick : list.filter(d => d > 0 && d <= pick).pop() || list[0];
  return { choices: list, dflt, max };
}

export function lufiDelayLabel(days) {
  if (!days) return t("Never");
  if (days === 1) return t("1 day");
  if (days % 365 === 0) return days === 365 ? t("1 year") : t("{n} years", { n: days / 365 });
  return t("{n} days", { n: days });
}

// Pure frame codec lives in lufi-frame.js so the worker bundle pulls only sjcl.
export { encryptSlice, buildPartFrame } from "./lufi-frame.js";
import { encryptPartFrame } from "./lufi-frame.js";

export class LufiCancelled extends Error {
  constructor() { super("Upload cancelled"); this.name = "LufiCancelled"; }
}

// Encrypt + serialize Lufi slices in a module worker so SJCL AES-CCM and the
// 1 MB frame JSON never block the WebView main thread. Sequential slices only
// need one worker. close() terminates it and is always called in finally.
export function createLufiEncryptor({ signal, workerFactory = null } = {}) {
  let worker = null;
  let seq = 0;
  let closed = false;
  const pending = new Map();

  const cleanup = () => {
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    try { worker?.terminate?.(); } catch {}
  };
  const failAll = (err) => {
    if (closed) return;
    const list = [...pending.values()];
    pending.clear();
    cleanup();
    for (const p of list) p.reject(err);
  };
  const onAbort = () => failAll(new LufiCancelled());
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();

  const ensureWorker = () => {
    if (worker || closed) return worker;
    const make = workerFactory || (typeof Worker === "function"
      ? () => new Worker(new URL("./lufi-worker.js", import.meta.url), { type: "module", name: "lufi-encrypt" })
      : null);
    if (!make) return null;
    worker = make();
    worker.onmessage = (e) => {
      const m = e?.data || {};
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.frame);
      else p.reject(new Error(m.error || "lufi encrypt failed"));
    };
    worker.onerror = (e) => {
      e?.preventDefault?.();
      failAll(new Error("lufi worker: " + (e?.message || "failed")));
    };
    return worker;
  };

  return {
    async encrypt({ key, b64, salt, iv, meta }) {
      if (closed || signal?.aborted) throw new LufiCancelled();
      const w = ensureWorker();
      // No Worker global (node tests / non-browser host): inline fallback.
      if (!w) return encryptPartFrame({ key, b64, salt, iv, meta });
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          w.postMessage({ type: "encrypt", id, key, b64, salt, iv, meta });
        } catch (err) {
          pending.delete(id);
          reject(err);
        }
      });
    },
    close() { failAll(new LufiCancelled()); },
  };
}

// Upload one file.
//   file: {name, size, type}
//   readSlice(j) -> Promise<base64 string of bytes [j*SLICE, (j+1)*SLICE)>
//   transport: {send(text) -> Promise<reply text>, close()}
//   signal: AbortSignal (cancel); onProgress({part, parts, sentBytes, phase})
// Resolves {short, token, key, url, deleteUrl, delay, createdAt, expiresAt}.
export async function lufiUpload({ server, file, readSlice, transport, delay, delAtFirstView = false, signal, onProgress, rand, encryptor = null, workerFactory = null }) {
  const key = genLufiKey(rand);
  const salt = randomBytes(8, rand);
  const parts = partCount(file.size);
  let short = null;
  let token = null;
  let last = null;
  const workerEnc = encryptor || createLufiEncryptor({ signal, workerFactory });
  const cancelOnServer = async () => {
    if (!short || !token) return;
    try { await transport.send(`${JSON.stringify({ id: short, mod_token: token, cancel: true, i: 0 })}XXMOJOXXuseless`); } catch {}
  };
  try {
    for (let j = 0; j < parts; j++) {
      if (signal?.aborted) { await cancelOnServer(); throw new LufiCancelled(); }
      onProgress?.({ part: j, parts, sentBytes: Math.min(file.size, j * LUFI_SLICE), phase: "encrypt" });
      const b64 = await readSlice(j);
      const iv = randomBytes(16, rand);
      const meta = {
        total: parts, part: j, size: file.size, name: file.name, type: file.type || "",
        delay, del_at_first_view: !!delAtFirstView, zipped: false, id: short, i: 0,
      };
      let frame;
      try {
        frame = await workerEnc.encrypt({ key, b64, salt, iv, meta });
      } catch (err) {
        if (signal?.aborted) { await cancelOnServer(); throw new LufiCancelled(); }
        throw err;
      }
      if (signal?.aborted) { await cancelOnServer(); throw new LufiCancelled(); }
      onProgress?.({ part: j, parts, sentBytes: Math.min(file.size, j * LUFI_SLICE), phase: "send" });
      const replyText = await transport.send(frame);
      let reply;
      try { reply = JSON.parse(replyText); } catch { throw new Error(t("Unexpected reply from the Lufi server")); }
      if (!reply || !reply.success) throw new Error(reply?.msg ? stripTagsToText(String(reply.msg)) : t(t("The Lufi server refused the upload")));
      if (!/^[A-Za-z0-9_-]+$/.test(String(reply.short || ""))) throw new Error(t("Lufi server sent no file id"));
      short = String(reply.short);
      if (reply.token) token = String(reply.token);
      last = reply;
      onProgress?.({ part: j + 1, parts, sentBytes: Math.min(file.size, (j + 1) * LUFI_SLICE), phase: "sent" });
    }
  } finally {
    try { workerEnc.close?.(); } catch {}
    try { await transport.close?.(); } catch {}
  }
  const days = Number(last?.delay ?? delay) || 0;
  const createdAt = Number(last?.created_at) || Math.floor(Date.now() / 1000);
  return {
    short, token, key, delay: days, createdAt,
    expiresAt: days ? createdAt + days * 86400 : 0,
    url: lufiDownloadUrl(server, short, key),
    deleteUrl: token ? lufiDeleteUrl(server, short, token) : "",
  };
}

// Chat message text for a finished upload.
export function lufiMessageText({ name, size, url, expiresAt }, formatBytes, formatDate) {
  const exp = expiresAt ? `Available until ${formatDate(expiresAt * 1000)}` : "No expiry";
  return `📦 ${name} (${formatBytes(size)})\n${url}\n${exp} · end-to-end encrypted, the key is the part after #`;
}

// Parse a Lufi link out of a message: {server, short, key} or null.
export function parseLufiLink(text) {
  const m = String(text || "").match(/https:\/\/[^\s/]+(?:\/[^\s#]*?)?\/r\/([A-Za-z0-9_-]+)#([A-Za-z0-9+/=]{20,})/);
  if (!m) return null;
  const server = m[0].slice(0, m[0].indexOf(`/r/${m[1]}#`));
  return { server, short: m[1], key: m[2] };
}

// Deletion tokens: lufi-store.js (tiny, so message info can check for an
// upload without loading this module and sjcl).
export { rememberLufiUpload, lufiUploadFor, markLufiDeleted } from "./lufi-store.js";
