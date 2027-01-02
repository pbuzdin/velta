// v3 PWA group invites (#796): signed envelope with a group invite, the
// pending group surviving the proxy reload, and the existing-account branch.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const TOK = "eyJ2IjoxLCJpIjoiYWFhMTExIn0." + "A".repeat(42) + "w";
const registry = { proxy: "wss://proxy.example.org/vp-test", relays: { alpha: "mail.example.org" } };
const FP = "ab".repeat(20);
const GROUP = FP + "&v=3&x=grp123&i=inv456&s=auth789&a=bot%40relay.example.org&n=Bot&g=Group+A";
const CANON = "https://i.delta.chat/#" + FP.toUpperCase() + "&v=3&x=grp123&i=inv456&s=auth789&a=bot%40relay.example.org&n=Bot&g=Group+A";
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const PUBLIC_KEY = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64url");

function makeEnvelope(overrides = {}) {
  const payload = { v: 3, t: TOK, p: registry.proxy, r: registry.relays, e: 0, k: "test", g: GROUP, ...overrides };
  for (const k of Object.keys(payload)) if (payload[k] === undefined) delete payload[k];
  const raw = Buffer.from(JSON.stringify(payload));
  return raw.toString("base64url") + "." + sign(null, raw, privateKey).toString("base64url");
}
function storage() {
  const m = new Map();
  return { m, getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k) };
}
globalThis.localStorage = storage();
globalThis.sessionStorage = storage();
globalThis.window = { VELTA_PWA: { wasmCore: true, wsProxyUrl: "", onboardingKeys: { test: PUBLIC_KEY } } };
globalThis.location = { hostname: "velta.cc" };
const m = await import("../app/js/pwa-onboarding.js");

test("v3 envelopes parse from the fragment like v2", () => {
  const envelope = makeEnvelope();
  assert.deepEqual(m.parsePwaOnboardingUrl("https://velta.cc/web#onboard=" + envelope), { token: "", relay: "", envelope });
  assert.deepEqual(m.parsePwaOnboardingUrl("https://velta.cc/web?invite=" + envelope), { token: "", relay: "", envelope });
  assert.throws(() => m.parsePwaOnboardingUrl("https://velta.cc/web#onboard=" + envelope + "&r=alpha"), /damaged/);
});

test("v3 verifies the signature and returns the canonical group invite and display limit", async () => {
  assert.deepEqual(await m.verifyOnboardingEnvelope(makeEnvelope()), {
    token: TOK, relay: "", registry, group: CANON, groupName: "Group A",
  });
  assert.equal((await m.verifyOnboardingEnvelope(makeEnvelope({ x: 5 }))).uses, 5);
  assert.equal((await m.verifyOnboardingEnvelope(makeEnvelope({ g: "https://velta.cc/join/?" + GROUP }))).group, CANON);
  // v2 stays unchanged: no group fields.
  const v2 = await m.verifyOnboardingEnvelope(makeEnvelope({ v: 2, g: undefined }));
  assert.deepEqual(v2, { token: TOK, relay: "", registry });
});

test("v3 rejects tampered groups, bad signatures, unknown keys and expiry", async () => {
  const envelope = makeEnvelope();
  const signature = envelope.split(".")[1];
  const swapped = Buffer.from(JSON.stringify({ v: 3, t: TOK, p: registry.proxy, r: registry.relays, e: 0, k: "test", g: GROUP.replace("grp123", "evil") })).toString("base64url") + "." + signature;
  await assert.rejects(() => m.verifyOnboardingEnvelope(swapped), /signature/);
  await assert.rejects(() => m.verifyOnboardingEnvelope(envelope, {}), /Unknown/);
  const expiredToken = Buffer.from(JSON.stringify({ v: 1, i: "expired", e: 1 })).toString("base64url") + "." + "A".repeat(42) + "w";
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ t: expiredToken, e: 1 })), /expired/);
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ e: 7 })), /expiry does not match/);
});

test("v3 rejects a missing or non-group g and a bad display limit", async () => {
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ g: undefined })), /group invite/);
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ g: "not an invite" })), /bad group invite/);
  // 1:1 contact invite: no group id / group name.
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ g: FP + "&v=3&i=inv456&s=auth789&a=bot%40relay.example.org" })), /does not carry a group invite/);
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ g: FP + "&v=3&x=grp123&g=Group&a=b" })), /does not carry a group invite/);
  await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ g: "http://i.delta.chat/#" + GROUP })), /bad group invite/);
  for (const x of [0, -1, 1.5, "5", true]) {
    await assert.rejects(() => m.verifyOnboardingEnvelope(makeEnvelope({ x })), /use limit/);
  }
});

test("group invite normalization accepts fragments and links, rejects junk", () => {
  assert.equal(m.normalizeGroupInvite(GROUP).link, CANON);
  assert.equal(m.normalizeGroupInvite("#" + GROUP).link, CANON);
  assert.equal(m.normalizeGroupInvite("https://i.delta.chat/#" + GROUP).name, "Group A");
  assert.equal(m.normalizeGroupInvite("OPENPGP4FPR:" + GROUP.replace("&", "#")).link, CANON);
  for (const bad of ["", null, "javascript:alert(1)//" + GROUP, FP, "zz".repeat(20)]) {
    assert.throws(() => m.normalizeGroupInvite(bad));
  }
});

test("the pending group invite survives the proxy reload and is dropped when damaged", async () => {
  const s = storage();
  const first = await m.preparePwaOnboarding({
    rawUrl: "https://velta.cc/web#onboard=" + makeEnvelope({ x: 3 }),
    storage: s, onboardingKeys: { test: PUBLIC_KEY }, reload: () => {}, scrub: () => {},
  });
  assert.equal(first.reload, true);
  const second = await m.preparePwaOnboarding({
    rawUrl: "https://velta.cc/web", storage: s, onboardingKeys: { test: PUBLIC_KEY },
    reload: () => { throw new Error("must not reload again"); },
  });
  assert.equal(second.pending, true);
  assert.deepEqual(m.readPendingOnboarding(s), { token: "", relay: "", registry, group: CANON, groupName: "Group A", uses: 3 });
  s.setItem(m.PWA_ONBOARDING_KEY, JSON.stringify({ token: "", relay: "", registry, group: "garbage" }));
  assert.equal(m.readPendingOnboarding(s), null);
  m.clearPendingOnboarding(s);
  assert.equal(m.readPendingOnboarding(s), null);
});

test("a tampered v3 invite is not kept for retry", async () => {
  const s = storage();
  const envelope = makeEnvelope();
  const tampered = Buffer.from(JSON.stringify({ v: 3, t: TOK, p: registry.proxy, r: registry.relays, e: 0, k: "test", g: GROUP, x: 99 })).toString("base64url") + "." + envelope.split(".")[1];
  const result = await m.preparePwaOnboarding({ rawUrl: "https://velta.cc/web#onboard=" + tampered, storage: s, onboardingKeys: { test: PUBLIC_KEY }, scrub: () => {} });
  assert.match(result.error, /signature/);
  assert.equal(m.readPendingOnboarding(s), null);
});

test("group join account choices list configured accounts only and validate explicit picks", () => {
  const accounts = [
    { id: 3, addr: "three@example.org", configured: true, isCurrent: false },
    { id: 1, addr: "one@example.org", configured: true, isCurrent: true },
    { id: 2, addr: "unconfigured@example.org", configured: false, isCurrent: false },
    { id: 3, addr: "dup@example.org", configured: true, isCurrent: false },
    { id: -4, addr: "bad@example.org", configured: true },
    null,
  ];
  assert.deepEqual(m.configuredPwaJoinAccounts(accounts), [
    { id: 3, addr: "three@example.org", isCurrent: false },
    { id: 1, addr: "one@example.org", isCurrent: true },
  ]);
  assert.deepEqual(m.configuredPwaJoinAccounts(null), []);
  assert.equal(m.parsePwaJoinAccountChoice("join:1", accounts), 1);
  assert.equal(m.parsePwaJoinAccountChoice("join:3", accounts), 3);
  assert.equal(m.parsePwaJoinAccountChoice("join:2", accounts), null);
  assert.equal(m.parsePwaJoinAccountChoice("join:999", accounts), null);
  assert.equal(m.parsePwaJoinAccountChoice("join:1e0", accounts), null);
  for (const bad of ["later", "", "join:", "join:-1", "join:abc", null, undefined, 1]) {
    assert.equal(m.parsePwaJoinAccountChoice(bad, accounts), null, String(bad));
  }
});

test("existing-account branch: skip signup, join the group, never add a profile", () => {
  assert.equal(m.planPwaOnboarding({ configured: false }), "create");
  assert.equal(m.planPwaOnboarding({ configured: false, group: CANON }), "create-and-join");
  assert.equal(m.planPwaOnboarding({ configured: true, group: CANON }), "join");
  assert.equal(m.planPwaOnboarding({ configured: true }), "already-configured");

  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  const join = app.slice(app.indexOf("async function joinPwaGroup("), app.indexOf("function pwaChoiceModal("));
  assert.match(join, /core\.secureJoin\(pending\.group\)/);
  assert.doesNotMatch(join, /addAccountWithQr|configureWithQr/);
  assert.ok(join.indexOf("if (!accountIsCurrent(epoch)) return false;") < join.indexOf("clearPendingOnboarding()"), "a profile switch during secure_join cannot clear/open in another account");
  const sd = app.slice(app.indexOf("async function secondDeviceForPwaGroup("), app.indexOf("async function finishPwaOnboarding(", app.indexOf("async function secondDeviceForPwaGroup(")));
  assert.match(sd, /p === 0 && seenProgress/);
  assert.match(sd, /if \(!accountIsCurrent\(epoch\)\) return;/);
  const finish = app.slice(app.indexOf("async function confirmPwaGroupJoin("), app.indexOf("/* ---------------- deeplinks", app.indexOf("async function confirmPwaGroupJoin(")));
  const finishFn = finish.slice(finish.indexOf("async function finishPwaOnboarding()"));
  const joinBranch = finishFn.slice(finishFn.indexOf('plan === "join"'), finishFn.indexOf('plan === "already-configured"'));
  assert.match(joinBranch, /confirmPwaGroupJoin\(pending/);
  assert.doesNotMatch(joinBranch, /createPwaProfile|joinPwaGroup\(pending\)|secureJoin/);

  const confirm = finish.slice(0, finish.indexOf("async function finishPwaOnboarding()"));
  const modalPos = confirm.indexOf("await pwaChoiceModal(");
  const switchPos = confirm.indexOf("core.switchAccount(");
  const joinPos = confirm.indexOf("joinPwaGroup(pending)");
  assert.ok(modalPos > 0 && switchPos > modalPos && joinPos > switchPos, "modal confirm -> optional explicit-pick switch -> join order");
  assert.match(confirm, /pwaGroupText\(pending, t\("Pick which profile/);
  assert.match(confirm, /label: t\("Not now"\)/);
  assert.match(confirm, /if \(!accountId\)/);
  assert.doesNotMatch(app, /pwaBrowserAccount/, "silent account-switching helper removed");
});

const python = [["python3"], ["python"], ["py", "-3"]].find(
  cmd => spawnSync(cmd[0], [...cmd.slice(1), "--version"], { encoding: "utf8" }).status === 0,
);

test("Veltar's Python helper signs v3 group invites the PWA accepts, and keeps v2", { skip: !python && "python missing" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "velta-pwa-signer-v3-"));
  const pem = join(dir, "signing-key.pem");
  writeFileSync(pem, privateKey.export({ format: "pem", type: "pkcs8" }));
  const helper = fileURLToPath(new URL("../scripts/relay-invite/pwa_onboarding.py", import.meta.url));
  const base = [helper, "mint", "--private-key", pem, "--key-id", "test", "--token", TOK,
    "--proxy", registry.proxy, "--relay", "alpha=mail.example.org", "--pwa-url", "https://velta.cc/web"];
  const run = extra => spawnSync(python[0], [...python.slice(1), ...base, ...extra], { encoding: "utf8" });

  const v3 = run(["--group", GROUP, "--uses", "4"]);
  assert.equal(v3.status, 0, v3.stderr);
  const parsed = m.parsePwaOnboardingUrl(v3.stdout.trim());
  assert.deepEqual(await m.verifyOnboardingEnvelope(parsed.envelope), {
    token: TOK, relay: "", registry, group: CANON, groupName: "Group A", uses: 4,
  });

  const v2 = run([]);
  assert.equal(v2.status, 0, v2.stderr);
  const payload = JSON.parse(Buffer.from(m.parsePwaOnboardingUrl(v2.stdout.trim()).envelope.split(".")[0], "base64url").toString());
  assert.equal(payload.v, 2);
  assert.equal(payload.g, undefined);

  assert.notEqual(run(["--uses", "4"]).status, 0, "--uses without --group is refused");
  assert.notEqual(run(["--group", FP + "&i=a&s=b"]).status, 0, "a 1:1 invite is refused");
});
