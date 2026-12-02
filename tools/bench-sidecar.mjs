#!/usr/bin/env node
// bench-sidecar.mjs — A/B the rpc-shim sidecar CPU cost (profile changes).
// Drives one velta-rpc-server exe over its stdio JSON-lines session:
// add_account → import_backup (fixture, runs migrations + VLTA re-seal) →
// read phases (chatlist, items, message window, per-message decrypt).
// Usage: node tools/bench-sidecar.mjs <exe> <accountsDir> [backupTar]
// Env:   VELTA_DB_KEY=x'<64 hex>' to bench the keyed (VLTA) path like the app.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const [exe, accountsDirArg, backupArg] = process.argv.slice(2);
if (!exe || !accountsDirArg) {
  console.error("usage: node tools/bench-sidecar.mjs <exe> <accountsDir> [backupTar]");
  process.exit(1);
}
const BACKUP = backupArg || path.resolve("core/test-data/core-1.86.0-backup.tar");

const accountsDir = path.resolve(accountsDirArg);
const child = spawn(exe, [], {
  env: { ...process.env, VELTA_ACCOUNTS_DIR: accountsDir },
  stdio: ["pipe", "pipe", "inherit"],
});

let nextId = 1;
const pending = new Map();
let buf = "";
child.stdout.on("data", (d) => {
  buf += d.toString();
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id != null && pending.has(msg.id)) {
      const { resolve, reject, method } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${method}: ${JSON.stringify(msg.error)}`));
      else resolve(msg.result);
    }
  }
});

function call(method, ...params) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, method });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}

const timings = [];
async function phase(name, fn) {
  const t0 = process.hrtime.bigint();
  const out = await fn();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  timings.push({ name, ms });
  console.log(`${name}: ${ms.toFixed(1)} ms`);
  return out;
}

const ROUNDS = 3;
try {
  await phase("get_system_info", () => call("get_system_info"));
  const accountId = await phase("add_account", () => call("add_account"));
  await phase("import_backup", () => call("import_backup", accountId, BACKUP, null));

  let entries = [];
  let items = [];
  for (let r = 0; r < ROUNDS; r++) {
    entries = await phase(`get_chatlist_entries[${r}]`, () =>
      call("get_chatlist_entries", accountId, null, null, null));
    items = await phase(`get_chatlist_items_by_entries[${r}]`, () =>
      call("get_chatlist_items_by_entries", accountId, entries));
  }
  // Seed a real working set: the fixture backup is tiny (3 chats, no rows),
  // so device messages stand in for a lived-in database.
  const SEED = 400;
  const seeded = await phase(`seed ${SEED} device messages`, async () => {
    const ids = [];
    for (let i = 0; i < SEED; i++)
      ids.push(await call("add_device_message", accountId, `velta-perf-${i}`, { text: `bench ${"x".repeat(180)} ${i}` }));
    return ids.filter((n) => Number.isInteger(n));
  });
  let chatId = null;
  let msgIds = seeded.slice(0, 200);
  if (seeded.length) {
    const first = await call("get_message", accountId, seeded[0]);
    chatId = first.chatId;
  } else {
    const vals = Object.values(items);
    const best = vals.filter((e) => e?.lastMessage).sort((a, b) => (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0))[0];
    chatId = best?.id ?? entries[0];
  }
  let window = [];
  for (let r = 0; r < ROUNDS; r++) {
    window = await phase(`get_message_list_items[${r}]`, () =>
      call("get_message_list_items", accountId, chatId, false, true));
  }
  for (let r = 0; r < ROUNDS; r++) {
    await phase(`get_message x${msgIds.length}[${r}]`, async () => {
      for (const id of msgIds) await call("get_message", accountId, id);
    });
  }
  const msgPhases = timings.filter((t) => t.name.startsWith("get_message x"));
  const msgTotal = msgPhases.reduce((a, t) => a + t.ms, 0);
  console.log(`get_message amortized: ${(msgTotal / (msgIds.length * ROUNDS)).toFixed(3)} ms/msg`);

  // Crypto-heavy leg: blob writes are VLTA-sealed under VELTA_DB_KEY, and a
  // passphrase export encrypts the whole backup — this is the #551 path.
  const blobs = [];
  for (let i = 0; i < 4; i++) {
    const p = path.join(tmpdir(), `velta-perf-blob-${process.pid}-${i}.bin`);
    writeFileSync(p, randomBytes(2 * 1024 * 1024));
    blobs.push(p);
  }
  for (let i = 0; i < blobs.length; i++) {
    await phase(`attach 2 MiB blob[${i}]`, () =>
      call("add_device_message", accountId, `velta-perf-blob-${i}`, { file: blobs[i], filename: `blob-${i}.bin` }));
  }
  const exportPath = path.join(tmpdir(), `velta-perf-export-${process.pid}.tar`);
  for (let r = 0; r < 2; r++) {
    await phase(`export_backup (passphrase)[${r}]`, () =>
      call("export_backup", accountId, exportPath, "bench-passphrase"));
  }
  rmSync(exportPath, { force: true });
  for (const p of blobs) rmSync(p, { force: true });
  console.log(JSON.stringify({ exe: path.basename(exe), accountId, chats: entries.length, chatId, msgIds: msgIds.length, timings }));
} catch (e) {
  console.error("bench FAILED:", e.message);
  process.exitCode = 1;
} finally {
  child.kill();
  await new Promise((r) => child.once("exit", r));
  try { rmSync(accountsDir, { recursive: true, force: true }); } catch {}
}
