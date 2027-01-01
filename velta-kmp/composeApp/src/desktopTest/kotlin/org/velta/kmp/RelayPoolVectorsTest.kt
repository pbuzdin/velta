package org.velta.kmp

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.put
import org.velta.kmp.ui.RelayObservation
import org.velta.kmp.ui.RelayPoolReconcileResult
import org.velta.kmp.ui.RelayPoolState
import org.velta.kmp.ui.parseRelayPoolState
import org.velta.kmp.ui.poolOnlineHint
import org.velta.kmp.ui.reconcilePool
import org.velta.kmp.ui.recordKarmaSignal
import org.velta.kmp.ui.serializeRelayPoolState
import java.io.File
import kotlin.math.abs
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue

class RelayPoolVectorsTest {
    private fun JsonObject.strOrNull(key: String): String? =
        this[key]?.let { if (it is JsonNull) null else it.jsonPrimitive.content }

    private fun JsonObject.boolOr(key: String, def: Boolean): Boolean =
        this[key]?.jsonPrimitive?.booleanOrNull ?: def

    private fun JsonObject.longOr(key: String, def: Long): Long =
        this[key]?.jsonPrimitive?.long ?: def

    private fun locateVectorsFile(): File {
        // Isolated velta-kmp-only copies (local WSL tar recipe) can point here via env/sysprop.
        val override = System.getProperty("velta.poolVectorsFile")
            ?: System.getenv("VELTA_POOL_VECTORS_FILE")
        if (!override.isNullOrBlank()) return File(override)
        var dir: File? = File(System.getProperty("user.dir")).absoluteFile
        var found: File? = null
        repeat(8) {
            if (found == null && dir != null) {
                val candidate = File(dir, "tests/vectors/relay-pool-vectors.json")
                if (candidate.isFile) found = candidate
                dir = dir?.parentFile
            }
        }
        return found ?: error("relay-pool-vectors.json not found from user.dir=${System.getProperty("user.dir")}")
    }

    private fun stateElement(st: RelayPoolState): JsonElement =
        Json.parseToJsonElement(serializeRelayPoolState(st))

    private fun resultElement(res: RelayPoolReconcileResult): JsonObject = buildJsonObject {
        put("state", stateElement(res.state))
        put("activeAddrs", JsonArray(res.activeAddrs.map { JsonPrimitive(it) }))
        put("standbyAddrs", JsonArray(res.standbyAddrs.map { JsonPrimitive(it) }))
        put("drainingAddrs", JsonArray(res.drainingAddrs.map { JsonPrimitive(it) }))
        put("keepaliveAddrs", JsonArray(res.keepaliveAddrs.map { JsonPrimitive(it) }))
        put("offline", res.offline)
        put("actions", JsonArray(res.actions.map { a ->
            buildJsonObject {
                put("type", a.type)
                put("addr", a.addr)
                put("reason", a.reason)
            }
        }))
        val sw = res.swapped
        if (sw == null) {
            put("swapped", JsonNull)
        } else {
            put("swapped", buildJsonObject {
                put("outAddr", sw.outAddr)
                put("inAddr", sw.inAddr)
                put("reason", sw.reason)
                put("draining", sw.draining)
            })
        }
    }

    private fun compareJson(expected: JsonElement, actual: JsonElement, path: String, failures: MutableList<String>) {
        if (failures.size >= 200) return
        if (expected is JsonNull || actual is JsonNull) {
            if (expected !is JsonNull || actual !is JsonNull) {
                failures.add("$path: expected $expected, actual $actual")
            }
            return
        }
        when {
            expected is JsonObject && actual is JsonObject -> {
                if (expected.keys != actual.keys) {
                    failures.add("$path: keys ${expected.keys.sorted()} != ${actual.keys.sorted()}")
                    return
                }
                for (k in expected.keys.sorted()) {
                    compareJson(expected.getValue(k), actual.getValue(k), "$path.$k", failures)
                    if (failures.size >= 200) return
                }
            }
            expected is JsonArray && actual is JsonArray -> {
                if (expected.size != actual.size) {
                    failures.add("$path: array size ${expected.size} != ${actual.size}")
                    return
                }
                for (i in expected.indices) {
                    compareJson(expected[i], actual[i], "$path[$i]", failures)
                    if (failures.size >= 200) return
                }
            }
            expected is JsonPrimitive && actual is JsonPrimitive -> {
                val de = if (expected.isString) null else expected.doubleOrNull
                val da = if (actual.isString) null else actual.doubleOrNull
                if (de != null || da != null) {
                    if (de == null || da == null || abs(de - da) > 1e-5) {
                        failures.add("$path: number $expected != $actual")
                    }
                } else if (expected.isString != actual.isString || expected.content != actual.content) {
                    failures.add("$path: $expected != $actual")
                }
            }
            else -> failures.add("$path: type mismatch $expected vs $actual")
        }
    }

    @Test
    fun sharedVectorsMatchKotlinPool() {
        val doc = Json.parseToJsonElement(locateVectorsFile().readText()).jsonObject
        val scenarios = doc.getValue("scenarios").jsonArray
        assertTrue(scenarios.size >= 10)
        val failures = mutableListOf<String>()
        var totalFailures = 0
        var stepCount = 0
        for (scEl in scenarios) {
            val sc = scEl.jsonObject
            val name = sc.getValue("name").jsonPrimitive.content
            var state = parseRelayPoolState(sc.getValue("initial").toString())
            val steps = sc.getValue("steps").jsonArray
            steps.forEachIndexed { idx, stEl ->
                stepCount++
                val step = stEl.jsonObject
                val now = step.longOr("now", 0L)
                val rawOnline = step.boolOr("rawOnline", true)
                val transitionAt = step.longOr("transitionAt", 0L)
                val online = poolOnlineHint(rawOnline, transitionAt, now)
                val op = step.getValue("op").jsonPrimitive.content
                val actual: JsonElement = when (op) {
                    "reconcile" -> {
                        val obs = step.getValue("relays").jsonArray.map { oEl ->
                            val o = oEl.jsonObject
                            RelayObservation(
                                addr = o.strOrNull("addr") ?: "",
                                enabled = o.boolOr("enabled", true),
                                state = o.strOrNull("state"),
                                probeOk = o["probeOk"]?.jsonPrimitive?.booleanOrNull,
                                sending = o.boolOr("sending", false),
                                coreKarma = o["coreKarma"]?.jsonPrimitive?.doubleOrNull,
                            )
                        }
                        val maxActive = step.longOr("maxActive", 2L).toInt()
                        val allowAutoSwap = step.boolOr("allowAutoSwap", true)
                        val res = reconcilePool(
                            state,
                            obs,
                            now,
                            online = online,
                            maxActive = maxActive,
                            allowAutoSwap = allowAutoSwap,
                        )
                        state = res.state
                        resultElement(res)
                    }
                    "send_ok" -> {
                        val signal = step.strOrNull("signal") ?: "send_ok"
                        val addr = step.strOrNull("addr") ?: ""
                        val next = recordKarmaSignal(state, addr, signal, now, online)
                        state = next
                        buildJsonObject { put("state", stateElement(next)) }
                    }
                    else -> error("unknown vector op: $op")
                }
                val before = failures.size
                compareJson(step.getValue("expect"), actual, "$name[$idx]", failures)
                if (failures.size > before) totalFailures++
            }
        }
        assertTrue(stepCount >= 50, "expected >=50 steps, ran $stepCount")
        assertEquals(0, totalFailures, failures.take(50).joinToString("\n"))
    }
}
