// #795 phase 1: the Velta PWA uses a local WebSocket proxy on the same
// device. Covers loopback URL parsing, relay storage and active selection,
// invite/device keys per host:port, the PWA CSP build output, Test result
// mapping, and the standalone tools/local-ws-proxy.py (loopback only,
// invite required).
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  activeWsRelay, addWsRelay, canonicalLocalRelay, editWsRelay, isLocalRelay, listWsRelays,
  loopbackPermissionState, mapRelayTestResult, normalizeRelayId, relayAuthKey, removeWsRelay,
  setWsRelayToken, useWsRelay, wsProxyDevice, wsProxyToken, wsProxyUrl, wsProtocolsFor, wsRelayToken,
} from "../app/js/ws-relays.js";
import { installWsLinkPwa, parseWsLink } from "../app/js/ws-transport.js";
import { relayTestMessage } from "../app/js/ws-relays-modal.js";

const root = fileURLToPath(new URL("..", import.meta.url));

function store(proxy = "wss://relay.example.org") {
  const m = new Map();
  globalThis.localStorage = {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
  };
  globalThis.window = { VELTA_PWA: { wsProxyUrl: proxy } };
  globalThis.location = { hostname: "velta.example" };
}

test("loopback ws:// URLs are canonical and keep their port", () => {
  assert.equal(canonicalLocalRelay("ws://127.0.0.1:8641"), "ws://127.0.0.1:8641");
  assert.equal(canonicalLocalRelay(" WS://LocalHost:8641/ "), "ws://localhost:8641");
  assert.equal(canonicalLocalRelay("ws://[::1]:8641"), "ws://[::1]:8641");
  assert.equal(canonicalLocalRelay("ws://127.0.0.2:9000"), "ws://127.0.0.2:9000");
  assert.equal(canonicalLocalRelay("ws://localhost"), "ws://localhost");
  assert.equal(canonicalLocalRelay("ws://localhost:80"), "ws://localhost");
  assert.equal(canonicalLocalRelay("127.0.0.1:8641"), "ws://127.0.0.1:8641");
  assert.equal(canonicalLocalRelay("localhost:8641"), "ws://localhost:8641");
  assert.equal(canonicalLocalRelay("[::1]:8641"), "ws://[::1]:8641");
});

test("non-loopback ws:// and junk are rejected", () => {
  for (const bad of ["ws://proxy.example.org", "ws://proxy.example.org:8641", "ws://192.168.1.10:8641",
    "ws://10.0.0.1:1", "ws://[fe80::1]:1", "wss://127.0.0.1:8641", "http://localhost:8641",
    "ws://localhost:0", "ws://localhost:70000", "ws://localhost:abc", "ws://user@localhost:1",
    "ws://localhost:1/?t=x", "ws://localhost:1/#x", "localhost", "127.0.0.1", "relay.example.org"]) {
    assert.equal(canonicalLocalRelay(bad), null, bad);
  }
  assert.equal(normalizeRelayId("ws://proxy.example.org"), null, "explicit non-loopback ws:// is not downgraded to a host");
  assert.equal(normalizeRelayId("relay.example.org"), "relay.example.org");
  assert.equal(normalizeRelayId("https://Nine.TestRun.org/new"), "nine.testrun.org");
});

test("a local proxy is stored with scheme and port, listed and selectable", () => {
  store();
  assert.equal(addWsRelay("ws://127.0.0.1:8641"), "ws://127.0.0.1:8641");
  assert.equal(addWsRelay("localhost:9000"), "ws://localhost:9000");
  assert.equal(addWsRelay("ws://proxy.example.org"), null);
  assert.deepEqual(listWsRelays(), ["relay.example.org", "ws://127.0.0.1:8641", "ws://localhost:9000"]);
  assert.equal(wsProxyUrl(), "wss://relay.example.org");
  assert.equal(useWsRelay("ws://127.0.0.1:8641"), true);
  assert.equal(activeWsRelay(), "ws://127.0.0.1:8641");
  assert.equal(wsProxyUrl(), "ws://127.0.0.1:8641");
  // Survives a reload (stored list re-read).
  assert.deepEqual(JSON.parse(localStorage.getItem("velta-ws-relays")), listWsRelays());
  assert.equal(useWsRelay("ws://localhost:9000"), true);
  assert.equal(wsProxyUrl(), "ws://localhost:9000");
  assert.equal(useWsRelay("relay.example.org"), true);
  assert.equal(wsProxyUrl(), "wss://relay.example.org");
});

test("editing and removing local proxies keeps the active choice consistent", () => {
  store();
  addWsRelay("ws://127.0.0.1:8641");
  useWsRelay("ws://127.0.0.1:8641");
  assert.equal(editWsRelay("ws://127.0.0.1:8641", "ws://[::1]:8642"), "ws://[::1]:8642");
  assert.equal(activeWsRelay(), "ws://[::1]:8642");
  assert.equal(wsProxyUrl(), "ws://[::1]:8642");
  assert.equal(editWsRelay("ws://[::1]:8642", "ws://evil.example.org:1"), null);
  assert.equal(removeWsRelay("ws://[::1]:8642"), true);
  assert.equal(wsProxyUrl(), "wss://relay.example.org");
});

test("older stored lists of bare hosts still load unchanged", () => {
  store();
  localStorage.setItem("velta-ws-relays", JSON.stringify(["relay.example.org", "other.example.org", "localhost"]));
  localStorage.setItem("velta-ws-relay", "other.example.org");
  assert.deepEqual(listWsRelays(), ["relay.example.org", "other.example.org"]);
  assert.equal(wsProxyUrl(), "wss://other.example.org");
});

test("invites and device ids of local proxies are keyed by host:port", () => {
  store();
  assert.equal(relayAuthKey("ws://127.0.0.1:8641"), "127.0.0.1:8641");
  assert.equal(relayAuthKey("ws://[::1]:8641"), "[::1]:8641");
  assert.equal(relayAuthKey("ws://localhost"), "localhost:80");
  assert.equal(relayAuthKey("relay.example.org"), "relay.example.org");
  addWsRelay("127.0.0.1");
  addWsRelay("ws://127.0.0.1:8641");
  addWsRelay("ws://127.0.0.1:9000");
  setWsRelayToken("127.0.0.1", "remote.token");
  setWsRelayToken("ws://127.0.0.1:8641", "local8641.token");
  setWsRelayToken("ws://127.0.0.1:9000", "local9000.token");
  assert.equal(wsRelayToken("127.0.0.1"), "remote.token");
  useWsRelay("ws://127.0.0.1:8641");
  assert.equal(wsProxyToken(), "local8641.token");
  const dev1 = wsProxyDevice();
  assert.match(dev1, /^[A-Za-z0-9_-]{16,64}$/);
  assert.deepEqual(wsProtocolsFor(wsProxyUrl()), ["velta.v1", "tok.local8641.token", `dev.${dev1}`]);
  useWsRelay("ws://127.0.0.1:9000");
  assert.equal(wsProxyToken(), "local9000.token");
  assert.notEqual(wsProxyDevice(), dev1);
  useWsRelay("127.0.0.1");
  assert.equal(wsProxyUrl(), "wss://127.0.0.1");
  assert.equal(wsProxyToken(), "remote.token");
});

test("a velta://ws invite link for a local proxy installs it with its token", () => {
  store();
  const tok = "eyJ2IjoxLCJpIjoiYWFhMTExIn0." + "a".repeat(43);
  const parsed = parseWsLink(`velta://ws?u=${encodeURIComponent("ws://127.0.0.1:8641")}&t=${tok}`);
  assert.equal(parsed.url, "ws://127.0.0.1:8641");
  assert.equal(installWsLinkPwa(parsed), "ws://127.0.0.1:8641");
  assert.equal(wsProxyUrl(), "ws://127.0.0.1:8641");
  assert.equal(wsProxyToken(), tok);
  assert.equal(isLocalRelay(activeWsRelay()), true);
});

test("Test results map to distinct states", () => {
  assert.equal(mapRelayTestResult({ answered: true, opened: true }), "ok");
  assert.equal(mapRelayTestResult({ opened: true }), "bad-answer");
  assert.equal(mapRelayTestResult({ permission: "denied" }), "permission-denied");
  assert.equal(mapRelayTestResult({ timedOut: true }), "timeout");
  assert.equal(mapRelayTestResult({ permission: "unsupported" }), "unreachable");
  assert.equal(mapRelayTestResult({ permission: "prompt", timedOut: true }), "timeout");
  assert.equal(mapRelayTestResult({ answered: true, permission: "denied" }), "ok");
  const states = ["ok", "permission-denied", "timeout", "bad-answer", "unreachable"];
  const msgs = states.map(relayTestMessage);
  assert.equal(new Set(msgs).size, states.length, "each state has its own message");
});

test("loopback permission query is a no-op where unsupported", async () => {
  assert.equal(await loopbackPermissionState({}), "unsupported");
  assert.equal(await loopbackPermissionState({ permissions: { query: async () => { throw new TypeError("unknown"); } } }), "unsupported");
  assert.equal(await loopbackPermissionState({ permissions: { query: async (d) => ({ state: d.name === "loopback-network" ? "prompt" : "granted" }) } }), "prompt");
  assert.equal(await loopbackPermissionState({ permissions: { query: async () => ({ state: "denied" }) } }), "denied");
});

test("PWA build CSP allows loopback ws:// only", { timeout: 120000 }, () => {
  const wasm = join(root, "build/wasm-dist");
  if (!existsSync(join(wasm, "velta_wasm.js"))) return; // no wasm dist in this checkout
  const out = mkdtempSync(join(tmpdir(), "velta-pwa-csp-"));
  const r = spawnSync(process.execPath, [join(root, "scripts/build-pwa.mjs"), "--out", out], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const html = readFileSync(join(out, "index.html"), "utf8");
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  const connect = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src ")).split(/\s+/).slice(1);
  for (const src of ["ws://127.0.0.1:*", "ws://localhost:*", "ws://[::1]:*", "wss:", "https:"]) assert.ok(connect.includes(src), src);
  assert.ok(!connect.includes("ws:"), "no blanket ws:");
  assert.ok(!connect.some((s) => s.startsWith("ws://") && !/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\*$/.test(s)), connect.join(" "));
});

// ---- standalone local proxy ----
const tool = join(root, "tools/local-ws-proxy.py");
const python = [["python3"], ["python"], ["py", "-3"]].find(
  cmd => spawnSync(cmd[0], [...cmd.slice(1), "--version"], { encoding: "utf8" }).status === 0,
);
const pyRun = (args) => spawnSync(python[0], [...python.slice(1), ...args], { encoding: "utf8" });
const hasWs = !!python && pyRun(["-c", "import websockets"]).status === 0;

test("local proxy requires --allow and documents loopback-only listen", { skip: !python && "python missing" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "velta-lwp-"));
  const r = pyRun([tool, "--state-dir", dir]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /--allow/);
  const h = pyRun([tool, "--help"]);
  assert.equal(h.status, 0);
  assert.match(h.stdout, /127\.0\.0\.1 only/);
});

test("local proxy refuses Windows cleanly before touching bridge/fcntl", { skip: !python && "python missing" }, () => {
  const base = mkdtempSync(join(tmpdir(), "velta-lwp-win-"));
  const stateDir = join(base, "state");
  const code = [
    "import importlib.util, sys",
    "sys.platform = 'win32'",
    "spec = importlib.util.spec_from_file_location('lwp', sys.argv[1])",
    "m = importlib.util.module_from_spec(spec)",
    "spec.loader.exec_module(m)",
    "raise SystemExit(m.main(['serve', '--allow', 'mail.example.org', '--state-dir', sys.argv[2]]))",
  ].join("\n");
  const r = pyRun(["-c", code, tool, stateDir]);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /Unix/);
  assert.ok(!r.stderr.includes("Traceback"), r.stderr);
  assert.ok(!existsSync(join(stateDir, "uses.json")), "bridge never started on unsupported host");
});

test("local proxy listens on 127.0.0.1 and requires an invite", { skip: (!hasWs && "python websockets missing") || (process.platform === "win32" && "bridge requires fcntl (unix)"), timeout: 30000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "velta-lwp-"));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const p = spawn(python[0], [...python.slice(1), tool, "--port", String(port), "--allow", "localhost.example.org", "--state-dir", dir]);
  let log = "";
  p.stdout.on("data", (d) => { log += d; });
  try {
    for (let i = 0; i < 100 && !log.includes("Ctrl+C"); i++) await new Promise((r) => setTimeout(r, 50));
    const link = /velta:\/\/ws\?\S+/.exec(log)?.[0];
    assert.ok(link, log);
    const parsed = parseWsLink(link);
    assert.equal(parsed.url, `ws://127.0.0.1:${port}`);
    assert.equal(statSync(join(dir, "secret")).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);

    const probe = (protos) => new Promise((resolve) => {
      const ws = protos ? new WebSocket(`ws://127.0.0.1:${port}/dns/localhost.example.org`, protos) : new WebSocket(`ws://127.0.0.1:${port}/dns/localhost.example.org`);
      ws.onmessage = (ev) => { resolve({ ok: true, data: JSON.parse(ev.data) }); ws.close(); };
      ws.onerror = () => resolve({ ok: false });
    });
    assert.equal((await probe(null)).ok, false, "no invite refused");
    assert.equal((await probe(["velta.v1", "tok.bogus.token"])).ok, false, "bad invite refused");
    const good = await probe(["velta.v1", `tok.${parsed.token}`, "dev.abcdefghijklmnop"]);
    assert.equal(good.ok, true);
    assert.ok(Array.isArray(good.data));
    const st = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(st.status, 401, "plain HTTP without invite is refused too");

    const l = pyRun([tool, "invite", "--list", "--state-dir", dir]);
    const id = /([0-9a-f]{12})\t/.exec(l.stdout)[1];
    pyRun([tool, "invite", "--revoke", id, "--state-dir", dir]);
    await new Promise((r) => setTimeout(r, 2300));
    assert.equal((await probe(["velta.v1", `tok.${parsed.token}`])).ok, false, "revoked invite refused");
  } finally {
    p.kill();
  }
});
