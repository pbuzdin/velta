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

test("KMP webxdc clears decrypted cache on close/lock and uses central index without per-asset RPC", () => {
  const archiveKt = src(`${base}/jvmCommon/kotlin/org/velta/kmp/ui/WebxdcArchive.kt`);
  const platform = src(`${base}/androidMain/kotlin/org/velta/kmp/CorePlatform.kt`);

  assert.ok(!archiveKt.includes("import java.util.zip.ZipInputStream") && !archiveKt.includes("ZipInputStream("), "WebxdcArchive never scans via ZipInputStream");
  assert.ok(archiveKt.includes("MAX_ENTRY_BYTES: Int = 32 * 1024 * 1024"), "per-entry cap matches core 32 MiB");
  assert.ok(archiveKt.includes("fun index(archive: ByteArray): WebxdcIndex?"), "central directory index API");

  assert.ok(android.includes("DisposableEffect("), "screen disposes cache via DisposableEffect");
  assert.match(android, /onDispose \{ clearCachedWebxdcArchive\(\) \}/);
  const release = blockFrom(android, "onRelease = {");
  assert.ok(release.includes("clearCachedWebxdcArchive()"), "onRelease clears decrypted archive cache");

  const stop = blockFrom(platform, "override fun stopRpcServer() {");
  assert.ok(stop.includes("clearCachedWebxdcArchive()"), "core stop/lock clears decrypted webxdc cache");

  const localFn = blockFrom(android, "private suspend fun localWebxdcBlob(");
  assert.ok(!localFn.includes("manifestMinApi"), "naive manifest line parser removed");
  assert.ok(!android.includes("fun manifestMinApi("), "manifestMinApi function deleted");
  const warmIdx = localFn.indexOf("webxdcArchiveCache.fresh(acc, msgId)");
  const msgRpcIdx = localFn.indexOf("core.messages(acc, listOf(msgId))");
  assert.ok(warmIdx > 0 && msgRpcIdx > warmIdx, "warm cache path runs before get_message RPC");
  assert.match(localFn, /name == "index\.html"\)[\s\S]{0,120}Entry\.Unsupported/, "index.html delegates to core get_webxdc_blob for min_api");
});

test("webxdc bubble renders app icon and manifest name instead of generic file card", () => {
  assert.ok(app.includes('"Webxdc" -> {\n                            val meta = model.webxdcMeta[message.id]'));
  const branch = blockFrom(app, '"Webxdc" -> {');
  assert.ok(branch.includes("WebxdcCard("));
  assert.ok(branch.includes("webxdcAppTitle(meta?.name, message.fileName"));
  assert.ok(branch.includes("model.loadWebxdcMeta(message.id)"));
  assert.ok(!branch.includes("FileCard(message"), "generic file card shows .xdc filename and generic icon");
});
