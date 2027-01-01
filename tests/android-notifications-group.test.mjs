import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// #433 follow-up: Tauri message cards set group velta-msg.<accountId> but
// posted no summary, so Android left them unbundled. Pins the KMP #906
// parity fix in the Kotlin/manifest sources (no Android build runs here).
const dir = new URL("../velta-app/src-tauri/gen/android/app/src/main/", import.meta.url);
const strip = src => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const read = p => readFileSync(new URL(p, dir), "utf8");
const notif = strip(read("java/org/velta/Notifications.kt"));
const manifest = read("AndroidManifest.xml");
const activity = strip(read("java/org/velta/MainActivity.kt"));
const show = notif.slice(notif.indexOf("fun show("), notif.indexOf("fun clear("));

test("chat cards keep the per-account group and alert as children", () => {
  assert.match(show, /groupFor\(chatKey\)/);
  assert.match(notif, /fun groupFor\(chatKey: String\) = "velta-msg\." \+ chatKey\.substringBefore\(":"\)/);
  assert.match(show, /\.setGroupAlertBehavior\(NotificationCompat\.GROUP_ALERT_CHILDREN\)/);
  assert.doesNotMatch(show, /velta-sync/);
});

test("show posts a silent per-account summary after the chat card", () => {
  const summary = notif.slice(notif.indexOf("fun postSummary("), notif.indexOf("fun dismissIntent("));
  assert.match(summary, /\.setGroup\(group\)/);
  assert.match(summary, /\.setGroupSummary\(true\)/);
  assert.match(summary, /\.setGroupAlertBehavior\(NotificationCompat\.GROUP_ALERT_CHILDREN\)/);
  assert.match(summary, /\.setSilent\(true\)/);
  assert.match(summary, /\.setOnlyAlertOnce\(true\)/);
  assert.match(summary, /\.setCategory\(NotificationCompat\.CATEGORY_MESSAGE\)/);
  assert.match(summary, /manager\.notify\(group, SUMMARY_NOTIFICATION_ID, note\)/, "summary is keyed by (group tag, id)");
  assert.doesNotMatch(summary, /ACTION_VIEW|velta:\/\//, "summary tap opens the app, not a chat deep link");
  assert.match(summary, /Intent\.CATEGORY_LAUNCHER/);
  assert.ok(show.indexOf("manager.notify(id, builder.build())") < show.indexOf("postSummary(context, manager, group, channelId)"));
});

test("summary id is posted with a tag, so it cannot replace an untagged card", () => {
  assert.match(notif, /SUMMARY_NOTIFICATION_ID = 30000/);
  // Chat cards are untagged ids in 20000..119999; other shell cards are untagged too.
  assert.match(show, /manager\.notify\(id, builder\.build\(\)\)/);
  assert.doesNotMatch(show, /manager\.notify\([^,]+, id,/);
});

test("an emptied group loses its summary on swipe, clear, and app resume", () => {
  assert.match(show, /\.setDeleteIntent\(dismissIntent\(context, id\)\)/);
  assert.match(manifest, /android:name="\.MessageGroupDismissReceiver"\s+android:exported="false"/);
  const receiver = notif.slice(notif.indexOf("class MessageGroupDismissReceiver"));
  assert.match(receiver, /Notifications\.dropEmptySummaries\(context, intent\.getIntExtra\(Notifications\.EXTRA_ID, -1\)\)/);
  const drop = notif.slice(notif.indexOf("fun dropEmptySummaries("), notif.indexOf("// chatKey is"));
  assert.match(drop, /manager\.activeNotifications/);
  assert.match(drop, /it\.id != goneId/, "the card being dismissed may still be listed");
  assert.match(drop, /manager\.cancel\(group, summary\.id\)/);
  const resume = activity.slice(activity.indexOf("override fun onResume()"), activity.indexOf("override fun onStop()"));
  assert.match(resume, /Notifications\.dropEmptySummaries\(this\)/, "tap-cancel sends no deleteIntent");
});

test("summary text exists in en, ru and fr", () => {
  for (const d of ["values", "values-ru", "values-fr"]) {
    assert.match(read(`res/${d}/bg_strings.xml`), /<string name="notification_group_messages">[^<]+<\/string>/, d);
  }
});
