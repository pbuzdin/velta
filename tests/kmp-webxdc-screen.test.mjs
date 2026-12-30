import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const base = "velta-kmp/composeApp/src";
const app = src(`${base}/commonMain/kotlin/org/velta/kmp/ui/App.kt`);
const screen = src(`${base}/commonMain/kotlin/org/velta/kmp/ui/WebxdcScreen.kt`);
const android = src(`${base}/androidMain/kotlin/org/velta/kmp/WebxdcScreen.android.kt`);

const blockFrom = (text, signature) => {
  const start = text.indexOf(signature);
  assert.ok(start >= 0, `missing ${signature}`);
  const open = text.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed block for ${signature}`);
};

test("Webxdc shares the ChatStack branch so chat LazyListState survives open/close", () => {
  assert.ok(
    app.includes("AppModel.Screen.ChatList, is AppModel.Screen.Chat, is AppModel.Screen.Webxdc ->"),
    "Webxdc must share the ChatStack when-branch",
  );
  assert.ok(!app.includes("is AppModel.Screen.Webxdc -> WebxdcScreen("), "separate Webxdc branch disposes ChatScreen");
  const branch = blockFrom(app, "AppModel.Screen.ChatList, is AppModel.Screen.Chat, is AppModel.Screen.Webxdc ->");
  assert.ok(branch.includes("ChatStack(model, stackChat, backEnabled = current !is AppModel.Screen.Webxdc)"));
  assert.ok(branch.indexOf("ChatStack(") < branch.indexOf("WebxdcScreen("), "Webxdc overlays chat and wins back handling");
  assert.equal(app.split("WebxdcScreen(model,").length - 1, 1, "single stable WebxdcScreen call site");
});

test("ChatBackHost predictive back is disabled while an app covers it", () => {
  const stack = blockFrom(app, "private fun ChatStack(");
  assert.ok(stack.includes("backEnabled = backEnabled"));
  const host = blockFrom(app, "private fun ChatBackHost(");
  assert.ok(host.includes("PlatformPredictiveBackHandler(\n        enabled = backEnabled,"));
});

test("webxdc screen has app bar with icon, name, Back and Close on both platforms", () => {
  assert.ok(screen.includes("fun WebxdcScaffold("));
  assert.ok(screen.includes("TopAppBar("));
  assert.ok(screen.includes("WebxdcIcon(meta?.iconDataUrl"));
  assert.ok(screen.includes("VeltaIcons.close"));
  assert.ok(screen.includes('contentDescription = L.t("Close")'));
  assert.ok(screen.includes('contentDescription = L.t("Back")'));
  assert.ok(screen.includes("model.closeWebxdc()"));
  assert.ok(screen.includes("model.loadWebxdcMeta(screen.msgId)"));
  assert.ok(screen.includes("containerColor = Velta.tokens.bg"), "opaque background covers chat underneath");

  assert.ok(android.includes("WebxdcScaffold(model, screen) { contentModifier ->"));
  assert.ok(android.includes("modifier = contentModifier"));
  assert.equal(android.split("AndroidView(").length - 1, 1, "WebView AndroidView stays single-site");
  assert.ok(android.includes("PlatformBackHandler { model.closeWebxdc() }"));
});

test("webxdc bubble renders app icon and manifest name instead of generic file card", () => {
  assert.ok(app.includes('"Webxdc" -> {\n                            val meta = model.webxdcMeta[message.id]'));
  const branch = blockFrom(app, '"Webxdc" -> {');
  assert.ok(branch.includes("WebxdcCard("));
  assert.ok(branch.includes("webxdcAppTitle(meta?.name, message.fileName"));
  assert.ok(branch.includes("model.loadWebxdcMeta(message.id)"));
  assert.ok(!branch.includes("FileCard(message"), "generic file card shows .xdc filename and generic icon");
});
