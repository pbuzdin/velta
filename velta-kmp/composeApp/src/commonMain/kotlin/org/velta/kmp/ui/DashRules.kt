package org.velta.kmp.ui

import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.serializer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.velta.kmp.core.RpcClient
import org.velta.kmp.core.RpcTransport

/** Files strictly over this go via Dash when the contact has proved it. */
internal const val XFER_THRESHOLD = 6L * 1024 * 1024

/** Chatmail's message cap minus encryption and base64 overhead. */
internal const val XFER_EMAIL_MAX = 22L * 1024 * 1024

/** A delivered offer stays up this long for the sender's other devices. */
internal const val XFER_DELIVERED_GRACE_MS = 60L * 60 * 1000

internal const val XFER_CAPABILITY_KEY = "ui.velta.xfer"
internal const val XFER_PREF = "velta-iroh-xfer"
internal const val XFER_PENDING_PREF = "velta-iroh-xfer-pending"

internal const val DASH_LINK_PREFIX = "https://velta.cc/dash/#transfer="

internal const val XFER_SETTING_HINT =
    "Fast transfer for files over 6 MB, directly between devices. It starts with a Velta contact after you both exchange a message; email is the fallback."

internal const val XFER_CARD_LINE =
    "📦 {name} ({size}) was sent with Velta Dash, which sends files up to 2 GB straight between Velta apps."

internal const val XFER_CARD_LINK = "Open it in Velta, or get the file here: {link}"

internal const val XFER_OFFER_TOO_BIG =
    "Velta Dash couldn't prepare the file ({error}), and it is too big for email (max {n} MB). Nothing was sent."

private val HASH_RE = Regex("^[0-9a-f]{64}$")

private val pendingJson = Json { ignoreUnknownKeys = true; encodeDefaults = false }

/** Absent or anything other than "0" is on, matching the web pref. */
internal fun dashEnabled(pref: String?): Boolean = pref != "0"

internal fun peerCapabilityKey(contactId: Long): String = "$XFER_CAPABILITY_KEY.peer.$contactId"

/** "iroh" or "email". Size is plaintext bytes; the threshold is strict. */
internal fun chooseRoute(
    size: Long,
    oneToOne: Boolean,
    peerIsVelta: Boolean,
    enabled: Boolean,
    available: Boolean,
): String =
    if (enabled && available && oneToOne && peerIsVelta && size > XFER_THRESHOLD) "iroh" else "email"

/** A failed offer still mails the file when it fits in a chatmail message. */
internal fun offerFailureSendsFile(size: Long): Boolean = size <= XFER_EMAIL_MAX

internal fun fileCardText(name: String, size: Long, ticket: String, t: (String) -> String = { it }): String {
    val line1 = t(XFER_CARD_LINE).replace("{name}", name).replace("{size}", fmtXferSize(size))
    val line2 = t(XFER_CARD_LINK).replace("{link}", DASH_LINK_PREFIX + ticket)
    return "$line1\n$line2"
}

internal fun resendRequestText(hash: String): String = "$XFER_RESEND_PREFIX$hash"

/** The whole message is exactly `VXFER-RESEND:` plus a 64-hex hash. */
internal fun parseResendRequest(text: String): String? {
    val trimmed = text.trim()
    if (!trimmed.startsWith(XFER_RESEND_PREFIX)) return null
    val hash = trimmed.removePrefix(XFER_RESEND_PREFIX)
    return hash.takeIf { HASH_RE.matches(it) }
}

/** Composer caption that is not the explainer or the ticket. Lines that
 *  merely point at velta.cc/dash (a release post) stay: they are prose,
 *  not offer machinery, and dropping them ate the post text. */
internal fun dashCaption(text: String): String =
    text.lineSequence()
        .filter { line -> line.isNotBlank() && findTicket(line) == null && !looksLikeXferSentence(line) }
        .joinToString("\n")
        .trim()

/** https URL only. Anything else is direct-only; no relay hostname is assumed. */
internal fun httpsRelay(url: String?): String? {
    val u = url?.trim() ?: return null
    if (!u.startsWith("https://")) return null
    val host = u.removePrefix("https://").substringBefore('/').substringBefore('?')
    if (host.isEmpty() || host.any { it.isWhitespace() }) return null
    return u
}

/** Mail domain of each address, lowercased, de-duplicated. */
internal fun peerDomains(addrs: List<String>): List<String> {
    val out = LinkedHashSet<String>()
    for (addr in addrs) {
        val domain = addr.substringAfter('@', "").trim().lowercase()
        if (domain.isNotEmpty() && domain.all { it in 'a'..'z' || it in '0'..'9' || it == '.' || it == '-' }) {
            out.add(domain)
        }
    }
    return out.toList()
}

internal sealed class DashFetchUi {
    data object Waiting : DashFetchUi()
    data class Fetching(val done: Long, val size: Long) : DashFetchUi()
    data class Open(val path: String) : DashFetchUi()
    data object Retry : DashFetchUi()
    data object Ask : DashFetchUi()
    data object Asked : DashFetchUi()
    data class Failed(val message: String) : DashFetchUi()
}

/** Web autoAllowed (iroh-xfer-ui.js): Dash dials iroh directly, so never
 *  auto-fetch when Dash/Text-only is off, in a contact request or Saved
 *  Messages, or while a proxy is configured (the proxy would be bypassed). */
internal fun dashAutoFetchAllowed(
    dashOn: Boolean,
    textOnlyMode: String,
    isContactRequest: Boolean,
    isSelfTalk: Boolean,
    proxyConfigured: Boolean,
): Boolean =
    dashOn && textOnlyMode != "all" && !isContactRequest && !isSelfTalk && !proxyConfigured

internal data class DashProgress(val hash: String, val done: Long, val size: Long)

internal fun isDashProgressLine(line: String): Boolean = line.contains("\"event\":\"xfer-progress\"")

internal fun parseDashProgress(line: String): DashProgress? {
    val obj = runCatching { Json.parseToJsonElement(line).jsonObject }.getOrNull() ?: return null
    if (obj["event"]?.jsonPrimitive?.contentOrNull != "xfer-progress") return null
    val hash = obj["hash"]?.jsonPrimitive?.contentOrNull ?: return null
    val done = obj["done"]?.jsonPrimitive?.longOrNull ?: return null
    val size = obj["size"]?.jsonPrimitive?.longOrNull ?: return null
    return DashProgress(hash, done, size)
}

internal data class FetchOutcome(val path: String?, val error: String?, val code: String?, val email: Boolean)

internal fun parseFetchOutcome(el: JsonElement): FetchOutcome {
    val obj = el as? JsonObject ?: return FetchOutcome(null, "failed", null, false)
    return FetchOutcome(
        path = obj["path"]?.jsonPrimitive?.contentOrNull,
        error = obj["error"]?.jsonPrimitive?.contentOrNull,
        code = obj["code"]?.jsonPrimitive?.contentOrNull,
        email = obj["email"]?.jsonPrimitive?.booleanOrNull == true,
    )
}

/** What the bubble does with a finished fetch. `io` is a broken stream. */
internal fun fetchUi(outcome: FetchOutcome, size: Long): DashFetchUi {
    val path = outcome.path
    if (!path.isNullOrBlank()) return DashFetchUi.Open(path)
    if (outcome.code == "io") return DashFetchUi.Retry
    if (outcome.email && size <= XFER_EMAIL_MAX) return DashFetchUi.Ask
    return DashFetchUi.Failed(outcome.error ?: "failed")
}

@Serializable
internal data class PendingOffer(
    val chatId: Long,
    val name: String,
    val size: Long,
    val exp: Long,
    val path: String,
    val deliveredAt: Long? = null,
    val selfMailed: Boolean = false,
    val accountId: Long? = null,
)

internal data class OfferStatus(val size: Long, val exp: Long, val delivered: Long, val path: String)

internal data class SweepPlan(
    val pending: Map<String, PendingOffer>,
    val mail: List<Pair<String, PendingOffer>>,
    val withdraw: List<String>,
)

internal fun parsePending(raw: String?): Map<String, PendingOffer> {
    if (raw.isNullOrBlank()) return emptyMap()
    val obj = runCatching { pendingJson.parseToJsonElement(raw).jsonObject }.getOrNull() ?: return emptyMap()
    val out = LinkedHashMap<String, PendingOffer>()
    for ((hash, value) in obj) {
        if (!HASH_RE.matches(hash)) continue
        val offer = runCatching { pendingJson.decodeFromJsonElement(PendingOffer.serializer(), value) }.getOrNull()
            ?: continue
        out[hash] = offer
    }
    return out
}

internal fun encodePending(pending: Map<String, PendingOffer>): String {
    if (pending.isEmpty()) return ""
    return pendingJson.encodeToString(MapSerializer(serializer<String>(), PendingOffer.serializer()), pending)
}

/**
 * One resume pass. Null status drops the offer. A delivered offer is
 * withdrawn once it has been up for [XFER_DELIVERED_GRACE_MS] (or it expired).
 * An expired undelivered offer is mailed unless email cannot carry it.
 * A missing status key is left for the next pass. Other accounts are left.
 */
internal fun planSweep(
    pending: Map<String, PendingOffer>,
    status: Map<String, OfferStatus?>,
    nowMs: Long,
    accountId: Long,
): SweepPlan {
    val next = LinkedHashMap(pending)
    val mail = mutableListOf<Pair<String, PendingOffer>>()
    val withdraw = mutableListOf<String>()
    for ((hash, offer) in pending) {
        if (offer.accountId != null && offer.accountId != accountId) continue
        if (!status.containsKey(hash)) continue
        val row = status[hash]
        if (row == null) {
            next.remove(hash)
            withdraw.add(hash)
            continue
        }
        var current = offer
        if (row.path.isNotEmpty() && row.path != current.path) {
            current = current.copy(path = row.path)
        }
        if (row.delivered != 0L && current.deliveredAt == null) {
            current = current.copy(deliveredAt = nowMs)
        }
        next[hash] = current
        val expired = current.exp * 1000 <= nowMs
        val deliveredAt = current.deliveredAt
        if (deliveredAt != null && (expired || nowMs - deliveredAt >= XFER_DELIVERED_GRACE_MS)) {
            next.remove(hash)
            withdraw.add(hash)
            continue
        }
        if (expired) {
            if (current.size > XFER_EMAIL_MAX || current.path.isBlank()) {
                next.remove(hash)
                withdraw.add(hash)
            } else {
                mail.add(hash to current)
            }
        }
    }
    return SweepPlan(next, mail, withdraw)
}

internal fun parseOfferStatus(el: JsonElement): Map<String, OfferStatus?> {
    val obj = el as? JsonObject ?: return emptyMap()
    val out = LinkedHashMap<String, OfferStatus?>()
    for ((hash, value) in obj) {
        if (value is JsonPrimitive && value.contentOrNull == "null") {
            out[hash] = null
            continue
        }
        val row = value as? JsonObject
        if (row == null) {
            out[hash] = null
            continue
        }
        out[hash] = OfferStatus(
            size = row["size"]?.jsonPrimitive?.longOrNull ?: 0L,
            exp = row["exp"]?.jsonPrimitive?.longOrNull ?: 0L,
            delivered = row["delivered"]?.jsonPrimitive?.longOrNull ?: 0L,
            path = row["path"]?.jsonPrimitive?.contentOrNull.orEmpty(),
        )
    }
    return out
}

/**
 * Progress lines have no id. They are peeled off before [RpcClient], which
 * drops lines that are neither a response nor a method. [onProgress] runs
 * on the engine thread and must not call back into Dash.
 */
internal class DashLineSplit(
    private val inner: RpcTransport,
    private val onProgress: (String) -> Unit,
) : RpcTransport {
    override fun start(onLine: (String) -> Unit, onExit: () -> Unit) {
        inner.start(
            onLine = { line -> if (isDashProgressLine(line)) onProgress(line) else onLine(line) },
            onExit = onExit,
        )
    }

    override fun send(line: String) = inner.send(line)

    override fun close() = inner.close()
}

/** JSON-RPC to the Dash engine. Timeouts are off: the engine returns on a stall. */
internal class VeltaDash(private val client: RpcClient) : AutoCloseable {
    suspend fun offer(path: String, relay: String?, name: String?): String {
        val el = client.call(
            "xfer_offer",
            RpcClient.params(RpcClient.param(path), nullable(relay), nullable(name)),
            timeoutMs = null,
        )
        return (el as? JsonPrimitive)?.contentOrNull ?: error("no ticket")
    }

    suspend fun fetch(ticket: String, relay: String?, peers: List<String>?): FetchOutcome {
        val peersEl = if (peers == null) RpcClient.nullParam() else JsonArray(peers.map { JsonPrimitive(it) })
        val el = client.call(
            "xfer_fetch",
            RpcClient.params(RpcClient.param(ticket), nullable(relay), peersEl),
            timeoutMs = null,
        )
        return parseFetchOutcome(el)
    }

    suspend fun withdraw(hash: String, relay: String?) {
        client.call(
            "xfer_withdraw",
            RpcClient.params(RpcClient.param(hash), nullable(relay)),
            timeoutMs = null,
        )
    }

    suspend fun status(hashes: List<String>, relay: String?): Map<String, OfferStatus?> {
        val el = client.call(
            "xfer_status",
            RpcClient.params(JsonArray(hashes.map { JsonPrimitive(it) }), nullable(relay)),
            timeoutMs = null,
        )
        return parseOfferStatus(el)
    }

    suspend fun fileSize(path: String): Long {
        val el = client.call("xfer_file_size", RpcClient.params(RpcClient.param(path)), timeoutMs = null)
        return (el as? JsonPrimitive)?.longOrNull ?: error("no size")
    }

    override fun close() = client.close()

    private fun nullable(value: String?) = if (value != null) RpcClient.param(value) else RpcClient.nullParam()
}
