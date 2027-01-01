import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// KMP desktop has no Android ConnectivityManager push callback into AppModel;
// pool sync must pull the platform link hint so penalties freeze when offline.
const appModel = readFileSync(new URL("../velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/AppModel.kt", import.meta.url), "utf8");
const corePlatform = readFileSync(new URL("../velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/core/CorePlatform.kt", import.meta.url), "utf8");
const platform = readFileSync(new URL("../velta-kmp/composeApp/src/desktopMain/kotlin/org/velta/kmp/Platform.kt", import.meta.url), "utf8");
const pool = readFileSync(new URL("../velta-kmp/composeApp/src/commonMain/kotlin/org/velta/kmp/ui/RelayPool.kt", import.meta.url), "utf8");

test("syncRelayPool applies platform hint before computing poolOnlineHint", () => {
  const fn = appModel.slice(appModel.indexOf("internal fun applyPoolNetworkHint()"), appModel.indexOf("private suspend fun syncRelayPool"));
  assert.ok(fn.includes("if (hint != networkAvailable) onNetworkAvailable(hint)"));
  const sync = appModel.slice(appModel.indexOf("private suspend fun syncRelayPool"), appModel.indexOf("fun updateSmartRelayPool"));
  assert.ok(sync.indexOf("applyPoolNetworkHint()") >= 0);
  assert.ok(sync.indexOf("applyPoolNetworkHint()") < sync.indexOf("poolOnlineHint(networkAvailable, lastNetTransitionAt, now)"));
});

test("platform hint defaults to null (Android callback path) and desktop overrides link check", () => {
  assert.match(corePlatform, /fun poolNetworkAvailableHint\(\): Boolean\? = null/);
  assert.match(platform, /override fun poolNetworkAvailableHint\(\): Boolean\?/);
  assert.match(platform, /!ni\.isLoopback/);
});

test("deliberate >=2 allActiveFailing penalty gate is preserved", () => {
  assert.ok(pool.includes("priorActiveObs.size >= 2"));
});
