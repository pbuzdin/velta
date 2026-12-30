package org.velta.kmp.core

import androidx.compose.runtime.Immutable
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/**
 * Wire models for the subset of the deltachat JSON-RPC surface P1 consumes.
 * All decoding is lenient (`ignoreUnknownKeys`): fields we don't render yet
 * are simply dropped, so minor core additions don't break the client.
 */

@Serializable
data class Account(
    val id: Long = 0,
    val addr: String? = null,
    val displayName: String? = null,
    /** "Configured" or "Unconfigured". This is what get_account_info sends. */
    val kind: String? = null,
    /** Fixture-only. The live core sends [kind], not this field. */
    val isConfigured: Boolean? = null,
) {
    val configured: Boolean get() = kind == "Configured" || isConfigured == true
}

/** `ChatListItemFetchResult::ChatListItem` (tagged `kind`), error variants dropped. */
@Immutable
@Serializable
data class ChatListItem(
    val kind: String = "ChatListItem",
    val id: Long = 0,
    val name: String = "",
    val avatarPath: String? = null,
    val color: String? = null,
    val summaryText1: String = "",
    val summaryText2: String = "",
    /** Last message's state number (web summaryStatus: 18-28 = outgoing). */
    val summaryStatus: Int = 0,
    /** JsonrpcChatType variant name ("Single"/"Group"/"Mailinglist"/"OutBroadcast"/"InBroadcast"). */
    val chatType: String? = null,
    /** The dm contact of a 1:1 chat (web dmChatContact) — known-contacts + bots. */
    val dmChatContact: Long? = null,
    /** MessageViewtype of the last message (web lastMessageType) — preview emoji prefixes. */
    val lastMessageType: String? = null,
    val lastUpdated: Long? = null,
    val freshMessageCounter: Int = 0,
    val isContactRequest: Boolean = false,
    val isGroup: Boolean = false,
    val isSelfTalk: Boolean = false,
    val isDeviceTalk: Boolean = false,
    val isArchived: Boolean = false,
    val isPinned: Boolean = false,
    val isMuted: Boolean = false,
    /** Core 2.71 (chatmail/core#9006) dropped this field: every chat is
     *  encrypted now, so a missing flag counts as encrypted. */
    val isEncrypted: Boolean = true,
    /** `ArchiveLink` fresh counter rides this field via kind != ChatListItem. */
    val error: String? = null,
)

/** `MessageLoadResult::Message` (tagged `kind` = "message", enum-level camelCase); `loadingError` is dropped. */
@Immutable // #507: lets Compose skip unchanged bubbles; `reactions` compares structurally.
@Serializable
data class MessageObject(
    val kind: String = "message",
    val id: Long = 0,
    val chatId: Long = 0,
    val fromId: Long = 0,
    val text: String = "",
    /** MessageViewtype serializes as a string variant name ("Text", "Image", …). */
    val viewType: String = "Text",
    val state: Int = 0,
    val timestamp: Long = 0,
    val sortTimestamp: Long? = null,
    val isInfo: Boolean = false,
    val isForwarded: Boolean = false,
    val showPadlock: Boolean = true,
    /** Raw `Reactions` object (`contactsByReaction`: emoji → contact list); parsed leniently in the UI. */
    val reactions: kotlinx.serialization.json.JsonElement? = null,
    /** Quoted message (`MessageQuote`, tag "kind": JustText | WithMessage; the
     * WithMessage variant is camelCase on the wire). */
    val quote: MessageQuote? = null,
    val file: String? = null,
    val fileName: String? = null,
    /** Attachment byte count (wire `fileBytes`) — the web renders it as the size chip. */
    val fileBytes: Long? = null,
    /** Media duration in ms (wire `duration`) — video/voice cards show it as m:ss. */
    val duration: Long? = null,
    /** Core-reported image pixel size (0 when unknown) — reserves the box before decode. */
    val dimensionsWidth: Int? = null,
    val dimensionsHeight: Int? = null,
    val error: String? = null,
    /** #391 relay that sent this message, or last tried. */
    val sentVia: String? = null,
    /** Core `receivedTimestamp` (seconds) — message info "Received". */
    val receivedTimestamp: Long = 0,
    /** Core mime_modified: an HTML original exists (no Edit, msg-edit.js). */
    val hasHtml: Boolean = false,
    val isEdited: Boolean = false,
    /** Core pinned-messages state (set_pinned_message_state). */
    val isPinned: Boolean = false,
    /** Core `DownloadState` variant ("Done", "Available", "Failure", "InProgress", …). */
    val downloadState: String? = null,
    val fileMime: String? = null,
    /** Sender contact (message info "From"). */
    val sender: Contact? = null,
    val overrideSenderName: String? = null,
)

/** Core `MessageQuote` (message.rs): JustText carries only the text;
 * WithMessage adds the author + metadata (camelCase via serde rename_all). */
@Immutable
@Serializable
data class MessageQuote(
    val kind: String = "JustText",
    val text: String? = null,
    val authorDisplayName: String? = null,
    val authorDisplayColor: String? = null,
    val viewType: String? = null,
    val image: String? = null,
    val messageId: Long? = null,
)

/** DC contact (camelCase) — used for sender names in group chats. */
@Immutable
@Serializable
data class Contact(
    val id: Long = 0,
    val name: String = "",
    val displayName: String = "",
    /** The peer's From-header name. Core sends camelCase authName. For a bot
     *  it keeps moving after a local rename has frozen display_name. */
    val authName: String = "",
    val address: String = "",
    val color: String? = null,
    val profileImage: String? = null,
    val lastSeen: Long = 0,
    val isBlocked: Boolean = false,
    /** Profile bio (the self contact carries the selfstatus). */
    val status: String = "",
    /** Core sends camelCase isBot on every ContactObject (web _mapContact). */
    val isBot: Boolean = false,
)

/** Chat draft (camelCase) — text + optional quote; file fields not used yet. */
@Serializable
data class Draft(
    val text: String? = null,
    val quotedMessageId: Long? = null,
    val file: String? = null,
)

/** One configured transport (relay) — subset of EnteredLoginParam we render. */
@Serializable
data class TransportLogin(
    val addr: String = "",
    val imapServer: String? = null,
    val smtpServer: String? = null,
)

/**
 * Relay capabilities per `JsonrpcTransportServerMetadata` (core patch #168).
 * Tri-state flags: null = not known yet (IMAP capabilities only exist after
 * the relay's first connection). Server-reported strings are plain text.
 */
@Serializable
data class ServerMetadata(
    val hasTurn: Boolean? = null,
    val irohRelay: String? = null,
    val supportsPush: Boolean? = null,
    val canIdle: Boolean? = null,
    val canCompress: Boolean? = null,
    val maxSmtpRcptTo: Long? = null,
    val comment: String? = null,
    val admin: String? = null,
)

/** A relay card: transport address + its metadata (when the core knows it). */
data class RelayCard(
    val addr: String,
    val metadata: ServerMetadata? = null,
    /** False when the user paused this relay (core patch #189). Missing state = on. */
    val enabled: Boolean = true,
    /** The address new messages go out through (pin, else configured, else first). */
    val sending: Boolean = false,
    /** #393 score once this network has 3 samples. Null until then. */
    val karma: Int? = null,
    /** #391 last connect or SMTP error for this relay. */
    val lastError: String? = null,
)

/** One row of `list_transport_states` (core patch #189). */
@Serializable
internal data class TransportState(
    val addr: String = "",
    val enabled: Boolean = true,
)

/** Pin key the web writes (`rpc-core.js` SEND_TRANSPORT_KEY). Per device. */
internal const val SEND_TRANSPORT_KEY = "ui.velta.send_transport"

/** `ui.velta.smtp_last_error` from core (#391). Addr → last error text. */
internal fun relayLastErrors(json: String?): Map<String, String> {
    if (json.isNullOrBlank()) return emptyMap()
    val obj = runCatching { Json.parseToJsonElement(json) }.getOrNull() as? JsonObject ?: return emptyMap()
    val out = HashMap<String, String>()
    for ((addr, value) in obj) {
        val text = (value as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() } ?: continue
        out[addr] = text
    }
    return out
}

private fun relayEntryEnabled(enabledByAddr: Map<String, Boolean>, addr: String): Boolean =
    enabledByAddr.entries.firstOrNull { it.key.equals(addr, ignoreCase = true) }?.value != false

/**
 * Which address is "sending": an enabled pin that names a configured transport,
 * else an enabled `configured_addr`, else the first enabled transport (falling
 * back to `configured_addr` / first transport when every relay is paused, or
 * failing open when `enabledByAddr` is unknown). Case-insensitive, web `sameAddr`.
 */
internal fun relaySendAddr(
    addrs: List<String>,
    pin: String?,
    configured: String?,
    enabledByAddr: Map<String, Boolean> = emptyMap(),
): String? {
    fun match(candidate: String?, onlyEnabled: Boolean): String? {
        val c = candidate?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        return addrs.firstOrNull { it.equals(c, ignoreCase = true) && (!onlyEnabled || relayEntryEnabled(enabledByAddr, it)) }
    }
    return match(pin, true) ?: match(configured, true)
        ?: addrs.firstOrNull { relayEntryEnabled(enabledByAddr, it) }
        ?: match(configured, false) ?: addrs.firstOrNull()
}

/**
 * The send pin is only a live sending candidate while its relay is enabled —
 * core refuses to dial a paused pin (velta_pinned_transport checks the
 * disabled set), so a disabled pinned relay must not be marked "· sending".
 * Fail-open when the relay's state is missing from `enabledByAddr`.
 */
internal fun liveSendPin(pin: String?, enabledByAddr: Map<String, Boolean>): String? =
    pin?.trim()?.takeIf { it.isNotEmpty() && relayEntryEnabled(enabledByAddr, it) }

/** `ui.velta.karma` from core (#393). Scores with fewer than 3 samples are dropped. */
internal const val RELAY_KARMA_MIN = 3

internal fun relayKarma(json: String?): Map<String, Int> {
    if (json.isNullOrBlank()) return emptyMap()
    val obj = runCatching { Json.parseToJsonElement(json) }.getOrNull() as? JsonObject ?: return emptyMap()
    val out = HashMap<String, Int>()
    for ((addr, value) in obj) {
        val row = value as? JsonObject ?: continue
        val n = (row["n"] as? JsonPrimitive)?.content?.toLongOrNull() ?: continue
        val s = (row["s"] as? JsonPrimitive)?.content?.toLongOrNull() ?: continue
        if (n >= RELAY_KARMA_MIN) out[addr] = s.toInt()
    }
    return out
}

/** Core `s` is in milli-units (-1000..1000) while local pool karma is -100..100:
 *  convert before mixing them so `card.karma ?: localKarma` stays one scale (#1129). */
internal fun coreScoreToPoolScale(score: Int): Int =
    // floor(x + 0.5) matches web Math.round (ties toward +inf), not half-away-from-zero.
    kotlin.math.floor(score / 10.0 + 0.5).toInt().coerceIn(-100, 100)

/** The score as the relay card shows it (#393; app.js `.relay-karma`): "+1" or "-8". */
internal fun relayKarmaText(score: Int): String = if (score > 0) "+$score" else score.toString()

/** What TalkBack reads for that mark: [spoken] is the translated
 *  "Relay score {score} over the last 10 hours on this network". */
internal fun relayKarmaLabel(score: Int, spoken: String): String =
    spoken.replace("{score}", relayKarmaText(score))

/**
 * Parsed QR (core `Qr` oneOf, tagged by `kind`). Only the fields the join
 * flow routes on are decoded; everything else stays ignored (lenient).
 * Kinds: "account" = relay invite (add_transport_from_qr),
 * "askVerifyContact"/"askVerifyGroup"/"askJoinBroadcast" = secure-join,
 * "text" = not a DC QR, others = informational.
 */
@Serializable
data class CoreQr(
    val kind: String = "text",
    val text: String? = null,
    val domain: String? = null,
    val grpname: String? = null,
    val contactId: Long? = null,
) {
    val isAccountInvite: Boolean get() = kind == "account"
    /** DCLOGIN: an address (+password) sign-in to an existing relay account. */
    val isLoginInvite: Boolean get() = kind == "login"
    val isSecureJoin: Boolean
        get() = kind == "askVerifyContact" || kind == "askVerifyGroup" || kind == "askJoinBroadcast"

    /** DCACCEPT: the other device is showing a QR because it wants this profile. */
    val isAcceptBackup: Boolean get() = kind == "acceptBackup"
}

/**
 * Core event as returned inside a `get_next_event_batch` array:
 * `{contextId, event: {kind, ...}}` — the inner event is kept raw; consumers
 * match on `kind` (ConfigureProgress, MsgsChanged, IncomingMsg, …).
 * `contextId` is the ACCOUNT id (deltachat-jsonrpc events.rs) — #334: it
 * was read as `accountId`, never matched the wire, and was always null.
 */
@OptIn(kotlinx.serialization.ExperimentalSerializationApi::class)
@Serializable
data class CoreEvent(
    @kotlinx.serialization.SerialName("contextId")
    @kotlinx.serialization.json.JsonNames("accountId")
    val accountId: Long? = null,
    val event: kotlinx.serialization.json.JsonObject? = null,
) {
    val kind: String?
        get() = (event?.get("kind") as? kotlinx.serialization.json.JsonPrimitive)?.content
}
