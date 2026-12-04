import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JsonRpcCore } from "../app/js/rpc-core.js";

// #682 (P7) boot hygiene: the boot config sync used to write every managed
// key on every boot AND every drawer rebuild (each set_config is an fsync on
// a phone), and boot read the same keys more than once. syncConfig writes
// only when the value differs; getConfigOnce reads each key once per account
// epoch and shares the result.

function fixture(initial = {}) {
  const core = new JsonRpcCore({});
  core.accountId = 1;
  const store = { ...initial };
  const calls = [];
  core._call = async (method, _account, key, value) => {
    calls.push({ method, key, value });
    if (method === "get_config") return store[key] ?? null;
    if (method === "set_config") {
      if (value === null) delete store[key];
      else store[key] = value;
      return null;
    }
    throw new Error(`Unexpected RPC: ${method}`);
  };
  const count = (method, key) => calls.filter(c => c.method === method && (key === undefined || c.key === key)).length;
  return { core, store, calls, count };
}

// The keys rebuildDrawer syncs on every boot / drawer rebuild.
const BOOT_KEYS = [
  ["media_quality", "0"],
  ["download_limit", "204800"],
  ["mdns_enabled", "1"],
  ["ui.velta.client_marker", "1"],
  ["ui.velta.fetch_newest_first", "1"],
];

async function bootSync(core) {
  await Promise.all(BOOT_KEYS.map(([k, v]) => core.syncConfig(k, v)));
}

test("unchanged values produce zero set_config writes across repeated boot syncs", async () => {
  const { core, count } = fixture(Object.fromEntries(BOOT_KEYS));
  // Boot calls rebuildDrawer several times (boot, proxy status, ws status).
  await bootSync(core);
  await bootSync(core);
  await bootSync(core);
  for (const [k] of BOOT_KEYS) {
    assert.equal(count("set_config", k), 0, `${k}: no write when unchanged`);
    assert.equal(count("get_config", k), 1, `${k}: exactly one read per boot`);
  }
});

test("a changed value is written exactly once, then never again", async () => {
  const { core, store, count } = fixture({ media_quality: "1" }); // differs from "0"
  await bootSync(core);
  assert.equal(count("set_config", "media_quality"), 1);
  assert.equal(store.media_quality, "0");
  // Unset keys are written once (core default null !== the managed value)…
  for (const [k] of BOOT_KEYS.slice(1)) assert.equal(count("set_config", k), 1, k);
  // …and the repeats (drawer rebuilds) write nothing.
  await bootSync(core);
  await bootSync(core);
  for (const [k] of BOOT_KEYS) assert.equal(count("set_config", k), 1, `${k}: at most one write per boot`);
});

test("getConfigOnce shares one read between concurrent and later callers", async () => {
  const { core, count } = fixture({ autorelay: "0" });
  const [a, b] = await Promise.all([core.getConfigOnce("autorelay"), core.getConfigOnce("autorelay")]);
  assert.equal(a, "0");
  assert.equal(b, "0");
  assert.equal(await core.getConfigOnce("autorelay"), "0");
  assert.equal(count("get_config", "autorelay"), 1);
});

test("setConfig keeps the once-cache honest: no stale read, no rewrite", async () => {
  const { core, count } = fixture({});
  await core.getConfigOnce("mdns_enabled"); // null
  await core.setConfig("mdns_enabled", "1"); // e.g. the drawer switch
  assert.equal(await core.getConfigOnce("mdns_enabled"), "1");
  assert.equal(await core.syncConfig("mdns_enabled", "1"), false, "already current — no fsync");
  assert.equal(count("set_config", "mdns_enabled"), 1);
});

test("a failed read is not pinned in the cache", async () => {
  const { core, calls, count } = fixture({});
  let fail = true;
  const inner = core._call;
  core._call = async (...args) => {
    if (fail && args[0] === "get_config") {
      calls.push({ method: args[0], key: args[2] });
      throw new Error("core busy");
    }
    return inner(...args);
  };
  await assert.rejects(core.getConfigOnce("autorelay"), /core busy/);
  fail = false;
  assert.equal(await core.getConfigOnce("autorelay"), null);
  assert.equal(count("get_config", "autorelay"), 2);
});

test("an account switch re-reads instead of serving the old account's values", async () => {
  const { core, count } = fixture({ media_quality: "0" });
  assert.equal(await core.getConfigOnce("media_quality"), "0");
  core.accountId = 2;
  core.accountEpoch++;
  assert.equal(await core.getConfigOnce("media_quality"), "0");
  assert.equal(count("get_config", "media_quality"), 2);
});

test("migrateAutorelayDefault reads autorelay through the deduped path", async () => {
  const { core, count } = fixture({ autorelay: "1" });
  globalThis.localStorage = {
    getItem: () => null,
    setItem: () => {},
  };
  try {
    assert.equal(await core.migrateAutorelayDefault(), true);
  } finally {
    delete globalThis.localStorage;
  }
  assert.equal(count("get_config", "autorelay"), 1);
  assert.equal(count("set_config", "autorelay"), 1);
});

test("mock core carries the getConfigOnce/syncConfig counterparts (AGENTS.md KEEP rule)", () => {
  const mock = readFileSync(new URL("../app/js/mock-core.js", import.meta.url), "utf8");
  assert.match(mock, /async getConfigOnce\(key\)/);
  assert.match(mock, /async syncConfig\(key, value\)/);
});

test("app.js boot sync is write-elided and non-critical boot RPCs are deferred", () => {
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  // The four managed keys go through syncConfig, not raw setConfig chains.
  for (const k of ["media_quality", "download_limit", "mdns_enabled", "ui.velta.client_marker", "ui.velta.fetch_newest_first"]) {
    assert.match(app, new RegExp(`core\\.syncConfig\\?\\.\\("${k.replace(/\\/g, "\\\\").replace(/\./g, "\\.")}"`));
  }
  assert.doesNotMatch(app, /core\.setConfig\?\.\("media_quality", savedMq\)/);
  // Boot relay refresh, system info, contact sweep and the self vCard wait
  // for an idle slot.
  assert.match(app, /deferIdle\(\(\) => refreshRelayStatus\(\)\)/);
  assert.match(app, /deferIdle\(\(\) => core\.getSystemInfo\?\.\(\)/);
  assert.match(app, /deferIdle\(\(\) => ensureContactBots\(\)\)/);
  assert.match(app, /await idlePromise\(\);\s*\n\s*return fingerprintFromVcard\(await core\.makeVcard\(\[1\]\)\)/);
});
