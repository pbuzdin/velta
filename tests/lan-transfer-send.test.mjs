import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runLanConfirmSend } from "../app/js/lan-transfer-send.js";

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test("closing the sheet or switching account while confirm is pending never sends the profile", async () => {
  for (const reason of ["closed", "account"]) {
    const pending = deferred();
    const sent = [];
    const calls = [];
    let active = true;
    const done = runLanConfirmSend({
      invoke: (cmd) => {
        calls.push(cmd);
        return cmd === "transfer_lan_confirm" ? pending.promise : Promise.resolve(null);
      },
      sendBackup: async (qr) => { sent.push(qr); },
      isActive: () => active,
    });
    await Promise.resolve();
    assert.deepEqual(sent, []);
    active = false; // modal close or account epoch change
    pending.resolve("DCACCEPT1:secret");
    assert.equal(await done, false, `${reason}: result marked stale`);
    assert.deepEqual(sent, [], `${reason}: sendBackup must never run`);
    assert.ok(calls.includes("transfer_lan_cancel"));
  }
});

test("an active confirm sends the QR once", async () => {
  const sent = [];
  const ok = await runLanConfirmSend({
    invoke: async () => "DCACCEPT1:ok",
    sendBackup: async (qr) => { sent.push(qr); },
    isActive: () => true,
  });
  assert.equal(ok, true);
  assert.deepEqual(sent, ["DCACCEPT1:ok"]);
});

test("app.js wires the close/epoch guard around LAN confirm and connect", () => {
  const src = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(src, /runLanConfirmSend\(\{/);
  assert.match(src, /if \(seq !== lanSeq \|\| modalClosed \|\| !accountIsCurrent\(epoch\)\) return;/);
});
