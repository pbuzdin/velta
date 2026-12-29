import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { tauriInvoke } from "../app/js/tauri.js";
import { lanNearbySummary } from "../app/js/lan-transfer-send.js";

const src = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");

function slice(start, end) {
  const a = src.indexOf(start);
  assert.ok(a >= 0, "missing start: " + start);
  const b = src.indexOf(end, a);
  assert.ok(b > a, "missing end: " + end);
  return src.slice(a, b);
}

// Minimal DOM backed by the attributes present in the rendered markup.
function pane(html = "") {
  const nodes = new Map();
  const root = {
    html,
    hidden: false,
    querySelectorAll() { return []; },
    querySelector(selector) {
      const attr = selector.match(/^\[(data-[a-z-]+)\]$/)?.[1];
      assert.ok(attr, "unsupported selector: " + selector);
      if (!new RegExp("\\s" + attr + "(?=[\\s>=])").test(root.html)) return null;
      if (!nodes.has(selector)) {
        nodes.set(selector, {
          textContent: "", innerHTML: "", hidden: false, disabled: false,
          listeners: {},
          addEventListener(type, fn) { this.listeners[type] = fn; },
          querySelector: (sel) => root.querySelector(sel),
        });
      }
      return nodes.get(selector);
    },
  };
  return root;
}

async function withProfile(native, fn) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const calls = [];
  const timers = new Map();
  let timerCount = 0;
  const received = [];
  const invoke = async (cmd) => {
    calls.push(cmd);
    return cmd === "transfer_lan_scan_start" || cmd === "transfer_lan_scan_poll"
      ? [{ name: "Phone" }] : [];
  };
  const window = { VELTA_PWA: { wasmCore: true } };
  if (native) window.__TAURI__ = { core: { invoke } };
  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true });
  try {
    const device = pane();
    const tabs = pane();
    tabs.classList = { contains: () => false };
    const context = vm.createContext({
      window, tauriInvoke, lanNearbySummary,
      t: (s) => s,
      escapeHtml: (s) => s,
      identityBackupAvailable: () => false,
      localStorage: { getItem: () => null },
      state: { account: { configured: true } },
      canImport: false,
      core: { sendBackup() {} },
      panes: { device },
      tabsBox: Object.assign(tabs, {
        listeners: {},
        addEventListener(type, handler) { this.listeners[type] = handler; },
      }),
      accountIsCurrent: () => true,
      epoch: 1,
      showReceiveQr: (value) => received.push(value),
      finishOk() {},
      lock() {},
      setInterval: (callback) => { timers.set(++timerCount, callback); return timerCount; },
      clearInterval: (id) => timers.delete(id),
    });
    const render = (code) => vm.runInContext("\x60" + code + "\x60", context);
    const welcome = pane(render(slice('<div class="splash-actions" data-actions>', '<form class="splash-form" data-form')));
    device.html = render(slice('<div class="pm-pane" data-pane="device"', '<div class="pm-pane" data-pane="export"'));
    tabs.html = render(slice('<div class="pm-tabs" data-tabs>', '<label class="scale-opt"'));
    context.el = welcome;
    context.transferPane = device.querySelector("[data-transfer-pane]");

    const code = slice('  tabsBox.addEventListener("click"', "  /* -- sync only active profile")
      + "\n" + slice("  /* -- nearby LAN receivers", '  panes.device.querySelector("[data-new]")')
      + "\n" + slice('  el.querySelector("[data-recv]")', "  // --- enter local chat ---");
    const lan = vm.runInContext("{\n" + code + "\n; ({ startLanScan, ensureLanPoll, stopLanScan }) }", context);
    const openTab = (name) => context.tabsBox.listeners.click({
      target: { closest: () => ({ dataset: { tab: name }, classList: { toggle() {} } }) },
    });
    await fn({ tabs, welcome, device, calls, timers, received, lan, openTab });
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else delete globalThis.window;
  }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("PWA hides Tauri-only profile transfer controls and keeps the remaining setup actions", async () => {
  await withProfile(false, async ({ tabs, welcome, device, calls, timers, received, lan, openTab }) => {
    assert.doesNotMatch(tabs.html, /data-tab="device"/, "Second device tab hidden when iroh transfer cannot run");
    assert.match(device.html, /^<div class="pm-pane" data-pane="device" hidden>/, "device pane stays hidden");
    for (const view of [welcome, device]) {
      assert.equal(view.querySelector("[data-recv]"), null);
      assert.doesNotMatch(view.html, /Show a QR to receive a profile/);
    }
    assert.ok(welcome.querySelector("[data-create]"));
    assert.ok(welcome.querySelector("[data-second]"));
    assert.ok(welcome.querySelector("[data-restore]"));
    assert.ok(device.querySelector("[data-old]"));
    assert.ok(device.querySelector("[data-new]"));
    assert.ok(device.querySelector("[data-transfer-pane]"));
    for (const attr of ["[data-lan-box]", "[data-lan-hint]", "[data-lan-devices]", "[data-lan-rescan]"]) {
      assert.equal(device.querySelector(attr), null, attr);
    }
    assert.doesNotMatch(device.html, /Send to a nearby device|Looking for nearby receivers|border-top/);

    openTab("device");
    await flush();
    await lan.startLanScan();
    lan.ensureLanPoll();
    assert.equal(timers.size, 0);
    openTab("add");
    lan.stopLanScan();
    assert.deepEqual(calls, []);
    assert.deepEqual(received, []);
  });
});

test("Tauri renders both receive QR buttons and starts and polls nearby LAN discovery", async () => {
  await withProfile(true, async ({ tabs, welcome, device, calls, timers, received, lan, openTab }) => {
    assert.match(tabs.html, /data-tab="device"/, "Second device tab present in Tauri");
    for (const view of [welcome, device]) {
      const button = view.querySelector("[data-recv]");
      assert.ok(button);
      assert.match(view.html, /Show a QR to receive a profile/);
      button.listeners.click();
    }
    assert.equal(received.length, 2);
    assert.ok(device.querySelector("[data-lan-box]"));
    assert.match(device.html, /Send to a nearby device with a 6-digit code/);

    openTab("device");
    await flush();
    assert.deepEqual(calls, ["transfer_lan_scan_start"]);
    assert.equal(timers.size, 1);
    assert.match(device.querySelector("[data-lan-devices]").innerHTML, /Phone/);
    await [...timers.values()][0]();
    assert.deepEqual(calls, ["transfer_lan_scan_start", "transfer_lan_scan_poll"]);

    await device.querySelector("[data-lan-rescan]").listeners.click();
    assert.deepEqual(calls.slice(2), ["transfer_lan_scan_stop", "transfer_lan_scan_start"]);
    assert.equal(timers.size, 1);

    openTab("add");
    assert.equal(timers.size, 0);
    assert.deepEqual(calls.slice(4), ["transfer_lan_scan_stop", "transfer_lan_cancel"]);
    lan.stopLanScan();
  });
});
