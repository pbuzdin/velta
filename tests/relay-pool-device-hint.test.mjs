import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fr from "../app/locales/fr.json" with { type: "json" };
import ru from "../app/locales/ru.json" with { type: "json" };

const HINT =
  "Keep at most 2 relays active and hold extra relays in standby with automatic failover and periodic keepalive sweeps. Pool choices stay on this device and do not sync — each device can have different active relays.";
const OLD_HINT =
  "Keep at most 2 relays active and hold extra relays in standby with automatic failover and periodic keepalive sweeps. Applies to this device.";

const appJs = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
const kmpUi = readFileSync(
  new URL("../velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/App.kt", import.meta.url),
  "utf8",
);

test("web Relays modal and KMP SmartRelayPoolRow show the louder non-sync pool hint", () => {
  assert.ok(appJs.includes(`t(${JSON.stringify(HINT)})`), "web t() key missing");
  assert.ok(kmpUi.includes(`L.t(${JSON.stringify(HINT)})`), "KMP L.t() key missing");
  assert.match(HINT, /stay on this device and do not sync/);
  assert.ok(!appJs.includes(OLD_HINT));
  assert.ok(!kmpUi.includes(OLD_HINT));
});

test("French and Russian packs carry non-empty translations for the shared hint", () => {
  assert.ok(fr[HINT] && fr[HINT] !== HINT);
  assert.ok(ru[HINT] && ru[HINT] !== HINT);
  assert.match(fr[HINT], /ne se synchronise pas/);
  assert.match(ru[HINT], /не синхронизируется/);
});
