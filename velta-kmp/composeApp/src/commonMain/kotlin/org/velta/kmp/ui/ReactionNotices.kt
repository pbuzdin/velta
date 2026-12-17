// ReactionNotices.kt — in-chat "Name reacted 😉 to …" service rows (#851).
// Port of app/js/reaction-notices.js: one notice per (message, reactor).
// The same emoji leaves the row's timestamp put; an emoji change restamps
// it so it sorts to the bottom. A fully removed reaction drops it. Self
// (contact 1) produces a notice too. Persisted per account as ids + emoji
// only — names and message text are resolved at render. A row older than a
// day is dropped. Gated by the drawer switch (velta-reaction-notices,
// absent = on).

package org.velta.kmp.ui

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

const val REACTION_PREVIEW_KEY = "velta-reaction-preview"
const val REACTION_NOTICES_KEY = "velta-reaction-notices"

/** Web reaction-notices.js MAX_PER_ACCOUNT: prune oldest across all chats. */
const val REACTION_NOTICES_MAX = 100

/** Web NOTICE_TTL_MS: a row older than a day is dropped. */
const val REACTION_NOTICE_TTL_MS = 24L * 60L * 60L * 1000L

/** One row: who reacted with what to which message. Text is not stored. */
data class ReactionNotice(
    val msgId: Long,
    val chatId: Long,
    val contactId: Long,
    val emoji: String,
    val ts: Long,
)

/** Web snippetFor: first line, ~48 chars; files fall back to their name.
 *  Render-time only. */
/** Name to show on a notice. Core `name` is often blank; `displayName` is the label. */
fun noticeContactLabel(displayName: String?, name: String?): String? =
    displayName?.takeIf { it.isNotBlank() } ?: name?.takeIf { it.isNotBlank() }

fun noticeSnippetOf(text: String?, fileName: String?): String {
    val raw = (text?.takeIf { it.isNotBlank() } ?: fileName ?: "").trim()
    val line = raw.split("\n").firstOrNull() ?: ""
    return if (line.length > 48) line.take(48).trimEnd() + "…" else line
}

/** Core `Reactions` camelCase wire shape: contactId → [emoji] (one per
 *  contact today, list for historical reasons). */
fun reactionsByContactOf(reactions: JsonElement?): Map<Long, List<String>> {
    val by = (reactions as? JsonObject)?.get("reactionsByContact") as? JsonObject ?: return emptyMap()
    val out = LinkedHashMap<Long, List<String>>()
    for ((k, v) in by) {
        val id = k.toLongOrNull() ?: continue
        val list = (v as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.content } ?: continue
        out[id] = list
    }
    return out
}

/** Drop expired rows, then cap at [REACTION_NOTICES_MAX] newest. [now] is
 *  the caller's clock (tests pass the event timestamp). */
fun pruneNoticeStore(
    store: Map<Long, List<ReactionNotice>>,
    now: Long,
): Map<Long, List<ReactionNotice>> {
    val fresh = store.mapValues { (_, l) -> l.filter { now - it.ts <= REACTION_NOTICE_TTL_MS } }
        .filterValues { it.isNotEmpty() }
    val all = fresh.values.flatten()
    if (all.size <= REACTION_NOTICES_MAX) return fresh
    val keep = all.sortedByDescending { it.ts }.take(REACTION_NOTICES_MAX)
        .map { it.msgId to it.contactId }.toSet()
    return fresh.mapValues { (_, l) -> l.filter { (it.msgId to it.contactId) in keep } }
        .filterValues { it.isNotEmpty() }
}

/** Diff one message's per-contact reaction state into the store (pure —
 *  desktopTest asserts upsert / same-emoji stays / emoji-change bumps / drop).
 *  Contact 1 (self) is included. */
fun updateNoticeStore(
    store: Map<Long, List<ReactionNotice>>,
    chatId: Long,
    msgId: Long,
    byContact: Map<Long, List<String>>,
    ts: Long,
): Map<Long, List<ReactionNotice>> {
    val out = store.toMutableMap()
    val list = (out[chatId] ?: emptyList()).toMutableList()
    list.removeAll { it.msgId == msgId && it.contactId !in byContact }
    for ((contactId, emojis) in byContact) {
        if (emojis.isEmpty()) continue
        val emoji = emojis.joinToString("")
        val idx = list.indexOfFirst { it.msgId == msgId && it.contactId == contactId }
        if (idx >= 0 && list[idx].emoji == emoji) continue
        if (idx >= 0) list.removeAt(idx)
        list += ReactionNotice(msgId, chatId, contactId, emoji, ts)
    }
    if (list.isEmpty()) out.remove(chatId) else out[chatId] = list
    return pruneNoticeStore(out, ts)
}

fun noticeStoreToJson(store: Map<Long, List<ReactionNotice>>): String {
    val root = buildJsonObject {
        for ((chatId, list) in store) {
            put(chatId.toString(), buildJsonArray {
                for (n in list) add(buildJsonObject {
                    put("msgId", n.msgId)
                    put("chatId", n.chatId)
                    put("contactId", n.contactId)
                    put("emoji", n.emoji)
                    put("ts", n.ts)
                })
            })
        }
    }
    return Json.encodeToString(JsonObject.serializer(), root)
}

/** Legacy `name` / `snippet` fields are ignored so a rewrite drops them. */
fun noticeStoreFromJson(raw: String?): Map<Long, List<ReactionNotice>> {
    if (raw.isNullOrBlank()) return emptyMap()
    return runCatching {
        val root = Json.parseToJsonElement(raw).jsonObject
        val out = LinkedHashMap<Long, List<ReactionNotice>>()
        for ((chatId, arr) in root) {
            val id = chatId.toLongOrNull() ?: continue
            val list = arr.jsonArray.mapNotNull { el ->
                val o = el as? JsonObject ?: return@mapNotNull null
                fun str(k: String) = (o[k] as? JsonPrimitive)?.content
                fun num(k: String) = (o[k] as? JsonPrimitive)?.longOrNull
                val msgId = num("msgId") ?: return@mapNotNull null
                ReactionNotice(
                    msgId = msgId,
                    chatId = num("chatId") ?: id,
                    contactId = num("contactId") ?: return@mapNotNull null,
                    emoji = str("emoji") ?: "",
                    ts = num("ts") ?: 0L,
                )
            }
            if (list.isNotEmpty()) out[id] = list
        }
        out
    }.getOrDefault(emptyMap())
}
