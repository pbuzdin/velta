// Stall-safe list loads (#stalls): a timed-out or failed RPC must never be
// rendered as an empty list ("No relays", "0 chats in Bots"). Keep the last
// good value and show a "Couldn't load — Retry" banner instead. Node-safe.

// Last-good cache keyed by scope (account id). settle() folds one load
// outcome in: success replaces the value, failure keeps it and records the
// error. `value` is null until the first success in that scope.
export function createLastGood() {
  const byScope = new Map();
  return {
    get(scope) { return byScope.get(scope) ?? { value: null, error: null }; },
    ok(scope, value) { const s = { value, error: null }; byScope.set(scope, s); return s; },
    fail(scope, error) {
      const prev = byScope.get(scope);
      const s = { value: prev ? prev.value : null, error: error || new Error("load failed") };
      byScope.set(scope, s);
      return s;
    },
  };
}

export function loadErrorText(err, t = s => s) {
  return /rpc timeout/i.test(String(err?.message || err)) ? t("Couldn't load — the core is busy.") : t("Couldn't load.");
}

// <div class="load-error" role="alert">msg <button>Retry</button></div>
export function loadErrorBanner(doc, { err, t, onRetry, stale = false }) {
  const el = doc.createElement("div");
  el.className = "load-error";
  el.setAttribute("role", "alert");
  const msg = doc.createElement("span");
  msg.textContent = loadErrorText(err, t) + (stale ? " " + t("Showing the last loaded list.") : "");
  el.appendChild(msg);
  if (onRetry) {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "btn-text";
    b.setAttribute("data-retry", "");
    b.textContent = t("Retry");
    b.addEventListener("click", e => { e.stopPropagation(); onRetry(); });
    el.appendChild(b);
  }
  return el;
}

// Best-effort extras (connectivity, server metadata) must not hold a list
// hostage: they wait on core locks an IO restart or an IMAP METADATA fetch
// holds for up to 30 s. Rejects with "rpc timeout: <label>" after `ms`.
export function withTimeout(promise, ms, label = "call") {
  let timer;
  const cap = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("rpc timeout: " + label)), ms); });
  return Promise.race([Promise.resolve(promise), cap]).finally(() => clearTimeout(timer));
}

// Chromium caches a failed dynamic import() in the document's module map for
// life — even a swallowed fire-and-forget boot import poisons later first-use
// calls with no new network request. loadBare stays a literal import() thunk at
// the call site so bundlers keep the lazy chunk edge. Fetch failures (TypeError)
// retry via retryImport on url with __velta_retry=<n> (callers pass an absolute
// URL resolved against their own import.meta.url) for a fresh module-map key;
// the PWA SW matches __velta_retry against the bare precache entry. Evaluation
// errors are not retried — including TypeErrors thrown by module code itself.
const IMPORT_FETCH_ERROR_RE = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed/i;

export function isDynamicImportFetchError(err) {
  return err instanceof TypeError && IMPORT_FETCH_ERROR_RE.test(String(err?.message || ""));
}

export function importWithRetry(loadBare, url, { retries = 2, delayMs = 300, sleep, retryLoad } = {}) {
  const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const retryImport = retryLoad || ((spec) => import(spec));
  const attempt = (n) => {
    const run = () => {
      if (n === 0) return loadBare();
      const u = new URL(url, import.meta.url);
      u.searchParams.set("__velta_retry", String(n));
      return retryImport(u.href);
    };
    return Promise.resolve().then(run).catch((err) => {
      if (n >= retries || !isDynamicImportFetchError(err)) throw err;
      return wait(delayMs * (n + 1)).then(() => attempt(n + 1));
    });
  };
  return attempt(0);
}
