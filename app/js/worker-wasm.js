// C2: wasm core in a dedicated worker. Bridges postMessage ↔ the wrapper's
// message-oriented JSON-RPC (init / receive / on_message). Persistence:
// OPFS mirror of the memfs /accounts tree — restored before core init,
// checkpointed on demand and on an interval (full rewrite, so deletions
// propagate). Single-tab exclusivity is enforced by the transport via
// navigator.locks (two writers would corrupt the snapshot).
let dc = null;
let glue = null;

// #178 phase 3: snapshot encryption at rest. `dek` is the raw 256-bit key,
// held only here; `dekKey` is its non-extractable CryptoKey used for the
// snapshot writes/reads. Absent → the snapshot is plaintext (the opt-out
// default). The DEK is stored at the OPFS root wrapped by a KEK the page
// derives (passphrase PBKDF2 or passkey PRF — db-crypt.js); the page hands
// the KEK over at boot (it probes dbkey.wrap BEFORE creating the transport,
// so the 20s core-connect deadline never races the unlock UI).
let dekKey = null; // non-extractable AES-GCM key; the raw DEK never persists
let rawDek = null; // in-memory only; re-wrapping for the PIN/recovery wraps (phase 4)
// db-crypt.js is imported at boot, not statically: this file is evaluated
// as a classic script by some test harnesses, so no import statement may
// appear at the top level.
let crypt = null;

// Stock chatmail POST /new has no CORS header, so the browser cannot read
// the minted address. With a configured WS proxy, /cm-new/<host> is an
// authenticated WebSocket request on that proxy (the HTTP route has the same
// CORS problem). Without one, the page origin's HTTP endpoint is the fallback.
// ponytail: pathname /new only; a /new_email QR still goes direct.
let relayBase = null; // { origin, hostname, ws } of the mail relay, set at init

// wss://relay.example/… → HTTP origin plus the full WS base (including path).
function relayBaseFromWsUrl(ws) {
  try {
    const u = new URL(String(ws || ""));
    if (u.protocol !== "wss:" && u.protocol !== "ws:") return null;
    const origin = (u.protocol === "wss:" ? "https://" : "http://") + u.host;
    return { origin, hostname: u.hostname, ws: String(ws).replace(/\/+$/, "") };
  } catch {
    return null;
  }
}

function chatmailNewUrl(input, init, page, relay) {
  try {
    const raw = typeof input === "string" ? input : input?.url;
    if (!raw || !page?.origin) return null;
    const base = relay?.origin ? relay : page;
    const url = new URL(raw, page.href);
    const method = String(init?.method || input?.method || "GET").toUpperCase();
    if (method !== "POST" || url.pathname !== "/new" || url.port || url.hostname === page.hostname || url.hostname === base.hostname) return null;
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*\.[a-z]{2,}$/.test(url.hostname)) return null;
    return new URL("/cm-new/" + url.hostname + url.search, base.origin).href;
  } catch {
    return null;
  }
}

function chatmailNewWsUrl(proxied, relay) {
  if (!relay?.ws) return "";
  const url = new URL(proxied);
  return relay.ws + url.pathname + url.search;
}

// The scheme is a literal and every host, port, and path segment passes
// through encodeURIComponent. The query is appended after a literal "?",
// so a chatmail name or a query cannot retarget the proxy. Returning
// u.href here would keep the boot message's taint on the WebSocket URL.
function vettedChatmailWsUrl(url) {
  try {
    const u = new URL(url);
    let scheme = "";
    if (u.protocol === "wss:") scheme = "wss://";
    else if (u.protocol === "ws:") scheme = "ws://";
    if (!scheme || u.username || u.password) return "";
    const ipv6 = /^\[[0-9a-f:]+\]$/i.test(u.hostname);
    if (!/^[a-z0-9.-]+$/.test(u.hostname) && !ipv6) return "";
    const parts = u.pathname.split("/").filter((seg) => seg !== "");
    const mailHost = parts.pop() || "";
    if (parts.pop() !== "cm-new" || !/^[A-Za-z0-9.-]+$/.test(mailHost)) return "";
    let path = "";
    for (const seg of parts) {
      if (!/^[A-Za-z0-9._~-]+$/.test(seg)) return "";
      path += "/" + encodeURIComponent(seg);
    }
    const port = u.port ? ":" + encodeURIComponent(u.port) : "";
    const hostOut = ipv6 ? u.hostname.toLowerCase() : encodeURIComponent(u.hostname);
    const base = scheme + hostOut + port + path + "/cm-new/" + encodeURIComponent(mailHost);
    if (!u.search) return base;
    return base + "?" + u.search.slice(1);
  } catch {
    return "";
  }
}

// The proxy returns the same JSON body as stock POST /new. Invite credentials
// ride in the WebSocket subprotocols installed below, never in this URL.
function chatmailNewFetch(url, signal) {
  return new Promise((resolve, reject) => {
    let ws = null;
    let settled = false;
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", aborted);
      try { ws?.close(); } catch {}
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new TypeError("Chatmail signup through the WebSocket proxy failed"));
    };
    const vetted = vettedChatmailWsUrl(url);
    if (!vetted) return fail();
    const aborted = () => fail();
    timer = setTimeout(fail, 25000);
    if (signal?.aborted) return fail();
    signal?.addEventListener?.("abort", aborted, { once: true });
    try { ws = new self.WebSocket(vetted); } catch { return fail(); }
    ws.onerror = fail;
    ws.onclose = () => fail();
    ws.onmessage = ev => {
      if (settled || typeof ev.data !== "string" || ev.data.length > 65536) return fail();
      try {
        const data = JSON.parse(ev.data);
        if (!data || typeof data.email !== "string" || typeof data.password !== "string") return fail();
        settled = true;
        cleanup();
        resolve(new Response(ev.data, { status: 200, headers: { "Content-Type": "application/json" } }));
      } catch { fail(); }
    };
  });
}

const _fetch = typeof self.fetch === "function" ? self.fetch.bind(self) : null;
if (_fetch) {
  self.fetch = (input, init) => {
    const proxied = chatmailNewUrl(input, init, self.location, relayBase);
    if (!proxied) return _fetch(input, init);
    const wsUrl = chatmailNewWsUrl(proxied, relayBase);
    if (wsUrl) return chatmailNewFetch(wsUrl, init?.signal);
    return _fetch(proxied, { method: "POST", redirect: init?.redirect, signal: init?.signal });
  };
}

async function opfsRoot() {
  try {
    return navigator.storage?.getDirectory ? await navigator.storage.getDirectory() : null;
  } catch {
    return null;
  }
}

// OPFS layout (#123/#126):
//   snap-<n>/accounts/...   memfs tree (accounts.toml, blob dirs)
//   snap-<n>/sqlite/<enc>   in-memory SQLite databases (dc.db lives there,
//                           NOT in the memfs — see the wrapper's sqlite_*)
//   current                 text "<n>" — written last, so a snapshot only
//                           counts once it is complete
// Older builds kept a single accounts/ tree that every checkpoint deleted
// and rewrote; a reload during that window booted an empty profile, and the
// databases were never saved at all. Legacy accounts/ is still restored when
// no `current` exists.
const encName = (n) => encodeURIComponent(n);
const decName = (n) => decodeURIComponent(n);

// Root files: the wrapped DEK + its non-secret params (mode, salt, prf
// credential id). Both survive the generation cleanup (keep-list below).
const WRAP = "dbkey.wrap";
const META = "dbkey.meta";
// #178 phase 4: a PIN / recovery code is a second, shorter secret wrapping
// the SAME DEK (dbkey.pin / dbkey.recovery + params). Convenience unlocks —
// once the profile files are copied the wrap can be attacked offline, so
// the passphrase/passkey stays the root of security.
const PIN_WRAP = "dbkey.pin";
const PIN_META = "dbkey.pinmeta";
const RECOV_WRAP = "dbkey.recovery";
const RECOV_META = "dbkey.recmeta";
const wrapFileFor = (src) => (src === "pin" ? PIN_WRAP : src === "recovery" ? RECOV_WRAP : WRAP);
async function lockState(root, src) {
  let wrap = null;
  try { wrap = new Uint8Array(await (await (await root.getFileHandle(wrapFileFor(src))).getFile()).arrayBuffer()); } catch {}
  if (!wrap || !wrap.length) return null; // torn/absent wrap = no lock
  let meta = {};
  // A read error must surface (never read as "no meta"); only bad JSON is ignored.
  const metaText = await readText(root, META);
  try { meta = JSON.parse(metaText || "{}"); } catch {}
  return { wrap, meta };
}

// AAD binds every ciphertext to its path and generation, so bytes cannot be
// transplanted between files or snapshots. Memfs files use their tree path;
// databases prefix `db:` (they live outside the memfs, see #124).
const fileAad = (path, gen) => `${path}|${gen}`;
const dbAad = (name, gen) => `db:${name}|${gen}`;

async function decryptTree(root, snap, gen) {
  const open = async (bytes, aad) => {
    if (!dekKey) throw new Error("snapshot is encrypted but no key was provided");
    return crypt.decryptFile(dekKey, bytes, aad);
  };
  const walk = async (dir, prefix) => {
    for await (const [name, handle] of dir.entries()) {
      const p = `${prefix}/${name}`;
      if (handle.kind === "directory") { await walk(handle, p); continue; }
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      glue.vfs_mkdirp(p.slice(0, p.lastIndexOf("/")) || "/");
      glue.vfs_write(p, await open(bytes, fileAad(p, gen)));
    }
  };
  try { await walk(await snap.getDirectoryHandle("accounts"), "/accounts"); } catch (e) { if (e?.name !== "NotFoundError") throw e; }
  let dbs = null;
  try { dbs = await snap.getDirectoryHandle("sqlite"); } catch {}
  if (dbs) {
    if (typeof glue.sqlite_import !== "function") throw new Error("this wasm core cannot restore databases");
    for await (const [name, handle] of dbs.entries()) {
      if (handle.kind !== "file") continue;
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      glue.sqlite_import(decName(name), await open(bytes, dbAad(decName(name), gen)));
    }
  }
}

// null = the file does not exist. Any other failure (a transient storage
// error) throws: callers must never mistake it for "nothing saved yet".
async function readText(dir, name) {
  let fh;
  try { fh = await dir.getFileHandle(name); } catch (e) {
    if (e?.name === "NotFoundError") return null;
    throw e;
  }
  return new TextDecoder().decode(await (await fh.getFile()).arrayBuffer());
}

async function writeFile(dir, name, bytes) {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(bytes);
  await w.close();
}

async function restoreTree(dir, prefix) {
  for await (const [name, handle] of dir.entries()) {
    const p = `${prefix}/${name}`;
    if (handle.kind === "directory") {
      await restoreTree(handle, p);
    } else {
      const bytes = new Uint8Array(await (await handle.getFile()).arrayBuffer());
      glue.vfs_mkdirp(p.slice(0, p.lastIndexOf("/")) || "/");
      glue.vfs_write(p, bytes);
    }
  }
}

let generation = 0;
// True once restore() has finished (or there was nothing to restore). Until
// then no checkpoint may write or prune: generation 0 would overwrite snap-1.
let restored = false;
// Whether the generation `current` points at is VLTE1-encrypted (null = unknown).
let generationEncrypted = null;

// OPFS snapshot → memfs + sqlite, before core init.
async function restore(root) {
  const curText = (await readText(root, "current") || "").trim();
  const cur = Number.parseInt(curText, 10);
  // A pointer that exists but cannot be parsed is damage, not a fresh install.
  if (curText && !(Number.isFinite(cur) && cur > 0)) throw new Error("snapshot pointer `current` is unreadable");
  if (Number.isFinite(cur) && cur > 0) {
    const snap = await root.getDirectoryHandle(`snap-${cur}`);
    generation = cur;
    // The `enc` marker travels with the generation: it decides plaintext vs
    // VLTE1, so the encryption transition (wrap written, next snapshot not
    // yet written) restores the older plaintext snapshot without a key.
    let encrypted = false;
    try { await snap.getFileHandle("enc"); encrypted = true; } catch {}
    generationEncrypted = encrypted;
    if (encrypted) await decryptTree(root, snap, cur);
    else {
      try { await restoreTree(await snap.getDirectoryHandle("accounts"), "/accounts"); } catch (e) { if (e?.name !== "NotFoundError") throw e; }
      let dbs = null;
      try { dbs = await snap.getDirectoryHandle("sqlite"); } catch {}
      if (dbs) {
        if (typeof glue.sqlite_import !== "function") throw new Error("this wasm core cannot restore databases");
        for await (const [name, handle] of dbs.entries()) {
          if (handle.kind !== "file") continue;
          glue.sqlite_import(decName(name), new Uint8Array(await (await handle.getFile()).arrayBuffer()));
        }
      }
    }
    return;
  }
  generationEncrypted = null;
  let legacy = null;
  try { legacy = await root.getDirectoryHandle("accounts"); } catch {}
  if (legacy) await restoreTree(legacy, "/accounts");
}

// One snapshot at a time. A refresh flush and the interval must not both
// write a generation.
let checkpointChain = Promise.resolve();
function checkpoint(force = false) {
  const run = checkpointChain.then(() => snapshot(force), () => snapshot(force));
  checkpointChain = run.then(() => {}, () => {});
  return run;
}

let lastDigest = "";

// Activity gate for the interval tick (12-02 audit): the digest pass reads
// and hashes EVERY stored file — O(the whole store) every 8 s, pure waste
// while nothing changed. Every mutation this worker can see (a line in
// either direction, a page-side file write, a push token) bumps
// lastActivity, so a quiet worker means nothing changed and the tick
// skips. Core-internal writes are NOT directly visible to JS, so the
// safety net is a forced full pass every FORCED_EVERY ticks (~80 s),
// bounding how long a mutation that produced no line can go unsaved.
// Explicit checkpoints (visibility-hidden, _persist after sends, restore,
// encryption switches) always run in full.
let lastActivity = Date.now();
let lastSnapshotAt = 0; // when the last digest pass started
let ticksSinceFull = 0;
const FORCED_EVERY = 10;

// Collect memfs + databases, then write them into a NEW generation directory
// and flip `current`. The previous generation stays intact until the flip, so
// a reload or a killed worker at any point leaves a complete snapshot behind.
async function snapshot(force) {
  const root = await opfsRoot();
  if (!root || !glue) return;
  if (!restored) throw new Error("snapshot restore did not complete; not writing");
  if (!force) {
    ticksSinceFull += 1;
    if (lastActivity <= lastSnapshotAt && ticksSinceFull < FORCED_EVERY) return;
  }
  ticksSinceFull = 0;
  // Mark the pass as covering everything up to NOW, before the expensive
  // part: a line that arrives while the pass runs makes the next tick
  // dirty again (its writes may land after the databases were exported).
  // A failed pass saved nothing reliable — the next tick must retry.
  lastSnapshotAt = Date.now();
  try {
    await snapshotWrite(root);
  } catch (e) {
    lastSnapshotAt = 0;
    throw e;
  }
}

async function snapshotWrite(root) {
  // Key and mode are captured ONCE for the whole checkpoint. set-encryption /
  // disable-encryption can run while it awaits; every file of this generation
  // (and its `enc` marker) must use this one key.
  const key = dekKey;
  // Databases FIRST, then the memfs. vfs_list is async, so the core runs
  // between the awaits of the walk. The core writes a blob before the row
  // that names it (set_config selfavatar, send_msg, received attachments),
  // so a db captured before the walk only names blobs the walk will find.
  // The old order (walk, then dbs) could save `selfavatar` = a blob that
  // was written after its directory was listed: after a reload the avatar
  // pointed at a missing file and outgoing mail had no Chat-User-Avatar.
  const dbs = [];
  if (typeof glue.sqlite_list === "function") {
    // Synchronous on purpose: no await between exports, so the databases
    // are captured at one point of the core's timeline.
    for (const name of glue.sqlite_list()) dbs.push({ name, bytes: glue.sqlite_export(name) });
  }
  // Paths only. Holding every blob's bytes (then a second copy for the hash)
  // every 8 s killed the tab once the mailbox had photos.
  const paths = [];
  const walk = async (path) => {
    for (const entry of await glue.vfs_list(path)) {
      if (entry.endsWith("/")) await walk(entry);
      else paths.push(entry);
    }
  };
  await walk("/accounts");
  const parts = [];
  for (const d of dbs) parts.push("db:" + d.name + "\0" + await sha256Hex(d.bytes));
  for (const entry of paths) {
    // Deleted between list and read (housekeeping): skip, not fail.
    let bytes;
    try { bytes = glue.vfs_read(entry); } catch { continue; }
    parts.push(entry + "\0" + await sha256Hex(bytes));
  }
  // The digest is over plaintext, so it is tagged with the mode it was
  // written in: the same data under another mode must be rewritten.
  const digest = (key ? "enc:" : "plain:") + await sha256Hex(new TextEncoder().encode(parts.join("\n")));
  if (digest === lastDigest) return;
  const next = generation + 1;
  // A worker killed mid-write can leave a partial snap-<next>; start clean.
  try { await root.removeEntry(`snap-${next}`, { recursive: true }); } catch {}
  const snap = await root.getDirectoryHandle(`snap-${next}`, { create: true });
  // #178: when a DEK is set, every payload is written VLTE1-encrypted and
  // the generation carries an `enc` marker (restore reads the marker, not
  // the wrap, so the plaintext→encrypted transition stays bootable).
  if (key) await writeFile(snap, "enc", new Uint8Array([1]));
  const put = async (dir, name, bytes, aad) =>
    writeFile(dir, name, key ? await crypt.encryptFile(key, bytes, aad) : bytes);
  // shortcut: a file removed between the hash pass and this write is missing
  // from this snapshot; the next checkpoint writes the tree again.
  for (const entry of paths) {
    let bytes;
    try { bytes = glue.vfs_read(entry); } catch { continue; }
    const partsOf = entry.split("/").filter(Boolean);
    let dir = snap;
    for (let i = 0; i < partsOf.length - 1; i++) dir = await dir.getDirectoryHandle(partsOf[i], { create: true });
    await put(dir, partsOf[partsOf.length - 1], bytes, fileAad(entry, next));
  }
  if (dbs.length) {
    const dir = await snap.getDirectoryHandle("sqlite", { create: true });
    for (const d of dbs) await put(dir, encName(d.name), d.bytes, dbAad(d.name, next));
  }
  await writeFile(root, "current", new TextEncoder().encode(String(next)));
  generation = next;
  generationEncrypted = !!key;
  lastDigest = digest;
  // Old generations (and the legacy tree) only go after the flip. The wrap
  // and its meta are root-level state, not snapshot data — never pruned.
  for await (const [name] of root.entries()) {
    if (name === `snap-${next}` || name === "current" || name === WRAP || name === META
      || name === PIN_WRAP || name === PIN_META || name === RECOV_WRAP || name === RECOV_META) continue;
    if (name === "accounts" || /^snap-\d+$/.test(name)) {
      try { await root.removeEntry(name, { recursive: true }); } catch {}
    }
  }
}

async function sha256Hex(bytes) {
  const h = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Invite auth (tools/deploy-ws-proxy.sh): the core's ws_tcp opens plain
// `new WebSocket(url)` sockets. When the proxy needs an invite, sockets to
// that proxy offer the subprotocols ["velta.v1", "tok.<token>"]: the only
// thing a browser can attach to a WebSocket handshake, and unlike a query
// string it stays out of access logs. "dev.<id>" (this browser's random
// device id for the proxy) lets invites minted with --uses N count devices.
function installWsInvite(scope, base, token, device) {
  const Native = scope.WebSocket;
  if (!Native || !base || !/^[A-Za-z0-9_.-]{1,1024}$/.test(String(token || ""))) return false;
  const prefix = String(base).replace(/\/+$/, "") + "/";
  const protos = ["velta.v1", `tok.${token}`];
  if (/^[A-Za-z0-9_-]{16,64}$/.test(String(device || ""))) protos.push(`dev.${device}`);
  function WebSocket(url, protocols) {
    const u = String(url);
    return protocols === undefined && u.startsWith(prefix) ? new Native(u, protos) : new Native(u, protocols);
  }
  WebSocket.prototype = Native.prototype;
  for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) WebSocket[k] = Native[k];
  scope.WebSocket = WebSocket;
  return true;
}

// #799 step 2: binary bodies cross postMessage as transferred Uint8Array
// buffers. Preferred path uses direct wasm-bindgen byte methods on DeltaChat
// (http_get_bytes / webxdc_blob_bytes — zero JSON and zero base64 anywhere).
// Fallback for older wasm-dist glue lacking those exports runs allowlisted
// JSON-RPC inside the worker (negative ids < -1e9 never collide with page
// ids), decodes base64 here and swallows late answers; only the page's main
// thread is spared, not worker-internal base64.
const BIN_RPC_ID_BASE = -1_000_000_000;
const BIN_CAPS = { http: 32 * 1024 * 1024, webxdc: 32 * 1024 * 1024 };
const pendingBinary = new Map(); // core rpcId -> { msgId, kind, maxBytes, timer, done }
const pendingDirectBinary = new Set(); // in-flight direct byte calls (until the wasm promise settles)
const MAX_BINARY_IN_FLIGHT = 64;
let binRpcSeq = 0;

function binMaxB64Len(n) {
  const full = Math.floor(n / 3) * 4;
  const rem = n % 3;
  return full + (rem === 0 ? 0 : rem + 1);
}

function binFail(msgId, error) {
  self.postMessage({ type: "binary-error", id: msgId, error: String(error?.message || error) });
}

function startBinaryCall(d) {
  if (!dc) return binFail(d.id, "core not booted");
  const cap = BIN_CAPS[d.kind];
  const accountId = Number(d.accountId);
  if (!cap || !Number.isInteger(accountId) || accountId <= 0) return binFail(d.id, "bad binary request");
  // Direct byte calls share the same cap: each can buffer up to 32 MiB.
  if (pendingBinary.size + pendingDirectBinary.size >= MAX_BINARY_IN_FLIGHT) {
    return binFail(d.id, "too many binary requests in flight");
  }
  const timeoutMs = Number.isFinite(Number(d.timeoutMs))
    ? Math.min(Math.max(Number(d.timeoutMs), 1), 120000)
    : 30000;
  let method, params;
  if (d.kind === "http") {
    if (typeof d.url !== "string" || !/^https?:\/\//i.test(d.url) || d.url.length > 8192) return binFail(d.id, "bad url");
    method = "get_http_response";
    params = [accountId, d.url];
  } else {
    const msgId = Number(d.msgId);
    if (!Number.isInteger(msgId) || msgId <= 0 || typeof d.path !== "string" || !d.path || d.path.length > 1024) {
      return binFail(d.id, "bad webxdc blob request");
    }
    method = "get_webxdc_blob";
    params = [accountId, msgId, d.path];
  }
  // Newer wasm glue exposes direct wasm-bindgen byte methods (core Vec<u8> →
  // Uint8Array with no base64/JSON at all). Older prebuilt wasm-dist glue falls
  // back to the worker-local JSON-RPC + base64 path below.
  if (d.kind === "http" && typeof dc.http_get_bytes === "function") {
    runDirectBinaryCall(d.id, timeoutMs, cap, method, () => dc.http_get_bytes(accountId, d.url));
    return;
  }
  if (d.kind === "webxdc" && typeof dc.webxdc_blob_bytes === "function") {
    const msgId = Number(d.msgId);
    runDirectBinaryCall(d.id, timeoutMs, cap, method, () => dc.webxdc_blob_bytes(accountId, msgId, d.path));
    return;
  }
  const rpcId = BIN_RPC_ID_BASE - (++binRpcSeq);
  const timer = self.setTimeout(() => {
    const ent = pendingBinary.get(rpcId);
    if (!ent || ent.done) return;
    ent.done = true;
    // Keep the entry briefly (swept below) so a late core answer is swallowed
    // here instead of forwarded to the page as a large base64 JSON line.
    ent.timer = self.setTimeout(() => pendingBinary.delete(rpcId), 60_000);
    binFail(ent.msgId, "rpc timeout: " + method);
  }, timeoutMs);
  pendingBinary.set(rpcId, { msgId: d.id, kind: d.kind, maxBytes: cap, timer, done: false });
  try {
    dc.receive(JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }));
  } catch (err) {
    self.clearTimeout(timer);
    pendingBinary.delete(rpcId);
    binFail(d.id, err);
  }
}

function runDirectBinaryCall(msgId, timeoutMs, maxBytes, label, invoke) {
  let settled = false;
  // The slot is held until the wasm promise itself settles, not until the
  // timeout fires: a call that times out but is still running keeps buffering,
  // so releasing early would let timed-out calls pile up without bound.
  const slot = {};
  pendingDirectBinary.add(slot);
  const release = () => { pendingDirectBinary.delete(slot); };
  const timer = self.setTimeout(() => {
    if (settled) return;
    settled = true;
    // Late resolution settles this closure only — never posted to the page.
    binFail(msgId, "rpc timeout: " + label);
  }, timeoutMs);
  Promise.resolve()
    .then(invoke)
    .then((res) => {
      release();
      if (settled) return;
      settled = true;
      self.clearTimeout(timer);
      const rawBytes = Array.isArray(res) ? res[0] : res;
      const mimetype = Array.isArray(res) && typeof res[1] === "string" ? res[1] : "";
      if (!ArrayBuffer.isView(rawBytes)) {
        binFail(msgId, "invalid binary result from wasm binding");
        return;
      }
      const u8 = rawBytes instanceof Uint8Array
        ? rawBytes
        : new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
      if (u8.byteLength > maxBytes) {
        binFail(msgId, `response exceeds ${maxBytes} byte limit`);
        return;
      }
      const out = u8.buffer instanceof ArrayBuffer && u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
        ? u8
        : u8.slice();
      self.postMessage({ type: "binary-ok", id: msgId, bytes: out, mimetype }, [out.buffer]);
    })
    .catch((err) => {
      release();
      if (settled) return;
      settled = true;
      self.clearTimeout(timer);
      binFail(msgId, err);
    });
}

const BIN_LINE_ID_RE = /"id"\s*:\s*(-\d+)/;

function handleBinaryLine(line) {
  if (pendingBinary.size === 0 || typeof line !== "string") return false;
  // Cheap prefilter: fallback binary rpc ids are negative (< -1e9). Do not
  // JSON.parse every core line while a binary call is pending; parse only
  // lines naming a pending negative id, then confirm the outer id matches.
  const m = BIN_LINE_ID_RE.exec(line);
  if (!m) return false;
  const candidateId = Number(m[1]);
  if (!pendingBinary.has(candidateId)) return false;
  let obj;
  try { obj = JSON.parse(line); } catch { return false; }
  if (!obj || obj.id !== candidateId) return false;
  const ent = pendingBinary.get(obj.id);
  if (!ent) return false;
  self.clearTimeout(ent.timer);
  pendingBinary.delete(obj.id);
  if (ent.done) return true; // late answer to an already-timed-out call
  if (obj.error) {
    binFail(ent.msgId, obj.error.message || "rpc error");
    return true;
  }
  const b64 = ent.kind === "http" ? obj.result?.blob : obj.result;
  const mimetype = ent.kind === "http" ? (obj.result?.mimetype || "") : "";
  if (typeof b64 !== "string" || b64.length > binMaxB64Len(ent.maxBytes) + 4) {
    binFail(ent.msgId, `response exceeds ${ent.maxBytes} byte limit or missing blob`);
    return true;
  }
  try {
    const bin = self.atob(b64);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    if (u8.length > ent.maxBytes) {
      binFail(ent.msgId, `response exceeds ${ent.maxBytes} byte limit`);
      return true;
    }
    self.postMessage({ type: "binary-ok", id: ent.msgId, bytes: u8, mimetype }, [u8.buffer]);
  } catch (err) {
    binFail(ent.msgId, err);
  }
  return true;
}

self.onmessage = async (e) => {
  // A real MessageEvent from another origin is dropped. Empty or missing
  // origin is the dedicated-worker / webview / harness case.
  if (typeof e.origin === "string" && e.origin !== "" && e.origin !== self.location?.origin) return;
  const d = e.data;
  // Anything that is not a pure read can mutate the store — mark the next
  // interval tick dirty. (read-file/list-dir happen on every media render;
  // they must not wake the checkpoint.)
  if (d.type !== "read-file" && d.type !== "list-dir" && d.type !== "binary-call") lastActivity = Date.now();
  if (d.type === "boot") {
    try {
      glue = await import(d.glueUrl);
      await glue.default();
      const persist = d.persist !== false;
      restored = false;
      if (persist) {
        // C4: ask for eviction exemption (best-effort — denial is not fatal;
        // the V2.5 identity backup is the real hedge against storage pressure).
        navigator.storage?.persist?.().catch(() => {});
        // #106: a skipped restore boots an empty core that init() reads as a
        // fresh install — it would add_account and the next checkpoint would
        // rewrite the good snapshot over it. Fail the boot loudly instead;
        // the worker answers no RPC until the snapshot is confirmed restored.
        const root = await opfsRoot();
        if (!root) throw new Error("OPFS unavailable — cannot restore accounts");
        // #178: a wrap means the snapshot tree belongs to an encrypted
        // install. The page unlocks BEFORE it creates the transport and
        // passes the KEK in the boot message; a boot that arrives without
        // one must not open the core (and never resets anything).
        // Relative resolution needs a real module URL (data:-URL harnesses
        // have none): unavailable just means no encryption support — but an
        // existing wrap must then fail loudly, never boot plaintext over it.
        crypt = await import("./db-crypt.js").catch(() => null);
        // A boot starts keyless, then maybe unlocks — never inherit a key
        // from an earlier boot of this worker (in-process re-boots in
        // harnesses would otherwise decrypt without being given a KEK).
        dekKey = null;
        rawDek = null;
        const lock = await lockState(root, d.unlockSrc);
        if (lock && !crypt) throw new Error("dbkey.wrap present but db-crypt.js could not be loaded");
        if (lock) {
          if (!d.dbKey) {
            self.postMessage({ type: "db-locked", mode: lock.meta?.mode || "pass", salt: lock.meta?.salt || "", credId: lock.meta?.credId || "" });
            return;
          }
          rawDek = await crypt.unwrapDek(new Uint8Array(d.dbKey), lock.wrap);
          dekKey = await crypto.subtle.importKey("raw", rawDek, "AES-GCM", false, ["encrypt", "decrypt"]);
        }
        await restore(root);
      }
      restored = true;
      relayBase = relayBaseFromWsUrl(d.wsProxyUrl);
      if (d.wsProxyToken) installWsInvite(self, d.wsProxyUrl, d.wsProxyToken, d.wsProxyDevice);
      dc = await glue.init(
        (line) => {
          lastActivity = Date.now();
          if (handleBinaryLine(line)) return;
          self.postMessage({ type: "line", line });
        },
        d.wsProxyUrl ?? null,
        persist,
      );
      if (persist) setInterval(() => {
        // Gated (see the activity gate above): a quiet worker skips the
        // pass entirely. Report results to the transport (id-less
        // messages): a failing checkpoint means nothing is being saved —
        // the transport surfaces it in the diagnostics chat instead of
        // dropping it on the floor.
        checkpoint().then(
          () => self.postMessage({ type: "checkpoint-ok" }),
          (err) => self.postMessage({ type: "checkpoint-failed", error: String(err?.message ?? err) }),
        );
      }, 8_000);
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({ type: "boot-error", error: String(err?.message ?? err) });
    }
  } else if (d.type === "line" && dc) {
    dc.receive(d.line);
  } else if (d.type === "binary-call") {
    startBinaryCall(d);
  } else if (d.type === "set-push-token") {
    // Web Push (docs/agents/web-push.md): the token is shared by every
    // account; a wasm built before the binding answers a clear error.
    try {
      if (!dc || typeof dc.set_push_device_token !== "function") throw new Error("wasm core has no set_push_device_token (rebuild velta-wasm)");
      await dc.set_push_device_token(String(d.token || ""));
      self.postMessage({ type: "push-token-set", id: d.id });
    } catch (err) {
      self.postMessage({ type: "push-token-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "checkpoint") {
    // Reply only after the rewrite finishes. A caller that does not wait
    // can reload during removeEntry and boot an empty account. Explicit
    // requests always run a full pass — the caller is about to rely on it.
    checkpoint(true).then(
      () => self.postMessage({ type: "checkpoint-done", id: d.id }),
      (err) => self.postMessage({ type: "checkpoint-error", id: d.id, error: String(err?.message ?? err) }),
    );
  } else if (d.type === "read-file") {
    try {
      let bytes;
      try {
        bytes = glue.vfs_read(d.path);
      } catch (err) {
        // dc.db is in the SQLite VFS, not the memfs (#124's fallback read).
        if (typeof glue.sqlite_export !== "function") throw err;
        bytes = glue.sqlite_export(d.path);
      }
      self.postMessage({ type: "file", id: d.id, bytes });
    } catch (err) {
      self.postMessage({ type: "file-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "list-dir") {
    try {
      const entries = await glue.vfs_list(d.path);
      self.postMessage({ type: "dir", id: d.id, entries });
    } catch (err) {
      self.postMessage({ type: "file-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "remove-file") {
    // Temp copies the core no longer needs (/uploads/ after set_config
    // selfavatar / send_msg copied them into the blobdir). Only /uploads/:
    // the page must never delete account files.
    try {
      if (!/^\/uploads\/[^/]+$/.test(d.path || "") || d.path.includes("..")) throw new Error("only /uploads/<name> can be removed");
      try { glue.vfs_remove(d.path); } catch { /* already gone */ }
      self.postMessage({ type: "removed", id: d.id });
    } catch (err) {
      self.postMessage({ type: "file-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "write-file") {
    try {
      const parts = d.path.split("/").filter(Boolean);
      let dir = "/";
      for (let i = 0; i < parts.length - 1; i++) {
        dir += parts[i] + "/";
        glue.vfs_mkdirp(dir);
      }
      glue.vfs_write(d.path, d.bytes);
      self.postMessage({ type: "written", id: d.id });
    } catch (err) {
      self.postMessage({ type: "file-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "set-encryption") {
    // #178: wrap a fresh DEK with the page-derived KEK and switch the next
    // checkpoint to encrypted writes. The wrap lands before the encrypted
    // snapshot exists — an interrupted transition boots the older plaintext
    // generation (the `enc` marker travels with the generation).
    try {
      if (!glue) throw new Error("core not ready");
      const raw = crypt.generateDek();
      const root = await opfsRoot();
      if (!root) throw new Error("OPFS unavailable");
      await writeFile(root, WRAP, await crypt.wrapDek(new Uint8Array(d.kek), raw));
      await writeFile(root, META, new TextEncoder().encode(JSON.stringify(d.meta || {})));
      rawDek = raw;
      dekKey = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
      lastDigest = ""; // the digest is over plaintext: force the encrypted rewrite
      lastSnapshotAt = 0; // and make sure the next tick is not gated away
      self.postMessage({ type: "encryption-on", id: d.id });
    } catch (err) {
      self.postMessage({ type: "encryption-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "disable-encryption") {
    // Rewrite the snapshot plaintext FIRST, then drop the wrap: a crash
    // between the two boots the plaintext generation and just shows the
    // unlock prompt once more; the reverse order could brick the profile.
    try {
      if (!glue) throw new Error("core not ready");
      dekKey = null;
      rawDek = null;
      lastDigest = "";
      await checkpoint(true);
      // Drop the wrap only once the latest snapshot is confirmed plaintext.
      if (generationEncrypted !== false) throw new Error("snapshot was not rewritten as plaintext; encryption stays on");
      const root = await opfsRoot();
      for (const name of [WRAP, META, PIN_WRAP, PIN_META, RECOV_WRAP, RECOV_META]) { try { await root.removeEntry(name); } catch {} }
      self.postMessage({ type: "encryption-off", id: d.id });
    } catch (err) {
      self.postMessage({ type: "encryption-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "set-unlock-wrap") {
    // #178 phase 4: wrap the current DEK under a page-derived KEK from the
    // PIN or the recovery code. Refuses on a plaintext install (no DEK to
    // wrap — the PIN is not an encryption switch).
    try {
      if (!glue || !rawDek) throw new Error("encryption is not on");
      const root = await opfsRoot();
      if (!root) throw new Error("OPFS unavailable");
      await writeFile(root, wrapFileFor(d.kind), await crypt.wrapDek(new Uint8Array(d.kek), rawDek));
      await writeFile(root, d.kind === "recovery" ? RECOV_META : PIN_META, new TextEncoder().encode(JSON.stringify(d.meta || {})));
      self.postMessage({ type: "unlock-wrap-done", id: d.id });
    } catch (err) {
      self.postMessage({ type: "unlock-wrap-error", id: d.id, error: String(err?.message ?? err) });
    }
  } else if (d.type === "remove-unlock-wrap") {
    try {
      const root = await opfsRoot();
      if (!root) throw new Error("OPFS unavailable");
      for (const name of [wrapFileFor(d.kind), d.kind === "recovery" ? RECOV_META : PIN_META]) { try { await root.removeEntry(name); } catch {} }
      self.postMessage({ type: "unlock-wrap-done", id: d.id });
    } catch (err) {
      self.postMessage({ type: "unlock-wrap-error", id: d.id, error: String(err?.message ?? err) });
    }
  }
};
