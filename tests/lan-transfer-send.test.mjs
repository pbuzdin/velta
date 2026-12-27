import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runLanConfirmSend, lanBannerModel, lanNearbySummary } from "../app/js/lan-transfer-send.js";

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

test("LAN banner model keeps the code visible after local confirm and never auto-closes on done", () => {
  for (const phase of ["confirm", "waiting-peer", "sending"]) {
    const m = lanBannerModel(phase, { name: "Pixel" });
    assert.equal(m.keepCode, true, `${phase} must keep the 6-digit code on screen`);
    assert.ok(m.text.length > 15, `${phase} banner text is informative`);
  }
  const wp = lanBannerModel("waiting-peer", { name: "Pixel" });
  assert.ok(wp.text.includes("Pixel") && !wp.text.includes("{name}"), wp.text);
  assert.equal(wp.confirmEnabled, false);
  const done = lanBannerModel("done");
  assert.equal(done.tone, "ok");
  assert.equal(done.doneAction, "close");
  assert.equal(done.showDone, true);
  const err = lanBannerModel("error", { message: "link lost" });
  assert.equal(err.tone, "err");
  assert.equal(err.doneAction, "reset");
  assert.ok(err.text.includes("link lost"));
});

test("nearby summary prompts to run vel-ta receiver without awkward wording".replace("vel-ta", "velta"), () => {
  assert.ok(lanNearbySummary(0).includes("velta receive"));
  assert.notEqual(lanNearbySummary(0), lanNearbySummary(2));
});

test("app.js renders an always-visible nearby section with Rescan and a persistent aria-live banner", () => {
  const src = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(src, /data-lan-banner role="status" aria-live="polite"/);
  assert.match(src, /data-lan-rescan/);
  assert.doesNotMatch(src, /lanBox\.hidden\s*=\s*true/);
  const lanSlice = src.slice(src.indexOf("/* -- nearby LAN receivers"), src.indexOf('panes.device.querySelector("[data-recv]")'));
  assert.doesNotMatch(lanSlice, /toast\(t\("Profile sent"\)\)/);
  assert.match(src, /lanBannerModel\(/);
  assert.match(src, /lanNearbySummary\(/);
});
