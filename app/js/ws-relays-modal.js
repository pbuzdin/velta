// PWA websocket relays settings modal. Loaded on first open (app.js).
import { escapeHtml } from "./format.js";
import { t } from "./i18n.js";
import {
  activeWsRelay, addWsRelay, editWsRelay, isLocalRelay, listWsRelays, loopbackPermissionState,
  removeWsRelay, testWsRelay, useWsRelay, wsProxyUrl,
} from "./ws-relays.js";

/** User-facing text for a testWsRelay() result state. */
export function relayTestMessage(state) {
  switch (state) {
    case "ok": return t("Works: the relay answered.");
    case "permission-denied": return t("The browser blocked access to this device's local network. Allow it for this site in the browser's site settings, then test again.");
    case "timeout": return t("Timed out: the relay did not answer in time.");
    case "bad-answer": return t("Connected, but this is not a Velta WebSocket proxy.");
    default: return t("Unreachable: nothing answered at this address. For a local proxy, check that it is running on this device.");
  }
}

const LOCAL_NOTE = "Local proxies on this device use ws://127.0.0.1:PORT, ws://localhost:PORT or ws://[::1]:PORT.";
const LOCAL_PERMISSION_NOTE = "The browser may ask to allow access to this device's local network before it connects to a local proxy.";

export async function showWsRelaysModal() {
  const { showModal, toast } = await import("./ui.js");
  const body = document.createElement("div");
  body.className = "ws-relays";
  body.innerHTML = `
    <p class="ws-relays-intro">${escapeHtml(t("Mail in this browser tunnels through the relay marked in use. Switching reloads the page."))}</p>
    <div class="modal-list" data-relay-list></div>
    <form data-relay-form class="ws-relays-form">
      <input class="text-field" data-relay-input required placeholder="relay.example.org" autocomplete="off" inputmode="url" autocapitalize="none" spellcheck="false" aria-label="${escapeHtml(t("Relay domain or local proxy address"))}">
      <button type="submit" class="btn-text" data-relay-save>${escapeHtml(t("Add"))}</button>
    </form>
    <p class="ws-relays-hint">${escapeHtml(t(LOCAL_NOTE))}</p>
    <p class="ws-relays-hint" data-relay-permission hidden>${escapeHtml(t(LOCAL_PERMISSION_NOTE))}</p>`;
  const listEl = body.querySelector("[data-relay-list]");
  const input = body.querySelector("[data-relay-input]");
  const saveBtn = body.querySelector("[data-relay-save]");
  const permNote = body.querySelector("[data-relay-permission]");
  let editing = null;
  let permAsked = false;
  const results = new Map();

  const changed = (before, fn) => {
    const result = fn();
    if (result && wsProxyUrl() !== before) {
      toast(t("Relay changed, reloading"));
      setTimeout(() => location.reload(), 400);
    }
    return result;
  };

  // Ask for local network access from this click, before the page reloads
  // and the worker opens its sockets to the local proxy. The test connection
  // is what makes the browser show its prompt; unsupported browsers skip it.
  const prepareLocal = async (id) => {
    if (!isLocalRelay(id)) return true;
    const state = await loopbackPermissionState();
    if (state === "unsupported" || state === "granted") return true;
    if (state === "denied") { toast(relayTestMessage("permission-denied"), 6000); return false; }
    permAsked = true;
    permNote.hidden = false;
    await testWsRelay(id, { timeoutMs: 15000 });
    const after = await loopbackPermissionState();
    if (after === "denied") { toast(relayTestMessage("permission-denied"), 6000); return false; }
    if (after === "prompt") { toast(relayTestMessage("timeout"), 6000); return false; }
    return true;
  };

  const render = () => {
    listEl.replaceChildren();
    const active = activeWsRelay();
    const relays = listWsRelays();
    permNote.hidden = !relays.some(isLocalRelay) || !permAsked;
    for (const host of relays) {
      const item = document.createElement("div");
      item.className = "info-row ws-relay-row";
      const local = isLocalRelay(host);
      item.innerHTML = `<span class="v ws-relay-name">${escapeHtml(host)}${local ? ` <span class="ws-relay-tag">${escapeHtml(t("local"))}</span>` : ""}${host === active ? ` <span class="ws-relay-active">(${escapeHtml(t("in use"))})</span>` : ""}</span>`;
      if (host === active) item.setAttribute("aria-current", "true");
      const actions = document.createElement("span");
      actions.className = "ws-relay-actions";
      const btn = (label, click) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "btn-text";
        b.textContent = label;
        b.addEventListener("click", click);
        actions.appendChild(b);
        return b;
      };
      const status = document.createElement("div");
      status.className = "ws-relay-status";
      status.setAttribute("role", "status");
      const showResult = (state) => {
        status.textContent = relayTestMessage(state);
        status.classList.toggle("is-ok", state === "ok");
        status.classList.toggle("is-bad", state !== "ok");
      };
      const testBtn = btn(t("Test"), async () => {
        testBtn.disabled = true;
        status.classList.remove("is-ok", "is-bad");
        if (local && (await loopbackPermissionState()) === "prompt") {
          permAsked = true;
          permNote.hidden = false;
        }
        status.textContent = t("Testing…");
        let state;
        try { state = await testWsRelay(host); } catch { state = "unreachable"; }
        results.set(host, state);
        testBtn.disabled = false;
        if (status.isConnected) showResult(state);
      });
      if (host !== active) {
        const useBtn = btn(t("Use"), async () => {
          useBtn.disabled = true;
          try {
            if (!(await prepareLocal(host))) return;
            const before = wsProxyUrl();
            changed(before, () => useWsRelay(host));
          } finally {
            useBtn.disabled = false;
            render();
          }
        });
      }
      btn(t("Edit"), () => {
        editing = host;
        input.value = host;
        saveBtn.textContent = t("Save");
        input.focus();
      });
      if (relays.length > 1) {
        btn(t("Remove"), () => {
          changed(wsProxyUrl(), () => removeWsRelay(host));
          results.delete(host);
          if (editing === host) { editing = null; saveBtn.textContent = t("Add"); input.value = ""; }
          render();
        });
      }
      item.appendChild(actions);
      if (results.has(host)) showResult(results.get(host));
      item.appendChild(status);
      listEl.appendChild(item);
    }
  };
  render();
  showModal({ title: "WebSocket relays", body });
  body.querySelector("[data-relay-form]").addEventListener("submit", async (e) => {
    e.preventDefault();
    const before = wsProxyUrl();
    if (editing) {
      const from = editing;
      const next = editWsRelay(from, input.value);
      editing = null;
      saveBtn.textContent = t("Add");
      if (!next) { toast(t("Enter a different domain, or a local proxy such as ws://127.0.0.1:8641")); return; }
      input.value = "";
      if (wsProxyUrl() !== before) {
        if (!(await prepareLocal(next))) { render(); return; }
        toast(t("Relay changed, reloading"));
        setTimeout(() => location.reload(), 400);
        return;
      }
      render();
      return;
    }
    const host = addWsRelay(input.value);
    if (!host) { toast(t("Enter a domain, or a local proxy such as ws://127.0.0.1:8641")); return; }
    input.value = "";
    // A newly added local proxy that becomes active: ask from this submit click.
    if (isLocalRelay(host) && activeWsRelay() === host && !(await prepareLocal(host))) { render(); return; }
    if (wsProxyUrl() !== before) {
      toast(t("Relay changed, reloading"));
      setTimeout(() => location.reload(), 400);
      return;
    }
    render();
    toast(t("{host} added", { host }));
  });
}
