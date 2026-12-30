import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const kmp = (p) => src(`velta-kmp/composeApp/src/${p}`);

function fnBody(text, signature) {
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
  throw new Error(`unclosed ${signature}`);
}

test("KMP background Dash sends and Ask-for-email never overwrite drafts via setDraft/sendDraft", () => {
  const model = kmp("commonMain/kotlin/org/velta/kmp/ui/AppModel.kt");
  for (const sig of [
    "private suspend fun sweepDash(",
    "private suspend fun honorDashResend(",
    "fun askDashCopy(",
  ]) {
    const body = fnBody(model, sig);
    assert.match(body, /\.sendMessage\(/, `${sig} sends via send_msg wrapper`);
    assert.doesNotMatch(body, /\.setDraft\(|\.sendDraft\(/, `${sig} must not clobber chat draft`);
  }
});

test("KMP HtmlScreen unseals attachment path via BlobUnseal instead of reading raw ciphertext", () => {
  const html = kmp("androidMain/kotlin/org/velta/kmp/HtmlScreen.android.kt");
  const effect = fnBody(html, "LaunchedEffect(screen.path, screen.html, dark)");
  // #1136 reads via BlobUnseal.readText (unseals through cachedFile), never raw bytes.
  assert.match(effect, /BlobUnseal\.readText\(path\)/);
  assert.doesNotMatch(effect, /File\(path\)\.readText\(\)/, "raw File(path).readText read VLTA ciphertext");
});

test("KMP process start wipes plaintext unseal/open-docs/edits scratch before AppHolder/core start", () => {
  const app = kmp("androidMain/kotlin/org/velta/kmp/VeltaApplication.kt");
  const wipe = app.indexOf("BlobUnseal.wipeScratch()");
  const obtain = app.indexOf("AppHolder.obtain(this)");
  assert.ok(wipe > 0 && obtain > wipe, "wipeScratch runs before AppHolder.obtain on process start");
});

test("KMP staging and Downloads names go through UTF-8 byte-budget safeOpenName", () => {
  const main = kmp("androidMain/kotlin/org/velta/kmp/MainActivity.kt");
  assert.doesNotMatch(main, /val safeName = displayName\.replace\(Regex\("\[/, "unbounded raw displayName in cache filename");
  const matches = main.match(/safeOpenName\(displayName, maxBytes = 200\)/g) || [];
  assert.equal(matches.length, 2, "attach and share staging both byte-cap display names");
  const save = fnBody(main, "private suspend fun saveToDownloads(");
  assert.match(save, /safeOpenName\(name, maxBytes = 240\)/);
  assert.doesNotMatch(save, /createDocument\.launch\(name\)/);
});

test("KMP selectBounds reports only for owning selectSession and clears on target change (verify.md F4)", () => {
  const app = kmp("commonMain/kotlin/org/velta/kmp/ui/App.kt");
  const effect = fnBody(app, "LaunchedEffect(selectSession, selectBarRect, selectTextRect)");
  const guard = effect.indexOf("if (!selectSession)");
  const report = effect.indexOf("onSelectBounds?.invoke(");
  assert.ok(guard >= 0 && report > guard, "effect returns before reporting bounds when session is inactive");
  assert.match(effect.slice(guard, report), /return@LaunchedEffect/);
  const reset = fnBody(app, "LaunchedEffect(model.selectTextFor)");
  assert.match(reset, /selectBounds = null/);
  assert.doesNotMatch(reset, /if \(model\.selectTextFor == null\)/, "target switch A→B must also clear previous box");
});
