// ReactionNotices.kt — in-chat "Name reacted 😉 to …" service rows (#851).
// Port of app/js/reaction-notices.js: one notice per (message, reactor);
// re-taps and emoji changes update the row and move it to the bottom, a
// fully removed reaction drops it. Self (contact 1) never produces a notice.
// The core never sees this — the store mirrors the per-contact reaction
// state and is gated by the drawer switch (velta-reaction-notices, absent
// = on), persisted per account in the platform pref store.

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

/** One row: who reacted with what to which message. */
data class ReactionNotice(
    val msgId: Long,
    val chatId: Long,
    val contactId: Long,
    val name: String,
    val emoji: String,
    val ts: Long,
    val snippet: String,
)

/** Web snippetFor: first line, ~48 chars; files fall back to their name. */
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

/** Diff one message's per-contact reaction state into the store (pure —
 *  desktopTest asserts the upsert / update-and-bump / drop rules). */
fun updateNoticeStore(
    store: Map<Long, List<ReactionNotice>>,
    chatId: Long,
    msgId: Long,
    snippet: String,
    byContact: Map<Long, List<String>>,
    ts: Long,
    nameOf: (Long) -> String,
): Map<Long, List<ReactionNotice>> {
    val out = store.toMutableMap()
    val list = (out[chatId] ?: emptyList()).toMutableList()
    list.removeAll { it.msgId == msgId && it.contactId !in byContact }
    for ((contactId, emojis) in byContact) {
        if (contactId == 1L || emojis.isEmpty()) continue
        list.removeAll { it.msgId == msgId && it.contactId == contactId }
        list += ReactionNotice(msgId, chatId, contactId, nameOf(contactId), emojis.joinToString(""), ts, snippet)
    }
    if (list.isEmpty()) out.remove(chatId) else out[chatId] = list
    val all = out.values.flatten()
    if (all.size <= REACTION_NOTICES_MAX) return out
    val keep = all.sortedByDescending { it.ts }.take(REACTION_NOTICES_MAX)
        .map { it.msgId to it.contactId }.toSet()
    return out.mapValues { (_, l) -> l.filter { (it.msgId to it.contactId) in keep } }
        .filterValues { it.isNotEmpty() }
}

fun noticeStoreToJson(store: Map<Long, List<ReactionNotice>>): String {
    val root = buildJsonObject {
        for ((chatId, list) in store) {
            put(chatId.toString(), buildJsonArray {
                for (n in list) add(buildJsonObject {
                    put("msgId", n.msgId)
                    put("chatId", n.chatId)
                    put("contactId", n.contactId)
                    put("name", n.name)
                    put("emoji", n.emoji)
                    put("ts", n.ts)
                    put("snippet", n.snippet)
                })
            })
        }
    }
    return Json.encodeToString(JsonObject.serializer(), root)
}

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
                    name = str("name") ?: "",
                    emoji = str("emoji") ?: "",
                    ts = num("ts") ?: 0L,
                    snippet = str("snippet") ?: "",
                )
            }
            if (list.isNotEmpty()) out[id] = list
        }
        out
    }.getOrDefault(emptyMap())
}
