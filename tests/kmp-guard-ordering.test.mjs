import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(
  new URL("../velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/AppModel.kt", import.meta.url),
  "utf8",
);

test("message-page guard clears before chatMessages becomes observable", () => {
  const start = source.indexOf("    private fun loadMessages(");
  const body = source.slice(start, source.indexOf("\n    /** Fetches the page BEFORE", start));
  const release = body.indexOf("chatLoading = false");
  const publish = body.indexOf("chatMessages = sorted");
  assert.ok(release > 0 && publish > release, "loadMessages releases chatLoading before publishing rows");
});

test("older-page guard clears before pending-prepend state is observable", () => {
  const start = source.indexOf("    fun loadOlderMessages()");
  const body = source.slice(start, source.indexOf("\n    private suspend fun loadSenderNames", start));
  const release = body.indexOf("loadingOlder = false");
  const publish = body.indexOf("pendingPrependCount = older.size");
  assert.ok(release > 0 && publish > release, "loadOlderMessages releases its guard before publishing the prepend");
});

test("quote jump releases guards before toast, flash, or merged history observers", () => {
  const start = source.indexOf("    fun jumpToMessage(");
  const body = source.slice(start, source.indexOf("\n    private fun stillOn", start));
  const release = body.indexOf("releaseJumpGuards()");
  for (const observable of ["showToast(", "landJump(", "pendingPrependCount ="]) {
    assert.ok(release > 0 && body.indexOf(observable, release) > release, `${observable} follows the guard release`);
  }
  assert.match(body, /finally[\s\S]*releaseJumpGuards\(\)/);
});
