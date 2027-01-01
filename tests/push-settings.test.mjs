import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parsePushStatus, selectedValue, describePushState, describeRelaySupport, describeLastPush, pushBodyHtml, pushHealthWarning, wirePushSection, OFF_VALUE, PUSH_APP_URL } from "../app/js/push-settings.js";

test("push warning refreshes when returning from settings and drops listener on detach", async () => {
  const doc = new EventTarget();
  doc.hidden = false;
  const prevDoc = globalThis.document;
  globalThis.document = doc;
  try {
    const body = new EventTarget();
    body.innerHTML = "";
    const summary = { textContent: "" };
    const details = new EventTarget();
    details.open = true;
    details.isConnected = true;
    details.querySelector = sel => (sel === "[data-push-body]" ? body : summary);
    let exempt = false;
    let calls = 0;
    const invoke = async cmd => {
      assert.equal(cmd, "push_status");
      calls++;
      return JSON.stringify({ distributors: [ntfy], saved: ntfy.pkg, savedExempt: exempt });
    };
    wirePushSection(details, { invoke, getRelayAddrs: async () => [] });
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise(r => setTimeout(r, 10));
    assert.equal(calls, 1);
    assert.match(body.innerHTML, /data-push-fix/);

    exempt = true;
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(calls, 1, "hidden does not repaint");
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await new Promise(r => setTimeout(r, 10));
    assert.equal(calls, 2);
    assert.doesNotMatch(body.innerHTML, /data-push-fix/);

    details.isConnected = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    doc.dispatchEvent(new Event("visibilitychange"));
    assert.equal(calls, 2, "listener removed after drawer detached");
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("pushHealthWarning: background restriction first, then non-exempt distributor", () => {
  const base = { distributors: [{ pkg: "io.heckel.ntfy", label: "ntfy" }], saved: "io.heckel.ntfy" };
  assert.equal(pushHealthWarning(parsePushStatus({ ...base, savedExempt: true })), null);
  assert.equal(pushHealthWarning(parsePushStatus({ ...base })), null);
  assert.equal(pushHealthWarning(parsePushStatus({ savedExempt: false })), null);
  const d = pushHealthWarning(parsePushStatus({ ...base, savedExempt: false }));
  assert.equal(d.pkg, "io.heckel.ntfy");
  assert.match(d.text, /ntfy/);
  assert.equal(pushHealthWarning(parsePushStatus({ ...base, savedExempt: false, backgroundRestricted: true })).pkg, "self");
  const html = pushBodyHtml(parsePushStatus({ ...base, savedExempt: false }));
  assert.match(html, /data-push-fix="io\.heckel\.ntfy"/);
  assert.doesNotMatch(pushBodyHtml(parsePushStatus({ ...base, savedExempt: true })), /data-push-fix/);
});

const mem = (o = {}) => { const m = new Map(Object.entries(o)); return { getItem: k => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)) }; };
const ntfy = { pkg: "io.heckel.ntfy", label: "ntfy" };
const np = { pkg: "org.unifiedpush.nextpush", label: "NextPush" };

test("parsePushStatus tolerates junk", () => {
  assert.deepEqual(parsePushStatus("not json"), { distributors: [], saved: "", savedLabel: "", optedOut: false, lastPush: 0, registration: "none", registrationError: "", savedExempt: null, backgroundRestricted: false });
  const s = parsePushStatus(JSON.stringify({ distributors: [ntfy, { pkg: "" }, null], saved: "io.heckel.ntfy", optedOut: true, lastPush: 5 }));
  assert.equal(s.distributors.length, 1);
  assert.equal(s.lastPush, 5);
  assert.equal(s.registration, "none");
  assert.equal(s.registrationError, "");
});

test("parsePushStatus reads registration fields; unknown values default", () => {
  const ok = parsePushStatus({ registration: "ok", registrationError: "" });
  assert.equal(ok.registration, "ok");
  const failed = parsePushStatus({ registration: "failed", registrationError: "NETWORK" });
  assert.equal(failed.registration, "failed");
  assert.equal(failed.registrationError, "NETWORK");
  assert.equal(parsePushStatus({ registration: "weird" }).registration, "none");
  assert.equal(parsePushStatus({ registrationError: 9 }).registrationError, "");
});

test("state line + selection", () => {
  const none = parsePushStatus({});
  assert.match(describePushState(none), /No push app installed — using periodic background checks/);
  assert.equal(selectedValue(none), "");
  const using = parsePushStatus({ distributors: [ntfy, np], saved: ntfy.pkg });
  assert.equal(describePushState(using), "Using ntfy");
  assert.equal(selectedValue(using), ntfy.pkg);
  const off = parsePushStatus({ distributors: [ntfy, np], optedOut: true });
  assert.match(describePushState(off), /^Off/);
  assert.equal(selectedValue(off), OFF_VALUE);
});

test("picker lists every distributor plus Off; get-app link only without one", () => {
  const html = pushBodyHtml(parsePushStatus({ distributors: [ntfy, np], saved: np.pkg }));
  assert.equal((html.match(/name="push-distributor"/g) || []).length, 3);
  assert.match(html, /value="org.unifiedpush.nextpush" checked/);
  assert.match(html, /<legend class="vh">Push app<\/legend>/);
  assert.doesNotMatch(html, /data-push-get/);
  const empty = pushBodyHtml(parsePushStatus({}));
  assert.match(empty, new RegExp(`href="${PUSH_APP_URL}" data-push-get`));
  assert.doesNotMatch(empty, /push-distributor/);
  assert.match(pushBodyHtml(parsePushStatus({ distributors: [{ pkg: "x", label: "<b>" }] })), /&lt;b&gt;/);
});

test("relay support line reuses relay-push cache", () => {
  const st = mem({ "velta.relayPush": JSON.stringify({ "a.org": { supported: true } }) });
  assert.equal(describeRelaySupport(["me@a.org"], st), "Your relay supports push");
  assert.equal(describeRelaySupport(["me@a.org", "me@b.org"], st), "1 of 2 relays support push");
  assert.match(describeRelaySupport(["me@b.org"], st), /not confirmed/);
  assert.match(describeRelaySupport([], st), /unknown/);
});

test("last push line", () => {
  assert.equal(describeLastPush(0), "No push received yet");
  assert.match(describeLastPush(Date.now()), /^Last push: /);
});

test("failed registration is the headline, last push stays secondary", () => {
  const s = parsePushStatus({
    distributors: [ntfy],
    saved: ntfy.pkg,
    lastPush: Date.now(),
    registration: "failed",
    registrationError: "NETWORK",
  });
  assert.equal(describePushState(s), "Registration failed: NETWORK");
  assert.doesNotMatch(describePushState(s), /Last push/);
  assert.doesNotMatch(describePushState(s), /^Using /);
  const html = pushBodyHtml(s);
  assert.match(html, /data-push-state[^>]*>Registration failed: NETWORK/);
  assert.match(html, /data-push-last[^>]*>Last push:/);
  const bare = parsePushStatus({ distributors: [ntfy], saved: ntfy.pkg, registration: "failed" });
  assert.equal(describePushState(bare), "Registration failed");
});

test("drawer section is a native <details>, Android-only, wired in app.js; shell commands exist", () => {
  const ui = readFileSync(new URL("../app/js/ui.js", import.meta.url), "utf8");
  assert.match(ui, /const androidApp = IS_ANDROID && inTauri/);
  assert.match(ui, /androidApp && onPushSection \? `<details class="drawer-details" data-push-section>/);
  const app = readFileSync(new URL("../app/js/app.js", import.meta.url), "utf8");
  assert.match(app, /onPushSection: \(el\) => loadPushSettings\(\)\.then\(\(\{ wirePushSection \}\) => wirePushSection\(/);
  const lib = readFileSync(new URL("../velta-app/src-tauri/src/lib.rs", import.meta.url), "utf8");
  for (const c of ["push_status", "push_select", "push_off", "open_background_settings"]) assert.match(lib, new RegExp(`\\b${c}\\b.*share_text`));
  const svc = readFileSync(new URL("../velta-app/src-tauri/gen/android/app/src/main/java/org/velta/UnifiedPushService.kt", import.meta.url), "utf8");
  const bridge = readFileSync(new URL("../velta-app/src-tauri/gen/android/app/src/main/java/org/velta/UnifiedPushBridge.kt", import.meta.url), "utf8");
  assert.match(svc, /UnifiedPushBridge\.optedOut\(context\)/);
  assert.match(bridge, /KEY_LAST_PUSH/);
  assert.match(svc, /KEY_REG_FAILED/);
  const newEndpoint = svc.slice(svc.indexOf("override fun onNewEndpoint"), svc.indexOf("override fun onMessage"));
  assert.match(newEndpoint, /KEY_REG_FAILED/);
  const failed = svc.slice(svc.indexOf("override fun onRegistrationFailed"), svc.indexOf("override fun onUnregistered"));
  assert.match(failed, /reason\.name/);
  assert.match(failed, /KEY_REG_FAILED/);
  assert.match(bridge, /KEY_REG_FAILED/);
  assert.match(bridge, /"registration"/);
  assert.match(bridge, /"registrationError"/);
  const select = bridge.slice(bridge.indexOf("fun select("), bridge.indexOf("fun off("));
  assert.match(select, /KEY_REG_FAILED/);
  const js = readFileSync(new URL("../app/js/push-settings.js", import.meta.url), "utf8");
  assert.match(js, /invoke\("push_status"\)/);
  assert.doesNotMatch(js, /invoke\("push_(?:opted_out|last_push|reg_failed)"\)/);
});
