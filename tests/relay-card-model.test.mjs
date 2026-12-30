import test from "node:test";
import assert from "node:assert/strict";
import {
  coreScoreToPoolScale,
  cleanRelayAdmin,
  formatRelayQuota,
  classifyRelayError,
  relayCapabilityItems,
  relayCardState,
} from "../app/js/relay-card-model.js";

const base = {
  enabled: true,
  manualDisabled: false,
  poolManaged: true,
  poolActive: false,
  poolPinned: false,
  poolDraining: false,
  poolKeepalive: false,
  isSenderPin: false,
  isVia: false,
  imapState: "ok",
  lastErr: null,
  coreScore: null,
  localKarma: null,
};
const vm = (over = {}) => relayCardState({ ...base, ...over });

test("core score s (milli-units) normalizes to the pool scale with no 10x jump", () => {
  assert.equal(coreScoreToPoolScale(420), 42);
  assert.equal(coreScoreToPoolScale(-180), -18);
  assert.equal(coreScoreToPoolScale(1000), 100);
  assert.equal(coreScoreToPoolScale(-1000), -100);
  assert.equal(coreScoreToPoolScale(NaN), null);

  assert.equal(vm({ coreScore: 420, localKarma: -7 }).score.text, "+42");
  assert.equal(vm({ coreScore: -180, localKarma: 5 }).score.text, "-18");
  assert.equal(vm({ coreScore: null, localKarma: -7 }).score.text, "-7");
  assert.equal(vm({ coreScore: 0, localKarma: 0 }).score, null);
});

test("pool cold standby is never marked user-paused; user pause is unambiguous", () => {
  const cold = vm({ enabled: false, manualDisabled: false, poolManaged: true });
  assert.equal(cold.poolManagedColdStandby, true);
  assert.equal(cold.userPaused, false);
  assert.equal(cold.statusKey, "receiving_ok");
  assert.notEqual(cold.role?.labelKey, "off");
  assert.equal(cold.role?.labelKey, "standby");
  assert.equal(cold.toggleKey, "wake");
  assert.equal(cold.canSetSender, true);

  // User pause (pool manualDisabled or pool disabled with core disabled).
  for (const pausedVm of [
    vm({ enabled: false, manualDisabled: true, lastErr: "timeout" }),
    vm({ enabled: false, manualDisabled: false, poolManaged: false }),
  ]) {
    assert.equal(pausedVm.userPaused, true);
    assert.equal(pausedVm.role, null); // never a pool role chip stacked with paused/off
    assert.equal(pausedVm.statusKey, "paused");
    assert.equal(pausedVm.tone, "muted");
    assert.equal(pausedVm.toggleKey, "resume");
    assert.equal(pausedVm.canSetSender, false);
    assert.equal(pausedVm.error, null); // stale error hidden once user paused the relay
  }

  // Pool disabled but relay enabled in core -> normal controls.
  const poolOffOn = vm({ enabled: true, poolManaged: false });
  assert.equal(poolOffOn.userPaused, false);
  assert.equal(poolOffOn.toggleKey, "pause");
});

test("pool role chips and active labels stay clear; sender pin uses its own pill", () => {
  assert.equal(vm({ poolActive: true }).role.labelKey, "active");
  assert.equal(vm({ poolActive: true, poolPinned: true }).role.labelKey, "kept_active");
  assert.equal(vm({ poolDraining: true }).role.labelKey, "draining");
  assert.equal(vm({ poolKeepalive: true }).role.labelKey, "keepalive");
  assert.equal(vm({ poolManaged: false }).role, null);

  assert.equal(vm({ isSenderPin: true, isVia: true }).statusKey, "sending_now");
  assert.equal(vm({ isSenderPin: true, isVia: false }).statusKey, "default_sender");
  assert.equal(vm({ isSenderPin: true }).canSetSender, false);
  assert.equal(vm({ imapState: "down" }).statusKey, "unreachable");
});

test("SMTP/last error classification strips raw wrappers and surfaces send issue over IMAP ok", () => {
  const inv = classifyRelayError("Send error: permanent: Invalid FROM <a@example.test> for <b@example.test>");
  assert.equal(inv.kind, "invalid_from");
  assert.equal(inv.severe, true);
  assert.equal(inv.detail, "Invalid FROM <a@example.test> for <b@example.test>");

  // Priority: invalid_from wins even with permanent:/timeout substrings.
  assert.equal(classifyRelayError("permanent: Invalid FROM <x> timeout").kind, "invalid_from");

  assert.equal(classifyRelayError("535 authentication failed").kind, "auth");
  assert.equal(classifyRelayError("certificate verify failed").kind, "tls");
  assert.equal(classifyRelayError("Connection timed out").kind, "timeout");
  assert.equal(classifyRelayError("Network is unreachable").kind, "unreachable");
  assert.equal(classifyRelayError("transient: 421 Service unavailable").kind, "temp_reject");
  assert.equal(classifyRelayError("permanent: 550 5.7.1 rejected").kind, "perm_reject");
  assert.equal(classifyRelayError("mystery failure").kind, "other");
  assert.equal(classifyRelayError(""), null);
  assert.equal(classifyRelayError(null), null);

  const severeCard = vm({ lastErr: "Send error: permanent: Invalid FROM <a> for <b>", imapState: "ok" });
  assert.equal(severeCard.statusKey, "send_issue");
  assert.equal(severeCard.tone, "danger");
  const softCard = vm({ lastErr: "timed out", imapState: "ok" });
  assert.equal(softCard.statusKey, "send_issue");
  assert.equal(softCard.tone, "warn");
});

test("quota formatting rounds noisy decimals and pairs the first resource with its own percent", () => {
  assert.deepEqual(formatRelayQuota("458.75 MiB of 900 MiB used 50%"), { pct: 50, label: "459 / 900 MiB" });
  assert.deepEqual(formatRelayQuota("1.3 GiB of 2 GiB used 65%"), { pct: 65, label: "1.3 / 2 GiB" });
  const multi = formatRelayQuota("STORAGE: 458.75 MiB of 900 MiB used 50% MESSAGES: 20 of 100 used 20%");
  assert.deepEqual(multi, { pct: 50, label: "459 / 900 MiB" });
  assert.equal(formatRelayQuota(""), null);
  assert.equal(formatRelayQuota(null), null);
});

test("admin mailto: prefix stripped; capabilities never default to on", () => {
  assert.equal(cleanRelayAdmin(" mailto:admin@example.test "), "admin@example.test");
  assert.equal(cleanRelayAdmin("MAILTO:ops@example.test"), "ops@example.test");
  assert.equal(cleanRelayAdmin("ops@example.test"), "ops@example.test");
  assert.equal(cleanRelayAdmin(null), "");

  const empty = relayCapabilityItems(null);
  assert.equal(empty.find(x => x.key === "calls").on, false);
  assert.equal(empty.find(x => x.key === "beam").on, false);
  assert.equal(empty.find(x => x.key === "idle").on, null);
  assert.equal(empty.find(x => x.key === "web").on, null);

  const meta = relayCapabilityItems({ hasTurn: false, irohRelay: false, supportsPush: false, canIdle: false }, false);
  assert.equal(meta.every(x => x.on !== true), true);
  const withMeta = relayCapabilityItems({ hasTurn: true, irohRelay: false, canIdle: true }, true);
  assert.equal(withMeta.find(x => x.key === "calls").on, true);
  assert.equal(withMeta.find(x => x.key === "push").on, true);
  assert.equal(withMeta.find(x => x.key === "idle").on, true);
});

test("no arbitrary demote target: sender switch is explicit per-relay Set as sender only", () => {
  assert.equal(vm({ isSenderPin: false }).canSetSender, true);
  assert.equal(vm({ isSenderPin: true }).canSetSender, false);
  assert.equal(vm({ manualDisabled: true }).canSetSender, false);
});
