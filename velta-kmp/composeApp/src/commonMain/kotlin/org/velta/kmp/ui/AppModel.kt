package org.velta.kmp.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.TimeSource
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.velta.kmp.core.ChatHistoryPage
import org.velta.kmp.core.ChatListItem
import org.velta.kmp.core.Contact
import org.velta.kmp.core.CoreEvent
import org.velta.kmp.core.CorePlatform
import org.velta.kmp.core.MessageObject
import org.velta.kmp.core.RpcClient
import org.velta.kmp.core.RpcTransport
import org.velta.kmp.core.STORAGE_MODE_ENCRYPTED
import org.velta.kmp.core.STORAGE_MODE_STANDARD
import org.velta.kmp.core.StorageMode
import org.velta.kmp.core.VeltaCore
import org.velta.kmp.core.formatStorageBytes
import org.velta.kmp.core.importedAddrMatches
import org.velta.kmp.core.parseStorageMode
import org.velta.kmp.core.relayKarma
import org.velta.kmp.core.resolvedStorageMode
import org.velta.kmp.core.showStorageConvert
import org.velta.kmp.core.showStorageDelete
import org.velta.kmp.core.showStorageOptIn

private const val MSG_DELETE_WIPE_DEBOUNCE_MS: Long = 300L

/**
 * P2 application state: connect, RESUME a persisted account (the core's
 * accounts dir is the storage — no app-level settings), login fallback,
 * read paths with event-driven refresh.
 */
class AppModel(
    private val platform: CorePlatform,
    private val scope: CoroutineScope,
) {
    companion object {
        /** Unique per account + chat (#334): the Android notification tag. */
        fun notificationKey(accountId: Long, chatId: Long): String = "velta:$accountId:$chatId"

        /** Shade id for one account + chat. 40000..47999 stays clear of the
         *  sync card (1), call cards (2, 3), the sending card (4), and the
         *  old shared message id (1000). Message-group summaries start at
         *  30000 and can land inside this range, but they are keyed by the
         *  group tag while cards use the per-chat tag, so (tag, id) never
         *  collides. */
        fun messageNotificationId(accountId: Long, chatId: Long): Int {
            val mixed = accountId * 31L + chatId
            val slot = (mixed xor (mixed ushr 17)).toInt() and 0x1FFF
            return 40_000 + (slot % 8_000)
        }

        /** A clear that landed during the chat lookup, or this chat now
         *  being on screen, must not put the card back. */
        internal fun shouldPostChatNotice(
            capturedToken: Int,
            currentToken: Int,
            foregroundOnThisChat: Boolean,
        ): Boolean = capturedToken == currentToken && !foregroundOnThisChat

        /** Incoming states the core still counts as unread
         * (core message.rs: 10 InFresh, 13 InNoticed; 16 = InSeen). */
        fun isUnseenIncoming(m: MessageObject): Boolean =
            m.fromId > 1L && !m.isInfo && (m.state == 10 || m.state == 13)

        /** Messages fetched per page in the chat view (#223). */
        const val MESSAGE_PAGE_SIZE = 200

        /** #57 chip bar (web index.html:48-54, in order). */
        val CHAT_CATEGORIES = listOf("all", "unread", "people", "groups", "channels", "bots", "system")

        /** Chat-list reaction overlay. Absent or anything but "0" is on. */
        private const val REACTION_PREVIEW_KEY = "velta-reaction-preview"

        /** App log lines worth an error row in the diagnostics log (log()). */
        private val LOG_ERROR_HINT = Regex("fail|error|crash", RegexOption.IGNORE_CASE)

        /** Invite-link domains (web BUILTIN_HOSTS, invites.js:15 — velta.cc
         * default-first; mirrors AndroidManifest intent filters). */
        val INVITE_HOSTS = BUILTIN_INVITE_HOSTS
    }

    sealed interface Screen {
        /** Startup-only: rendered as a blank themed frame until resumeSession
         * picks Login or ChatList — never flashes onboarding to a resumed account. */
        data object Booting : Screen
        data object Login : Screen
        data object ChatList : Screen
        data object Relays : Screen
        data object Accounts : Screen
        data object Join : Screen
        data object Settings : Screen
        /** Privacy & security: storage mode, convert, and the encrypted archive. */
        data object Storage : Screen
        /** Velta Diagnostics log view, opened from Settings (back returns there). */
        data object Diagnostics : Screen
        data class Chat(val chatId: Long, val title: String, val isGroup: Boolean) : Screen
        data class Profile(val chatId: Long, val title: String, val back: Chat? = null) : Screen
        /** A running webxdc app (P3a runtime): WebView hosts the archive. */
        data class Webxdc(val msgId: Long, val title: String, val back: Chat? = null) : Screen
        /** Original HTML mail, or an HTML file. [path] is read by the Android viewer. */
        data class Html(val title: String, val html: String, val path: String?, val back: Chat?) : Screen
        /** A Velta Loop chat. [id] is `p2p:` or `p2pg:`, never a core chat id. */
        data class LoopChat(val id: String, val title: String, val isGroup: Boolean) : Screen
    }

    var screen by mutableStateOf<Screen>(Screen.Booting)
    var status by mutableStateOf("starting")
        private set
    var bootFailed by mutableStateOf(false)
        private set
    /** App version for the splash version line (platform-reported). */
    val appVersion: String get() = platform.appVersion()
    var coreVersion by mutableStateOf("?")
        private set
    var connected by mutableStateOf(false)
        private set
    var accountAddr by mutableStateOf<String?>(null)
        private set

    /** Drawer head identity (support report): the profile's own display
     *  name, color, picture and key fingerprint. The account list is only
     *  fetched for the Profiles picker, so the drawer used to fall back to
     *  the address and a plain initials tile. */
    data class SelfIdentity(
        val accountId: Long,
        val name: String?,
        val color: String?,
        val avatarPath: String?,
        val fingerprint: String?,
    )

    var selfIdentity by mutableStateOf<SelfIdentity?>(null)
        private set

    fun refreshSelfIdentity() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val self = runCatching { veltaCore.contact(id, 1L) }.getOrNull()
            val cfgName = runCatching { veltaCore.getConfig(id, "displayname") }.getOrNull()
            val cfgAvatar = runCatching { veltaCore.getConfig(id, "selfavatar") }.getOrNull()
            // Core refuses get_contact_encryption_info for SELF (contact 1),
            // so the own key comes from make_vcard like the web drawer.
            val fpr = runCatching { selfFingerprintFromVcard(veltaCore.makeVcard(id, listOf(1L))) }.getOrNull()
            if (accountId != id) return@launch
            selfIdentity = SelfIdentity(
                accountId = id,
                name = cfgName?.takeIf { it.isNotBlank() } ?: self?.displayName?.takeIf { it.isNotBlank() },
                color = self?.color,
                avatarPath = cfgAvatar?.takeIf { it.isNotBlank() } ?: self?.profileImage?.takeIf { it.isNotBlank() },
                fingerprint = fpr,
            )
        }
    }
    var loginBusy by mutableStateOf(false)
        private set
    var loginProgress by mutableStateOf<String?>(null)
        private set
    var loginError by mutableStateOf<String?>(null)

    var chats by mutableStateOf<List<ChatListItem>>(emptyList())
    var chatsLoading by mutableStateOf(false)
        private set

    // ---- Main-screen side views (#329): the web list-bar renders
    // chats/contacts/calls/qr/new IN PLACE of the chat list; setListView
    // toggles (tapping the active view returns to chats). Search opens from
    // the head button and rides the same mechanism (web listView).
    var listView by mutableStateOf("chats")

    /** #57 category bar — persisted under the web's localStorage key. */
    var chatCategory by mutableStateOf(
        platform.pref("velta-chat-category")?.takeIf { it in CHAT_CATEGORIES } ?: "all",
    )
        private set

    fun onSetChatCategory(cat: String) {
        if (cat !in CHAT_CATEGORIES) return
        chatCategory = cat
        platform.setPref("velta-chat-category", if (cat == "all") null else cat)
    }

    fun toggleListView(view: String) {
        // Web setListView: tapping the active view returns to chats.
        listView = if (listView == view) "chats" else view
        if (listView == "contacts") refreshContacts()
        if (listView == "calls") loadCallLog()
        if (listView == "qr") inviteLink = null // fresh visit re-fetches the code
    }

    /** Chats behind the active chip (web visibleChats). */
    fun chatsFor(category: String): List<ChatListItem> = when (category) {
        "all" -> chats
        "unread" -> chats.filter { chatIsUnread(it) }
        else -> chats.filter { chatCategoryOf(it, ::chatIsBot) == category }
    }

    /** Bots per contact id — one lazy get_contacts on first People/Bots use
     * (web ensureContactBots); a failed fetch keeps the previous flags. */
    var contactBots by mutableStateOf<Map<Long, Boolean>?>(null)
        private set
    var contactBotsError by mutableStateOf<String?>(null)
        private set
    private var contactBotsAcct: Long? = null

    /** contactId -> the bot's live authname (#641). Cleared with the flags. */
    var contactBotNames by mutableStateOf<Map<Long, String>?>(null)
        private set

    private fun chatIsBot(contactId: Long): Boolean =
        contactBotsAcct == accountId && contactBots?.get(contactId) == true

    /** The bot's current name for a 1:1 chat, or null to keep the core's. */
    fun botLiveName(contactId: Long?): String? {
        if (contactId == null || contactBotsAcct != accountId) return null
        return contactBotNames?.get(contactId)
    }

    /** Re-stamps bot names onto already-loaded 1:1 rows and the open title. */
    private fun applyBotNames() {
        val map = contactBotNames ?: return
        if (map.isEmpty()) return
        chats = chats.map { item ->
            val id = item.dmChatContact
            val live = if (!item.isGroup && id != null) map[id] else null
            if (live != null && live != item.name) item.copy(name = live) else item
        }
        val open = screen as? Screen.Chat ?: return
        if (open.isGroup) return
        val live = chats.firstOrNull { it.id == open.chatId }?.dmChatContact?.let { map[it] } ?: return
        if (live != open.title) screen = open.copy(title = live)
    }

    /** One fresh contact (the message sender). Keeps a frozen display_name
     *  from sticking after this message when ContactsChanged never fired. */
    private fun noteBotContact(contact: Contact?) {
        if (contact == null || !contact.isBot) return
        // A late fetch from the account we just left must not stamp this one.
        if (contactBotsAcct != null && contactBotsAcct != accountId) return
        val title = botChatTitle(contact)
        val map = contactBotNames ?: emptyMap()
        val next = if (title == null) map - contact.id else map + (contact.id to title)
        if (next == map) return
        contactBotNames = next
        if (contactBotsAcct == null) contactBotsAcct = accountId
        applyBotNames()
    }

    fun ensureContactBots(force: Boolean = false) {
        // Once per account, including the plain list. The old people/bots
        // gate skipped the fetch that a frozen bot display_name needs.
        if (force || contactBots == null || contactBotsAcct != accountId) refreshContacts()
    }

    // ---- Contacts view ----
    var contacts by mutableStateOf<List<Contact>>(emptyList())
        private set
    var contactsLoading by mutableStateOf(false)
        private set

    fun refreshContacts() {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        scope.launch {
            contactsLoading = true
            try {
                val list = veltaCore.contacts(id)
                // The profile can switch while get_contacts is in flight: contact
                // ids are per account, so a late answer must not land in the new one.
                if (accountId != id) return@launch
                contacts = list
                // The same call carries the bot flags for the category bar.
                contactBots = list.associate { it.id to it.isBot }
                // #641: bots' live names (authname) for chat titles — core
                // keeps the first-seen display_name on the contact forever.
                contactBotNames = list.mapNotNull { c -> botChatTitle(c)?.let { c.id to it } }.toMap()
                contactBotsAcct = id
                contactBotsError = null
                applyBotNames()
            } catch (t: Throwable) {
                // A failed get_contacts must NOT become "no bots".
                if (accountId != id) return@launch
                if (contactBots == null || contactBotsAcct != id) contactBotsError = t.message ?: t.toString()
                println("velta-kmp: contacts failed: $t")
            } finally {
                contactsLoading = false
            }
        }
    }

    /** Contacts the user actually has a 1:1 chat with (web knownContactIds). */
    fun knownContactIds(): Set<Long> =
        chats.mapNotNull { if (chatKindOf(it) == "single") it.dmChatContact else null }.toSet()

    /** "Show only known contacts" toggle (web velta-known-contacts-only, default on). */
    var knownContactsOnly by mutableStateOf(platform.pref("velta-known-contacts-only") != "0")

    fun onSetKnownContactsOnly(on: Boolean) {
        knownContactsOnly = on
        platform.setPref("velta-known-contacts-only", if (on) null else "0")
    }

    // ── Auto-download limit + Text-only mode (#358, MediaGateRules.kt) ──

    /** Device-global, like stable: mirrored into each account's core
     *  `download_limit` at resume / login / switch and on change. */
    var downloadLimit by mutableStateOf(
        savedDownloadLimit(platform.pref(DOWNLOAD_LIMIT_KEY)).let { (v, rewrite) ->
            if (rewrite) platform.setPref(DOWNLOAD_LIMIT_KEY, v)
            v
        },
    )
        private set

    /** Per-account mirror of the device-global prefs the web boot-syncs
     *  into the core (app.js rebuildDrawer boot sync): download_limit,
     *  media_quality, mdns_enabled. */
    private suspend fun syncPerAccountPrefs(veltaCore: VeltaCore, id: Long) {
        runCatching { veltaCore.setConfig(id, "download_limit", downloadLimit) }
            .onFailure { println("velta-kmp: download_limit sync failed: $it") }
        runCatching { veltaCore.setConfig(id, "media_quality", mediaQuality) }
            .onFailure { println("velta-kmp: media_quality sync failed: $it") }
        runCatching { veltaCore.setConfig(id, "mdns_enabled", if (readReceipts) "1" else "0") }
            .onFailure { println("velta-kmp: mdns_enabled sync failed: $it") }
        // #851: write only when the stored off-ness differs. Unset (fresh
        // account) is already "on", so a preview that is on does not emit
        // set_config. Off → switch → on must write "1" or the first account
        // stays off.
        val want = if (reactionPreview) "1" else "0"
        val cur = runCatching { veltaCore.getConfig(id, "ui.velta.reaction_preview") }.getOrNull()
        if ((want == "0") != (cur == "0")) {
            runCatching { veltaCore.setConfig(id, "ui.velta.reaction_preview", want) }
                .onFailure { println("velta-kmp: reaction_preview sync failed: $it") }
        }
    }

    fun onSetDownloadLimit(value: String) {
        if (value == downloadLimit || DOWNLOAD_LIMIT_OPTIONS.none { it.first == value }) return
        val previous = downloadLimit
        downloadLimit = value
        platform.setPref(DOWNLOAD_LIMIT_KEY, value)
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.setConfig(id, "download_limit", value)
                showToast(L.t(downloadLimitToast(value)))
            } catch (t: Throwable) {
                downloadLimit = previous
                platform.setPref(DOWNLOAD_LIMIT_KEY, previous)
                showToast(L.t("Couldn't save download limit: ") + (t.message ?: t.toString()))
            }
        }
    }

    var textOnlyMode by mutableStateOf(textOnlyModeOf(platform.pref(TEXT_ONLY_KEY)))
        private set

    /** Attachments the user chose to show this session (stable reveals). */
    var revealedMedia by mutableStateOf<Set<String>>(emptySet())
        private set

    fun onSetTextOnlyMode(mode: String) {
        val m = textOnlyModeOf(mode)
        if (m == textOnlyMode) return
        textOnlyMode = m
        platform.setPref(TEXT_ONLY_KEY, textOnlyStored(m))
        revealedMedia = emptySet()
        showToast(L.t("Text-only mode: {state}").replace("{state}", L.t(textOnlyLabel(m))))
    }

    /** velta-link-preview: off (key removed) | picture | fetch. "1"/"on" read as fetch. */
    var linkPreviewMode by mutableStateOf(linkPreviewModeOf(platform.pref(LINK_PREVIEW_KEY)))
        private set

    /** Per-chat overrides. Missing key follows [linkPreviewMode]. */
    var linkPreviewChats by mutableStateOf(parseLinkPreviewChats(platform.pref(LINK_PREVIEW_CHATS_KEY)))
        private set

    /** Exact composer URL the user crossed out. Cleared on chat open and send. */
    var linkPreviewDismissed by mutableStateOf<String?>(null)
        private set

    fun onSetLinkPreviewMode(mode: String) {
        if (LINK_PREVIEW_OPTIONS.none { it.first == mode }) return
        val next = linkPreviewModeOf(mode)
        if (next == linkPreviewMode) return
        linkPreviewMode = next
        platform.setPref(LINK_PREVIEW_KEY, linkPreviewStored(next))
        showToast(L.t("Link previews: {mode}").replace("{mode}", L.t(linkPreviewLabel(next))))
    }

    fun linkPreviewForChat(chatId: Long): String {
        val id = accountId ?: return linkPreviewMode
        return effectiveLinkPreview(linkPreviewMode, linkPreviewChats, id, chatId)
    }

    fun dismissLinkPreview(url: String) {
        linkPreviewDismissed = url
    }

    /**
     * HTTPS preview. A cache hit (success or hard failure) does not touch
     * the core. A getConfig failure is not cached, so a later render retries.
     */
    suspend fun loadLinkPreview(url: String): LinkPreview? {
        if (linkPreviewCacheHas(url)) return cachedLinkPreview(url)
        val veltaCore = core ?: return null
        val id = accountId ?: return null
        val proxy = try {
            activeProxyUrl(veltaCore.getConfig(id, "proxy_enabled"), veltaCore.getConfig(id, "proxy_url"))
        } catch (_: Throwable) {
            return null
        }
        return fetchLinkPreview(url, proxy)
    }

    private fun linkPreviewOverride(chatId: Long): String? {
        val id = accountId ?: return null
        return linkPreviewChats[linkPreviewChatKey(id, chatId)]?.let(::linkPreviewModeOf)
    }

    /** List and head menus: the cycling row sits after mute. */
    private fun withLinkPreviewRow(entries: List<ChatMenuEntry>, chatId: Long): List<ChatMenuEntry> {
        val row = ChatMenuEntry(ChatAction.CycleLinkPreview, linkPreviewMenuToken(linkPreviewOverride(chatId), linkPreviewMode), "link")
        val out = entries.toMutableList()
        val at = out.indexOfFirst { it.action == ChatAction.ToggleMute }
        if (at >= 0) out.add(at + 1, row) else out.add(row)
        return out
    }

    private fun cycleChatLinkPreview(chatId: Long) {
        val id = accountId ?: return
        val stored = cycleLinkPreviewOverride(linkPreviewOverride(chatId), linkPreviewMode)
        val encoded = writeLinkPreviewChats(linkPreviewChats, id, chatId, stored, linkPreviewMode)
        linkPreviewChats = parseLinkPreviewChats(encoded)
        platform.setPref(LINK_PREVIEW_CHATS_KEY, encoded)
        val modeWord = L.t(linkPreviewLabel(stored ?: linkPreviewMode))
        showToast(L.t("Link previews: {mode} for this chat").replace("{mode}", modeWord))
    }

    // ── Stable drawer toggles: image quality (#358 C), read receipts, strip trackers ──

    /** Image quality: device-global pref mirrored into the account's core
     *  `media_quality` like downloadLimit (the core re-encodes on send). */
    var mediaQuality by mutableStateOf(savedMediaQuality(platform.pref(MEDIA_QUALITY_KEY)))
        private set

    /** Stable `velta-mdns`: stored "1"/"0", absent (or anything else) = on. */
    var readReceipts by mutableStateOf(platform.pref(MDNS_KEY) != "0")
        private set

    /** trackers.js: default on, "0" = off. Feeds MessageSheet's strip flag. */
    var stripTrackersOn by mutableStateOf(platform.pref(STRIP_TRACKERS_KEY) != "0")
        private set

    fun onSetMediaQuality(value: String) {
        if (value == mediaQuality || MEDIA_QUALITY_OPTIONS.none { it.first == value }) return
        val previous = mediaQuality
        mediaQuality = value
        platform.setPref(MEDIA_QUALITY_KEY, value)
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.setConfig(id, "media_quality", value)
                showToast(L.t(mediaQualityToast(value)))
            } catch (t: Throwable) {
                mediaQuality = previous
                platform.setPref(MEDIA_QUALITY_KEY, previous)
                showToast(L.t("Couldn't save image quality: ") + (t.message ?: t.toString()))
            }
        }
    }

    fun onSetReadReceipts(on: Boolean) {
        if (on == readReceipts) return
        readReceipts = on
        platform.setPref(MDNS_KEY, if (on) "1" else "0")
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            runCatching { veltaCore.setConfig(id, "mdns_enabled", if (on) "1" else "0") }
                .onFailure { println("velta-kmp: mdns_enabled sync failed: $it") }
        }
    }

    /** Stable `velta-reaction-preview` (#851): mirrored into the core's
     *  `ui.velta.reaction_preview` (unset/"1" = on) — the chatlist summary
     *  overlay gate in core/src/summary.rs. */
    var reactionPreview by mutableStateOf(platform.pref(REACTION_PREVIEW_KEY) != "0")
        private set

    fun onSetReactionPreview(on: Boolean) {
        if (on == reactionPreview) return
        reactionPreview = on
        platform.setPref(REACTION_PREVIEW_KEY, if (on) null else "0")
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            runCatching { veltaCore.setConfig(id, "ui.velta.reaction_preview", if (on) "1" else "0") }
                .onFailure { println("velta-kmp: reaction_preview sync failed: $it") }
        }
    }

    fun onSetStripTrackers(on: Boolean) {
        if (on == stripTrackersOn) return
        stripTrackersOn = on
        platform.setPref(STRIP_TRACKERS_KEY, if (on) null else "0")
        showToast(L.t(toggleSummary("Strip tracking from links", on)))
    }

    // ── Send later (app/js/scheduled.js). Text only, this device only. ──

    internal var sendLaterOn by mutableStateOf(platform.pref(SEND_LATER_KEY) != "0")
        private set

    private val schedVault = SchedVault(platform)
    internal val scheduledBook = ScheduledBook(load = schedVault::load, save = schedVault::save)
    internal var scheduledDoc by mutableStateOf(scheduledBook.doc)
        private set
    internal var schedUi by mutableStateOf<SchedUi>(SchedUi.Closed)
        private set
    private val schedTick = Channel<Boolean>(Channel.CONFLATED)

    fun onSetSendLater(on: Boolean) {
        if (on == sendLaterOn) return
        sendLaterOn = on
        platform.setPref(SEND_LATER_KEY, if (on) null else "0")
        rearmScheduledAlarm()
    }

    internal fun openSendLater() {
        if (!sendLaterOn) return
        if (screen !is Screen.Chat) return
        if (editingMsg != null) return
        if (pendingAttachment != null || voiceRec != null) {
            showToast(L.t("Attachments can't be scheduled yet"))
            return
        }
        if (composerText.trim().isEmpty()) {
            showToast(L.t("Type a message first, then choose Send later"))
            return
        }
        schedUi = SchedUi.Pick(editId = null, back = SchedUi.Closed)
    }

    internal fun openScheduledList(chatId: Long?) {
        schedUi = SchedUi.Browse(chatId)
    }

    internal fun closeSched() {
        schedUi = when (val ui = schedUi) {
            is SchedUi.Pick -> ui.back
            is SchedUi.EditText -> SchedUi.Browse(ui.chatId)
            is SchedUi.ConfirmDelete -> SchedUi.Browse(ui.chatId)
            else -> SchedUi.Closed
        }
    }

    internal fun commitSchedule(dueAt: Long) {
        val ui = schedUi as? SchedUi.Pick ?: return
        if (dueAt <= wallClockMillis()) {
            showToast(L.t("Pick a time in the future"))
            return
        }
        if (ui.editId != null) {
            if (scheduledBook.op(SchedOp.Update(ui.editId, dueAt = dueAt)) !is SchedResult.Ok) {
                showToast(L.t("Can't change it while it is being sent"))
            }
            schedUi = ui.back
            schedTick.trySend(false)
            return
        }
        val chat = screen as? Screen.Chat ?: return
        val id = accountId ?: return
        val text = composerText.trim()
        if (text.isEmpty()) {
            showToast(L.t("Type a message first, then choose Send later"))
            return
        }
        val prevReply = replyTo
        val prevFragment = replyFragment
        val (quote, prefix) = quoteAndRelock()
        val added = scheduledBook.op(SchedOp.Add(id, chat.chatId, prefix + text, quote, dueAt))
        if (added is SchedResult.Added) {
            composerText = ""
            schedUi = SchedUi.Closed
            schedTick.trySend(false)
        } else if (added is SchedResult.Rejected) {
            replyTo = prevReply
            replyFragment = prevFragment
            showToast(
                if (added.error == "locked") L.t("Send later is locked. Unlock Velta and try again")
                else added.error ?: "empty or too long",
            )
        }
    }

    internal fun sendScheduledNow(id: String) {
        if (scheduledBook.op(SchedOp.Update(id, dueAt = wallClockMillis())) !is SchedResult.Ok) {
            showToast(L.t("Can't change it while it is being sent"))
            return
        }
        schedTick.trySend(true)
    }

    internal fun editScheduledTime(id: String, chatId: Long?) {
        schedUi = SchedUi.Pick(id, SchedUi.Browse(chatId))
    }

    internal fun editScheduledText(id: String, chatId: Long?) {
        schedUi = SchedUi.EditText(id, chatId)
    }

    internal fun askDeleteScheduled(id: String, chatId: Long?) {
        schedUi = SchedUi.ConfirmDelete(id, chatId)
    }

    internal fun saveScheduledText(id: String, chatId: Long?, text: String) {
        val trimmed = text.trim()
        if (trimmed.isEmpty()) return
        if (scheduledBook.op(SchedOp.Update(id, text = trimmed)) !is SchedResult.Ok) {
            showToast(L.t("Can't change it while it is being sent"))
            return
        }
        schedUi = SchedUi.Browse(chatId)
        schedTick.trySend(false)
    }

    internal fun deleteScheduled(id: String, chatId: Long?) {
        if (scheduledBook.op(SchedOp.Remove(id)) !is SchedResult.Ok) {
            showToast(L.t("Can't change it while it is being sent"))
            return
        }
        schedUi = SchedUi.Browse(chatId)
    }

    private fun pokeSched(wake: Boolean) {
        schedTick.trySend(wake)
    }

    /** Android: one alarm for [schedAlarmAt]. Desktop leaves this null. */
    internal var armSched: ((Long?) -> Unit)? = null

    internal fun rearmScheduledAlarm() {
        val now = wallClockMillis()
        // A sealed queue that is not open (locked) is not read: the plain next-wake pref stands in.
        val next = if (scheduledBook.locked) {
            schedNextFromPrefs(platform.pref(SCHED_NEXT_KEY), platform.pref(SCHED_KEY), now)
        } else {
            // Open and readable: the next wake can try, whatever kept the
            // earlier ones from sending.
            if (platform.pref(SCHED_RETRIES_KEY) != null) platform.setPref(SCHED_RETRIES_KEY, null)
            schedNextAt(scheduledBook.doc, now)
        }
        armSched?.invoke(schedAlarmFor(next, sendLaterOn, platform.isAppLocked(), now))
    }

    /** Alarm entry: connect if the core is down, then one due pass.
     *  False when send-later is off, the profile is locked, or the core never came up. */
    internal suspend fun deliverScheduled(): Boolean {
        if (!sendLaterOn || platform.isAppLocked()) return false
        connect()
        val deadline = wallClockMillis() + 40_000L
        while ((core == null || !connected) && wallClockMillis() < deadline) {
            if (!connecting && core == null) return false
            delay(100)
        }
        if (core == null || !connected) return false
        runScheduled(true)
        return true
    }

    private suspend fun runScheduler() {
        var wake = true
        while (true) {
            try {
                if (core != null) runScheduled(wake)
            } catch (t: CancellationException) {
                throw t
            } catch (t: Throwable) {
                println("velta-kmp: scheduler pass failed: $t")
            }
            wake = false
            val at = nextWake(scheduledBook.doc)
            val wait = if (core == null || at == null) 60_000L else minOf(60_000L, maxOf(0L, at - wallClockMillis()))
            if (wait == 0L) continue
            if (withTimeoutOrNull(wait) { schedTick.receive() } == true) wake = true
        }
    }

    private suspend fun runScheduled(wake: Boolean) {
        // The queue stays sealed while the app is locked; open it once the key is back.
        if (!scheduledBook.refresh()) return
        scheduledBook.op(SchedOp.Recover)
        val veltaCore = core ?: return
        for (it in dueItems(scheduledBook.doc, wallClockMillis(), wake)) {
            if (scheduledBook.op(SchedOp.Claim(it.id)) !is SchedResult.Ok) continue
            try {
                veltaCore.sendMessage(it.accountId, it.chatId, it.text, quotedMessageId = it.quoteId)
                scheduledBook.op(SchedOp.Done(it.id))
                if (accountId == it.accountId) {
                    runCatching { unarchiveAfterSend(veltaCore, it.accountId, it.chatId) }
                    val open = screen as? Screen.Chat
                    if (open?.chatId == it.chatId) loadMessages(it.chatId, open.isGroup, followBottom = true)
                }
            } catch (t: CancellationException) {
                throw t
            } catch (t: Throwable) {
                val msg = (t.message ?: t.toString()).take(300)
                scheduledBook.op(SchedOp.Fail(it.id, msg, isUncertainError(msg)))
            }
        }
    }

    /** Text-only mode hides this message's attachment right now. */
    fun attachmentCovered(message: MessageObject): Boolean {
        if (!coversAttachment(message, textOnlyMode, chatHead?.kind)) return false
        val id = accountId ?: return true
        return revealKey(id, message.id) !in revealedMedia
    }

    /** Hidden card button: download first when needed, then show. */
    fun revealAttachment(message: MessageObject) {
        val id = accountId ?: return
        revealedMedia = revealedMedia + revealKey(id, message.id)
        if ((message.downloadState ?: "Done") != "Done") downloadMedia(message)
    }

    /** Stable `_downloadMedia`: fetch the full message, then refresh it. */
    fun downloadMedia(message: MessageObject) {
        if (message.downloadState == "InProgress") return
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.downloadFullMessage(id, message.id)
                reloadOpenChat()
            } catch (t: Throwable) {
                showToast(L.t("Download failed: ") + (t.message ?: t.toString()))
            }
        }
    }

    /** Tap a contact → create/open the 1:1 chat (web contacts view row). */
    fun openContactChat(contact: Contact) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                val chatId = veltaCore.createChatByContactId(id, contact.id)
                loadChats()
                chats.firstOrNull { it.id == chatId }?.let { openChat(it) }
            } catch (t: Throwable) {
                println("velta-kmp: open contact chat failed: $t")
            }
        }
    }

    // ---- Calls view: a LOCAL log (the core stores no call log — web
    // velta-call-log, capped 30), fed by the core's CallEnded event.
    @kotlinx.serialization.Serializable
    data class CallLogEntry(val chatId: Long, val ts: Long)

    var callLog by mutableStateOf<List<CallLogEntry>>(emptyList())
        private set

    private fun loadCallLog() {
        val raw = platform.pref("velta-call-log") ?: run { callLog = emptyList(); return }
        callLog = runCatching {
            kotlinx.serialization.json.Json.decodeFromString(kotlinx.serialization.builtins.ListSerializer(CallLogEntry.serializer()), raw)
        }.getOrDefault(emptyList())
    }

    private fun recordCallEnded(chatId: Long) {
        if (chatId <= 0L) return
        val log = mutableListOf(CallLogEntry(chatId, wallClockSeconds()))
        log.addAll(callLog.filterNot { it.chatId == chatId })
        callLog = log.take(30)
        platform.setPref("velta-call-log", kotlinx.serialization.json.Json.encodeToString(kotlinx.serialization.builtins.ListSerializer(CallLogEntry.serializer()), callLog))
    }

    // ---- QR view ("Your QR code"): the core's self invite; the code text IS
    // the canonical invite link. The SVG is discarded — KMP draws its own
    // card from the QrEncode port + the core card geometry (web reencodes
    // the core SVG; captions/disc ride the account identity below).
    var inviteLink by mutableStateOf<String?>(null)
        private set
    var inviteLoading by mutableStateOf(false)
        private set
    var inviteError by mutableStateOf<String?>(null)

    /** Card center-disc identity: account display name + self contact color. */
    var inviteName by mutableStateOf("")
        private set
    var inviteColor by mutableStateOf<String?>(null)
        private set

    /** Extra invite hosts (web `velta-invite-hosts`). Builtins stay fixed. */
    var extraInviteHosts by mutableStateOf(decodeExtraHosts(platform.pref("velta-invite-hosts")))
        private set

    /** Selected invite-link domain (web chosenDomain, key `velta-invite-domain`;
     * "velta.cc" stores by REMOVING the key like every web default). */
    var inviteDomain by mutableStateOf(
        platform.pref("velta-invite-domain")?.takeIf { it in INVITE_HOSTS || it in extraInviteHosts } ?: "velta.cc",
    )
        private set

    /** Short URL → canonical invite. Memory only.
     *  ponytail: not persisted; a restart refetches. Persist `velta-short-invites` if that refetch is annoying.
     *  ponytail: direct GET. Route through proxy_url when a proxy-only network must expand these. */
    var shortInvites by mutableStateOf<Map<String, String>>(emptyMap())
        private set
    var shortFailed by mutableStateOf<Set<String>>(emptySet())
        private set
    private var shortBusy by mutableStateOf<Set<String>>(emptySet())
    private var shortJoin by mutableStateOf<Set<String>>(emptySet())

    fun inviteDomains(): List<String> = INVITE_HOSTS + extraInviteHosts.filter { it !in INVITE_HOSTS }

    fun onAddInviteHost(raw: String): Boolean {
        val clean = normalizeInviteHost(raw) ?: return false
        if (clean !in INVITE_HOSTS && clean !in extraInviteHosts) {
            extraInviteHosts = extraInviteHosts + clean
            persistExtraHosts()
            showToast(L.t("{host} added").replace("{host}", clean))
        }
        return true
    }

    fun onRemoveInviteHost(host: String) {
        if (host in INVITE_HOSTS) return
        extraInviteHosts = extraInviteHosts.filter { it != host }
        persistExtraHosts()
        if (inviteDomain == host) onSetInviteDomain("velta.cc")
    }

    private fun persistExtraHosts() {
        recognizedExtraHosts = extraInviteHosts.toSet()
        platform.setPref("velta-invite-hosts", encodeExtraHosts(extraInviteHosts))
    }

    fun expandShortInvite(url: String, thenJoin: Boolean = false) {
        if (!isShortInviteLink(url)) return
        shortInvites[url]?.let {
            if (thenJoin) openInviteLink(it)
            return
        }
        if (thenJoin) shortJoin = shortJoin + url
        if (url in shortBusy) return
        if (url in shortFailed && !thenJoin) return
        shortBusy = shortBusy + url
        shortFailed = shortFailed - url
        scope.launch {
            val parsed = runCatching {
                val (status, body) = httpGet(url)
                if (status !in 200..299) null else firstInviteIn(inviteCandidates(body))
            }.getOrNull()
            shortBusy = shortBusy - url
            if (parsed != null) {
                shortInvites = shortInvites + (url to parsed)
                shortFailed = shortFailed - url
                if (url in shortJoin) openInviteLink(parsed)
            } else {
                shortFailed = shortFailed + url
                if (url in shortJoin) showToast(L.t("Could not expand this short invite link"))
            }
            shortJoin = shortJoin - url
        }
    }

    fun onSetInviteDomain(domain: String) {
        if (domain !in INVITE_HOSTS && domain !in extraInviteHosts) return
        inviteDomain = domain
        platform.setPref("velta-invite-domain", if (domain == "velta.cc") null else domain)
    }

    fun loadInviteQr() {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null || inviteLoading) return
        scope.launch {
            inviteLoading = true
            inviteError = null
            try {
                inviteLink = veltaCore.inviteQr(id).first.ifBlank { null }
                // core self_info: displayname (fallback addr) + self contact color.
                val info = runCatching { veltaCore.accountInfo(id) }.getOrNull()
                inviteName = info?.displayName?.takeIf { it.isNotBlank() }
                    ?: info?.addr?.takeIf { it.isNotBlank() }
                    ?: ""
                if (inviteName.isBlank()) {
                    println("velta-kmp: invite card name empty — accountInfo failed or blank (info=${info != null})")
                }
                if (inviteColor == null) {
                    inviteColor = runCatching { veltaCore.contact(id, 1).color }.getOrNull()
                }
            } catch (t: Throwable) {
                inviteError = t.message ?: t.toString()
            } finally {
                inviteLoading = false
            }
        }
    }

    /** Platform-injected share (Android ACTION_SEND); null = no Share button (web canShareLink). */
    var shareText: ((String) -> Unit)? = null

    /** Android message links: Custom Tab, else an in-app page. Null = system browser (desktop). */
    var openHttp: ((String) -> Unit)? = null

    // ---- Archived (the search view's tab + the list-end link row). ----
    var archivedChats by mutableStateOf<List<ChatListItem>>(emptyList())
        private set

    fun loadArchivedChats() {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        scope.launch {
            try {
                // DC_GCL_ARCHIVED_ONLY = 0x01 (web getChatListIds archived:true).
                val loaded = veltaCore.chatlistPage(id, listFlags = 1)
                    ?: veltaCore.chatlistItems(id, veltaCore.chatlistEntries(id, listFlags = 1))
                archivedChats = loaded
                    .sortedWith(compareByDescending<ChatListItem> { it.isPinned }.thenByDescending { it.lastUpdated ?: 0L })
            } catch (t: Throwable) {
                println("velta-kmp: archived chats failed: $t")
            }
        }
    }

    /** Opens a chat by id (calls/archived rows carry only the chatId). */
    fun openChatById(chatId: Long) {
        (chats.firstOrNull { it.id == chatId } ?: archivedChats.firstOrNull { it.id == chatId })
            ?.let { openChat(it) }
    }

    // ---- "Start something" flows (web newChatOptions): each action first
    // returns to the chats view; the created chat opens once the list lands.

    /** Contact picker request — rendered as a screen (web pickContactModal). */
    data class ContactPickRequest(val titleKey: String, val multi: Boolean)
    var contactPick by mutableStateOf<ContactPickRequest?>(null)
        private set

    /** The flow the open picker belongs to: "chat" (single-pick) or "group" (multi-pick). */
    private var pendingPickFlow: String? = null

    /** Group members awaiting the name dialog (web pick → askGroupName). */
    var pickedMembers by mutableStateOf<List<Contact>>(emptyList())
        private set

    fun startNewChatFlow() {
        pendingPickFlow = "chat"
        contactPick = ContactPickRequest("New chat", multi = false)
    }

    fun startNewGroupFlow() {
        pendingPickFlow = "group"
        contactPick = ContactPickRequest("Add group members", multi = true)
    }

    fun startNewChannelFlow() {
        pendingPickFlow = "channel"
    }

    fun onContactsPicked(picked: List<Contact>) {
        contactPick = null
        when (pendingPickFlow) {
            "chat" -> picked.firstOrNull()?.let { openContactChat(it) }
            "group" -> if (picked.isNotEmpty()) {
                pickedMembers = picked
                showGroupNameDialog = true
            }
            "members" -> addMembers(picked)
        }
        pendingPickFlow = null
    }

    fun cancelContactPick() {
        contactPick = null
        pendingPickFlow = null
    }

    /** Hide people already in the group when the picker is adding members. */
    fun visiblePickContacts(list: List<Contact>): List<Contact> {
        if (pendingPickFlow != "members") return list
        val ids = profile?.chatId?.let { chatMembers[it] }?.map { it.id }?.toSet() ?: emptySet()
        return contactsToAdd(list, ids)
    }

    /** Group-name dialog visible (after a multi-pick). */
    var showGroupNameDialog by mutableStateOf(false)

    /** Channel-name dialog visible. */
    var showChannelDialog by mutableStateOf(false)

    fun createGroup(name: String, admin: Boolean) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val members = pickedMembers
        showGroupNameDialog = false
        pickedMembers = emptyList()
        scope.launch {
            try {
                // ADMIN_GROUPS_DISABLED (#177): no create_group_with_admin since core 2.71.
                val chatId = if (admin && ADMIN_GROUPS_ENABLED) veltaCore.createGroupWithAdmin(id, name) else veltaCore.createGroupChat(id, name)
                members.forEach { veltaCore.addContactToChat(id, chatId, it.id) }
                loadChats()
                chats.firstOrNull { it.id == chatId }?.let { openChat(it) }
            } catch (t: Throwable) {
                println("velta-kmp: create group failed: $t")
            }
        }
    }

    fun createChannel(name: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        showChannelDialog = false
        scope.launch {
            try {
                val chatId = veltaCore.createBroadcast(id, name)
                loadChats()
                chats.firstOrNull { it.id == chatId }?.let { openChat(it) }
            } catch (t: Throwable) {
                println("velta-kmp: create channel failed: $t")
            }
        }
    }

    /** "Join chat via invite link" / "Add a relay to this account" — both
     * ride the Join screen (paste/scan DCACCOUNT / secure-join). */
    fun openJoinFromNewChat() {
        joinChecked = null
        joinError = null
        screen = Screen.Join
    }

    /** Platform hook (Android): posts a conversation notification. Null on
     * desktop. */
    var notifier: IncomingNotifier? = null

    /** A notification tap: which account + chat to open once the core and
     * the chat list are up (#334). */
    data class PendingOpen(val accountId: Long?, val chatId: Long)

    private var pendingOpen: PendingOpen? = null

    /** True while an activity is visible (Android onStart/onStop; desktop
     * stays true). Notifications are suppressed ONLY for the chat on screen
     * while this is true, and read receipts only go out while it is true. */
    var appInForeground by mutableStateOf(true)
        private set

    /** Message ids already sent to markseen_msgs in this session. */
    private val seenSent = HashSet<Long>()

    // ---- Read position (stable chat-view.js open / _checkSeen / go-down, #358 B) ----

    /** The "Unread messages" line of the open chat, fixed for the visit. */
    var unreadLineId by mutableStateOf<Long?>(null)
        private set
    /** Where the open chat should land once its first page is in; the chat
     *  screen consumes it (no seen reports while it is pending — stable's
     *  `_settling`). */
    var openScroll by mutableStateOf<OpenScroll?>(null)
    /** Unread ids already counted as read here (seen or caught up). */
    private var readHere by mutableStateOf<Set<Long>>(emptySet())

    /** Go-down badge: unread incoming messages of the open chat not yet
     *  seen here (stable `_newWhileAway`: seeded by the unread count,
     *  bumped by arrivals, drained as rows become seen). */
    val goDownCount: Int
        get() = chatMessages.count { isUnseenIncoming(it) && it.id !in readHere }

    /** Go-down tap (stable): catch up — the whole chat becomes noticed,
     *  the skipped rows send no read receipts. The screen jumps to the newest. */
    fun catchUp() {
        val chat = screen as? Screen.Chat ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        val skipped = chatMessages.filter { isUnseenIncoming(it) }.map { it.id }
        synchronized(seenSent) { seenSent.addAll(skipped) }
        readHere = readHere + skipped
        scope.launch {
            runCatching { veltaCore.marknoticedChat(id, chat.chatId) }
                .onFailure { println("velta-kmp: marknoticed failed: $it") }
        }
    }

    /** Peer fingerprint hex per 1:1 chat id (identity matrix tiles); filled
     * asynchronously after the list lands. */
    var identities by mutableStateOf<Map<Long, String>>(emptyMap())
        private set

    // ---- Profile (contact sheet) ----

    data class ProfileData(
        val chatId: Long,
        val contactId: Long?,
        val chatName: String,
        val contactName: String,
        val addr: String,
        val fingerprint: String?,
        val lastSeenSeconds: Long,
        val blocked: Boolean,
        val muted: Boolean,
        val ephemeralSecs: Int,
        val isSingle: Boolean,
        val isSelfTalk: Boolean,
        val isDeviceTalk: Boolean,
        val photos: Int,
        val videos: Int,
        val audio: Int,
        val files: Int,
        val apps: Int,
        val chatType: String = "",
        val groupAdminId: Long? = null,
        val description: String = "",
        val avatarPath: String? = null,
        val color: String? = null,
        val canSend: Boolean = true,
    )

    var profile by mutableStateOf<ProfileData?>(null)
    var profileLoading by mutableStateOf(false)
        private set

    /** Storage row. "…" while paging, "—" on failure, else formatStorageBytes. */
    var storageText by mutableStateOf("…")
        private set

    /** Chats in common. Null until the row is opened. Count is "" until then. */
    var commonChats by mutableStateOf<List<ChatListItem>?>(null)
        private set
    var commonCount by mutableStateOf("")
        private set

    private val profileGate = Any()
    private var profileEpoch = 0
    private var commonStarted = false

    /** New profile: drop the previous walk so it cannot publish a stale size. */
    private fun beginProfile(): Int = synchronized(profileGate) {
        profileEpoch += 1
        storageText = "…"
        commonChats = null
        commonCount = ""
        commonStarted = false
        profileEpoch
    }

    /** Sheet closed or account switched: stop paging. */
    private fun endProfileWalk() {
        synchronized(profileGate) { profileEpoch += 1 }
    }

    private fun profileLive(epoch: Int) = profileEpoch == epoch

    private fun publishStorage(epoch: Int, text: String) {
        synchronized(profileGate) {
            if (profileEpoch == epoch) storageText = text
        }
    }

    // ---- Relay management (P4) ----
    var relays by mutableStateOf<List<org.velta.kmp.core.RelayCard>>(emptyList())
    var relaysLoading by mutableStateOf(false)
    /** #391 `ui.velta.send_strict`. Off until refreshRelays reads it. */
    var sendStrict by mutableStateOf(false)
        private set

    /** One-line reason shown at the top of the Relays screen (e.g. the
     * relay-cap error that routed the user here); cleared on next refresh. */
    var relaysNotice by mutableStateOf<String?>(null)
        private set

    /** Account-wide connectivity (1000 down / 2000 connecting / 4000 connected). Null until the first read. */
    var relayConnectivity by mutableStateOf<Int?>(null)
        private set

    /**
     * Per-relay strip segments with their display state (web renderRelayLine):
     * a parse of get_connectivity_html + the #76 probe downgrade. Empty = no
     * parseable transports (single combined segment colored by
     * [relayConnectivity]).
     */
    data class RelaySegDisplay(
        val domain: String,
        val state: String, // ok | connecting | down | unreachable | offline
        val title: String,
        val isSendRelay: Boolean,
    )

    var relaySegments by mutableStateOf<List<RelaySegDisplay>>(emptyList())
        private set
    var relayStandbyCount by mutableStateOf(0)
        private set
    var relayPoolState by mutableStateOf(RelayPoolState())
        private set
    private var relayActiveAddrs: List<String> = emptyList()
    private var relayStandbyAddrs: List<String> = emptyList()
    private var relayPoolAccountId: Long? = null
    private var relayPoolSweepJob: kotlinx.coroutines.Job? = null

    /** #79: the transport SMTP is actually bound to (may fail over). */
    private var smtpVia: String? = null

    /** #76 probe cache per domain (web relayProbeCache): ok/ts/failedSince. */
    private data class ProbeEntry(val ok: Boolean?, val ts: Long, val failedSince: Long?, val health: String? = null)
    private val relayProbes = HashMap<String, ProbeEntry>()

    private var relayLineBusy = false
    private var relayLineArmed = false
    private var relayLineMark = TimeSource.Monotonic.markNow()

    // ---- Account switcher (P4) ----
    var accounts by mutableStateOf<List<org.velta.kmp.core.Account>>(emptyList())
    var accountsLoading by mutableStateOf(false)
        private set
    var chatMessages by mutableStateOf<List<MessageObject>>(emptyList())
    var chatLoading by mutableStateOf(false)
        private set
    var senderNames by mutableStateOf<Map<Long, SenderFace>>(emptyMap())
        private set

    /** Chat header (web velta-chat-head): avatar inputs + the status line.
     *  Set synchronously from the ChatListItem on open; memberCount and
     *  lastSeen fill in from the async fullChat/contact fetch. */
    data class ChatHead(
        val kind: String,
        val colorHex: String?,
        val avatarPath: String?,
        val fingerprint: String?,
        val memberCount: Int? = null,
        val lastSeen: Long? = null,
        val isBot: Boolean = false,
        val canPost: Boolean = true,
    )

    var chatHead by mutableStateOf<ChatHead?>(null)
        private set

    // ---- Composer (P3) ----
    var composerText by mutableStateOf("")
    private var replyToState by mutableStateOf<MessageObject?>(null)
    /** Reply draft target. Every assignment drops the quote fragment: the
     *  fragment belongs to that draft (chat-view clears it with the draft),
     *  and every other replyTo path — thread open, quoted-restore, send —
     *  must start fresh (chat-view.js _setReplyFragment vs the rest). */
    var replyTo: MessageObject?
        get() = replyToState
        set(value) {
            replyToState = value
            replyFragment = null
        }
    /** chat-view.js replyFragment: "Select text" quotes the selected span. */
    var replyFragment by mutableStateOf<String?>(null)

    /** Open thread panel: the parent message. Null = chat history. */
    var threadParentId by mutableStateOf<Long?>(null)
        private set

    /** Replies `get_reply_ids` found outside the loaded window. */
    var threadExtras by mutableStateOf<List<MessageObject>>(emptyList())
        private set

    /** #14 counts for the open chat. Null until the core answers; then exact. */
    var coreReplyCounts by mutableStateOf<Map<Long, Int>?>(null)
        private set

    // ponytail: one flag for the process, same as the web client's
    // _replyRpcUnavailable. A core without #14 never grows the method.
    private val replyLock = Any()
    private var replyBusy = false
    private var replyAgain = false
    private var replyRpcOff = false
    private var windowKey: List<MessageObject>? = null
    private var windowMap: Map<Long, Int> = emptyMap()

    /** Stable `_replyCountFor` for the open chat. */
    fun replyCount(id: Long): Int {
        val msgs = chatMessages
        if (windowKey !== msgs) {
            windowMap = windowReplyCounts(msgs)
            windowKey = msgs
        }
        return replyCountFor(id, windowMap, coreReplyCounts, hasMoreMessages)
    }

    /** "Show replies": panel over the history, composer locked to the parent. */
    fun openThread(message: MessageObject) {
        val chat = screen as? Screen.Chat ?: return
        threadParentId = message.id
        threadExtras = emptyList()
        messageSheet = null
        if (!sheetChat.readOnly) {
            editingMsg = null
            replyTo = message
        }
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (synchronized(replyLock) { replyRpcOff }) return
        scope.launch {
            val ids = try {
                veltaCore.replyIds(id, chat.chatId, message.id)
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                if (replyRpcMissing(t)) synchronized(replyLock) { replyRpcOff = true }
                return@launch
            }
            if (threadParentId != message.id || (screen as? Screen.Chat)?.chatId != chat.chatId) return@launch
            val have = chatMessages.map { it.id }.toSet()
            val missing = ids.filter { it !in have }
            if (missing.isEmpty()) return@launch
            val fetched = runCatching { veltaCore.messages(id, missing) }.getOrDefault(emptyList())
            if (threadParentId != message.id) return@launch
            threadExtras = fetched
        }
    }

    fun closeThread() {
        if (threadParentId == null) return
        threadParentId = null
        threadExtras = emptyList()
        replyTo = null
    }

    /** Quote id and "> " fragment prefix for this send, then relock or clear the bar (clears fragment). */
    private fun quoteAndRelock(): Pair<Long?, String> {
        val prefix = fragmentQuotePrefix(replyFragment)
        val (quoted, bar) = sendQuotePlan(threadParentId, if (prefix.isEmpty()) replyTo?.id else null)
        replyTo = if (bar == null) null else chatMessages.firstOrNull { it.id == bar } ?: replyTo
        return quoted to prefix
    }

    private fun relockThreadBar() {
        val bar = threadParentId ?: return
        replyTo = chatMessages.firstOrNull { it.id == bar } ?: replyTo
    }

    private fun refreshReplyCounts(chatId: Long) {
        val start = synchronized(replyLock) {
            if (replyRpcOff) false
            else if (replyBusy) { replyAgain = true; false }
            else { replyBusy = true; true }
        }
        if (!start) return
        val veltaCore = core ?: run { synchronized(replyLock) { replyBusy = false }; return }
        val id = accountId ?: run { synchronized(replyLock) { replyBusy = false }; return }
        scope.launch {
            try {
                do {
                    synchronized(replyLock) { replyAgain = false }
                    val counts = try {
                        veltaCore.replyCounts(id, chatId)
                    } catch (t: kotlinx.coroutines.CancellationException) {
                        throw t
                    } catch (t: Throwable) {
                        if (replyRpcMissing(t)) synchronized(replyLock) { replyRpcOff = true }
                        return@launch
                    }
                    if ((screen as? Screen.Chat)?.chatId == chatId) coreReplyCounts = counts
                } while (synchronized(replyLock) { replyAgain && !replyRpcOff })
            } finally {
                synchronized(replyLock) { replyBusy = false }
            }
        }
    }
    var sending by mutableStateOf(false)
        private set
    var sendError by mutableStateOf<String?>(null)

    /** Message whose action bar (react / reply) is open; null = hidden. */

    // ---- App lock (P4, phase 4 port) ----

    /** True while the platform is app-locked: no core, no plaintext, UI blocked. */
    var locked by mutableStateOf(false)
        private set

    /** The app-lock setting (Accounts row reflects it). */
    var appLockOn by mutableStateOf(false)
        private set

    /** Last app-lock failure, shown on the lock screen and the lock row
     * (#334: failures used to go to println only). */
    var lockError by mutableStateOf<String?>(null)

    /** Stable's "Lock when hidden" (web key velta-autolock-mins; 0 = off). */
    var autoLockMins by mutableStateOf(
        platform.pref("velta-autolock-mins")?.toIntOrNull()?.takeIf { it in LockPolicy.AUTOLOCK_CHOICES } ?: 0,
    )
        private set

    /** Wall clock for the auto-lock (wall time: the monotonic clock stops
     * in deep sleep, exactly when the phone sits in a pocket). */
    internal var clockMillis: () -> Long = { wallClockSeconds() * 1000L }

    private var hiddenAtMillis: Long? = null

    fun onSetAutoLock(mins: Int) {
        if (mins !in LockPolicy.AUTOLOCK_CHOICES) return
        autoLockMins = mins
        platform.setPref("velta-autolock-mins", if (mins == 0) null else mins.toString())
    }

    /** The platform prompt or keystore step failed; null clears. */
    fun onLockError(message: String?) {
        lockError = message
    }

    /**
     * Lock now (auto-lock): save the open chat's draft, stop the core —
     * the databases close and the DEK leaves memory with it — and show the
     * lock screen. Unlock runs the normal keyed connect.
     */
    private fun lockRootOn() = platform.isAppLockOn() || platform.pinLockOn()

    fun lockNow() {
        val job: Job
        synchronized(lockGate) {
            if (locked || !lockRootOn()) return
            locked = true
            platform.setNativeAppLocked(true)
            unlockDuringLock = false
            val myLock = ++lockSeq
            status = "locked"
            val chat = screen as? Screen.Chat
            val veltaCore = core
            val id = accountId
            val text = composerText
            val quote = replyTo?.id
            val attachment = pendingAttachment
            // Published inside lockGate before start(), so an unlock that
            // lands before the teardown starts can find it. Only the newest
            // lockSeq may commit teardown or clear lockTearingDown.
            job = scope.launch(start = CoroutineStart.LAZY) {
                if (chat != null && veltaCore != null && id != null && (text.isNotBlank() || attachment != null)) {
                    runCatching {
                        veltaCore.setDraft(id, chat.chatId, text, quote, file = attachment?.first, filename = attachment?.second)
                    }
                }
                // An unlock that arrived while this teardown was still pending
                // (or a newer lock that owns teardown now) takes precedence:
                // stopping the core here could kill the core unlock reuses.
                val ownsTeardown = synchronized(lockGate) {
                    if (locked && myLock == lockSeq) { lockTearingDown = true; true } else false
                }
                if (!ownsTeardown) return@launch
                try {
                    shutdownCore()
                    // No plaintext left on screen state behind the lock.
                    chats = emptyList()
                    chatMessages = emptyList()
                    archivedChats = emptyList()
                    composerText = ""
                    replyTo = null
                    pendingAttachment = null
                    resetChatActions()
                    profile = null
                    endProfileWalk()
                    screen = Screen.ChatList
                    // An unlock that arrived after this teardown committed is
                    // waiting for it and reconnects next; don't re-lock it.
                    synchronized(lockGate) {
                        if (!unlockDuringLock && myLock == lockSeq) {
                            locked = true
                            status = "locked"
                        }
                    }
                } finally {
                    synchronized(lockGate) { if (myLock == lockSeq) lockTearingDown = false }
                }
            }
            lockTeardown = job
        }
        job.start()
    }

    /** The latest lockNow() teardown coroutine (draft save + core stop + wipe). */
    @Volatile
    private var lockTeardown: Job? = null

    /** Guards [locked] transitions against a pending lockNow() teardown. */
    private val lockGate = Any()

    /** True once a lockNow() teardown committed to stopping the core and
     * until it finished wiping the locked state. */
    private var lockTearingDown = false

    /** Set by onAppUnlocked() after the current lockNow(); cleared by the next lockNow(). */
    private var unlockDuringLock = false

    /** Increments per lockNow() under lockGate; only the newest job owns teardown. */
    private var lockSeq = 0L

    /** Platform-injected: run the biometric/credential prompt; on success hand over. */
    var requestUnlock: (() -> Unit)? = null
    var requestAppLockEnable: (() -> Unit)? = null
    var requestAppLockDisable: (() -> Unit)? = null

    /** (picked path, display name) awaiting send; the core dedups it into its blobdir. */
    var pendingAttachment by mutableStateOf<Pair<String, String>?>(null)

    /** Attachment picker kinds — the web attach menu (chat-view.js). */
    enum class AttachKind { PHOTO, VIDEO, FILE }

    /** Platform-injected file-picker launcher (desktop FileDialog / Android SAF),
     * keyed by the menu kind so Android can pre-filter the SAF mime types. */
    var attachmentPicker: ((AttachKind) -> Unit)? = null

    fun attach(kind: AttachKind) {
        attachmentPicker?.invoke(kind)
    }

    // ---- Invite / join (P4) ----
    var joinText by mutableStateOf("")
    var joinChecked by mutableStateOf<org.velta.kmp.core.CoreQr?>(null)
    var joinBusy by mutableStateOf(false)
        private set
    var joinError by mutableStateOf<String?>(null)

    /** Platform-injected: run the camera scanner; result lands in onQrScanned. */
    var requestQrScan: (() -> Unit)? = null

    /** Platform-injected camera capture (Android ACTION_IMAGE_CAPTURE); the
     * shot lands in onAttachmentPicked. Null = no camera menu item. */
    var cameraCapture: (() -> Unit)? = null

    /** A scan / deep link that arrived before the core was up (cold start). */
    private var pendingScan: Pair<String, Boolean>? = null

    /** Scanner result or deep link. On the welcome splash it feeds stable's
     * create / second-device paths; otherwise the Join screen, pre-filled
     * and immediately checked. An [external] link (VIEW intent, share) can
     * come from any app or web page, so it only pre-fills the welcome form
     * or the Loop paste dialog: the user's own tap confirms (web
     * handleDeeplinkFromUrl confirms the same way). */
    fun onQrScanned(raw: String, external: Boolean = false) {
        // #334 step 7: velta.cc/join/? and mirror invite links (manifest VIEW
        // filters, shares) are normalized onto the canonical i.delta.chat
        // form first — the core only parses that (invites.js).
        val text = parseInviteLink(raw) ?: raw
        if (core == null || !connected) {
            pendingScan = text to external
            return
        }
        if (text.trim().startsWith("VELTAP2P1:")) {
            if (external) {
                loopPastePrefill = text.trim()
                loopPasteOpen = true
            } else {
                acceptLoopTicket(text.trim())
            }
            return
        }
        if (screen == Screen.Login) {
            welcomeFromCode(text, submit = !external)
            return
        }
        joinText = text
        joinChecked = null
        joinError = null
        screen = Screen.Join
        checkJoin()
    }

    /** Parse what the user pasted; surface the kind so the UI can explain it. */
    fun checkJoin() {
        val veltaCore = core
        val id = accountId ?: unconfiguredAccountId
        val qr = joinText.trim()
        if (veltaCore == null || qr.isEmpty()) return
        scope.launch {
            joinBusy = true
            joinError = null
            try {
                joinChecked = veltaCore.checkQr(
                    (id ?: veltaCore.addAccount()).also { accountId = it },
                    qr,
                )
            } catch (t: Throwable) {
                joinError = t.message ?: t.toString()
            } finally {
                joinBusy = false
            }
        }
    }

    /**
     * Route on the checked kind: "account" = relay onboarding (transport +
     * configure, mirroring login), "ask*" = secure-join (the chat appears and
     * the protocol runs in the background).
     */
    fun join() {
        val veltaCore = core
        val qr = joinChecked ?: return
        val raw = joinText.trim()
        if (veltaCore == null || raw.isEmpty() || joinBusy) return
        scope.launch {
            joinBusy = true
            joinError = null
            try {
                val id = accountId
                    ?: unconfiguredAccountId
                    ?: veltaCore.addAccount()
                accountId = id
                when {
                    // DCACCOUNT and DCLOGIN both land here. addTransportFromQr
                    // handles both kinds, runs the full configure (probe +
                    // transports-table insert) and restarts I/O itself —
                    // do NOT call the legacy configure(): it loads old-style
                    // addr/mail_pw configs the QR flow never sets and fails
                    // with "missing email address" (core 2.69 multi-transport).
                    qr.isAccountInvite || qr.isLoginInvite -> {
                        // Re-scanning an invite for a relay the account is
                        // ALREADY on must skip: a delete-then-re-add of the
                        // only transport once errored and would leave the
                        // account with zero transports if the add failed.
                        // Stacking duplicates (the old cap-5 bug) is equally
                        // out — one row per domain.
                        val onThisRelay = qr.domain?.let { domain ->
                            veltaCore.relayCards(id).firstOrNull { it.addr.contains(domain) }
                        }
                        if (onThisRelay == null) {
                            veltaCore.addTransportFromQr(id, raw)
                            startMailIo(veltaCore, id)
                        }
                        accountAddr = veltaCore.accountInfo(id).addr
                        loadChats()
                        screen = Screen.ChatList
                        refreshRelayLine()
                    }
                    qr.isAcceptBackup -> {
                        if (!veltaCore.isConfigured(id)) {
                            joinError = L.t("This device has no profile to send")
                        } else {
                            veltaCore.sendBackup(id, raw)
                            screen = Screen.ChatList
                            showToast(L.t("Profile sent"))
                        }
                    }
                    qr.isSecureJoin -> {
                        // The core returns the existing chat when we are already in it.
                        startMailIo(veltaCore, id)
                        val chatId = veltaCore.secureJoin(id, raw)
                        loadChats()
                        val item = chats.firstOrNull { it.id == chatId }
                            ?: archivedChats.firstOrNull { it.id == chatId }
                        if (item != null) openChat(item) else screen = Screen.ChatList
                        refreshRelayLine()
                    }
                    else -> joinError = L.t("That QR code isn't a Velta or Delta Chat invite")
                }
            } catch (t: Throwable) {
                val message = t.message ?: t.toString()
                joinError = message
                println("velta-kmp: join error: $message")
                // The relay cap is not a dead end: send the user to the relay
                // manager where a slot can be freed, with the reason attached.
                if (message.contains("maximum number of relays", ignoreCase = true)) {
                    relaysNotice = message
                    openRelays()
                }
            } finally {
                joinBusy = false
            }
        }
    }

    fun closeJoin() {
        joinText = ""
        joinChecked = null
        joinError = null
        screen = if (accountId != null) Screen.ChatList else Screen.Login
    }

    // ---- Own-profile editor (stable showEditProfile / editProfileFlow, #358 C) ----

    data class ProfileEditor(
        val name: String,
        val description: String,
        /** The status the editor opened with (selfstatus is written only when it changed). */
        val oldStatus: String,
        val currentAvatar: String?,
        val color: String?,
        val picked: String? = null,
        val removed: Boolean = false,
        val busy: Boolean = false,
        val error: String? = null,
        val target: ProfileEditTarget = ProfileEditTarget.Self,
        val chatId: Long? = null,
        val title: String = "Edit profile",
        val oldName: String = "",
    )

    var profileEditor by mutableStateOf<ProfileEditor?>(null)
        private set
    /** The next picked file is the editor's picture, not an attachment. */
    private var avatarPickArmed = false

    fun openProfileEditor() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val info = runCatching { veltaCore.accountInfo(id) }.getOrNull()
            val self = runCatching { veltaCore.contact(id, 1) }.getOrNull()
            if (accountId != id) return@launch
            profileEditor = ProfileEditor(
                name = clampProfileName(info?.displayName.orEmpty()),
                description = self?.status.orEmpty(),
                oldStatus = self?.status.orEmpty(),
                currentAvatar = self?.profileImage?.takeIf { it.isNotBlank() },
                color = self?.color,
            )
        }
    }

    fun editProfileName(value: String) { profileEditor = profileEditor?.copy(name = clampProfileName(value)) }
    fun editProfileDescription(value: String) { profileEditor = profileEditor?.copy(description = value) }
    fun removeProfilePhoto() { profileEditor = profileEditor?.copy(removed = true, picked = null) }

    /** "Change picture": the platform image picker; the result lands in onAttachmentPicked. */
    fun pickProfilePhoto() {
        val picker = attachmentPicker ?: run {
            profileEditor = profileEditor?.copy(error = L.t("Couldn't load picture: ") + "no picker")
            return
        }
        avatarPickArmed = true
        picker(AttachKind.PHOTO)
    }

    fun closeProfileEditor() {
        profileEditor = null
        avatarPickArmed = false
    }

    /** Groups and channels: the same editor, written with the chat RPCs. */
    fun openChatProfileEditor() {
        val p = profile ?: return
        val kind = stableChatKind(p.isSelfTalk, p.isDeviceTalk, false, p.chatType)
        if (!showsChatEditor(kind, p.canSend, p.groupAdminId)) return
        val veltaCore = core ?: return
        val id = accountId ?: return
        val chatId = p.chatId
        scope.launch {
            val desc = try {
                veltaCore.chatDescription(id, chatId)
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (_: Throwable) {
                p.description
            }
            if (accountId != id || profile?.chatId != chatId) return@launch
            profileEditor = ProfileEditor(
                name = clampProfileName(p.chatName),
                description = desc,
                oldStatus = desc,
                oldName = p.chatName,
                currentAvatar = p.avatarPath,
                color = p.color,
                target = ProfileEditTarget.Chat,
                chatId = chatId,
                title = if (kind == "channel") "Edit channel" else "Edit group",
            )
        }
    }

    /** 1:1 local name. Null while closed. */
    var localNameDraft by mutableStateOf<String?>(null)
        private set

    fun beginLocalName() {
        val p = profile ?: return
        val kind = stableChatKind(p.isSelfTalk, p.isDeviceTalk, false, p.chatType)
        if (!showsLocalName(kind, p.contactId, p.isSelfTalk)) return
        localNameDraft = p.contactName.ifBlank { p.chatName }
    }

    fun closeLocalName() { localNameDraft = null }

    fun saveLocalName(raw: String) {
        val name = localContactName(raw) ?: return
        val p = profile ?: return
        val cid = p.contactId ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.changeContactName(id, cid, name)
                if (accountId != id) return@launch
                localNameDraft = null
                showToast(L.t("Name updated"))
                loadProfile(p.chatId)
                refreshChats()
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                if (accountId == id) showToast(L.t("Couldn't update profile: ") + (t.message ?: t.toString()))
            }
        }
    }

    /** Save: editProfileFlow's set_config writes, then "Profile updated".
     *  A group or channel uses set_chat_name / set_chat_description / set_chat_profile_image. */
    fun saveProfileEditor() {
        val ed = profileEditor ?: return
        if (ed.busy) return
        val veltaCore = core ?: return
        val id = accountId ?: return
        val edit = profileEditOf(ed.name, ed.description, ed.picked, ed.removed)
        profileEditor = ed.copy(busy = true, error = null)
        scope.launch {
            try {
                if (ed.target == ProfileEditTarget.Chat) {
                    val chatId = ed.chatId ?: return@launch
                    val edits = chatProfileEdits(edit, ed.oldName, ed.oldStatus)
                    if (edits.name != null) veltaCore.setChatName(id, chatId, edits.name)
                    if (accountId != id) return@launch
                    if (edits.description != null) veltaCore.setChatDescription(id, chatId, edits.description)
                    if (accountId != id) return@launch
                    when (val image = edits.image) {
                        AvatarChange.Remove -> veltaCore.setChatProfileImage(id, chatId, null)
                        is AvatarChange.Picked -> veltaCore.setChatProfileImage(id, chatId, image.path)
                        AvatarChange.Keep -> {}
                    }
                    if (accountId != id) return@launch
                    closeProfileEditor()
                    loadProfile(chatId)
                    refreshChats()
                } else {
                    for ((key, value) in profileConfigWrites(edit, ed.oldStatus)) {
                        veltaCore.setConfig(id, key, value)
                        if (accountId != id) return@launch
                    }
                    closeProfileEditor()
                    showToast(L.t("Profile updated"))
                    (screen as? Screen.Profile)?.let { loadProfile(it.chatId) }
                }
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                val prefix = if (ed.target == ProfileEditTarget.Chat) {
                    L.t("Couldn't update the chat: ")
                } else {
                    L.t("Couldn't update profile: ")
                }
                profileEditor = profileEditor?.copy(busy = false, error = prefix + (t.message ?: t.toString()))
            }
        }
    }

    /** Called by the platform after a file was picked and staged readable. */
    fun onAttachmentPicked(path: String, displayName: String?) {
        if (avatarPickArmed && profileEditor != null) {
            avatarPickArmed = false
            profileEditor = profileEditor?.copy(picked = path, removed = false)
            return
        }
        avatarPickArmed = false
        if (screen is Screen.LoopChat) {
            sendLoopFile(path, displayName ?: path.substringAfterLast('/'))
            return
        }
        pendingAttachment = path to (displayName ?: path.substringAfterLast('/'))
    }

    /** The pre-send editor saved a new picture: it replaces the staged one
     *  (stable btn-media-crop → _setPendingMedia with the cropped blob). */
    fun onAttachmentEdited(path: String, displayName: String) {
        if (pendingAttachment == null) return
        pendingAttachment = path to displayName
    }

    private var core: VeltaCore? = null
    private var transport: RpcTransport? = null
    @Volatile
    private var connecting = false

    /** Incremented by connect() and shutdownCore(); stale connect coroutines
     * check it so a superseded attempt never clears or overwrites a newer one. */
    @Volatile
    private var connectGen = 0L

    /** The account the UI is currently rooted at (public read for the switcher). */
    var accountId: Long? = null
        private set

    /** An account that exists but is not configured — reused by the next login attempt. */
    private var unconfiguredAccountId: Long? = null

    /**
     * Start (or reuse) the core connection. Idempotent: the foreground
     * service calls this after a process kill, the UI calls it at launch —
     * one core, one event loop, whichever call wins first.
     *
     * [keyOverride] is the app-lock unlock path: the DEK from the bio wrap
     * after a successful prompt. Without it, an app-locked platform stays
     * locked — no core, no plaintext.
     */
    fun connect(keyOverride: String? = null) {
        if (keyOverride == null && platform.isAppLocked()) {
            // Android reports this whenever a lock is configured. Rotation
            // recreates the activity and background sync restarts the service;
            // both reuse a session the user already unlocked.
            val reuse = synchronized(coreGate) {
                !locked && (connected || connecting)
            }
            if (reuse) return
            locked = true
            status = "locked"
            return
        }
        val gen: Long
        synchronized(coreGate) {
            if (storageSwap || connected || connecting) return
            connecting = true
            gen = ++connectGen
        }
        bootFailed = false
        scope.launch {
            status = "spawning core"
            val dir = platform.accountsDir()
            val spawned = if (keyOverride != null) {
                platform.spawnRpcServerWithKey(dir, keyOverride)
            } else {
                platform.spawnRpcServer(dir)
            }
            if (gen != connectGen) {
                spawned?.close()
                return@launch
            }
            if (spawned == null) {
                status = platform.connectHint()
                connecting = false
                bootFailed = true
                return@launch
            }
            // Re-check right before attaching: a shutdownCore() (or newer
            // connect) between the post-spawn check and here must not let this
            // superseded attempt overwrite the newer core/transport slots.
            val veltaCore = attachCoreIfCurrent(spawned, gen)
            if (veltaCore == null) {
                spawned.close()
                return@launch
            }

            try {
                status = "handshake"
                val info = veltaCore.systemInfo()
                synchronized(coreGate) {
                    if (gen != connectGen) {
                        veltaCore.raw.close()
                        return@launch
                    }
                    coreVersion = (info["deltachat_core_version"]?.toString() ?: "?").trim('"')
                    connected = true
                    locked = false
                    platform.setNativeAppLocked(false)
                }

                resumeSession(veltaCore)
                println("velta-kmp: connect ok — core $coreVersion, ${modelAccountsSummary()}")
            } catch (t: Throwable) {
                if (gen != connectGen) {
                    veltaCore.raw.close()
                    return@launch
                }
                status = "connect failed: ${t.message}"
                // Drop the half-built connection so a retry starts clean. On
                // Android the in-process session survives a dropped client.
                // A dead session clears `running` and the retry starts a new one.
                // connected may already be true (set after the handshake,
                // before resumeSession); clear it or ensureConnected will
                // treat this as success and catchUpFetch will see a null core.
                veltaCore.raw.close()
                core = null
                transport = null
                connected = false
                // connecting must drop BEFORE bootFailed becomes visible, or
                // a Retry clicked on bootFailed is dropped by the guard above.
                connecting = false
                bootFailed = true
            } finally {
                if (gen == connectGen) connecting = false
            }
        }
    }

    /** Serializes connectGen/connecting updates with publishing a core in
     * attachCore() and clearing it in shutdownCore(). */
    private val coreGate = Any()

    /** Like [attachCore], but publishes the core only while [expectedGen] is
     * still the current connect generation; otherwise nothing is published and
     * null is returned (the caller closes [spawned]). */
    private fun attachCore(spawned: RpcTransport): VeltaCore = attachCoreIfCurrent(spawned, null)!!

    private fun attachCoreIfCurrent(spawned: RpcTransport, expectedGen: Long?): VeltaCore? {
        val client = RpcClient(
            spawned,
            log = { line -> println("velta-kmp: $line") },
            // A dead core reports twice (the RPC reader and, a few failed
            // polls later, its event loop). Once a reconnect has attached a new
            // core, the old one's late report must not kill the new session.
            onDead = { onCoreDead(expectedTransport = spawned) },
        )
        val veltaCore = VeltaCore(client)
        synchronized(coreGate) {
            if (expectedGen != null && expectedGen != connectGen) return null
            transport = spawned
            core = veltaCore
        }
        veltaCore.startEventLoop(
            scope,
            onEvent = { event -> handleEvent(event) },
            onBatch = { events -> prefetchIncoming(events) },
            onStopped = { onCoreDead(expectedCore = veltaCore) },
        )
        return veltaCore
    }

    /** The RPC connection died on its own (core gone, socket closed): release
     * the UI so the app degrades visibly, then try one self-heal reconnect. */
    private fun onCoreDead(expectedTransport: RpcTransport? = null, expectedCore: VeltaCore? = null) {
        // Identity check lives inside onCoreDead right before clearing the
        // slots, so there is no check-then-act gap back in the callback.
        if (expectedTransport != null && (core == null || transport !== expectedTransport)) return
        if (expectedCore != null && core !== expectedCore) return
        if (storageSwap || !connected || locked) return // locked = deliberate stop
        connected = false
        core = null
        transport = null
        status = "core connection lost"
        println("velta-kmp: core connection lost — reconnecting")
        scope.launch {
            delay(2000)
            connect()
        }
    }

    private val unsealWipeLock = Any()
    private var unsealWipeJob: Job? = null

    /** Coalesce a burst/expiry batch of MsgDeleted events into one wipe after quiet. */
    private fun scheduleCoalescedUnsealWipe() {
        synchronized(unsealWipeLock) {
            unsealWipeJob?.cancel()
            unsealWipeJob = scope.launch {
                delay(MSG_DELETE_WIPE_DEBOUNCE_MS)
                platform.wipeUnsealedMediaCache()
            }
        }
    }

    /** Deliberate teardown (service destroyed / lock): drop the client and stop
     * the platform core. The next connect() starts fresh. State/generation swap
     * happens under coreGate; blocking close, Loop/Dash stop, RPC server stop and
     * scratch wipe run outside coreGate. Loop/Dash stop BEFORE RPC server wipe so
     * workers holding cached keys are stopped before scratch is deleted. */
    fun shutdownCore() {
        val previousCore = synchronized(coreGate) {
            connectGen++
            connecting = false
            val prev = core
            core = null
            transport = null
            connected = false
            status = "core stopped"
            prev
        }
        synchronized(unsealWipeLock) {
            unsealWipeJob?.cancel()
            unsealWipeJob = null
        }
        try {
            previousCore?.raw?.close()
        } catch (_: Throwable) {
        }
        stopLoopQuiet()
        stopDashQuiet()
        platform.stopRpcServer()
        platform.dropDek()
        if (platform.isAppLocked()) {
            // A locked process holds no queue text either.
            scheduledBook.lock()
            scheduledDoc = scheduledBook.doc
        }
        println("velta-kmp: core stopped (shutdownCore)")
    }

    private fun loopNow(): Long = loopEpoch.elapsedNow().inWholeMilliseconds

    private fun loopToast() {
        showToast(L.t("Local groups need the Velta app with local chat on"))
    }

    fun loopRowsFor(category: String): List<LoopRow> {
        if (!loopOn || !loopReady) return emptyList()
        return when (category) {
            "all" -> loopRows
            "groups" -> loopRows.filter { it.group }
            "people" -> loopRows.filter { !it.group }
            else -> emptyList()
        }
    }

    fun setLoop(on: Boolean) {
        if (!on) {
            loopOn = false
            platform.setPref(LOOP_PREF, "0")
            stopLoopQuiet()
            return
        }
        if (!platform.loopAvailable()) {
            loopOn = false
            loopToast()
            return
        }
        scope.launch {
            try {
                if (startLoop()) {
                    loopOn = true
                    platform.setPref(LOOP_PREF, "1")
                    if (screen == Screen.Login) screen = Screen.ChatList
                } else {
                    loopOn = false
                    loopToast()
                }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                println("velta-kmp: loop: $t")
                loopOn = false
                loopToast()
            }
        }
    }

    private suspend fun startLoopIfPref() {
        if (platform.pref(LOOP_PREF) != "1") return
        try {
            if (startLoop()) {
                loopOn = true
                if (screen == Screen.Login) screen = Screen.ChatList
            } else {
                failLoopStart()
            }
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (t: Throwable) {
            println("velta-kmp: loop: $t")
            failLoopStart()
        }
    }

    private fun failLoopStart() {
        loopOn = false
        platform.setPref(LOOP_PREF, "0")
        loopToast()
    }

    private suspend fun startLoop(): Boolean {
        if (loopReady && loopClient != null) return true
        val transport = platform.openLoop(platform.accountsDir()) ?: return false
        val client = RpcClient(
            transport,
            log = { line -> println("velta-kmp: loop $line") },
            onDead = { if (!loopStopping) onLoopDead() },
        )
        val loop = VeltaLoop(client)
        loopClient = loop
        try {
            loop.setSeal(loopSealOn)
            reloadLoop(loop, null)
            loopReady = true
            collectLoop(loop)
            return true
        } catch (c: kotlinx.coroutines.CancellationException) {
            loopClient = null
            loop.close()
            platform.closeLoop()
            throw c
        } catch (t: Throwable) {
            println("velta-kmp: loop start failed: $t")
            loopClient = null
            loop.close()
            platform.closeLoop()
            return false
        }
    }

    private fun collectLoop(loop: VeltaLoop) {
        scope.launch {
            try {
                loop.pushes.collect { line ->
                    when (val ev = parseLoopPush(line)) {
                        is LoopEvent.Typing -> noteLoopTyping(ev)
                        is LoopEvent.PairRequest -> loopPair = ev.peerId to ev.name
                        is LoopEvent.Refresh -> pokeLoop(ev.chatId)
                        is LoopEvent.SendFailed -> {
                            pokeLoop(ev.chatId)
                            showToast(L.t("File not sent: ") + ev.reason.ifBlank { L.t("connection lost") })
                        }
                        LoopEvent.Ignore -> Unit
                    }
                }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                println("velta-kmp: loop events: $t")
            }
        }
    }

    private fun onLoopDead() {
        if (loopStopping || loopClient == null) return
        loopReady = false
        loopOn = false
        loopRows = emptyList()
        loopMessages = emptyList()
        loopStatus = null
        if (screen is Screen.LoopChat) screen = Screen.ChatList
        loopClient?.close()
        loopClient = null
        platform.closeLoop()
        loopToast()
    }

    private fun stopLoopQuiet() {
        loopStopping = true
        loopReady = false
        loopStatus = null
        loopRows = emptyList()
        loopMessages = emptyList()
        loopTyping = ""
        loopInvite = null
        loopPasteOpen = false
        loopPair = null
        loopNewGroup = false
        loopAsk = null
        loopPreviews.clear()
        typingIdle?.cancel()
        typingIdle = null
        val loop = loopClient
        loopClient = null
        loop?.close()
        platform.closeLoop()
        loopStopping = false
        if (screen is Screen.LoopChat) screen = Screen.ChatList
    }

    private fun pokeLoop(focus: String?) {
        loopDirty = true
        if (focus != null) loopFocus = focus
        if (loopRefresh?.isActive == true) return
        loopRefresh = scope.launch {
            while (loopDirty) {
                loopDirty = false
                val focusNow = loopFocus
                loopFocus = null
                delay(150)
                val loop = loopClient ?: return@launch
                try {
                    reloadLoop(loop, focusNow)
                } catch (c: kotlinx.coroutines.CancellationException) {
                    throw c
                } catch (t: Throwable) {
                    println("velta-kmp: loop refresh: $t")
                }
            }
        }
    }

    private suspend fun reloadLoop(loop: VeltaLoop, focus: String?) {
        val status = loop.status()
        loopStatus = status
        val ids = status.groups.map { loopGroupChatId(it.gid) } + status.peers.map { loopPeerChatId(it.id) }
        val open = (screen as? Screen.LoopChat)?.id
        val fetch = LinkedHashSet<String>()
        if (open != null && open in ids) fetch.add(open)
        if (focus != null && focus in ids) fetch.add(focus)
        for (id in ids) if (id !in loopPreviews) fetch.add(id)
        for (id in fetch) {
            val limit = if (id == open) LOOP_MSG_LIMIT else 1
            val msgs = loop.history(id, limit)
            val last = msgs.lastOrNull { !it.system && it.text.isNotBlank() }?.text
            if (last != null) loopPreviews[id] = last
            if (id == open) loopMessages = msgs
        }
        if (open != null && open !in ids) loopMessages = emptyList()
        loopPreviews.keys.retainAll(ids.toSet())
        publishLoopRows()
        val openChat = screen as? Screen.LoopChat
        if (openChat != null && openChat.id !in ids) screen = Screen.ChatList
        else if (openChat != null) {
            val title = loopRows.firstOrNull { it.id == openChat.id }?.title
            if (!title.isNullOrBlank() && title != openChat.title) screen = openChat.copy(title = title)
        }
    }

    private fun publishLoopRows() {
        val status = loopStatus ?: return
        val now = loopNow()
        val typing = HashMap<String, String>()
        val ids = status.groups.map { loopGroupChatId(it.gid) } + status.peers.map { loopPeerChatId(it.id) }
        for (id in ids) {
            if (!loopTypingOn) break
            val line = loopTypingLine(typingBoard.active(id, now).map { senderName(it) })
            if (line.isNotEmpty()) typing[id] = line
        }
        loopRows = loopListRows(status, loopPreviews, typing)
        val open = (screen as? Screen.LoopChat)?.id
        loopTyping = if (open == null) "" else typing[open].orEmpty()
    }

    private fun senderName(id: String): String {
        val status = loopStatus
        status?.peers?.firstOrNull { it.id == id }?.name?.takeIf { it.isNotBlank() }?.let { return it }
        status?.groups?.forEach { g ->
            g.members.firstOrNull { it.id == id }?.name?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return id.take(8)
    }

    private fun noteLoopTyping(ev: LoopEvent.Typing) {
        if (!loopTypingOn || ev.sender.isBlank()) return
        typingBoard.note(ev.chatId, ev.sender, ev.on, loopNow())
        publishLoopRows()
        typingExpire?.cancel()
        typingExpire = scope.launch {
            delay(TYPING_SHOW_TTL_MS)
            publishLoopRows()
        }
    }

    fun openLoopChat(row: LoopRow) {
        onLoopDraft("")
        screen = Screen.LoopChat(row.id, row.title, row.group)
        typingSend = TypingSendState()
        loopMessages = emptyList()
        val loop = loopClient ?: return
        scope.launch {
            try {
                reloadLoop(loop, row.id)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                println("velta-kmp: loop history: $t")
            }
        }
    }

    fun closeLoopChat() {
        onLoopDraft("")
        typingSend = TypingSendState()
        screen = Screen.ChatList
    }

    fun onLoopDraft(text: String) {
        val chat = screen as? Screen.LoopChat ?: return
        if (!loopTypingOn) return
        val now = loopNow()
        val (next, send) = typingOnKey(typingSend, text.isNotEmpty(), now)
        typingSend = next
        if (send != null) emitLoopTyping(chat, send)
        typingIdle?.cancel()
        typingIdle = null
        if (!next.active) return
        val wait = (next.idleDeadline - now).coerceAtLeast(0)
        typingIdle = scope.launch {
            delay(wait)
            val (cleared, off) = typingOnIdle(typingSend, loopNow())
            typingSend = cleared
            if (off == false) emitLoopTyping(chat, false)
        }
    }

    private fun emitLoopTyping(chat: Screen.LoopChat, on: Boolean) {
        val loop = loopClient ?: return
        scope.launch {
            try {
                val peer = loopPeerOf(chat.id)
                val gid = loopGroupOf(chat.id)
                if (peer != null) loop.typingPeer(peer, on)
                else if (gid != null) loop.typingGroup(gid, on)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (_: Throwable) {
            }
        }
    }

    fun sendLoop(text: String, onDone: (Boolean) -> Unit) {
        val chat = screen as? Screen.LoopChat ?: return onDone(false)
        val loop = loopClient ?: return onDone(false)
        if (text.isBlank() || text.length > 64 * 1024) return onDone(false)
        onLoopDraft("")
        scope.launch {
            try {
                val peer = loopPeerOf(chat.id)
                val gid = loopGroupOf(chat.id)
                when {
                    peer != null -> loop.sendPeer(peer, text)
                    gid != null -> loop.sendGroup(gid, text)
                    else -> error("not a loop chat")
                }
                reloadLoop(loop, chat.id)
                onDone(true)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString())
                onDone(false)
            }
        }
    }

    fun showLoopInvite() {
        val loop = loopClient ?: return
        scope.launch {
            try {
                loopInvite = loop.invite()
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString())
            }
        }
    }

    fun dismissLoopInvite() {
        loopInvite = null
    }

    fun openLoopPaste() {
        loopPastePrefill = ""
        loopPasteOpen = true
    }

    fun dismissLoopPaste() {
        loopPasteOpen = false
    }

    fun acceptLoopTicket(ticket: String) {
        val trimmed = ticket.trim()
        if (!trimmed.startsWith("VELTAP2P1:")) {
            showToast(L.t("Pairing failed: {why}").replace("{why}", trimmed))
            return
        }
        scope.launch {
            try {
                if (!loopReady) {
                    if (!platform.loopAvailable()) {
                        loopToast()
                        return@launch
                    }
                    if (!startLoop()) {
                        loopToast()
                        return@launch
                    }
                    loopOn = true
                    platform.setPref(LOOP_PREF, "1")
                    if (screen == Screen.Login) screen = Screen.ChatList
                }
                loopClient?.accept(trimmed)
                loopPasteOpen = false
                loopClient?.let { reloadLoop(it, null) }
                showToast(L.t("Paired"))
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(L.t("Pairing failed: {why}").replace("{why}", t.message ?: t.toString()))
            }
        }
    }

    fun pairLoopNearby(id: String) {
        val loop = loopClient ?: return
        scope.launch {
            try {
                loop.pairNearby(id)
                reloadLoop(loop, loopPeerChatId(id))
                showToast(L.t("Paired"))
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(L.t("Pairing failed: {why}").replace("{why}", t.message ?: t.toString()))
            }
        }
    }

    fun answerLoopPair(accept: Boolean) {
        val pair = loopPair ?: return
        loopPair = null
        val loop = loopClient ?: return
        scope.launch {
            try {
                loop.approve(pair.first, accept)
                if (accept) reloadLoop(loop, loopPeerChatId(pair.first))
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString())
            }
        }
    }

    fun openLoopGroup() {
        loopNewGroup = loopReady
    }

    fun dismissLoopGroup() {
        loopNewGroup = false
    }

    fun createLoopGroup(name: String, memberIds: List<String>) {
        if (!loopGroupNameOk(name) || !loopGroupMembersOk(memberIds.size)) return
        val loop = loopClient ?: return
        scope.launch {
            try {
                loop.createGroup(name.trim(), memberIds)
                loopNewGroup = false
                reloadLoop(loop, null)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString())
            }
        }
    }

    fun setLoopSeal(on: Boolean) {
        loopSealOn = on
        platform.setPref(LOOP_SEAL_PREF, if (on) null else "0")
        val loop = loopClient ?: return
        scope.launch {
            try {
                loop.setSeal(on)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (_: Throwable) {
            }
        }
    }

    fun setLoopTyping(on: Boolean) {
        val was = loopTypingOn
        loopTypingOn = on
        platform.setPref(LOOP_TYPING_PREF, if (on) null else "0")
        if (was && !on) {
            val chat = screen as? Screen.LoopChat
            if (typingSend.active && chat != null) emitLoopTyping(chat, false)
            typingIdle?.cancel()
            typingIdle = null
            typingSend = TypingSendState()
            publishLoopRows()
        }
    }

    fun loopWritable(): Boolean {
        val group = currentLoopGroup() ?: return screen is Screen.LoopChat
        return !group.removed && !group.closed
    }

    fun loopMenu(): List<LoopMenu> {
        val chat = screen as? Screen.LoopChat ?: return emptyList()
        val gid = loopGroupOf(chat.id) ?: return loopChatMenu(group = false, canManage = false, removed = false)
        val group = loopStatus?.groups?.firstOrNull { it.gid == gid } ?: return emptyList()
        return loopChatMenu(group = true, canManage = group.canManage, removed = group.removed || group.closed)
    }

    fun sendLoopFile(path: String, name: String) {
        val chat = screen as? Screen.LoopChat ?: return
        if (!loopWritable()) return
        val loop = loopClient ?: return
        scope.launch {
            try {
                val peer = loopPeerOf(chat.id)
                val gid = loopGroupOf(chat.id)
                when {
                    peer != null -> loop.sendPeerFile(peer, path, name, "")
                    gid != null -> loop.sendGroupFile(gid, path, name, "")
                    else -> return@launch
                }
                reloadLoop(loop, chat.id)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString())
            }
        }
    }

    fun openLoopFile(path: String, name: String) {
        if (path.isBlank()) return
        val open = openFile ?: return
        scope.launch {
            when (val err = open(path, name, null)) {
                null -> {}
                "no-app" -> showToast(L.t("No app can open this file"))
                else -> showToast(L.t("Could not open file: ") + err)
            }
        }
    }

    fun askLoopRenameDevice() {
        loopAsk = LoopAsk.Rename(null, loopStatus?.name.orEmpty())
    }

    fun askLoop(item: LoopMenu) {
        val chat = screen as? Screen.LoopChat ?: return
        when (item) {
            LoopMenu.Unpair -> {
                val peer = loopPeerOf(chat.id) ?: return
                val title = chat.title
                scope.launch {
                    val impact = try {
                        loopClient?.peerImpact(peer)
                    } catch (c: kotlinx.coroutines.CancellationException) {
                        throw c
                    } catch (_: Throwable) {
                        null
                    }
                    val (created, member) = impact ?: (emptyList<String>() to emptyList())
                    loopAsk = LoopAsk.Unpair(peer, loopUnpairBody(title, created, member))
                }
            }
            LoopMenu.Leave -> {
                val gid = loopGroupOf(chat.id) ?: return
                loopAsk = LoopAsk.Leave(gid, false)
            }
            LoopMenu.Disband -> {
                val gid = loopGroupOf(chat.id) ?: return
                loopAsk = LoopAsk.Leave(gid, true)
            }
            LoopMenu.Delete -> {
                val gid = loopGroupOf(chat.id) ?: return
                loopAsk = LoopAsk.Delete(gid, chat.title)
            }
            LoopMenu.Rename -> {
                val gid = loopGroupOf(chat.id) ?: return
                loopAsk = LoopAsk.Rename(gid, chat.title)
            }
        }
    }

    fun dismissLoopAsk() {
        loopAsk = null
    }

    fun confirmLoopAsk(typed: String = "") {
        val ask = loopAsk ?: return
        if (ask is LoopAsk.Rename && !loopGroupNameOk(typed)) return
        loopAsk = null
        val loop = loopClient ?: return
        val chat = screen as? Screen.LoopChat
        scope.launch {
            try {
                when (ask) {
                    is LoopAsk.Unpair -> {
                        loop.removePeer(ask.peerId)
                        if (chat?.id == loopPeerChatId(ask.peerId)) screen = Screen.ChatList
                    }
                    is LoopAsk.Leave -> if (ask.disband) loop.disbandGroup(ask.gid) else loop.leaveGroup(ask.gid)
                    is LoopAsk.Delete -> {
                        loop.deleteGroup(ask.gid)
                        if (chat?.id == loopGroupChatId(ask.gid)) screen = Screen.ChatList
                    }
                    is LoopAsk.Rename -> {
                        val name = typed.trim()
                        if (ask.gid == null) loop.setName(name) else loop.renameGroup(ask.gid, name)
                    }
                }
                reloadLoop(loop, (screen as? Screen.LoopChat)?.id)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString())
            }
        }
    }

    private fun currentLoopGroup(): LoopGroup? {
        val id = (screen as? Screen.LoopChat)?.id ?: return null
        val gid = loopGroupOf(id) ?: return null
        return loopStatus?.groups?.firstOrNull { it.gid == gid }
    }

    private fun modelAccountsSummary(): String =
        when (val id = accountId) {
            null -> "no account resumed"
            else -> "account $id active"
        }

    /**
     * P2 persistence: the core's accounts dir already holds every account.
     * Resume the first configured one straight into the chat list; keep an
     * unconfigured one around so a login retry doesn't create duplicates.
     */
    private suspend fun resumeSession(veltaCore: VeltaCore) {
        status = "looking for accounts"
        // A mid-session reconnect (onCoreDead → connect) arrives with the UI
        // already showing a chat. Only an open chat of the SAME account
        // survives the resume; everything else follows the normal flow.
        val keptChat = screen as? Screen.Chat
        val keptAccount = accountId
        val ids = veltaCore.allAccountIds()
        val selectedId = runCatching { veltaCore.selectedAccountId() }.getOrNull()
        var configured: org.velta.kmp.core.Account? = null
        var fallbackConfigured: org.velta.kmp.core.Account? = null
        var unconfigured: Long? = null
        for (id in ids) {
            val info = runCatching { veltaCore.accountInfo(id) }.getOrNull() ?: continue
            if (info.configured) {
                // The core's own selection wins (it persists across restarts);
                // otherwise the first configured account.
                if (configured == null || info.id == selectedId) configured = info
                if (fallbackConfigured == null) fallbackConfigured = info
            } else if (unconfigured == null) {
                unconfigured = id
            }
        }
        if (configured == null) configured = fallbackConfigured
        unconfiguredAccountId = unconfigured
        val account = configured
        if (account != null) {
            accountId = account.id
            accountAddr = account.addr
            syncPerAccountPrefs(veltaCore, account.id)
            // Write the choice back (the fallback may not be the core's
            // selected id) and arm mail. A failure must not hide the local list.
            runCatching { veltaCore.selectAccount(account.id) }
                .onFailure { println("velta-kmp: selectAccount on resume failed: $it") }
            startMailIoQuiet(veltaCore, account.id, "startIo on resume failed")
            // Sequential on purpose: the chat list is loaded BEFORE the screen
            // switches, so resume never flashes an empty list.
            loadChats()
            // Keeping the open chat reads as nothing happening; dropping it to
            // the list reads as the app closing the chat on its own. The kept
            // chat's message window reloads against the fresh core.
            if (stayOnStorage) {
                screen = Screen.Storage
            } else if (keptChat != null && keptAccount == account.id) {
                reloadOpenChat()
            } else {
                screen = Screen.ChatList
            }
            refreshRelayLine()
            status = "resumed ${account.addr ?: ""}".trim()
            consumePendingOpen()
            maybeAskBattery()
            startDash(veltaCore, account.id)
        } else {
            status = "connected"
            screen = Screen.Login
        }
        startLoopIfPref()
        pendingScan?.let { (text, external) ->
            pendingScan = null
            onQrScanned(text, external)
        }
        if (scheduledBook.refresh()) scheduledDoc = scheduledBook.doc
        pokeSched(true)
    }

    // ---- Welcome splash (#334: port of stable's showSplash) ----

    enum class WelcomeMode { Actions, Create, SecondDevice }

    var welcomeMode by mutableStateOf(WelcomeMode.Actions)

    /** Add account was opened over a profile that already works. */
    var addingAccount by mutableStateOf(false)
        private set
    private var addAccountReturnId: Long? = null
    var relayInput by mutableStateOf("")
    var backupInput by mutableStateOf("")
    var nicknameInput by mutableStateOf("")

    /** The step list (ul.ob-steps). */
    var obSteps by mutableStateOf<List<ObStep>>(emptyList())
        private set
    var obBusy by mutableStateOf(false)
        private set

    /** Which create trigger ran last ("ok" / "auto") — it reads "Creating…"
     * while busy and "Retry" after a failure, like stable's button. */
    var obTrigger by mutableStateOf<String?>(null)
        private set
    var obFailed by mutableStateOf(false)
        private set

    /** Stable's toast lines on the splash (bad input, picker errors). */
    var welcomeNotice by mutableStateOf<String?>(null)

    /** Issue #6 nickname ask after the account exists (skippable). */
    var askNickname by mutableStateOf(false)
        private set

    /** One-shot line for the chat list ("Account created on {host}"). */
    var createdNotice by mutableStateOf<String?>(null)

    /** Velta Diagnostics rows (core Info/Warning/Error events + app log lines). */
    var diagnostics by mutableStateOf<List<DiagEntry>>(emptyList())
        private set
    /** Levels shown in the diagnostics view (web Errors / Warnings / Info boxes). */
    var diagnosticsLevels by mutableStateOf(DIAG_LEVELS.toSet())
        private set

    fun appendDiagnosticLine(level: String, text: String) {
        diagnostics = appendDiagnostic(diagnostics, level, text, wallClockSeconds())
    }

    fun toggleDiagnosticsLevel(level: String) {
        diagnosticsLevels = if (level in diagnosticsLevels) diagnosticsLevels - level else diagnosticsLevels + level
    }

    fun openDiagnostics() {
        screen = Screen.Diagnostics
    }

    fun backFromDiagnostics() {
        screen = Screen.Settings
    }

    /** Splash "App log — errors & debug" (onboarding lines and errors). */
    var appLog by mutableStateOf<List<String>>(emptyList())
        private set

    /** Platform-injected backup-file picker (Android SAF); null hides
     * "Restore from a backup…". The staged path lands in [onBackupPicked]. */
    var backupPicker: (() -> Unit)? = null

    /** Writable directory the core drops an export tar into, and the newest
     * file in it (path, name) once [exportBackup] returns. */
    var backupExportDir: (() -> String)? = null
    var newestFileIn: ((String) -> Pair<String, String>?)? = null

    /** Test seam: the invite claim's HTTPS GET. */
    internal var httpGet: suspend (String) -> Pair<Int, String> = { httpGetText(it) }

    private var obPhases: List<Pair<Int, String>> = emptyList()
    private var obPhaseIdx = 0
    private var imexKind: String? = null // "receive" | "restore" | "send" | "export"
    private var transferGen = 0

    data class LanTransferDevice(val nodeId: String, val name: String, val rawJson: String)
    data class LanTransferPin(val receiverName: String, val sas: String)

    /** Nearby LAN receivers discovered via velta-transfer UDP beacons. */
    var lanTransferDevices by mutableStateOf<List<LanTransferDevice>>(emptyList())
        private set
    var lanTransferPin by mutableStateOf<LanTransferPin?>(null)
        private set
    var lanTransferBusy by mutableStateOf(false)
        private set
    var lanTransferConfirming by mutableStateOf(false)
        private set
    var lanTransferStatus by mutableStateOf<String?>(null)
        private set
    private var lanScanJob: Job? = null
    private var lanOpGen = 0

    /** Second-device QR (this phone is the old device). */
    var secondDeviceOpen by mutableStateOf(false)
        private set
    var secondDeviceQr by mutableStateOf<String?>(null)
        private set
    var secondDeviceError by mutableStateOf<String?>(null)
        private set
    var transferPercent by mutableStateOf<Int?>(null)
        private set
    var backupBusy by mutableStateOf(false)
        private set

    /** Delete-profile dialog. Busy only disables that button. */
    var deleteProfileOpen by mutableStateOf(false)
        private set
    var deleteProfileBusy by mutableStateOf(false)
        private set
    var deleteProfileError by mutableStateOf<String?>(null)
        private set

    /** #101. Absent is off, so mail IO stays start_io_for_all_accounts. */
    var syncOnlyActive by mutableStateOf(platform.pref("velta-sync-only-active") == "1")
        private set

    /** Shown on only after the engine is actually up. The pref stays off until then. */
    var loopOn by mutableStateOf(false)
        private set
    var loopReady by mutableStateOf(false)
        private set
    var loopStatus by mutableStateOf<LoopStatus?>(null)
        private set
    var loopRows by mutableStateOf<List<LoopRow>>(emptyList())
        private set
    var loopMessages by mutableStateOf<List<LoopMessage>>(emptyList())
        private set
    var loopTyping by mutableStateOf("")
        private set
    var loopInvite by mutableStateOf<String?>(null)
        private set
    var loopPasteOpen by mutableStateOf(false)
        private set
    /** Code an external link put in the paste dialog; the user still taps Pair. */
    var loopPastePrefill by mutableStateOf("")
        private set
    var loopPair by mutableStateOf<Pair<String, String>?>(null)
        private set
    var loopNewGroup by mutableStateOf(false)
        private set
    var loopAsk by mutableStateOf<LoopAsk?>(null)
        private set
    /** Absent is on, matching the web key. */
    var loopTypingOn by mutableStateOf(loopTypingWanted(platform.pref(LOOP_TYPING_PREF)))
        private set
    /** Absent seals stored Loop files. `"0"` leaves new files plaintext. */
    var loopSealOn by mutableStateOf(loopSealWanted(platform.pref(LOOP_SEAL_PREF)))
        private set
    private var loopClient: VeltaLoop? = null

    /** Absent or anything but "0" is on. Android only starts the engine. */
    var dashOn by mutableStateOf(dashEnabled(platform.pref(XFER_PREF)))
        private set
    internal var dashFetches by mutableStateOf<Map<String, DashFetchUi>>(emptyMap())
        private set
    private var dashClient: VeltaDash? = null
    private val dashPending = LinkedHashMap<String, PendingOffer>()
    private val dashFetchStarted = HashSet<String>()
    private val dashFetching = HashSet<String>()
    private val dashResendSeen = HashSet<Long>()

    fun dashAvailable(): Boolean = platform.dashAvailable()
    private var loopStopping = false
    private val loopPreviews = HashMap<String, String>()
    private val typingBoard = TypingBoard()
    private var typingSend = TypingSendState()
    private var typingIdle: Job? = null
    private var typingExpire: Job? = null
    private var loopDirty = false
    private var loopFocus: String? = null
    private var loopRefresh: Job? = null
    private val loopClock = TimeSource.Monotonic
    private val loopEpoch = loopClock.markNow()

    /** ponytail: one busy flag for export, delete, second-device, and welcome. Split if those must overlap. */
    fun accountOpRunning(): Boolean =
        backupBusy || deleteProfileBusy || secondDeviceOpen || obBusy || storageBusy

    private fun blockAccountOp(): Boolean {
        if (!accountOpRunning()) return false
        showToast(L.t("Another account operation is running — try again in a moment"))
        return true
    }

    /** Stored proxy_url of the open account, and a short label. */
    var proxyUrl by mutableStateOf<String?>(null)
        private set
    var proxyLabel by mutableStateOf("")
        private set

    private var afterNickname: (suspend (VeltaCore, Long) -> Unit)? = null

    /** Claimed invite credentials, parked so a configure failure retries
     * without burning the single-use invite (stable: 30 min, session only). */
    private var parkedClaim: Triple<Onboarding.RelayInvite, Onboarding.Creds, Long>? = null

    fun log(line: String) {
        val stamp = formatTimestamp(wallClockSeconds())
        appendDiagnosticLine(if (LOG_ERROR_HINT.containsMatchIn(line)) "error" else "info", line)
        appLog = (appLog + "$stamp $line").takeLast(200)
        println("velta-kmp: $line")
    }

    private fun addStep(text: String) {
        obSteps = obSteps.map { if (it.state == ObStep.State.Active) it.copy(state = ObStep.State.Done) else it } +
            ObStep(text, ObStep.State.Active)
        log(text)
    }

    private fun finishSteps(ok: Boolean) {
        val to = if (ok) ObStep.State.Done else ObStep.State.Failed
        obSteps = obSteps.map { if (it.state == ObStep.State.Active) it.copy(state = to) else it }
    }

    private fun failStep(text: String) {
        finishSteps(false)
        obSteps = obSteps + ObStep(text, ObStep.State.Failed)
        log(text)
    }

    fun welcomeShowCreate() {
        welcomeMode = WelcomeMode.Create
        welcomeNotice = null
    }

    fun welcomeShowSecondDevice() {
        welcomeMode = WelcomeMode.SecondDevice
        welcomeNotice = null
    }

    fun welcomeShowActions() {
        if (obBusy) return
        welcomeMode = WelcomeMode.Actions
        welcomeNotice = null
        obSteps = emptyList()
        obTrigger = null
        obFailed = false
    }

    /** Sub-form returns to the choices. From the choices, an existing profile can leave. */
    fun welcomeBack() {
        if (obBusy) return
        if (welcomeMode != WelcomeMode.Actions) welcomeShowActions()
        else if (addingAccount) cancelAddAccount()
    }

    fun cancelAddAccount() {
        if (obBusy || !addingAccount) return
        val back = addAccountReturnId
        addingAccount = false
        addAccountReturnId = null
        welcomeShowActions()
        val veltaCore = core
        val current = accountId
        if (back != null && current != null && current != back && veltaCore != null) {
            scope.launch {
                try {
                    veltaCore.selectAccount(back)
                } catch (c: kotlinx.coroutines.CancellationException) {
                    throw c
                } catch (t: Throwable) {
                    println("velta-kmp: select previous account failed: $t")
                }
                accountId = back
                screen = Screen.ChatList
            }
        } else {
            screen = Screen.ChatList
        }
    }

    /** Scanned / deep-linked code on the splash: a DCBACKUP code is a second
     * device, anything else goes through the create form (stable: the scan
     * fills the relay field and presses Create account). */
    private fun welcomeFromCode(text: String, submit: Boolean) {
        if (Onboarding.isBackupCode(text)) {
            welcomeMode = WelcomeMode.SecondDevice
            backupInput = text.trim()
            if (submit) welcomeReceive()
        } else {
            welcomeMode = WelcomeMode.Create
            relayInput = text.trim()
            if (submit) welcomeSubmit()
        }
    }

    /** Reuse an empty profile. A configured one gets a new account (web addAccountWithQr). */
    private suspend fun welcomeAccount(veltaCore: VeltaCore): Long {
        val current = accountId
        val id = when {
            current == null -> unconfiguredAccountId ?: veltaCore.addAccount()
            addingAccount && veltaCore.isConfigured(current) -> veltaCore.addAccount().also {
                veltaCore.selectAccount(it)
            }
            else -> current
        }
        accountId = id
        unconfiguredAccountId = null
        syncPerAccountPrefs(veltaCore, id)
        return id
    }

    /** A failed add must not leave the core on the stray profile (#99). */
    private suspend fun restorePreviousAccount() {
        val back = addAccountReturnId ?: return
        if (accountId == back) return
        accountId = back
        val veltaCore = core ?: return
        try {
            veltaCore.selectAccount(back)
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (t: Throwable) {
            println("velta-kmp: select previous account failed: $t")
        }
    }

    /** rpc-core _prepareFirstConfigure: claim the suppressed device labels. */
    private suspend fun prepareFirstConfigure(veltaCore: VeltaCore, id: Long) {
        runCatching {
            if (veltaCore.isConfigured(id)) return
            for (label in Onboarding.SUPPRESSED_DEVICE_LABELS) veltaCore.suppressDeviceMessage(id, label)
        }.onFailure { log("device label prep failed: $it") }
    }

    /**
     * Stable runCreate: intro step, ConfigureProgress phase lines, success →
     * nickname ask → chat list; failure → failed step + Retry.
     */
    private fun runCreate(
        trigger: String,
        intro: String,
        phases: List<Pair<Int, String>>,
        then: (suspend (VeltaCore, Long) -> Unit)? = null,
        run: suspend (VeltaCore, Long) -> Unit,
    ) {
        val veltaCore = core ?: return
        if (blockAccountOp()) return
        obBusy = true
        obTrigger = trigger
        obFailed = false
        welcomeNotice = null
        obSteps = emptyList()
        addStep(intro)
        obPhases = phases
        obPhaseIdx = 0
        scope.launch {
            try {
                val id = welcomeAccount(veltaCore)
                prepareFirstConfigure(veltaCore, id)
                run(veltaCore, id)
                startMailIoQuiet(veltaCore, id, "startIo after create failed")
                accountAddr = veltaCore.accountInfo(id).addr
                obPhases = emptyList()
                addStep(L.t("Account created — welcome!"))
                finishSteps(true)
                addingAccount = false
                addAccountReturnId = null
                afterNickname = then
                nicknameInput = ""
                askNickname = true
            } catch (t: Throwable) {
                if (t is kotlinx.coroutines.CancellationException) throw t
                obPhases = emptyList()
                failStep(L.t("Setup failed: ") + (t.message ?: t.toString()))
                obFailed = true
                restorePreviousAccount()
            } finally {
                obBusy = false
            }
        }
    }

    internal fun onConfigureProgress(p: Int) {
        while (obPhaseIdx < obPhases.size && p >= obPhases[obPhaseIdx].first) {
            addStep(obPhases[obPhaseIdx].second)
            obPhaseIdx++
        }
    }

    internal fun onImexProgress(p: Int) {
        val kind = imexKind ?: return
        if (p !in 1..999) return
        val n = (p + 5) / 10
        if (kind == "send" || kind == "export") {
            transferPercent = n
            return
        }
        val text = if (kind == "receive") L.t("Receiving profile… {n}%").replace("{n}", n.toString())
        else L.t("Restoring profile… {n}%").replace("{n}", n.toString())
        // One live percentage line instead of one line per event.
        val last = obSteps.lastOrNull()
        obSteps = if (last != null && last.state == ObStep.State.Active && last.text.endsWith("%")) {
            obSteps.dropLast(1) + last.copy(text = text)
        } else {
            obSteps.map { if (it.state == ObStep.State.Active) it.copy(state = ObStep.State.Done) else it } +
                ObStep(text, ObStep.State.Active)
        }
    }

    /** "Create account" on the form: relay invite link, relay address /
     * dcaccount: link, DCLOGIN code, or a contact/group invite (the core
     * picks a relay near the inviter: init_transports(qr) adds the
     * inviter's relays to its candidates; the join runs after the name). */
    fun welcomeSubmit() {
        if (obBusy) return
        val raw = relayInput.trim()
        val invite = Onboarding.parseRelayInvite(raw)
        if (invite != null) {
            runCreate(
                trigger = "ok",
                intro = L.t("Claiming your invite on {host}").replace("{host}", invite.host),
                phases = Onboarding.phasesForInvite(invite.host),
            ) { veltaCore, id ->
                val creds = claimInvite(invite)
                veltaCore.addTransport(id, creds.email, creds.password)
                parkedClaim = null
            }
            return
        }
        val secureJoin = raw.startsWith("openpgp4fpr:", ignoreCase = true) ||
            Regex("^https://(i\\.delta\\.chat|i\\.deltachat\\.id|i\\.gluek\\.info)/", RegexOption.IGNORE_CASE).containsMatchIn(raw)
        if (secureJoin) {
            runCreate(
                trigger = "ok",
                intro = L.t("Looking for a fast relay…"),
                phases = Onboarding.phasesForAutopick(),
                then = { veltaCore, id -> runCatching { veltaCore.secureJoin(id, raw) }.onFailure { log("secure-join after setup failed: $it") } },
            ) { veltaCore, id -> veltaCore.initTransports(id, raw) }
            return
        }
        val link = Onboarding.normalizeRelayLink(raw)
            ?: raw.takeIf { it.startsWith("dclogin:", ignoreCase = true) }
        if (link == null) {
            welcomeNotice = if (raw.isEmpty()) L.t("Enter a relay address")
            else L.t("That doesn't look like a relay or invite address")
            return
        }
        val host = if (link.startsWith("dclogin:", ignoreCase = true)) {
            link.substringAfter('@').substringBefore('?').substringBefore('/')
        } else {
            Onboarding.hostOfLink(link)
        }
        runCreate(
            trigger = "ok",
            intro = L.t("Attempting to connect to relay at {host}").replace("{host}", host),
            phases = Onboarding.phasesForRelay(host),
        ) { veltaCore, id -> veltaCore.addTransportFromQr(id, link) }
    }

    /** "Autopick the fastest relay": the core probes its public relay pool. */
    fun welcomeAutopick() {
        runCreate(
            trigger = "auto",
            intro = L.t("Looking for a fast relay…"),
            phases = Onboarding.phasesForAutopick(),
        ) { veltaCore, id -> veltaCore.initTransports(id, null) }
    }

    private suspend fun claimInvite(invite: Onboarding.RelayInvite): Onboarding.Creds {
        parkedClaim?.let { (inv, creds, exp) ->
            if (inv == invite && exp > wallClockSeconds()) return creds
        }
        val (status, body) = try {
            httpGet("https://${invite.host}/i/claim?t=${invite.token}")
        } catch (t: Throwable) {
            throw IllegalStateException("Couldn't reach ${invite.host}: ${t.message ?: t}")
        }
        val obj = runCatching { kotlinx.serialization.json.Json.parseToJsonElement(body) as? kotlinx.serialization.json.JsonObject }.getOrNull()
        fun field(k: String) = (obj?.get(k) as? kotlinx.serialization.json.JsonPrimitive)?.takeIf { it.isString }?.content
        val creds = Onboarding.relayClaimResult(status, field("email"), field("password"))
        parkedClaim = Triple(invite, creds, wallClockSeconds() + 30 * 60)
        return creds
    }

    /** Nickname sheet: Save name (true) or Skip (false) → into the app. */
    fun finishNickname(apply: Boolean) {
        val veltaCore = core
        val id = accountId
        askNickname = false
        scope.launch {
            if (apply && veltaCore != null && id != null) {
                val name = nicknameInput.trim()
                if (name.isNotEmpty()) runCatching { veltaCore.setConfig(id, "displayname", name) }
            }
            val then = afterNickname
            afterNickname = null
            if (then != null && veltaCore != null && id != null) then(veltaCore, id)
            val host = accountAddr?.substringAfter('@', "")?.ifBlank { null } ?: L.t("your new relay")
            createdNotice = L.t("Account created on {host}").replace("{host}", host)
            welcomeDone()
        }
    }

    private suspend fun welcomeDone() {
        addingAccount = false
        addAccountReturnId = null
        welcomeMode = WelcomeMode.Actions
        obSteps = emptyList()
        obTrigger = null
        relayInput = ""
        backupInput = ""
        loadChats()
        screen = Screen.ChatList
        refreshRelayLine()
    }

    /** "Add as a second device…": receive a profile from a DCBACKUP code. */
    fun welcomeReceive() {
        val veltaCore = core ?: return
        if (blockAccountOp()) return
        val code = backupInput.trim()
        if (!Onboarding.isBackupCode(code)) {
            welcomeNotice = L.t("That doesn't look like a second-device code")
            return
        }
        obBusy = true
        obFailed = false
        welcomeNotice = null
        obSteps = emptyList()
        addStep(L.t("Preparing this device…"))
        imexKind = "receive"
        scope.launch {
            try {
                val id = welcomeAccount(veltaCore)
                veltaCore.getBackup(id, code)
                startMailIoQuiet(veltaCore, id, "startIo after receive failed")
                finishSteps(true)
                addStep(L.t("Profile received — signing in"))
                finishSteps(true)
                accountAddr = veltaCore.accountInfo(id).addr
                // #442: the received profile starts with an empty device chat —
                // note where it came from (core adds the label once per account).
                runCatching {
                    veltaCore.addDeviceMessage(id, "velta-transfer", L.t("Profile transferred from another Velta device"))
                }
                welcomeDone()
            } catch (t: Throwable) {
                if (t is kotlinx.coroutines.CancellationException) throw t
                failStep(L.t("Transfer failed: ") + (t.message ?: t.toString()))
                obFailed = true
                restorePreviousAccount()
            } finally {
                imexKind = null
                obBusy = false
            }
        }
    }

    fun welcomeRestore() {
        backupPicker?.invoke()
    }

    /** Platform: the picked backup, staged at a readable path (gzip already
     * unpacked), or the read error. */
    fun onBackupPicked(path: String?, error: String? = null) {
        if (error != null) {
            welcomeNotice = L.t("Couldn't read the backup file: ") + error
            return
        }
        val veltaCore = core ?: return
        if (path == null || blockAccountOp()) return
        obBusy = true
        obFailed = false
        welcomeNotice = null
        obSteps = emptyList()
        addStep(L.t("Restoring profile…"))
        imexKind = "restore"
        scope.launch {
            try {
                val id = welcomeAccount(veltaCore)
                veltaCore.importBackup(id, path)
                startMailIoQuiet(veltaCore, id, "startIo after restore failed")
                finishSteps(true)
                addStep(L.t("Profile restored — restarting"))
                finishSteps(true)
                accountAddr = veltaCore.accountInfo(id).addr
                welcomeDone()
            } catch (t: Throwable) {
                if (t is kotlinx.coroutines.CancellationException) throw t
                log("restore: ${t.message ?: t}")
                failStep(L.t("Restore failed: couldn't import the backup"))
                obFailed = true
                restorePreviousAccount()
            } finally {
                imexKind = null
                obBusy = false
            }
        }
    }

    fun login(addr: String, password: String) {
        val veltaCore = core ?: return
        if (loginBusy) return
        scope.launch {
            loginBusy = true
            loginError = null
            loginProgress = null
            try {
                val id = accountId
                    ?: unconfiguredAccountId
                    ?: veltaCore.addAccount()
                accountId = id
                unconfiguredAccountId = null
                syncPerAccountPrefs(veltaCore, id)
                // rpc-core configureWithCredentials: device-label prep, then
                // add_transport — which runs the configuration itself. A bare
                // configure() after it fails (#227); the create/relay-claim
                // flows already use exactly this shape.
                prepareFirstConfigure(veltaCore, id)
                status = "configuring"
                veltaCore.addTransport(id, addr.trim(), password)
                startMailIo(veltaCore, id)
                accountAddr = veltaCore.accountInfo(id).addr
                loadChats()
                screen = Screen.ChatList
                refreshRelayLine()
            } catch (t: Throwable) {
                loginError = t.message ?: t.toString()
            } finally {
                loginBusy = false
                loginProgress = null
                status = if (accountId != null) "configured" else "connected"
            }
        }
    }

    fun refreshChats() {
        scope.launch { loadChats() }
    }

    /** Platform hook contract: one notification per (account, chat), latest
     * text; keyed by [notificationKey] so chats of different accounts never
     * replace each other. */
    interface IncomingNotifier {
        fun notifyIncoming(accountId: Long, chatId: Long, chatName: String, text: String)

        /** Rich form (sender, group, time, avatars) for MessagingStyle;
         *  platforms without it get the plain line. */
        fun notifyMessage(notice: IncomingNotice) =
            notifyIncoming(notice.accountId, notice.chatId, notice.chatName, notice.text)
        fun cancel(accountId: Long, chatId: Long)

        /** Silent ongoing "Sending…" while the outgoing queue drains
         *  in the background. Default no-op (desktop). */
        fun sending(on: Boolean) {}

        /** Posted notifications keep the icon they were posted with — the
         *  app-icon switch in settings re-posts the live ones (Android). */
        fun refreshIcons() {}

        /** Show-message-content was just turned off. The cards already on
         *  the shade were posted with their bodies: replace every body with
         *  [hidden], and forget the conversations no longer showing.
         *  Default no-op: a platform that cannot change a posted card
         *  (desktop) only hides the ones that come next. */
        fun redactPosted(hidden: String) {}

        /** Android channel sound/vibration. Called before each post and icon
         *  refresh so the channel matches the current drawer prefs. Default no-op. */
        fun setMessageAlerts(sound: Boolean, vibrate: Boolean) {}
    }

    private suspend fun loadChats() {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        chatsLoading = true
        try {
            val items = veltaCore.chatlistPage(id)
                ?: veltaCore.chatlistItems(id, veltaCore.chatlistEntries(id))
            chats = items.sortedWith(
                compareByDescending<ChatListItem> { it.isPinned }
                    .thenByDescending { it.lastUpdated ?: 0L },
            )
            applyBotNames()
            // #641: bot 1:1 titles need the live authname — fetch for the
            // plain list too, not only the People/Bots chips.
            ensureContactBots()
            scope.launch { loadIdentities(id, items) }
            // Archived count for the list-end link row (web getChatListIds archived:true).
            loadArchivedChats()
        } catch (t: Throwable) {
            println("velta-kmp: refreshChats failed: $t")
        } finally {
            chatsLoading = false
        }
    }

    /** Fetches each 1:1 peer's fingerprint for the identity matrix tiles.
     * #507: the result is cached per chat — a peer's key changes only with
     * ContactsChanged (cache cleared there), not with every list reload. */
    private val identityCache = HashMap<Long, String>()
    private var identityCacheAccount: Long? = null

    private suspend fun loadIdentities(accountId: Long, items: List<ChatListItem>) {
        val veltaCore = core ?: return
        synchronized(identityCache) {
            if (identityCacheAccount != accountId) {
                identityCache.clear()
                identityCacheAccount = accountId
            }
        }
        val map = HashMap<Long, String>()
        for (item in items) {
            if (item.isGroup || item.isSelfTalk || item.isDeviceTalk) continue
            val cached = synchronized(identityCache) { identityCache[item.id] }
            if (cached != null) {
                map[item.id] = cached
                continue
            }
            try {
                val cid = veltaCore.chatContactIds(accountId, item.id).firstOrNull() ?: continue
                val info = veltaCore.contactEncryptionInfo(accountId, cid) ?: continue
                val fpr = identityFingerprintFromEncrInfo(info, contactName = item.name) ?: continue
                map[item.id] = fpr
                synchronized(identityCache) { identityCache[item.id] = fpr }
            } catch (t: Throwable) {
                println("velta-kmp: identity for chat ${item.id} failed: $t")
            }
        }
        if (this.accountId == accountId) identities = map // not a late write after a switch
    }

    // ---- Profile (contact sheet) ----

    fun openProfile(chatId: Long, title: String) {
        val epoch = beginProfile()
        screen = Screen.Profile(chatId, title)
        profile = null
        loadChatMembers(chatId)
        scope.launch { loadProfile(chatId) }
        sumStorage(chatId, epoch)
    }

    /** Group-message avatar (web openContactProfile). Looks up the 1:1 and
     *  does not create one. Back returns to the chat underneath. */
    fun openSenderProfile(contactId: Long, name: String) {
        if (contactId <= 1L) return
        val from = screen as? Screen.Chat
        val veltaCore = core ?: return
        val id = accountId ?: return
        val epoch = beginProfile()
        screen = Screen.Profile(0L, name, from)
        profile = null
        scope.launch {
            val chatId = runCatching { veltaCore.chatIdByContactId(id, contactId) }.getOrNull()
            if (!profileLive(epoch)) return@launch
            if (chatId != null) {
                screen = Screen.Profile(chatId, name, from)
                loadChatMembers(chatId)
                loadProfile(chatId)
                sumStorage(chatId, epoch)
            } else {
                loadContactProfile(id, contactId, name, epoch)
            }
        }
    }

    /** Send message on a profile opened over another chat. Creates the 1:1
     *  only when none exists. From the chat's own sheet, this is just Back. */
    fun sendFromProfile() {
        val sheet = screen as? Screen.Profile
        val p = profile
        if (sheet?.back == null || p == null) {
            backFromProfile()
            return
        }
        val cid = p.contactId
        if (cid == null) {
            backFromProfile()
            return
        }
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                val chatId = if (profileSendCreatesChat(true, p.chatId)) {
                    veltaCore.createChatByContactId(id, cid)
                } else {
                    p.chatId
                }
                if (accountId != id) return@launch
                val item = chats.firstOrNull { it.id == chatId }
                    ?: archivedChats.firstOrNull { it.id == chatId }
                if (item != null) {
                    openChat(item)
                } else {
                    loadChats()
                    if (accountId != id) return@launch
                    val fresh = chats.firstOrNull { it.id == chatId }
                        ?: archivedChats.firstOrNull { it.id == chatId }
                    if (fresh != null) openChat(fresh)
                }
            } catch (t: Throwable) {
                println("velta-kmp: send from profile failed: $t")
            }
        }
    }

    fun backFromProfile() {
        endProfileWalk()
        closeEphemeralDialog()
        val back = (screen as? Screen.Profile)?.back
        if (back != null) {
            screen = back
            return
        }
        val p = profile
        if (p != null && p.chatId > 0L) screen = Screen.Chat(p.chatId, p.chatName, false) else screen = Screen.ChatList
    }

    /** Sum attachment bytes. One id list, then pages of [STORAGE_PAGE]. */
    private fun sumStorage(chatId: Long, epoch: Int) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                if (!profileLive(epoch)) return@launch
                // #1011: one core call sums the chat's stored file bytes.
                val summed = veltaCore.chatStorageBytes(id, chatId)
                if (summed != null) {
                    publishStorage(epoch, formatStorageBytes(summed))
                    return@launch
                }
                val ids = veltaCore.messageIds(id, chatId)
                var total = 0L
                for (chunk in ids.chunked(STORAGE_PAGE)) {
                    if (!profileLive(epoch)) return@launch
                    total += veltaCore.messages(id, chunk).sumOf { it.fileBytes ?: 0L }
                    publishStorage(epoch, formatStorageBytes(total) + "…")
                }
                publishStorage(epoch, formatStorageBytes(total))
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                println("velta-kmp: storage $chatId failed: $t")
                publishStorage(epoch, "—")
            }
        }
    }

    /** First open of the row only (#171). Ids via get_chat_contacts, never members. */
    fun loadChatsInCommon() {
        val p = profile ?: return
        val kind = stableChatKind(p.isSelfTalk, p.isDeviceTalk, false, p.chatType)
        val want = p.contactId
        if (!showsChatsInCommon(kind, want) || want == null) return
        val veltaCore = core ?: return
        val id = accountId ?: return
        val epoch: Int
        synchronized(profileGate) {
            if (commonStarted) return
            commonStarted = true
            commonCount = "…"
            epoch = profileEpoch
        }
        scope.launch {
            val found = ArrayList<ChatListItem>()
            try {
                for (c in commonCandidates(chats)) {
                    if (!profileLive(epoch)) return@launch
                    val ids = try {
                        veltaCore.chatContactIds(id, c.id)
                    } catch (t: kotlinx.coroutines.CancellationException) {
                        throw t
                    } catch (_: Throwable) {
                        continue
                    }
                    if (!profileLive(epoch)) return@launch
                    if (want in ids) found += c
                }
                synchronized(profileGate) {
                    if (profileEpoch != epoch) return@synchronized
                    commonChats = found
                    commonCount = "(${found.size})"
                }
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                println("velta-kmp: chats in common failed: $t")
                synchronized(profileGate) {
                    if (profileEpoch == epoch) commonCount = "—"
                }
            }
        }
    }

    /** Disappearing-messages editor (stable openEphemeralDialog): the
     *  chat and the selected option (null = none checked). */
    data class EphemeralDraft(val chatId: Long, val selected: Int?)
    var ephemeralDraft by mutableStateOf<EphemeralDraft?>(null)
    /** Stable errToast inside the dialog (the profile screen has no toast host). */
    var ephemeralError by mutableStateOf<String?>(null)
        private set

    /** Stable re-reads the timer when the editor opens (offline → Off). */
    fun openEphemeralDialog() {
        val p = profile ?: return
        val kind = stableChatKind(p.isSelfTalk, p.isDeviceTalk, false, p.chatType)
        if (!showsEphemeralRow(kind) || !canSetEphemeral(kind, p.groupAdminId)) return
        val veltaCore = core ?: return
        val id = accountId ?: return
        ephemeralError = null
        scope.launch {
            val current = runCatching { veltaCore.chatEphemeralTimer(id, p.chatId) }.getOrDefault(0)
            if (profile?.chatId != p.chatId) return@launch
            ephemeralDraft = EphemeralDraft(p.chatId, ephemeralPreselect(current))
        }
    }

    fun pickEphemeral(secs: Int) {
        ephemeralDraft = ephemeralDraft?.copy(selected = secs)
    }

    fun closeEphemeralDialog() {
        ephemeralDraft = null
        ephemeralError = null
    }

    /** OK: set_chat_ephemeral_timer, update the row, close; an error keeps
     *  the dialog open with stable's message. */
    fun applyEphemeral() {
        val draft = ephemeralDraft ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        val secs = ephemeralSecsToSend(draft.selected ?: 0)
        scope.launch {
            try {
                veltaCore.setChatEphemeralTimer(id, draft.chatId, secs)
                if (accountId != id) return@launch
                profile = profile?.takeIf { it.chatId == draft.chatId }?.copy(ephemeralSecs = secs) ?: profile
                closeEphemeralDialog()
            } catch (t: Throwable) {
                ephemeralError = L.t("Couldn't set disappearing messages: ") + (t.message ?: t.toString())
            }
        }
    }

    fun toggleBlockPeer() {
        val p = profile ?: return
        val cid = p.contactId ?: return
        scope.launch {
            val veltaCore = core
            val id = accountId
            if (veltaCore == null || id == null) return@launch
            try {
                veltaCore.setContactBlocked(id, cid, !p.blocked)
            } catch (t: Throwable) {
                println("velta-kmp: block failed: $t")
                return@launch
            }
            if (p.chatId > 0L) loadProfile(p.chatId)
            else loadContactProfile(id, cid, p.contactName, beginProfile())
        }
    }

    private suspend fun loadProfile(chatId: Long) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        profileLoading = true
        try {
            val chat = veltaCore.fullChat(id, chatId) ?: return
            fun jstr(o: kotlinx.serialization.json.JsonObject, k: String): String? {
                val p = o[k] as? kotlinx.serialization.json.JsonPrimitive ?: return null
                // JsonNull.content throws; regular groups send groupAdminId: null.
                return if (p is kotlinx.serialization.json.JsonNull) null else p.content
            }
            fun jbool(o: kotlinx.serialization.json.JsonObject, k: String) =
                (o[k] as? kotlinx.serialization.json.JsonPrimitive)?.content == "true"
            val isSingle = jstr(chat, "chatType") == "Single"
            var contactId: Long? = null
            var addr = ""
            var contactName = ""
            var lastSeen = 0L
            var blocked = false
            var fingerprint: String? = null
            var contactAvatar: String? = null
            var description = ""
            val listed = chats.firstOrNull { it.id == chatId } ?: archivedChats.firstOrNull { it.id == chatId }
            if (isSingle) {
                val cid = (chat["contactIds"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content?.toLongOrNull() }
                    ?.firstOrNull()
                if (cid != null) {
                    contactId = cid
                    val c = veltaCore.contact(id, cid)
                    if (c != null) {
                        addr = c.address
                        contactName = contactDisplayName(c)
                        lastSeen = c.lastSeen
                        blocked = c.isBlocked
                        description = c.status
                        contactAvatar = c.profileImage?.takeIf { it.isNotBlank() }
                    }
                    fingerprint = identityFingerprintFromEncrInfo(
                        veltaCore.contactEncryptionInfo(id, cid) ?: "",
                        contactAddr = addr,
                        contactName = contactName,
                    )
                }
            }
            profile = ProfileData(
                chatId = chatId,
                contactId = contactId,
                chatName = jstr(chat, "name") ?: "",
                contactName = contactName,
                addr = addr,
                fingerprint = fingerprint ?: identities[chatId],
                lastSeenSeconds = lastSeen,
                blocked = blocked,
                muted = jbool(chat, "isMuted"),
                ephemeralSecs = jstr(chat, "ephemeralTimer")?.toIntOrNull() ?: 0,
                isSingle = isSingle,
                isSelfTalk = jbool(chat, "isSelfTalk"),
                // core 2.70 (#7756): isDeviceChat is deprecated in favour of isDeviceTalk.
                isDeviceTalk = jbool(chat, "isDeviceTalk") || jbool(chat, "isDeviceChat"),
                photos = veltaCore.chatMediaIds(id, chatId, "Image", "Gif", null).size,
                videos = veltaCore.chatMediaIds(id, chatId, "Video", null, null).size,
                audio = veltaCore.chatMediaIds(id, chatId, "Audio", "Voice", null).size,
                files = veltaCore.chatMediaIds(id, chatId, "File", null, null).size,
                apps = veltaCore.chatMediaIds(id, chatId, "Webxdc", null, null).size,
                chatType = jstr(chat, "chatType") ?: "",
                groupAdminId = groupAdminIdOf(jstr(chat, "groupAdminId")),
                description = if (isSingle) description else try {
                    veltaCore.chatDescription(id, chatId)
                } catch (t: kotlinx.coroutines.CancellationException) {
                    throw t
                } catch (_: Throwable) {
                    ""
                },
                avatarPath = jstr(chat, "profileImage")?.takeIf { it.isNotBlank() }
                    ?: contactAvatar
                    ?: listed?.avatarPath,
                color = jstr(chat, "color")?.takeIf { it.isNotBlank() } ?: listed?.color,
                canSend = jstr(chat, "canSend") != "false",
            )
        } catch (t: kotlinx.coroutines.CancellationException) {
            throw t
        } catch (t: Throwable) {
            println("velta-kmp: profile $chatId failed: $t")
        } finally {
            profileLoading = false
        }
    }

    /** Contact sheet with no 1:1 yet. chatId 0: media, storage, and timers stay off. */
    private suspend fun loadContactProfile(accountId: Long, contactId: Long, name: String, epoch: Int) {
        val veltaCore = core ?: return
        profileLoading = true
        try {
            val c = veltaCore.contact(accountId, contactId)
            val addr = c.address
            val contactName = contactDisplayName(c).ifBlank { name }
            val fingerprint = identityFingerprintFromEncrInfo(
                veltaCore.contactEncryptionInfo(accountId, contactId) ?: "",
                contactAddr = addr,
                contactName = contactName,
            )
            if (!profileLive(epoch) || this.accountId != accountId) return
            profile = ProfileData(
                chatId = 0L,
                contactId = contactId,
                chatName = contactName,
                contactName = contactName,
                addr = addr,
                fingerprint = fingerprint,
                lastSeenSeconds = c.lastSeen,
                blocked = c.isBlocked,
                muted = false,
                ephemeralSecs = 0,
                isSingle = true,
                isSelfTalk = false,
                isDeviceTalk = false,
                photos = 0,
                videos = 0,
                audio = 0,
                files = 0,
                apps = 0,
                chatType = "Single",
                description = c.status,
                avatarPath = c.profileImage?.takeIf { it.isNotBlank() },
                color = c.color,
            )
            publishStorage(epoch, "—")
        } catch (t: kotlinx.coroutines.CancellationException) {
            throw t
        } catch (t: Throwable) {
            println("velta-kmp: contact profile $contactId failed: $t")
        } finally {
            profileLoading = false
        }
    }

    /** Chat header inputs (web velta-chat-head): the avatar rides the list
     *  item (color/avatar/identity), the status line = member count for
     *  groups/channels, last-seen for 1:1, bot/static lines for the rest.
     *  memberCount/lastSeen land async from fullChat/contact. */
    private fun loadChatHead(item: ChatListItem) {
        val head = ChatHead(
            kind = chatKindOf(item),
            colorHex = item.color,
            avatarPath = item.avatarPath,
            fingerprint = identities[item.id],
            isBot = item.dmChatContact?.let { chatIsBot(it) } == true,
            canPost = item.chatType != "InBroadcast",
        )
        chatHead = head
        ensureContactBots()
        scope.launch {
            val veltaCore = core ?: return@launch
            val id = accountId ?: return@launch
            runCatching {
                val chat = veltaCore.fullChat(id, item.id) ?: return@launch
                fun jstr(o: kotlinx.serialization.json.JsonObject, k: String): String? {
                    val p = o[k] as? kotlinx.serialization.json.JsonPrimitive ?: return null
                    return if (p is kotlinx.serialization.json.JsonNull) null else p.content
                }
                val ids = (chat["contactIds"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content?.toLongOrNull() }
                sheetChat = SheetChat(
                    readOnly = jstr(chat, "canSend") == "false" || (jstr(chat, "isDeviceTalk") ?: jstr(chat, "isDeviceChat")) == "true",
                    groupAdminId = groupAdminIdOf(jstr(chat, "groupAdminId")),
                    isGroup = jstr(chat, "chatType") == "Group",
                    isSaved = jstr(chat, "isSelfTalk") == "true",
                    isEncrypted = jstr(chat, "isEncrypted") != "false",
                )
                // Rights check confirms or clears the optimistic channel bar
                // (openChat set it from the list item's chat type).
                val canSend = jstr(chat, "canSend") != "false"
                val type = jstr(chat, "chatType")
                val canPost = type == "OutBroadcast" || (type != "InBroadcast" && canSend)
                val barVisible = ChannelBarRules.showBar(type, canSend)
                channelBar = if (barVisible) {
                    ChannelBarState(muted = channelBar?.muted ?: (jstr(chat, "isMuted") == "true"))
                } else null
                if (barVisible && ChannelBarRules.showAuthorButton(ids?.size ?: 0)) {
                    val cid = ids?.firstOrNull()
                    if (cid != null) scope.launch {
                        val author = runCatching { veltaCore.contact(id, cid) }.getOrNull()
                        // Still on the same channel? A fast chat switch must
                        // not hand the old author to the new chat's bar.
                        if (author != null && channelBar != null) channelBar = channelBar?.copy(author = author)
                    }
                }
                if (type == "Single") {
                    val cid = ids?.firstOrNull() ?: return@launch
                    val contact = veltaCore.contact(id, cid)
                    // Web statusLine: the header keeps the row's own bot flag.
                    chatHead = chatHead?.copy(lastSeen = contact.lastSeen)
                } else {
                    val validIds = ids?.filter { it > 9L || (it == 1L && type != "OutBroadcast") }
                    val count = if (head.kind == "channel" && !canPost) null else validIds?.size ?: 0
                    chatHead = chatHead?.copy(memberCount = count, canPost = canPost)
                }
            }
        }
    }

    fun openChat(item: ChatListItem) {
        // #334 step 6 (app.js openChat "deaddrop"): a contact request asks
        // first; Accept unblocks it, toasts, and opens the now-normal chat.
        if (item.isContactRequest) {
            chatConfirm = PendingConfirm(contactRequestConfirm(item.name)) { acceptContactRequest(item) }
            return
        }
        endProfileWalk()
        stopAudio()
        stopVoice(send = false)
        closeChatSearch()
        closeThread()
        coreReplyCounts = null
        screen = Screen.Chat(item.id, item.name, item.isGroup)
        accountId?.let { clearChatNotice(it, item.id) }
        composerText = ""
        linkPreviewDismissed = null
        replyTo = null
        sendError = null
        senderNames = emptyMap()
        pendingAttachment = null
        resetChatActions()
        // Device messages are read-only: no swipe/menu reply into a hidden composer.
        sheetChat = SheetChat(readOnly = item.isDeviceTalk, isGroup = item.chatType == "Group" || item.isGroup, isSaved = item.isSelfTalk, isEncrypted = item.isEncrypted)
        // Channels open optimistic-read-only (the web's start-read-only-then-
        // flip); loadChatHead's canSend check confirms or clears the bar.
        channelBar = if (ChannelBarRules.isChannel(item.chatType)) ChannelBarState(muted = item.isMuted) else null
        loadChatHead(item)
        scope.launch {
            val veltaCore = core
            val id = accountId
            if (veltaCore != null && id != null) {
                try {
                    veltaCore.marknoticedChat(id, item.id)
                } catch (t: Throwable) {
                    println("velta-kmp: marknoticed failed: $t")
                }
            }
        }
        // Draft restore rides its own coroutine — it must not wait behind
        // marknoticed (which can be slow or, in tests, never answer).
        scope.launch {
            val veltaCore = core
            val id = accountId
            if (veltaCore != null && id != null) {
                veltaCore.draft(id, item.id)?.let { saved ->
                    if (composerText.isBlank()) composerText = saved.text ?: ""
                    val quotedId = saved.quotedMessageId
                    if (quotedId != null && replyTo == null) {
                        replyTo = veltaCore.messages(id, listOf(quotedId)).firstOrNull { it.id == quotedId }
                    }
                }
            }
        }
        pinnedMessages = emptyList()
        pinTrayOpen = false
        unreadLineId = null
        readHere = emptySet()
        openScroll = null
        openChatMessages(item)
        loadChatMembers(item.id)
        refreshPins()
        refreshChats()
    }

    /** Stable open(): an unread chat asks the core for its first unread
     *  message and opens there; a fully read chat opens at the bottom. */
    private fun openChatMessages(item: ChatListItem) {
        if (item.freshMessageCounter <= 0) { loadMessages(item.id, opening = true); return }
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val first = runCatching {
                kotlinx.coroutines.withTimeoutOrNull(3000) { veltaCore.firstUnreadMessageId(id, item.id) }
            }.getOrNull()
            if (!stillOn(id, item.id)) return@launch
            loadMessages(item.id, opening = true, anchor = openScrollFor(item.freshMessageCounter, first))
        }
    }

    /** Persist or clear the draft of the open chat when leaving it. */
    fun backToChatList() {
        closeChatSearch()
        stopAudio()
        stopVoice(send = false)
        closeThread()
        saveOpenDraft()
        composerText = ""
        replyTo = null
        sendError = null
        pendingAttachment = null
        resetChatActions()
        screen = Screen.ChatList
        refreshChats()
    }

    /** Leaving a chat (back or account switch) keeps its draft like stable
     *  chat-view (text or quote kept, else dropped). Everything is read
     *  NOW — the caller clears the composer right after (#334 bug 11). */
    private fun saveOpenDraft() {
        val chat = screen as? Screen.Chat ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (editingMsg != null) return
        val text = composerText
        val attachment = pendingAttachment
        val quoteId = replyTo?.id
        scope.launch {
            try {
                if (keepDraft(text, attachment != null, quoteId)) {
                    veltaCore.setDraft(id, chat.chatId, text, quoteId, file = attachment?.first, filename = attachment?.second)
                } else {
                    veltaCore.removeDraft(id, chat.chatId)
                }
            } catch (t: Throwable) {
                println("velta-kmp: draft save failed: $t")
            }
        }
    }

    // ---- Relays (P4) ----

    fun openRelays() {
        screen = Screen.Relays
        refreshRelays()
    }

    fun backFromRelays() {
        relaysNotice = null
        screen = Screen.ChatList
    }

    /** Chat-list strip. Skips bursts: get_connectivity itself emits ConnectivityChanged. */
    private fun refreshRelayLine() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            if (relayLineBusy) return@launch
            if (relayLineArmed && relayLineMark.elapsedNow() < 1500.milliseconds) return@launch
            relayLineBusy = true
            relayLineArmed = true
            relayLineMark = TimeSource.Monotonic.markNow()
            try {
                relayConnectivity = runCatching { veltaCore.connectivity(id) }.getOrNull()
                if (relays.isEmpty()) {
                    relays = runCatching { veltaCore.relayCards(id) }.getOrDefault(emptyList())
                }
                // Per-transport strip (web renderRelayLine): parse the HTML
                // page, then downgrade through the #76 shell-side probe.
                val html = runCatching { veltaCore.connectivityHtml(id) }.getOrDefault("")
                val parse = parseConnectivityHtml(html)
                synchronized(reloadLock) { smtpVia = parse.smtpVia }
                scheduleRelayProbes(parse.segs)
                syncRelayPool(veltaCore, id, parse)
                relaySegments = relayDisplaySegments(parse)
            } finally {
                relayLineBusy = false
            }
        }
    }

    /** Composes the display segments: parse state → probe downgrade → send attribution. */
    private fun relayDisplaySegments(parse: ConnectivityParse): List<RelaySegDisplay> {
        val now = wallClockMillis()
        val sendDomain: String?
        synchronized(reloadLock) { sendDomain = smtpVia }
        val effectiveSend = sendDomain ?: accountAddr?.substringAfterLast("@")?.lowercase()
        return parse.segs.mapIndexed { i, seg ->
            val domainKey = seg.domain.lowercase()
            val probe = synchronized(reloadLock) { relayProbes[domainKey] }
            var state = relaySegmentDisplayState(seg.state, probe?.ok, probe?.failedSince, now, probe?.health)
            var isSend = segsSendRelay(parse.segs.size, seg.domain, effectiveSend)
            val base = if (seg.domain.isNotEmpty()) "${seg.domain}: ${seg.text}" else seg.text.ifEmpty { L.t("Relay") }
            var title = when (state) {
                "degraded" -> L.t("{relay}: relay reports degraded health").replace("{relay}", base)
                "unreachable" -> L.t("{relay}: not accepting new connections (web check failed)").replace("{relay}", base)
                "offline" -> L.t("{relay}: offline (not accepting connections for a while)").replace("{relay}", base)
                else -> base
            }
            if (isSend && state != "offline" && relaySeverity(parse.smtpState) > relaySeverity(state)) {
                state = parse.smtpState ?: state // the SMTP dot outranks the segment (web 1321-1323)
                title = "$base " + L.t("· sending")
            }
            if (seg.quota.isNotEmpty()) title = "$title · ${seg.quota}"
            RelaySegDisplay(seg.domain, state, title, isSend)
        }.let { all ->
            val slice = selectStatusBarSegments(all, { it.domain }, relayActiveAddrs, relayStandbyAddrs)
            relayStandbyCount = slice.standbyCount
            slice.segments
        }
    }

    private fun loadRelayPoolState(id: Long): RelayPoolState {
        if (relayPoolAccountId == id) return relayPoolState
        relayPoolAccountId = id
        val loaded = parseRelayPoolState(platform.pref("$RELAY_POOL_PREF_PREFIX$id"))
        relayPoolState = loaded
        return loaded
    }

    private fun saveRelayPoolState(id: Long, st: RelayPoolState) {
        relayPoolAccountId = id
        relayPoolState = st
        val key = "$RELAY_POOL_PREF_PREFIX$id"
        val raw = serializeRelayPoolState(st)
        // Skip pref write when serialized JSON is unchanged.
        if (platform.pref(key) != raw) platform.setPref(key, raw)
    }

    private suspend fun applyRelayPoolActions(veltaCore: VeltaCore, id: Long, actions: List<RelayPoolAction>) {
        for (act in actions) {
            runCatching { veltaCore.setTransportEnabled(id, act.addr, act.type == "enable") }
        }
    }

    /** Applies an optional platform OS link hint; only notifies on changes so
     *  lastNetTransitionAt is not reset every poll. Android returns null (push callback). */
    internal fun applyPoolNetworkHint() {
        platform.poolNetworkAvailableHint()?.let { hint ->
            if (hint != networkAvailable) onNetworkAvailable(hint)
        }
    }

    private suspend fun syncRelayPool(veltaCore: VeltaCore, id: Long, parse: ConnectivityParse) {
        val cards = relays
        if (cards.isEmpty()) return
        applyPoolNetworkHint()
        val now = wallClockMillis()
        val online = poolOnlineHint(networkAvailable, lastNetTransitionAt, now)
        val karmaByAddr = runCatching { relayKarma(veltaCore.getConfig(id, "ui.velta.karma")) }.getOrDefault(emptyMap())
        val segByDomain = parse.segs.associateBy { relayDomainOf(it.domain) }
        val obs = cards.map { card ->
            val dom = relayDomainOf(card.addr)
            val seg = segByDomain[dom]
            val probe = synchronized(reloadLock) { relayProbes[dom] }
            val effState = seg?.let { relaySegmentDisplayState(it.state, probe?.ok, probe?.failedSince, now) }
            RelayObservation(
                addr = card.addr,
                enabled = card.enabled,
                state = effState,
                probeOk = probe?.ok,
                sending = card.sending,
                coreKarma = karmaByAddr.entries.firstOrNull { it.key.equals(card.addr, ignoreCase = true) }?.value?.toDouble(),
            )
        }
        // reconcilePool integrates level karma rates and probation streaks
        // under offline gating; send_ok arrives via SmtpMessageSent below.
        val res = reconcilePool(loadRelayPoolState(id), obs, now, online = online)
        saveRelayPoolState(id, res.state)
        relayActiveAddrs = res.activeAddrs
        relayStandbyAddrs = res.standbyAddrs
        relayStandbyCount = res.standbyAddrs.size
        if (res.actions.isNotEmpty()) {
            applyRelayPoolActions(veltaCore, id, res.actions)
            relays = runCatching { veltaCore.relayCards(id) }.getOrDefault(relays)
        }
        relayPoolSweepJob?.cancel()
        if (res.drainingAddrs.isNotEmpty() || res.keepaliveAddrs.isNotEmpty()) {
            relayPoolSweepJob = scope.launch {
                kotlinx.coroutines.delay(minOf(DRAIN_WINDOW_MS, KEEPALIVE_WINDOW_MS) + 500L)
                refreshRelayLine()
            }
        }
    }

    /** #1056: toggle smart relay pool locally on this device. */
    fun updateSmartRelayPool(on: Boolean) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val next = loadRelayPoolState(id).copy(enabled = on)
        saveRelayPoolState(id, next)
        scope.launch {
            val html = runCatching { veltaCore.connectivityHtml(id) }.getOrDefault("")
            syncRelayPool(veltaCore, id, parseConnectivityHtml(html))
            refreshRelays()
            refreshRelayLine()
        }
    }

    /** #1056: manual override — promote a standby relay into the active 2-relay set. */
    fun promoteRelay(addr: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val obs = relays.map { RelayObservation(it.addr, it.enabled, sending = it.sending) }
            val res = manualPromote(loadRelayPoolState(id), addr, obs, wallClockMillis())
            saveRelayPoolState(id, res.state)
            relayActiveAddrs = res.activeAddrs
            relayStandbyAddrs = res.standbyAddrs
            relayStandbyCount = res.standbyAddrs.size
            applyRelayPoolActions(veltaCore, id, res.actions)
            if (accountId == id) {
                showToast(L.t("Relay promoted to active"))
                refreshRelays()
                refreshRelayLine()
            }
        }
    }

    /** #1056: clear manual pin on a relay so karma failover can manage it again. */
    fun unpinRelay(addr: String) {
        val id = accountId ?: return
        saveRelayPoolState(id, manualUnpin(loadRelayPoolState(id), addr))
        refreshRelayLine()
    }

    /** Web isSendRelay: the SMTP-bound transport; a single relay always counts. */
    private fun segsSendRelay(count: Int, domain: String, sendDomain: String?): Boolean {
        if (sendDomain == null) return count == 1
        if (count == 1) return true
        return domain.lowercase() == sendDomain.lowercase()
    }

    /** #76 probe scheduling (web scheduleRelayProbes): one probe per domain,
     * min 60 s between tries, ground truth for unreachable/offline. */
    private fun scheduleRelayProbes(segs: List<RelaySeg>) {
        // The probe is a direct HTTPS request; with a proxy set it is not sent
        // at all (no signal, nothing recorded) rather than going around it.
        if (!directChecksAllowed(proxyUrl)) return
        val now = wallClockMillis()
        for (seg in segs) {
            val d = seg.domain.lowercase()
            if (d.isEmpty() || !d.contains(".")) continue
            val launch: Boolean
            synchronized(reloadLock) {
                val cached = relayProbes[d]
                if (cached?.ok == null && cached != null) {
                    launch = false // probe in flight
                } else if (cached != null && now - cached.ts < RELAY_PROBE_MIN_GAP_MS) {
                    launch = false
                } else {
                    relayProbes[d] = ProbeEntry(null, now, cached?.failedSince, cached?.health)
                    launch = true
                }
            }
            if (!launch) continue
            scope.launch {
                val res = runCatching { probeRelayHealth(d) }.getOrDefault(RelayProbeResult(false))
                synchronized(reloadLock) {
                    val prev = relayProbes[d]
                    relayProbes[d] = if (res.reachable) {
                        ProbeEntry(true, wallClockMillis(), null, res.health)
                    } else {
                        ProbeEntry(false, wallClockMillis(), prev?.failedSince ?: wallClockMillis(), null)
                    }
                }
                refreshRelayLine()
            }
        }
    }

    /** Millis wall clock for the probe/grace windows (probe constants are ms). */
    internal fun wallClockMillis(): Long = wallClockSeconds() * 1000L

    fun refreshRelays() {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        scope.launch {
            relaysLoading = true
            try {
                relays = veltaCore.relayCards(id)
                sendStrict = runCatching { veltaCore.getConfig(id, "ui.velta.send_strict") == "1" }.getOrDefault(false)
            } catch (t: Throwable) {
                println("velta-kmp: refreshRelays failed: $t")
            } finally {
                relaysLoading = false
            }
        }
    }

    /** app.js relay row [data-remove]: confirm, then delete_transport;
     *  "Relay removed" or the core's error as a toast (#334 bug 15). */
    fun removeRelay(addr: String) {
        if (core == null || accountId == null) return
        chatConfirm = PendingConfirm(relayRemoveConfirm(addr)) { removeRelayNow(addr) }
    }

    private fun removeRelayNow(addr: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.deleteTransport(id, addr)
                if (accountId == id) showToast(L.t("Relay removed"))
            } catch (t: Throwable) {
                if (accountId == id) showToast(t.message ?: t.toString(), 4000)
            }
            if (accountId == id) refreshRelays()
        }
    }

    /** #391: same key and meaning as the web "Only send via the pinned relay" checkbox.
     *  Named updateSendStrict: the sendStrict property already owns setSendStrict on the JVM. */
    fun updateSendStrict(on: Boolean) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val prev = sendStrict
        sendStrict = on
        scope.launch {
            try {
                veltaCore.setConfig(id, "ui.velta.send_strict", if (on) "1" else null)
            } catch (t: Throwable) {
                if (accountId == id) {
                    sendStrict = prev
                    showToast(t.message ?: t.toString(), 4000)
                }
            }
        }
    }

    /** app.js [data-sendvia]: confirm, then pin this relay for sending. */
    fun useRelayForSending(addr: String) {
        if (core == null || accountId == null) return
        chatConfirm = PendingConfirm(relaySendConfirm(addr)) { setSendRelayNow(addr) }
    }

    /** app.js [data-demote]: move the pin to the other relay. */
    fun stopUsingRelayForSending(addr: String, other: String) {
        if (core == null || accountId == null) return
        chatConfirm = PendingConfirm(relayDemoteConfirm(addr, other)) { setSendRelayNow(other) }
    }

    private fun setSendRelayNow(addr: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.setSendRelay(id, addr)
                if (accountId == id) {
                    // Clear pool disable on the chosen sender and re-sync pool.
                    val obs = relays.map {
                        RelayObservation(
                            it.addr,
                            if (it.addr.equals(addr, ignoreCase = true)) true else it.enabled,
                            sending = it.sending || it.addr.equals(addr, ignoreCase = true),
                        )
                    }
                    saveRelayPoolState(id, manualToggle(loadRelayPoolState(id), addr, true, obs, wallClockMillis()).state)
                    showToast(L.t("Sending via {addr}").replace("{addr}", addr))
                }
            } catch (t: Throwable) {
                if (accountId == id) showToast(t.message ?: t.toString(), 4000)
            }
            if (accountId == id) {
                refreshRelays()
                refreshRelayLine()
            }
        }
    }

    /** app.js resetRelayKarma (#896). */
    fun resetRelayScores() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.resetRelayKarma(id)
                saveRelayPoolState(id, resetPoolKarma(loadRelayPoolState(id), wallClockMillis()))
                if (accountId == id) showToast(L.t("Relay scores cleared"))
            } catch (t: Throwable) {
                if (accountId == id) showToast(t.message ?: t.toString(), 4000)
            }
            if (accountId == id) refreshRelays()
        }
    }

    /** app.js [data-toggle]: pause or resume. No confirm. */
    fun setRelayEnabled(addr: String, enabled: Boolean) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.setTransportEnabled(id, addr, enabled)
                val obs = relays.map {
                    RelayObservation(
                        it.addr,
                        if (it.addr.equals(addr, ignoreCase = true)) enabled else it.enabled,
                        sending = it.sending,
                    )
                }
                val res = manualToggle(loadRelayPoolState(id), addr, enabled, obs, wallClockMillis())
                saveRelayPoolState(id, res.state)
                relayActiveAddrs = res.activeAddrs
                relayStandbyAddrs = res.standbyAddrs
                relayStandbyCount = res.standbyAddrs.size
                applyRelayPoolActions(veltaCore, id, res.actions)
                if (accountId == id) {
                    showToast(
                        if (enabled) L.t("Relay resumed")
                        else L.t("Relay paused — it stops sending and fetching (fetch stops at the next reconnect)"),
                    )
                }
            } catch (t: Throwable) {
                if (accountId == id) showToast(t.message ?: t.toString(), 4000)
            }
            if (accountId == id) refreshRelays()
        }
    }

    // ---- Account switcher (P4) ----

    fun openAccounts() {
        screen = Screen.Accounts
        refreshAccounts()
        refreshBattery()
        refreshAppLockState()
        refreshProxy()
    }

    fun backFromAccounts() {
        screen = Screen.ChatList
    }

    fun refreshAccounts() {
        val veltaCore = core
        if (veltaCore == null) return
        scope.launch {
            accountsLoading = true
            try {
                accounts = veltaCore.allAccounts()
            } catch (t: Throwable) {
                println("velta-kmp: refreshAccounts failed: $t")
            } finally {
                accountsLoading = false
            }
        }
    }

    /** Switch to another account: the core remembers the choice across restarts. */
    fun switchAccount(id: Long) {
        val veltaCore = core
        if (veltaCore == null) return
        scope.launch { switchAccountNow(veltaCore, id) }
    }

    /** Mail for this session. Sync-only starts [id]; otherwise every account. */
    private suspend fun startMailIo(veltaCore: VeltaCore, id: Long) {
        if (syncOnlyActive) veltaCore.startIo(id) else veltaCore.startIoForAllAccounts()
    }

    /** A failed start must not fail the caller. Cancellation still propagates. */
    private suspend fun startMailIoQuiet(veltaCore: VeltaCore, id: Long, why: String) {
        try {
            startMailIo(veltaCore, id)
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (t: Throwable) {
            println("velta-kmp: $why: $t")
        }
    }

    fun setSyncOnly(on: Boolean) {
        syncOnlyActive = on
        platform.setPref("velta-sync-only-active", if (on) "1" else "0")
        val veltaCore = core ?: return
        val selected = accountId
        scope.launch {
            try {
                if (on) stopOtherIo(veltaCore, selected) else veltaCore.startIoForAllAccounts()
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                showToast(L.t("Couldn't apply the sync mode: ") + (t.message ?: t.toString()))
            }
        }
    }

    private suspend fun stopOtherIo(veltaCore: VeltaCore, selected: Long?) {
        val ids = try {
            veltaCore.allAccountIds()
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (_: Throwable) {
            return
        }
        for (other in ids) {
            if (other == selected) continue
            try {
                veltaCore.stopIo(other)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (_: Throwable) {
            }
        }
    }

    private suspend fun switchAccountNow(veltaCore: VeltaCore, id: Long) {
        val prev = accountId
        closeThread()
        coreReplyCounts = null
        saveOpenDraft() // stable keeps the open chat's draft per account
        // Message ids are per-account databases: forget what was marked.
        synchronized(seenSent) { seenSent.clear() }
        val selectedOk = try {
            veltaCore.selectAccount(id)
            true
        } catch (c: kotlinx.coroutines.CancellationException) {
            throw c
        } catch (t: Throwable) {
            println("velta-kmp: selectAccount failed: $t")
            false
        }
        if (selectedOk && syncOnlyActive && prev != null && prev != id) {
            try {
                veltaCore.stopIo(prev)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                println("velta-kmp: stopIo on switch failed: $t")
            }
            try {
                veltaCore.startIo(id)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                println("velta-kmp: startIo on switch failed: $t")
            }
        }
        // Caches reset BEFORE accountId flips: observers that see the new
        // accountId (tests poll it) must never also see the old profile's
        // side view or caches — the reset is straight-line from here to
        // listView = "chats", no suspension in between.
        revealedMedia = emptySet()
        composerText = ""
        replyTo = null
        pendingAttachment = null
        resetChatActions()
        sendError = null
        resetAccountCaches()
        accountId = id
        try {
            accountAddr = veltaCore.accountInfo(id).addr
        } catch (t: Throwable) {
            println("velta-kmp: accountInfo failed: $t")
        }
        syncPerAccountPrefs(veltaCore, id)
        loadChats()
        screen = Screen.ChatList
    }

    /** Everything keyed by chat/contact/message id or fetched once per
     *  profile belongs to the old account (#334 bug 16, app.js
     *  "account-changing"): drop it so the new profile refetches. The call
     *  log stays device-wide like stable's velta-call-log. */
    private fun resetAccountCaches() {
        closeChatSearch()
        stopAudio()
        stopVoice(send = false)
        audioFailed = emptySet()
        videoBox = null
        lightbox = null
        synchronized(webxdcMetaLock) { webxdcMetaLoading.clear() }
        webxdcMeta = emptyMap()
        chats = emptyList()
        archivedChats = emptyList()
        contacts = emptyList()
        contactBots = null
        contactBotNames = null
        contactBotsAcct = null
        contactBotsError = null
        identities = emptyMap()
        chatMembers = emptyMap()
        synchronized(memberLoadLock) { dirtyMemberChats.clear() }
        selfMentionAccount = 0L
        selfMentionMember = null
        senderNames = emptyMap()
        stickerPacks = emptyMap()
        profile = null
        endProfileWalk()
        inviteLink = null
        inviteError = null
        inviteName = ""
        inviteColor = null
        relays = emptyList()
        relaysNotice = null
        relayConnectivity = null
        relaySegments = emptyList()
        relayStandbyCount = 0
        relayActiveAddrs = emptyList()
        relayStandbyAddrs = emptyList()
        relayPoolAccountId = null
        chatMessages = emptyList()
        chatHead = null
        loadedForChatId = null
        hasMoreMessages = false
        pendingPrependCount = 0
        pendingJumpToId = null
        synchronized(reloadLock) {
            dirtyChatIds.clear()
            dirtyAllChats = false
            dirtyList = false
            dirtyHead = false
            smtpVia = null
        }
        listView = "chats" // side views hold the old profile's rows
        relayLineArmed = false // the new profile's strip loads now, not throttled
        refreshRelayLine()
    }

    /** "Add account" from the switcher. The open profile stays until create succeeds. */
    fun addAccountFromSwitcher() {
        if (blockAccountOp()) return
        welcomeShowActions()
        addAccountReturnId = accountId
        addingAccount = accountId != null
        screen = Screen.Login
    }

    fun openDeleteProfile() {
        if (deleteProfileBusy || !canDeleteProfile(accounts.size)) return
        deleteProfileError = null
        deleteProfileOpen = true
    }

    fun closeDeleteProfile() {
        if (deleteProfileBusy) return
        deleteProfileOpen = false
        deleteProfileError = null
    }

    /**
     * Web `deleteAccount` for the profile you are in. Suggest an export in
     * the dialog; this does not write one.
     */
    fun deleteCurrentProfile(typed: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (blockAccountOp()) return
        if (!canDeleteProfile(accounts.size)) return
        if (!deleteAddressMatches(typed, accountAddr.orEmpty())) return
        deleteProfileBusy = true
        deleteProfileError = null
        scope.launch {
            try {
                veltaCore.removeAccount(id)
                val selected = try {
                    veltaCore.selectedAccountId()
                } catch (c: kotlinx.coroutines.CancellationException) {
                    throw c
                } catch (_: Throwable) {
                    null
                }
                val next = profileAfterDelete(veltaCore.allAccountIds(), selected, id)
                if (next == null) {
                    deleteProfileError = L.t("This is the last remaining profile — it cannot be deleted here.")
                    return@launch
                }
                val row = accounts.firstOrNull { it.id == next }
                val named = row?.displayName?.takeIf { it.isNotBlank() }
                    ?: row?.addr?.takeIf { it.isNotBlank() }
                accounts = accounts.filter { it.id != id }
                deleteProfileOpen = false
                switchAccountNow(veltaCore, next)
                startMailIoQuiet(veltaCore, next, "startIo after delete failed")
                val name = named ?: accountAddr?.takeIf { it.isNotBlank() } ?: L.t("this profile")
                showToast(L.t("Profile deleted — switched to {name}").replace("{name}", name))
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                deleteProfileError = L.t("Delete failed: ") + (t.message ?: t.toString())
            } finally {
                deleteProfileBusy = false
            }
        }
    }

    // ---- Battery allowance (P4) — injected by the Android entry point ----

    /** Platform-injected: fire the system battery-exemption dialog. */
    var requestBatteryExemption: (() -> Unit)? = null

    /** Platform-injected: open the OEM auto-start / background-power screen. */
    var openOemBackgroundSettings: (() -> Unit)? = null

    /** Platform-injected: open system App info for a package ("" = Velta). */
    var openAppDetails: ((String) -> Unit)? = null

    /** Platform-injected: is the app exempt from battery optimizations? */
    var batteryCheck: (() -> Boolean?)? = null

    /** null = platform cannot report (desktop); true/false = exempt/restricted. */
    var batteryExempt by mutableStateOf<Boolean?>(null)
        private set

    fun refreshBattery() {
        batteryExempt = batteryCheck?.invoke()
    }

    /** System dialog → the user allows or denies; refresh afterwards. */
    fun requestBatteryAllowance() {
        requestBatteryExemption?.invoke()
        scope.launch {
            kotlinx.coroutines.delay(1500)
            refreshBattery()
        }
    }

    // ---- Push (P4, Android) — entered by VeltaPushService ----

    /**
     * A UnifiedPush endpoint arrived: ensure the core is up, then register
     * the token (`set_push_device_token`; the core encrypts
     * it to the notifier key and registers via IMAP METADATA on next io).
     */
    fun onPushEndpoint(token: String) {
        if (token.isEmpty()) {
            println("velta-kmp: ignored empty push endpoint")
            return
        }
        scope.launch {
            try {
                ensureConnected()
                core?.setPushDeviceToken(token)
                println("velta-kmp: push endpoint registered")
            } catch (t: Throwable) {
                println("velta-kmp: push endpoint registration failed: $t")
            }
        }
    }

    /** "Use background connection" (stable drawer toggle, Android only):
     *  off = no sync service, no periodic or push wake-ups; messages arrive
     *  when the app is opened. */
    var backgroundConnection by mutableStateOf(backgroundConnectionOn(platform.pref(BACKGROUND_CONNECTION_KEY)))
        private set

    /** Platform-injected: the toggle exists (Android). */
    var backgroundCapable by mutableStateOf(false)

    /** Platform-injected: apply the toggle (Android stops the sync service). */
    var onBackgroundConnectionChanged: ((Boolean) -> Unit)? = null

    fun onSetBackgroundConnection(on: Boolean) {
        if (on == backgroundConnection) return
        backgroundConnection = on
        platform.setPref(BACKGROUND_CONNECTION_KEY, if (on) null else "0")
        onBackgroundConnectionChanged?.invoke(on)
        if (!on) {
            sendingCheck?.cancel()
            clearSendingCard()
            showToast(L.t("Background connection off — messages arrive when you open Velta"))
        }
    }

    private var lastMaybeNetworkMs = 0L

    @Volatile
    internal var networkAvailable: Boolean = true

    @Volatile
    internal var lastNetTransitionAt: Long = 0L

    private fun notePoolSendOk() {
        val id = accountId ?: return
        val now = wallClockMillis()
        val via = synchronized(reloadLock) { smtpVia }
        val target = relays.firstOrNull { via != null && normRelayAddr(it.addr) == normRelayAddr(via) }?.addr
            ?: relays.firstOrNull { via != null && relayDomainOf(it.addr) == relayDomainOf(via) }?.addr
            ?: relays.firstOrNull { it.sending }?.addr
            ?: accountAddr
            ?: return
        saveRelayPoolState(id, recordKarmaSignal(loadRelayPoolState(id), target, "send_ok", now, online = networkAvailable))
    }

    /** Platform network callback (stable CoreService → kick_maybe_network):
     *  a network came up → nudge the core to reconnect now, at most every 3 s.
     *  Also feeds pool online/offline and transition-freeze hints. */
    fun onNetworkAvailable(available: Boolean) {
        val now = wallClockMillis()
        networkAvailable = available
        lastNetTransitionAt = now
        if (!maybeNetworkDue(available, connected, now, lastMaybeNetworkMs)) return
        lastMaybeNetworkMs = now
        val veltaCore = core ?: return
        scope.launch { runCatching { veltaCore.maybeNetwork() }.onFailure { println("velta-kmp: maybe_network failed: $it") } }
    }

    /** Platform-injected Build.MANUFACTURER (battery prompt's dontkillmyapp link). */
    var deviceMaker: String = ""

    /** Stable askBatteryExemption: the one-time "Keep messages arriving" dialog. */
    var batteryPromptOpen by mutableStateOf(false)
        private set
    private var batteryAskedThisRun = false

    /** Ask once (any answer is remembered), only for a configured account
     *  with the background connection on and Android restricting us. */
    fun maybeAskBattery() {
        val exempt = batteryCheck?.invoke()
        batteryExempt = exempt
        if (!shouldAskBattery(exempt, platform.pref(BATTERY_DISMISSED_KEY) == "1", batteryAskedThisRun, accountId != null && accountAddr != null, backgroundConnection)) return
        batteryAskedThisRun = true
        batteryPromptOpen = true
    }

    fun answerBatteryPrompt(allow: Boolean) {
        batteryPromptOpen = false
        platform.setPref(BATTERY_DISMISSED_KEY, "1")
        if (allow) requestBatteryAllowance()
    }

    /** Platform-injected (Android): UnifiedPush state for Settings › Push notifications. */
    var pushBridge: PushBridge? = null

    var pushStatus by mutableStateOf<PushStatus?>(null)
        private set

    /** Re-read the push state (Settings open, app resumed after installing
     *  a push app, after a pick) and the relays for the support line. */
    fun refreshPush() {
        val bridge = pushBridge ?: return
        pushStatus = runCatching { bridge.status() }.getOrElse {
            println("velta-kmp: push status failed: $it")
            PushStatus()
        }
        if (connected) refreshRelays()
    }

    /** Stable push-settings.js change handler. */
    fun onPickPushApp(value: String) {
        val bridge = pushBridge ?: return
        try {
            if (value == PUSH_OFF_VALUE) {
                bridge.off()
                onPushUnregistered()
                showToast(L.t("Push notifications off"))
            } else {
                bridge.select(value)
                showToast(L.t("Push app selected"))
            }
        } catch (t: Throwable) {
            showToast(L.t("Couldn't change the push app: ") + (t.message ?: t.toString()))
        }
        refreshPush()
    }

    /** The activity is started (unlike [appInForeground], false in a
     *  headless process the UI never opened). */
    var uiVisible = false
        private set

    /** A push message arrived: fetch. Results surface through the event loop. */
    fun onPushWakeup() {
        scope.launch { catchUpFetch("push", push = true) }
    }

    /**
     * One bounded catch-up (push wake-up or the periodic BackgroundFetchJob,
     * stable's pushWakeup): bring the core up headless if needed, start io,
     * run one `background_fetch`. New messages surface through the event
     * loop as notifications. [push] bypasses "Use background connection" off
     * (stable pushWakeEnabled / background_fetch_once(true)). false = skipped or failed.
     */
    suspend fun catchUpFetch(reason: String, push: Boolean = false): Boolean {
        val decision = catchUpDecision(platform.isAppLocked(), connected, backgroundConnection, uiVisible, push)
        if (decision != CatchUp.Fetch) {
            println("velta-kmp: $reason fetch skipped ($decision)")
            return false
        }
        return try {
            ensureConnected()
            val veltaCore = core ?: return false
            val mailId = accountId
            if (mailId != null) startMailIo(veltaCore, mailId) else veltaCore.startIoForAllAccounts()
            veltaCore.backgroundFetch(BackgroundPolicy.FETCH_SECS)
            println("velta-kmp: $reason fetch done")
            true
        } catch (t: kotlinx.coroutines.CancellationException) {
            throw t
        } catch (t: Throwable) {
            println("velta-kmp: $reason fetch failed: $t")
            false
        }
    }

    fun onPushUnregistered() {
        scope.launch {
            try {
                ensureConnected()
                val cleared = core?.clearPushDeviceToken() ?: false
                println(
                    if (cleared) "velta-kmp: push token cleared"
                    else "velta-kmp: push token already clear"
                )
            } catch (t: Throwable) {
                println("velta-kmp: push token clear failed or unsupported: $t")
            }
        }
    }

    // ---- App lock (P4, phase 4 port) — the UI side ----

    /** Unlock button pressed: the platform runs the prompt, then hands the DEK. */
    fun onAppUnlocked(dekHex: String) {
        lockError = null
        // Fast lock -> unlock: lockNow() stops the core asynchronously (after
        // an optional draft save). If that teardown has not committed yet,
        // cancel it by unlocking first — it then skips shutdownCore() and the
        // wipe, and the still-running core is reused. If it already committed,
        // wait for it to finish before connecting, or connect() would see the
        // old `connected` and return, and the teardown would then stop the core.
        val pending = synchronized(lockGate) {
            locked = false
            unlockDuringLock = true
            if (lockTearingDown) lockTeardown else null
        }
        platform.setNativeAppLocked(false)
        if (pending == null) {
            // Either the lock teardown already finished, or it has not
            // committed yet and will now skip the stop: the core is still up.
            if (connected && status == "locked") status = "connected"
            connect(dekHex)
            return
        }
        scope.launch {
            pending.join()
            if (!locked) connect(dekHex)
        }
    }

    val pinSupported: Boolean = platform.appPinSupported()
    var pinLockOn by mutableStateOf(platform.pinLockOn())
        private set
    var pinBusy by mutableStateOf(false)
        private set

    fun submitPin(pin: String) {
        if (pinBusy) return
        pinBusy = true
        lockError = null
        scope.launch {
            try {
                when (val opened = platform.unlockWithPin(pin)) {
                    is org.velta.kmp.core.PinUnlock.Dek -> onAppUnlocked(opened.hex)
                    is org.velta.kmp.core.PinUnlock.Wrong -> {
                        lockError = L.t("Too many attempts — wait {n} s.").replace("{n}", opened.delaySecs.toString())
                    }
                    org.velta.kmp.core.PinUnlock.Corrupt -> lockError = L.t("Couldn't unlock. Try again.")
                    org.velta.kmp.core.PinUnlock.Unsupported -> lockError = L.t("Couldn't unlock. Try again.")
                }
            } finally {
                pinBusy = false
            }
        }
    }

    fun saveAppPin(oldPin: String?, newPin: String, repeat: String) {
        if (newPin != repeat) {
            lockError = L.t("The PINs don't match.")
            return
        }
        if (pinBusy) return
        pinBusy = true
        lockError = null
        scope.launch {
            try {
                val result = platform.setAppPin(oldPin, newPin)
                pinLockOn = platform.pinLockOn()
                lockError = when (result) {
                    "ok" -> null
                    "no-key" -> L.t("This profile has no database key yet — nothing for a PIN to protect.")
                    else -> if (result.startsWith("retry:")) {
                        L.t("Too many attempts — wait {n} s.").replace("{n}", result.substringAfter("retry:"))
                    } else {
                        L.t("Couldn't save the PIN: ").trimEnd()
                    }
                }
                if (result == "ok") {
                    showToast(L.t("App-lock PIN saved — it is required at every start. Keep it safe: without it, restore from a backup."), 6000)
                }
            } finally {
                pinBusy = false
            }
        }
    }

    fun removeAppPin(pin: String) {
        if (pinBusy) return
        pinBusy = true
        lockError = null
        scope.launch {
            try {
                val result = platform.clearAppPin(pin)
                pinLockOn = platform.pinLockOn()
                lockError = when {
                    result == "ok" -> null
                    result.startsWith("retry:") ->
                        L.t("Too many attempts — wait {n} s.").replace("{n}", result.substringAfter("retry:"))
                    else -> L.t("Couldn't remove the PIN: ").trimEnd()
                }
                if (result == "ok") showToast(L.t("PIN removed."))
            } finally {
                pinBusy = false
            }
        }
    }

    /** The user opted in on the Accounts screen (prompt already succeeded). */
    fun onAppLockEnabled() {
        appLockOn = platform.enableAppLock()
        lockError = if (appLockOn) null else L.t("Couldn't turn on the app lock")
    }

    fun onAppLockDisabled() {
        val ok = platform.disableAppLock()
        appLockOn = platform.isAppLockOn()
        lockError = if (ok) null else L.t("Couldn't turn off the app lock")
    }

    fun refreshAppLockState() {
        appLockOn = platform.isAppLockOn()
        pinLockOn = platform.pinLockOn()
        // A PIN file is a lock root even when the biometric flag is off.
        if (!lockRootOn()) {
            locked = false
            platform.setNativeAppLocked(false)
        }
    }

    /** connect() + wait until the attempt has settled; for non-UI entry points.
     *  `connected` flips true after the handshake, before resumeSession. A
     *  later failure tears the core down. Wait for `connecting` to clear so
     *  catchUpFetch does not start (or return false) mid-attempt. */
    private suspend fun ensureConnected() {
        if (core != null && connected) return
        if (!connecting) connect()
        kotlinx.coroutines.withTimeout(30_000) {
            while (connecting) kotlinx.coroutines.delay(200)
            if (core == null || !connected) error(status.ifBlank { "connect failed" })
        }
    }

    /**
     * P3 send: `misc_set_draft` (text + optional quote) then `misc_send_draft`.
     * After the send returns, the message exists in the db with real
     * OutPending state — reload immediately so the bubble shows with ⏳
     * instead of waiting for the event echo, then land on that row.
     */
    fun onSetDash(on: Boolean) {
        dashOn = on
        platform.setPref(XFER_PREF, if (on) "1" else "0")
        val veltaCore = core
        val id = accountId
        if (veltaCore != null && id != null && platform.dashAvailable()) {
            scope.launch {
                runCatching { veltaCore.setConfig(id, XFER_CAPABILITY_KEY, if (on) "1" else "0") }
            }
        }
    }

    fun retryDash(hash: String, ticket: String, size: Long, chatId: Long) {
        scope.launch { runDashFetch(hash, ticket, size, chatId) }
    }

    fun askDashCopy(chatId: Long, hash: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.sendMessage(id, chatId, resendRequestText(hash))
                dashFetches = dashFetches + (hash to DashFetchUi.Asked)
                if (stillOn(id, chatId)) {
                    val open = screen as Screen.Chat
                    loadMessages(chatId, open.isGroup, followBottom = true)
                }
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                sendError = t.message ?: t.toString()
            }
        }
    }

    fun dashEngineUp(): Boolean = dashClient != null

    fun openDashLink(ticket: String) {
        val url = DASH_LINK_PREFIX + ticket
        openHttp?.invoke(url)
    }

    /** The fetched file is already on disk. Same opener as a mailed attachment. */
    fun openDashFile(path: String, name: String) {
        scope.launch {
            val open = openFile ?: return@launch
            when (val err = open(path, name, null)) {
                null -> {}
                "no-app" -> showToast(L.t("No app can open this file"), 4000)
                else -> showToast(L.t("Could not open file: ") + err, 4000)
            }
        }
    }

    private sealed class DashOffer {
        data object Sent : DashOffer()
        data object Fallback : DashOffer()
        data class Blocked(val message: String) : DashOffer()
    }

    private suspend fun startDash(veltaCore: VeltaCore, account: Long) {
        if (!platform.dashAvailable()) return
        val on = dashEnabled(platform.pref(XFER_PREF))
        dashOn = on
        runCatching { veltaCore.setConfig(account, XFER_CAPABILITY_KEY, if (on) "1" else "0") }
        if (dashClient == null) {
            val transport = platform.openDash(platform.accountsDir()) ?: return
            // Progress is a side channel. Hop off the engine thread; never call Dash from it.
            val split = DashLineSplit(transport) { line ->
                val progress = parseDashProgress(line) ?: return@DashLineSplit
                scope.launch { applyDashProgress(progress) }
            }
            dashClient = VeltaDash(
                RpcClient(
                    split,
                    log = { println("velta-kmp dash: $it") },
                    onDead = { scope.launch { onDashDead() } },
                ),
            )
            dashPending.clear()
            dashPending.putAll(parsePending(platform.pref(XFER_PENDING_PREF)))
        }
        sweepDash(veltaCore, account)
    }

    private fun onDashDead() {
        if (dashClient == null) return
        dashClient?.close()
        dashClient = null
        platform.closeDash()
        dashFetches = dashFetches.mapValues { (_, ui) ->
            if (ui is DashFetchUi.Fetching) DashFetchUi.Retry else ui
        }
        dashFetching.clear()
    }

    private fun stopDashQuiet() {
        val dash = dashClient
        dashClient = null
        dash?.close()
        platform.closeDash()
        dashFetches = emptyMap()
        dashFetchStarted.clear()
        dashFetching.clear()
        dashResendSeen.clear()
        dashPending.clear()
    }

    private fun applyDashProgress(progress: DashProgress) {
        val current = dashFetches[progress.hash]
        if (current != null && current !is DashFetchUi.Fetching) return
        dashFetches = dashFetches + (progress.hash to DashFetchUi.Fetching(progress.done, progress.size))
    }

    private fun saveDashPending() {
        val encoded = encodePending(dashPending)
        platform.setPref(XFER_PENDING_PREF, encoded.ifEmpty { null })
    }

    private suspend fun dashRelay(veltaCore: VeltaCore, account: Long): String? =
        runCatching {
            veltaCore.relayCards(account).firstNotNullOfOrNull { httpsRelay(it.metadata?.irohRelay) }
        }.getOrNull()

    private suspend fun dashPeers(veltaCore: VeltaCore, account: Long, chatId: Long): List<String>? {
        val contactId = chats.firstOrNull { it.id == chatId }?.dmChatContact ?: return null
        val contact = runCatching { veltaCore.contact(account, contactId) }.getOrNull() ?: return null
        return peerDomains(listOf(contact.address)).takeIf { it.isNotEmpty() }
    }

    private suspend fun sweepDash(veltaCore: VeltaCore, account: Long) {
        val dash = dashClient ?: return
        if (dashPending.isEmpty()) return
        val relay = dashRelay(veltaCore, account)
        val status = runCatching { dash.status(dashPending.keys.toList(), relay) }.getOrNull() ?: return
        val plan = planSweep(dashPending, status, wallClockSeconds() * 1000, account)
        dashPending.clear()
        dashPending.putAll(plan.pending)
        saveDashPending()
        for (hash in plan.withdraw) {
            runCatching { dash.withdraw(hash, relay) }
        }
        for ((hash, offer) in plan.mail) {
            val sent = runCatching {
                veltaCore.sendMessage(account, offer.chatId, "", file = offer.path, filename = offer.name)
            }.isSuccess
            if (!sent) continue
            dashPending.remove(hash)
            saveDashPending()
            runCatching { dash.withdraw(hash, relay) }
        }
    }

    private suspend fun tryDashOffer(
        veltaCore: VeltaCore,
        account: Long,
        chat: Screen.Chat,
        text: String,
        attachment: Pair<String, String>?,
        quote: Long?,
    ): DashOffer {
        val file = attachment ?: return DashOffer.Fallback
        if (!dashOn || !platform.dashAvailable()) return DashOffer.Fallback
        val dash = dashClient ?: return DashOffer.Fallback
        if (chat.isGroup) return DashOffer.Fallback
        val item = chats.firstOrNull { it.id == chat.chatId } ?: return DashOffer.Fallback
        if (chatKindOf(item) != "single") return DashOffer.Fallback
        val contactId = item.dmChatContact ?: return DashOffer.Fallback
        if (contactId == 1L) return DashOffer.Fallback
        val proven = runCatching { veltaCore.getConfig(account, peerCapabilityKey(contactId)) }.getOrNull()
        if (proven.isNullOrBlank()) return DashOffer.Fallback
        val size = runCatching { dash.fileSize(file.first) }.getOrNull() ?: return DashOffer.Fallback
        if (chooseRoute(size, oneToOne = true, peerIsVelta = true, enabled = true, available = true) != "iroh") {
            return DashOffer.Fallback
        }
        val relay = dashRelay(veltaCore, account)
        val ticket = try {
            dash.offer(file.first, relay, file.second)
        } catch (t: kotlinx.coroutines.CancellationException) {
            throw t
        } catch (t: Throwable) {
            return if (offerFailureSendsFile(size)) DashOffer.Fallback else DashOffer.Blocked(dashTooBig(t.message ?: t.toString()))
        }
        val tk = decodeXferTicket(ticket)
            ?: return if (offerFailureSendsFile(size)) DashOffer.Fallback else DashOffer.Blocked(dashTooBig("bad ticket"))
        val stored = runCatching { dash.status(listOf(tk.hash), relay)[tk.hash]?.path }.getOrNull()?.takeIf { it.isNotEmpty() }
            ?: runCatching { dash.status(listOf(tk.hash), relay)[tk.hash]?.path }.getOrNull()?.takeIf { it.isNotEmpty() }
        if (stored == null) {
            // Never fall back to the staged composer path: it is deleted after send.
            runCatching { dash.withdraw(tk.hash, relay) }
            return if (offerFailureSendsFile(size)) DashOffer.Fallback else DashOffer.Blocked(dashTooBig("stored copy missing"))
        }
        val name = file.second.ifBlank { tk.name }
        dashPending[tk.hash] = PendingOffer(
            chatId = chat.chatId,
            name = name,
            size = size,
            exp = tk.exp,
            path = stored,
            accountId = account,
        )
        saveDashPending()
        val card = fileCardText(name, size, ticket) { L.t(it) }
        val body = if (text.isBlank()) card else "$text\n$card"
        veltaCore.setDraft(account, chat.chatId, body, quote)
        veltaCore.sendDraft(account, chat.chatId)
        return DashOffer.Sent
    }

    private fun dashTooBig(error: String): String =
        L.t(XFER_OFFER_TOO_BIG).replace("{error}", error).replace("{n}", (XFER_EMAIL_MAX / (1024 * 1024)).toString())

    private fun watchDash(messages: List<MessageObject>, chatId: Long, isGroup: Boolean) {
        if (isGroup) return
        val self = chats.firstOrNull { it.isSelfTalk }
        val item = chats.firstOrNull { it.id == chatId }
        for (message in messages) {
            val resend = parseResendRequest(message.text)
            if (resend != null) {
                if (dashClient == null) continue
                val fromSelf = self != null && chatId == self.id
                if (message.fromId == 1L && !fromSelf) continue
                if (!dashResendSeen.add(message.id)) continue
                scope.launch { honorDashResend(resend, chatId, fromSelf) }
                continue
            }
            val card = parseFileCard(message.text) ?: continue
            val tk = decodeXferTicket(card.ticket) ?: continue
            if (message.fromId == 1L) {
                // Own offer synced from another device: ask that device to mail it.
                if (chatId == self?.id || dashPending.containsKey(tk.hash) || dashFetches.containsKey(tk.hash)) continue
                if (offerFailureSendsFile(card.size)) {
                    dashFetches = dashFetches + (tk.hash to DashFetchUi.Ask)
                }
                continue
            }
            if (dashFetches[tk.hash] is DashFetchUi.Open || !dashFetchStarted.add(tk.hash)) continue
            scope.launch {
                if (dashAutoFetchAllowedNow(item)) {
                    runDashFetch(tk.hash, card.ticket, card.size, chatId)
                } else {
                    dashFetches = dashFetches + (tk.hash to DashFetchUi.Waiting)
                }
            }
        }
    }

    private suspend fun dashAutoFetchAllowedNow(item: ChatListItem?): Boolean {
        val veltaCore = core
        val id = accountId
        val proxy = if (veltaCore != null && id != null) {
            val enabled = runCatching { veltaCore.getConfig(id, "proxy_enabled") }.getOrNull()
            val url = runCatching { veltaCore.getConfig(id, "proxy_url") }.getOrNull()
            enabled == "1" && !url.isNullOrBlank()
        } else {
            true
        }
        return dashAutoFetchAllowed(
            dashOn = dashOn && dashClient != null,
            textOnlyMode = textOnlyMode,
            isContactRequest = item?.isContactRequest != false,
            isSelfTalk = item?.isSelfTalk == true,
            proxyConfigured = proxy,
        )
    }

    private suspend fun runDashFetch(hash: String, ticket: String, size: Long, chatId: Long) {
        val dash = dashClient ?: return
        if (!dashFetching.add(hash)) return
        val veltaCore = core
        val account = accountId
        try {
            dashFetches = dashFetches + (hash to DashFetchUi.Fetching(0, size))
            val relay = if (veltaCore != null && account != null) dashRelay(veltaCore, account) else null
            val peers = if (veltaCore != null && account != null) dashPeers(veltaCore, account, chatId) else null
            val outcome = dash.fetch(ticket, relay, peers)
            dashFetches = dashFetches + (hash to fetchUi(outcome, size))
        } catch (t: kotlinx.coroutines.CancellationException) {
            throw t
        } catch (t: Throwable) {
            dashFetches = dashFetches + (hash to DashFetchUi.Retry)
            println("velta-kmp: dash fetch failed: $t")
        } finally {
            dashFetching.remove(hash)
        }
    }

    private suspend fun honorDashResend(hash: String, chatId: Long, fromSelf: Boolean) {
        val offer = dashPending[hash] ?: return
        val account = accountId ?: return
        val veltaCore = core ?: return
        val dash = dashClient ?: return
        if (offer.accountId != null && offer.accountId != account) return
        val fromPeer = chatId == offer.chatId
        if (!fromPeer && !(fromSelf && !offer.selfMailed)) return
        val relay = dashRelay(veltaCore, account)
        if (!offerFailureSendsFile(offer.size) || offer.path.isBlank()) {
            dashPending.remove(hash)
            saveDashPending()
            runCatching { dash.withdraw(hash, relay) }
            return
        }
        val target = if (fromPeer) offer.chatId else chatId
        val sent = runCatching {
            veltaCore.sendMessage(account, target, "", file = offer.path, filename = offer.name)
        }.isSuccess
        if (!sent) return
        if (fromPeer) {
            dashPending.remove(hash)
            saveDashPending()
            runCatching { dash.withdraw(hash, relay) }
        } else {
            dashPending[hash] = offer.copy(selfMailed = true)
            saveDashPending()
        }
    }

    fun send() {
        val chat = screen as? Screen.Chat ?: return
        val veltaCore = core
        val id = accountId
        val text = composerText.trim()
        val attachment = pendingAttachment
        if (veltaCore == null || id == null || sending) return
        if (text.isEmpty() && attachment == null) return
        val previewUrl = senderPreviewUrl(
            text,
            enabled = editingMsg == null &&
                !senderPreviewBlocked(textOnlyMode) &&
                linkPreviewForChat(chat.chatId) == "picture",
            hasFile = attachment != null,
            dismissed = linkPreviewDismissed,
        )
        val preview = previewUrl?.let { url -> cachedLinkPreview(url)?.let { url to it } }
        linkPreviewDismissed = null
        editingMsg?.let { editing ->
            if (text.isNotEmpty()) sendEdit(editing, text)
            return
        }
        val (quote, prefix) = quoteAndRelock()
        val sendText = prefix + text
        composerText = ""
        sendError = null
        sending = true
        scope.launch {
            var bakedPath: String? = null
            try {
                when (val offered = tryDashOffer(veltaCore, id, chat, sendText, attachment, quote)) {
                    DashOffer.Sent -> {
                        if (pendingAttachment == attachment) pendingAttachment = null
                        if (stillOn(id, chat.chatId)) loadMessages(chat.chatId, chat.isGroup, followBottom = true)
                        unarchiveAfterSend(veltaCore, id, chat.chatId)
                    }
                    DashOffer.Fallback -> {
                        var file = attachment?.first
                        var filename = attachment?.second
                        if (file == null && preview != null) {
                            val (url, card) = preview
                            val path = withContext(Dispatchers.IO) {
                                val bytes = bakePreviewJpeg(card, url)
                                if (bytes == null || bytes.isEmpty()) null else savePreviewJpeg(bytes)
                            }
                            if (path != null) {
                                bakedPath = path
                                file = path
                                filename = path.substringAfterLast('/').substringAfterLast('\\')
                            }
                        }
                        veltaCore.setDraft(
                            id,
                            chat.chatId,
                            sendText,
                            quote,
                            file = file,
                            filename = filename,
                        )
                        veltaCore.sendDraft(id, chat.chatId)
                        if (pendingAttachment == attachment) pendingAttachment = null
                        if (stillOn(id, chat.chatId)) loadMessages(chat.chatId, chat.isGroup, followBottom = true)
                        unarchiveAfterSend(veltaCore, id, chat.chatId)
                    }
                    is DashOffer.Blocked -> {
                        if (stillOn(id, chat.chatId)) {
                            sendError = offered.message
                            if (composerText.isBlank()) composerText = text
                            if (pendingAttachment == null) pendingAttachment = attachment
                        }
                    }
                }
            } catch (t: Throwable) {
                if (stillOn(id, chat.chatId)) {
                    sendError = t.message ?: t.toString()
                    // Restore what the user composed so nothing is lost.
                    if (composerText.isBlank()) composerText = text
                    if (pendingAttachment == null) pendingAttachment = attachment
                }
            } finally {
                bakedPath?.let { p -> withContext(Dispatchers.IO) { deletePreviewJpeg(p) } }
                sending = false
            }
        }
    }

    // ---- Message sheet (#334 step 5): stable's phone message sheet ----

    /** The long-pressed message + the link under the finger (stable
     *  `_msgContextMenu(item, x, y, linkHref)`); null = sheet closed. */
    data class SheetTarget(val message: MessageObject, val linkHref: String = "")

    var messageSheet by mutableStateOf<SheetTarget?>(null)

    /** Chat-level sheet inputs (canSend / admin / encryption), from fullChat. */
    var sheetChat by mutableStateOf(SheetChat())
        private set

    /** #394 "Retry with another relay" dialog: the failed message and the
     *  relays to offer (RelayRetry.kt); null = closed. */
    var relayRetry by mutableStateOf<RelayRetry?>(null)
        private set

    /** Read-only channel bar (ChannelBarRules): non-null replaces the
     *  composer with search / author / mute. Set optimistically at open from
     *  the list item's chat type, confirmed by the fullChat rights check in
     *  loadChatHead (the web's start-read-only-then-flip). */
    var channelBar by mutableStateOf<ChannelBarState?>(null)
        private set

    /** Call signaling engine (P1a): core call events drive CallRules; the
     *  WebRTC media adapter lands in P1b — until then outgoing placement
     *  is refused (`startOutgoing` returns false with no media). */
    var callMedia: CallMedia? = null
    val calls = CallManager(
        coreProvider = { core },
        accountId = { accountId },
        mediaProvider = { callMedia },
        scope = scope,
        getChatName = { chatId -> chatDisplayName(chatId) },
    )

    // Platform hooks (AppHolder, androidMain) — null on desktop.
    var callSpeakerToggle: (() -> Unit)? = null
    var callAudioStart: (() -> Unit)? = null
    var callAudioStop: (() -> Unit)? = null
    var callForeground: ((on: Boolean, video: Boolean) -> Unit)? = null
    var callMicPermission: (suspend () -> Boolean)? = null
    var callCameraPermission: (suspend () -> Boolean)? = null
    /** Platform hook that ASKS for CAMERA (androidMain launcher); null = assumed granted. */
    var cameraPermissionHook: (suspend () -> Boolean)? = null

    /** Video call state (P2): camera on for the active/placed call. */
    var callVideoActive by mutableStateOf(false)

    /** webxdc realtime (P3b): the open app's data sink (msgId, bytes). */
    var webxdcRealtimeSink: ((Long, List<Int>) -> Unit)? = null
    /** Whether the open app joined its realtime channel (bridge tracks). */
    var webxdcJoined: Boolean = false

    /** Platform speakers toggle for the in-call bar (null = hidden). */
    val callSpeakerAvailable: Boolean get() = callSpeakerToggle != null

    /** Drawer notification prefs. Before the call-ring init: that collector
     *  reads [notifyPrefs] and a later property would still be uninitialized. */
    internal var notifyPrefs by mutableStateOf(notifyPrivacy(platform::pref))
        private set

    fun onSetNotifyEnabled(on: Boolean) = setNotifyPref(PREF_NOTIFY, notifyOnPref(on)) { copy(enabled = on) }
    fun onSetNotifyMentionsOnly(on: Boolean) = setNotifyPref(PREF_NOTIFY_MENTIONS, notifyMentionsPref(on)) { copy(mentionsOnly = on) }
    fun onSetNotifyShowContent(on: Boolean) {
        setNotifyPref(PREF_NOTIFY_TEXT, notifyOnPref(on)) { copy(showContent = on) }
        // The cards already on the shade were posted with their bodies.
        if (!on) notifier?.redactPosted(L.t("New message"))
    }
    fun onSetNotifySystem(on: Boolean) = setNotifyPref(PREF_NOTIFY_SYSTEM, notifyOnPref(on)) { copy(system = on) }
    fun onSetNotifyVibration(on: Boolean) = setNotifyPref(PREF_NOTIFY_VIBRATION, notifyOnPref(on)) { copy(vibration = on) }
    fun onSetNotifySounds(on: Boolean) = setNotifyPref(PREF_NOTIFY_SOUNDS, notifyOnPref(on)) { copy(sounds = on) }
    fun onSetNotifyCalls(on: Boolean) = setNotifyPref(PREF_NOTIFY_CALLS, notifyOnPref(on)) { copy(calls = on) }

    private fun setNotifyPref(key: String, stored: String?, update: NotifyPrivacy.() -> NotifyPrivacy) {
        notifyPrefs = notifyPrefs.update()
        platform.setPref(key, stored)
    }

    private var lastCallAudio = false

    init {
        // Audio focus + mic FGS follow the call state (survives screens).
        scope.launch {
            androidx.compose.runtime.snapshotFlow { calls.state is CallState.Active }.collect { active ->
                if (active != lastCallAudio) {
                    lastCallAudio = active
                    if (active) {
                        callAudioStart?.invoke()
                        callForeground?.invoke(true, callVideoActive)
                    } else {
                        callVideoActive = false // ends the call's video too (collector below stops the camera)
                        callAudioStop?.invoke()
                        callForeground?.invoke(false, false)
                    }
                }
            }
        }
        // Incoming ring: full-screen notification while ringing (locked or
        // backgrounded users see + answer it), cancelled with the ring.
        scope.launch {
            androidx.compose.runtime.snapshotFlow {
                (calls.state is CallState.Incoming) to notifyPrefs.calls
            }.collect { (incoming, callsOn) ->
                // In-app ring stays. This hook is only the OS call card.
                if (incoming && callsOn) callNotifyIncoming?.invoke(calls.chatName ?: L.t("Call"))
                else callNotifyIncomingCancel?.invoke()
            }
        }
        // Camera start/stop follows the video flag, independent of call state:
        // the caller previews while ringing.
        scope.launch {
            androidx.compose.runtime.snapshotFlow { callVideoActive }.collect { on ->
                val media = callMedia ?: return@collect
                if (on) {
                    val ok = callCameraPermission?.invoke() ?: true
                    if (ok && media.startVideo()) return@collect
                    callVideoActive = false
                    if (!ok) showToast(L.t("Camera unavailable"), 4000)
                } else {
                    media.stopVideo()
                }
            }
        }
    }

    /** Camera front/back switch (adapter no-ops without a capturer). */
    fun switchCallCamera() = callMedia?.switchCamera()

    /** Platform hook: post the incoming-call notification (full-screen
     *  intent + decline action) — a locked/backgrounded user must not miss
     *  the ring. Cancelled when the ring ends (accept/decline/stand-down). */
    var callNotifyIncoming: ((name: String) -> Unit)? = null
    var callNotifyIncomingCancel: (() -> Unit)? = null

    /** Camera toggle for a live call (permission asked before the flag flips;
     *  the init collector then drives the adapter). */
    fun toggleCallVideo() {
        if (callVideoActive) {
            callVideoActive = false
            return
        }
        if (calls.state !is CallState.Active) return
        scope.launch {
            val ok = callCameraPermission?.invoke() ?: true
            if (ok) callVideoActive = true
            else showToast(L.t("Camera unavailable"), 4000)
        }
    }

    internal var webxdcMeta by mutableStateOf<Map<Long, WebxdcAppMeta>>(emptyMap())
        private set
    private val webxdcMetaLock = Any()
    private val webxdcMetaLoading = HashSet<Long>()

    /** Bubble + app-bar icon/name for one webxdc message. Idempotent per
     *  message and account; a failed info fetch stays uncached so a later
     *  open (after the archive downloads) retries. */
    fun loadWebxdcMeta(msgId: Long) {
        val id = accountId ?: return
        synchronized(webxdcMetaLock) {
            if (webxdcMeta.containsKey(msgId) || !webxdcMetaLoading.add(msgId)) return
        }
        scope.launch {
            try {
                val c = core ?: return@launch
                val info = runCatching { c.getWebxdcInfo(id, msgId) }.getOrNull() ?: return@launch
                val b64 = runCatching { c.getWebxdcBlob(id, msgId, webxdcIconPath(info)) }.getOrNull()
                if (accountId != id) return@launch
                val meta = WebxdcAppMeta(parseWebxdcAppName(info), webxdcIconDataUrl(b64))
                webxdcMeta = webxdcMeta + (msgId to meta)
            } finally {
                synchronized(webxdcMetaLock) { webxdcMetaLoading.remove(msgId) }
            }
        }
    }

    fun openWebxdc(msgId: Long, title: String) {
        loadWebxdcMeta(msgId)
        val back = screen as? Screen.Chat
        screen = Screen.Webxdc(msgId, title, back)
    }

    fun closeWebxdc() {
        val web = screen as? Screen.Webxdc ?: return
        screen = web.back ?: Screen.ChatList
    }

    /** Webxdc runtime bridge (androidMain) — internal accessors. */
    fun callCore(): VeltaCore? = core
    /** #1012: accounts root, to resolve a relative webxdc archive path. */
    fun callAccountsDir(): String = platform.accountsDir()
    fun callAccountId(): Long? = accountId
    suspend fun callWebxdcBlob(msgId: Long, path: String): String? {
        val c = core ?: return null
        val id = accountId ?: return null
        return runCatching { c.getWebxdcBlob(id, msgId, path) }.getOrNull()
    }

    fun startCall(chatId: Long, hasVideo: Boolean = false) = scope.launch {
        if (hasVideo) {
            val cam = callCameraPermission?.invoke() ?: true
            if (!cam) { showToast(L.t("Camera unavailable"), 4000); return@launch }
            callVideoActive = true
        }
        try {
            calls.startOutgoing(chatId, hasVideo)
        } catch (t: Throwable) {
            callVideoActive = false
            showToast(L.t("Couldn't start the call: ") + (t.message ?: t.toString()), 4000)
        }
    }

    fun acceptCall() = scope.launch {
        runCatching { calls.acceptIncoming() }
            .onFailure { showToast(L.t("Couldn't accept the call: ") + (it.message ?: it.toString()), 4000) }
    }

    fun declineCall() = scope.launch { runCatching { calls.declineIncoming() } }

    fun hangupCall() = scope.launch { runCatching { calls.hangup() } }

    /** Fresh ICE server config for the media adapter (core webrtc config). */
    suspend fun callIceServers(): JsonObject? =
        core?.let { c -> accountId?.let { id -> runCatching { c.iceServers(id) }.getOrNull() } }

    /** Selection mode (stable this.selection): message ids, in tap order. */
    var selection by mutableStateOf<List<Long>>(emptyList())
        private set

    /** Composer edit mode (stable editingMsg). */
    var editingMsg by mutableStateOf<MessageObject?>(null)
        private set

    /** Forward picker open for these ids (stable forwardFlow). */
    var forwardIds by mutableStateOf<List<Long>?>(null)

    /** Message info modal (stable _showInfo). */
    data class MessageInfoData(val message: MessageObject, val rfc724Mid: String? = null, val serverUrls: List<String>? = null)
    var messageInfo by mutableStateOf<MessageInfoData?>(null)

    /** Select text panel (stable _selectMessageText). */
    var selectTextFor by mutableStateOf<MessageObject?>(null)

    /** Selection-bar Delete: the modal confirm (stable confirmDeleteMessagesModal). */
    var deleteConfirmIds by mutableStateOf<List<Long>?>(null)

    /** Short status line (stable toast / errToast). */
    var toast by mutableStateOf<String?>(null)
        private set
    private var toastJob: Job? = null

    /** Optional toast button (stable toast `action`, e.g. "Save as…"). */
    var toastAction by mutableStateOf<Pair<String, () -> Unit>?>(null)
        private set

    fun showToast(text: String, ms: Long = 2500, action: Pair<String, () -> Unit>? = null) {
        toast = text
        toastAction = action
        toastJob?.cancel()
        toastJob = scope.launch {
            delay(ms)
            toast = null
            toastAction = null
        }
    }

    fun runToastAction() {
        val action = toastAction ?: return
        toast = null
        toastAction = null
        toastJob?.cancel()
        action.second()
    }

    // ---- Image lightbox + opening files (#334 step 11, stable
    // openImageLightbox / openAttachmentFile) ----

    data class Lightbox(val path: String, val caption: String)

    var lightbox by mutableStateOf<Lightbox?>(null)

    /** Platform: open a file in the system's default app. Returns null when
     *  it opened, "no-app" when nothing can open it, else the error text. */
    var openFile: (suspend (path: String, name: String, mime: String?) -> String?)? = null

    /** True on Android: images open in the lightbox (stable documentOpenPlan). */
    var mediaInLightbox = false

    // ---- #334 step 11: media playback (stable openVideoLightbox,
    // audio-player.js, the composer's voice recorder) ----

    /** True on Android: a video tap opens the in-app player (stable
     *  openVideoLightbox); otherwise it goes to the system's player. */
    var videoInApp = false

    data class VideoBox(val path: String, val caption: String)
    var videoBox by mutableStateOf<VideoBox?>(null)

    var videoRate by mutableStateOf(savedVideoRate(platform.pref(VIDEO_RATE_KEY)))
        private set

    fun setVideoRateChoice(rate: Float) {
        if (rate !in VIDEO_RATES) return
        videoRate = rate
        platform.setPref(VIDEO_RATE_KEY, speedLabel(rate).removeSuffix("×"))
    }

    /** Where to resume [path] (seconds; 0 = from the start). */
    fun videoResumeAt(path: String, durationSec: Long): Long =
        videoResumeSeconds(parseVideoPos(platform.pref(VIDEO_POS_KEY))[path], durationSec)

    /** Stable commit(): keep a resumable position, forget a finished one;
     *  under a second of play never overwrites the bookmark. */
    fun saveVideoPosition(path: String, positionSec: Long, durationSec: Long) {
        if (durationSec <= 0) return
        val keep = videoResumeSeconds(positionSec, durationSec)
        if (keep == 0L && positionSec < 1) return
        val next = rememberVideoPos(parseVideoPos(platform.pref(VIDEO_POS_KEY)), path, keep)
        platform.setPref(VIDEO_POS_KEY, encodeVideoPos(next))
    }

    fun tapVideo(message: MessageObject) {
        if (!videoInApp) { openMessageFile(message); return }
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val msg = ensureDownloaded(veltaCore, id, message) ?: return@launch
            val path = msg.file ?: return@launch
            if (accountId != id) return@launch
            stopAudio()
            videoBox = VideoBox(path, msg.fileName?.ifBlank { null } ?: L.t("Video"))
        }
    }

    /** Set by a touch that starts on a bubble control (the audio bar) so
     *  the reply / back swipes leave that drag alone. UI-only, not state. */
    internal var gestureSkipDown = false

    /** Stable _replySwipe / _backSwipe: while one horizontal swipe is
     *  engaged the other may not start on the same touch. UI-only. */
    internal var replySwipeActive = false
    internal var backSwipeActive = false

    /** The current touch began inside a system gesture zone (Android
     *  gesture-nav edge): it belongs to system back, not to our swipes. */
    internal var gestureEdgeDown = false

    /** Platform audio output; null = audio opens in another app. */
    var audioEngine: AudioEngine? = null

    data class AudioNow(val msgId: Long, val path: String, val playing: Boolean, val posMs: Long, val durMs: Long)
    var audioNow by mutableStateOf<AudioNow?>(null)
        private set
    var voiceSpeed by mutableStateOf(storedVoiceSpeed(platform.pref(VOICE_SPEED_KEY)))
        private set
    /** Messages whose audio failed to play ("Audio can't be played"). */
    var audioFailed by mutableStateOf<Set<Long>>(emptySet())
        private set
    private var audioTicker: Job? = null

    /** Play/pause on a voice or audio bar. Starting one stops any other. */
    fun toggleAudio(message: MessageObject) {
        val engine = audioEngine ?: run { openMessageFile(message); return }
        val cur = audioNow
        if (cur != null && cur.msgId == message.id) {
            if (cur.playing) pauseAudio() else startAudio(engine, cur.msgId, cur.path, cur.posMs, cur.durMs)
            return
        }
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val msg = ensureDownloaded(veltaCore, id, message) ?: return@launch
            val path = msg.file ?: return@launch
            if (accountId != id) return@launch
            stopAudio()
            startAudio(engine, msg.id, path, 0, msg.duration ?: 0)
        }
    }

    private fun startAudio(engine: AudioEngine, msgId: Long, path: String, fromMs: Long, knownDurMs: Long) {
        val ok = engine.start(
            path, fromMs, voiceSpeed,
            onEnd = {
                audioTicker?.cancel()
                val now = audioNow
                if (now?.msgId == msgId) audioNow = now.copy(playing = false, posMs = 0, durMs = maxOf(now.durMs, engine.durationMs()))
            },
            onError = { audioPlaybackFailed(msgId) },
        )
        if (!ok) { audioPlaybackFailed(msgId); return }
        audioNow = AudioNow(msgId, path, true, fromMs, maxOf(knownDurMs, engine.durationMs()))
        audioTicker?.cancel()
        audioTicker = scope.launch {
            while (true) {
                delay(250)
                val now = audioNow ?: break
                if (now.msgId != msgId || !now.playing) break
                audioNow = now.copy(posMs = engine.positionMs(), durMs = maxOf(now.durMs, engine.durationMs()))
            }
        }
    }

    private fun audioPlaybackFailed(msgId: Long) {
        audioTicker?.cancel()
        if (audioNow?.msgId == msgId) audioNow = null
        audioFailed = audioFailed + msgId
    }

    fun pauseAudio() {
        val now = audioNow ?: return
        audioTicker?.cancel()
        val engine = audioEngine
        engine?.pause()
        audioNow = now.copy(playing = false, posMs = engine?.positionMs() ?: now.posMs)
    }

    /** Seek on the bar; a bar that is not playing remembers the spot. */
    fun seekAudio(message: MessageObject, ms: Long) {
        val now = audioNow
        if (now != null && now.msgId == message.id) {
            audioEngine?.seek(ms)
            audioNow = now.copy(posMs = ms)
            return
        }
        val path = message.file ?: return
        if (now?.playing == true) stopAudio()
        audioNow = AudioNow(message.id, path, false, ms, message.duration ?: 0)
    }

    fun cycleVoiceSpeed() {
        voiceSpeed = nextVoiceSpeed(voiceSpeed)
        platform.setPref(VOICE_SPEED_KEY, speedLabel(voiceSpeed).removeSuffix("×"))
        if (audioNow?.playing == true) audioEngine?.setRate(voiceSpeed)
    }

    /** Leaving the chat (or the account) stops playback like stable's
     *  torn-down <audio>. */
    fun stopAudio() {
        audioTicker?.cancel()
        if (audioNow != null) audioEngine?.release()
        audioNow = null
    }

    /** Platform microphone; null = no "Voice message" item. */
    var voiceRecorder: VoiceRecorder? = null

    data class VoiceRec(val chatId: Long, val startedAt: Long)
    var voiceRec by mutableStateOf<VoiceRec?>(null)
        private set
    private var voiceStarting = false

    /** Attach menu "Voice message": start recording in the open chat. */
    fun startVoice() {
        val chat = screen as? Screen.Chat ?: return
        val recorder = voiceRecorder ?: run { showToast(voiceStartError(VOICE_UNAVAILABLE), 4000); return }
        if (voiceRec != null || voiceStarting) return
        voiceStarting = true
        scope.launch {
            try {
                val path = recorder.start(voiceFileName(wallClockMillis()))
                if ((screen as? Screen.Chat)?.chatId != chat.chatId) { recorder.cancel(); return@launch }
                stopAudio()
                voicePath = path
                voiceRec = VoiceRec(chat.chatId, clockMillis())
            } catch (t: Throwable) {
                // Reset BEFORE the toast: an observer reacting to the toast
                // (test or UI) must find the model restartable — with the
                // reset only in finally, a fast startVoice() after the toast
                // hit the voiceStarting guard and silently did nothing (CI
                // flake in voiceRecordingCancelDeniedAndEmpty).
                voiceStarting = false
                showToast(voiceStartError(t.message ?: t.toString()), 4000)
            } finally {
                voiceStarting = false
            }
        }
    }

    /** Recording bar Cancel / Send (the composer's send button sends). */
    fun stopVoice(send: Boolean) {
        val rec = voiceRec ?: return
        val recorder = voiceRecorder ?: return
        voiceRec = null
        if (!send) { voicePath = null; recorder.cancel(); return }
        val path = voicePath
        voicePath = null
        val hasAudio = recorder.stop()
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (!hasAudio || path == null) {
            showToast(L.t("Couldn't send voice message: recording was empty"), 4000)
            return
        }
        val (quote, prefix) = quoteAndRelock()
        scope.launch {
            try {
                veltaCore.sendMessage(id, rec.chatId, prefix, "Voice", path, path.substringAfterLast('/'), quotedMessageId = quote)
                if (accountId != id) return@launch
                val open = screen as? Screen.Chat
                if (open?.chatId == rec.chatId) loadMessages(rec.chatId, open.isGroup, followBottom = true)
                unarchiveAfterSend(veltaCore, id, rec.chatId)
            } catch (t: Throwable) {
                if (accountId == id) showToast(L.t("Couldn't send voice message: ") + (t.message ?: t.toString()), 4000)
            }
        }
    }

    private var voicePath: String? = null

    /** Image / sticker tap in a bubble. A received sticker first asks to
     *  add it to the collection, then opens the viewer either way. */
    fun tapMedia(message: MessageObject) {
        val path = message.file ?: return
        val open = { lightbox = Lightbox(path, lightboxCaption(message.fileName, message.viewType)) }
        if (message.viewType == "Sticker" && message.fromId != 1L) {
            chatConfirm = PendingConfirm(ADD_STICKER_CONFIRM, onCancel = open) {
                saveSticker(message)
                open()
            }
            return
        }
        open()
    }

    /** "Show Full Message…": original body, only when the core kept one. */
    fun showFullMessage(message: MessageObject) {
        if (!message.hasHtml) return
        val veltaCore = core ?: return
        val id = accountId ?: return
        val back = screen as? Screen.Chat
        scope.launch {
            val html = try {
                veltaCore.getMessageHtml(id, message.id)
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (_: Throwable) {
                ""
            }
            if (accountId != id) return@launch
            if (back != null && screen != back) return@launch
            if (html.isBlank()) {
                showToast(L.t("The full version isn't available for this message"))
                return@launch
            }
            screen = Screen.Html(L.t("Full message"), html, null, back)
        }
    }

    fun closeHtml() {
        val html = screen as? Screen.Html ?: return
        screen = html.back ?: Screen.ChatList
    }

    /** File / video tap: stable _openFile → openAttachmentFile. */
    fun openMessageFile(message: MessageObject) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                val msg = ensureDownloaded(veltaCore, id, message) ?: return@launch
                val path = msg.file ?: return@launch
                val name = attachmentName(msg.fileName, path)
                when (documentOpenPlan(path, name, mediaInLightbox)) {
                    OpenPlan.Lightbox -> lightbox = Lightbox(path, msg.fileName?.ifBlank { null } ?: "image")
                    OpenPlan.Html -> screen = Screen.Html(
                        title = name.ifBlank { L.t("HTML preview") },
                        html = "",
                        path = path,
                        back = screen as? Screen.Chat,
                    )
                    OpenPlan.Native -> {
                        val open = openFile ?: return@launch
                        when (val err = open(path, name, msg.fileMime)) {
                            null -> {}
                            "no-app" -> if (accountId == id) {
                                showToast(L.t("No app can open this file"), 6000, L.t("Save as…") to { downloadAttachment(msg) })
                            }
                            else -> if (accountId == id) showToast(L.t("Could not open file: ") + err, 4000)
                        }
                    }
                }
            } catch (t: Throwable) {
                if (accountId == id) showToast(L.t("Could not open file: ") + (t.message ?: t.toString()), 4000)
            }
        }
    }

    /** A server-side (partial) file is fetched first; null = still loading. */
    private suspend fun ensureDownloaded(veltaCore: VeltaCore, id: Long, message: MessageObject): MessageObject? {
        var msg = msgById(message.id) ?: message
        val ds = msg.downloadState ?: "Done"
        if (ds == "Done") return msg
        if (ds == "InProgress") { showToast(L.t("Still downloading…")); return null }
        veltaCore.downloadFullMessage(id, msg.id)
        msg = veltaCore.messages(id, listOf(msg.id)).firstOrNull() ?: msg
        reloadOpenChat()
        return msg
    }

    /** Platform save (Android: Downloads via MediaStore / save dialog):
     *  returns null on success, else the error text. */
    var saveFile: (suspend (path: String, name: String, mime: String?) -> String?)? = null

    // Delete hold (stable _holdDelete): the bubble turns into a tombstone
    // with Undo; the core delete runs when the 10 s window ends.
    data class DeleteHold(val key: Int, val forAll: Boolean, val startedAt: Long, val ms: Long, val committing: Boolean = false)
    var deleteHolds by mutableStateOf<Map<Long, DeleteHold>>(emptyMap())
        private set
    /** Committed deletes keep a compact "Message deleted" row this session. */
    var tombstones by mutableStateOf<Set<Long>>(emptySet())
        private set
    private var deleteSeq = 0
    private val deleteJobs = HashMap<Int, Job>()
    private val deleteBatchIds = HashMap<Int, Pair<Long, List<Long>>>() // key -> (chatId, ids)

    private fun msgById(id: Long): MessageObject? = chatMessages.firstOrNull { it.id == id }

    private fun currentChatId(): Long? = (screen as? Screen.Chat)?.chatId

    private fun reloadOpenChat() {
        val chat = screen as? Screen.Chat ?: return
        loadMessages(chat.chatId, chat.isGroup)
    }

    /** Long-press (stable `_msgContextMenu`): info rows and committed
     *  tombstones get nothing; select-text mode keeps the sheet shut. */
    fun openMessageSheet(message: MessageObject, linkHref: String = "") {
        if (message.isInfo || message.id in tombstones || selectTextFor != null) return
        messageSheet = SheetTarget(message, linkHref)
    }

    fun closeMessageSheet() { messageSheet = null }

    /** The sheet's items for [target] (held deletes: Select / Info / Delete). */
    fun sheetActionsFor(target: SheetTarget): List<SheetAction> {
        val m = target.message
        if (m.id in deleteHolds) return deletedMessageActions()
        return sheetOrder(
            messageSheetActions(
                m,
                SheetContext(
                    chat = sheetChat,
                    linkHref = target.linkHref,
                    canShareLink = shareText != null,
                    replyCount = replyCount(m.id),
                    covered = attachmentCovered(target.message),
                ),
            ),
        )
    }

    fun canDeleteForAllIds(ids: List<Long>): Boolean = canDeleteForAll(sheetChat, ids.map { msgById(it) })

    fun isOpenChatBroadcast(): Boolean {
        val cid = currentChatId() ?: return false
        val item = chats.firstOrNull { it.id == cid } ?: archivedChats.firstOrNull { it.id == cid }
        return item?.chatType == "OutBroadcast" || item?.chatType == "InBroadcast"
    }

    /** Own-reaction toggle with optional short note (#852) and optimistic chips. */
    fun react(message: MessageObject, emoji: String, note: String? = null) {
        val veltaCore = core
        val id = accountId
        messageSheet = null
        if (veltaCore == null || id == null) return
        val live = msgById(message.id) ?: message
        val plan = reactionToggle(reactionChips(live.reactions), emoji, note)
        scope.launch {
            try {
                veltaCore.sendReaction(id, message.id, plan.send, plan.note)
                reloadOpenChat()
            } catch (t: Throwable) {
                val prefix = if (plan.removing) L.t("Couldn't remove reaction: ") else L.t("Couldn't react: ")
                showToast(prefix + (t.message ?: t.toString()))
            }
        }
    }

    fun startReply(message: MessageObject) {
        if (sheetChat.readOnly) return
        editingMsg = null
        replyTo = message
        messageSheet = null
    }

    /** chat-view.js _setReplyFragment: the in-bubble select bar's Reply
     *  quotes the selected span (800-char cap) instead of the full text. */
    fun replyWithFragment(message: MessageObject, fragment: String?) {
        val frag = fragment?.takeIf { it.isNotBlank() } ?: return
        startReply(message)
        replyFragment = frag.take(800)
    }

    /** stable _setEdit: the composer takes the text; Send edits instead. */
    fun startEdit(message: MessageObject) {
        if (!canEditMsg(message) || pendingAttachment != null) return
        replyTo = null
        editingMsg = message
        composerText = message.text
        messageSheet = null
    }

    fun cancelEdit() {
        if (editingMsg != null) composerText = ""
        editingMsg = null
        relockThreadBar()
    }

    private fun sendEdit(editing: MessageObject, text: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        editingMsg = null
        composerText = ""
        relockThreadBar()
        scope.launch {
            try {
                veltaCore.sendEditRequest(id, editing.id, text)
                reloadOpenChat()
            } catch (t: Throwable) {
                showToast(L.t("Couldn't edit message: ") + (t.message ?: t.toString()), 4000)
            }
        }
    }

    fun saveSticker(message: MessageObject) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.saveSticker(id, message.id)
                showToast(L.t("Sticker saved"))
            } catch (t: Throwable) {
                showToast(L.t("Couldn't save: ") + (t.message ?: t.toString()), 4000)
            }
        }
    }

    /** stable _saveAttachment: fetch a server-side file first, then hand
     *  the blob to the platform save path. */
    fun downloadAttachment(message: MessageObject) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                val msg = ensureDownloaded(veltaCore, id, message) ?: return@launch
                val path = msg.file ?: return@launch
                val save = saveFile ?: return@launch
                val name = msg.fileName ?: path.substringAfterLast('/')
                val err = save(path, name, msg.fileMime)
                when {
                    err == null -> showToast(L.t("Saved"))
                    err.contains("cancel", ignoreCase = true) -> {}
                    else -> showToast(L.t("Couldn't save: ") + err, 4000)
                }
            } catch (t: Throwable) {
                val text = t.message ?: t.toString()
                if (!text.contains("cancel", ignoreCase = true)) showToast(L.t("Couldn't save: ") + text, 4000)
            }
        }
    }

    fun togglePin(message: MessageObject) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val pinned = message.isPinned
        scope.launch {
            try {
                veltaCore.setPinned(id, message.id, !pinned)
                reloadOpenChat()
                refreshPins()
            } catch (t: Throwable) {
                showToast((if (pinned) L.t("Couldn't unpin: ") else L.t("Couldn't pin: ")) + (t.message ?: t.toString()), 4000)
            }
        }
    }

    // ---- Pin tray (stable chat-view.js _refreshPinnedBar, #358 B) ----

    /** Pinned messages of the open chat, in the core's order (last = newest). */
    var pinnedMessages by mutableStateOf<List<MessageObject>>(emptyList())
        private set
    /** The tray's expanded state (stable `<details open>`); kept across refreshes. */
    var pinTrayOpen by mutableStateOf(false)
    private var pinRefreshJob: Job? = null
    private var pinBackstopJob: Job? = null

    /** Re-read the open chat's pins (get_pinned_messages + get_messages). */
    fun refreshPins() {
        val chat = screen as? Screen.Chat ?: run { pinnedMessages = emptyList(); return }
        val veltaCore = core ?: return
        val id = accountId ?: return
        pinRefreshJob?.cancel()
        pinRefreshJob = scope.launch {
            val ids = runCatching { veltaCore.pinnedMessageIds(id, chat.chatId) }.getOrDefault(emptyList())
            if (!stillOn(id, chat.chatId)) return@launch
            val byId = if (ids.isEmpty()) emptyMap()
            else runCatching { veltaCore.messages(id, ids) }.getOrDefault(emptyList()).associateBy { it.id }
            if (!stillOn(id, chat.chatId)) return@launch
            pinnedMessages = ids.mapNotNull { byId[it] }
            if (pinnedMessages.isEmpty()) pinTrayOpen = false
        }
    }

    /** Stable's 400 ms debounced backstop (msgs-changed / msgs-deleted). */
    private fun queuePinRefresh() {
        pinBackstopJob?.cancel()
        pinBackstopJob = scope.launch {
            delay(PIN_REFRESH_DEBOUNCE_MS)
            refreshPins()
        }
    }

    /** Tray row tap: collapse and jump to the message. */
    fun openPinned(msgId: Long) {
        pinTrayOpen = false
        jumpToMessage(msgId)
    }

    /** Tray ✕: unpin, then refresh the tray at once. */
    fun unpinFromTray(msgId: Long) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.setPinned(id, msgId, false)
            } catch (t: Throwable) {
                showToast(L.t("Couldn't unpin: ") + (t.message ?: t.toString()), 4000)
            }
            refreshPins()
            reloadOpenChat()
        }
    }

    /** stable _resendMessage: resend_messages re-queues our own message. */
    fun resend(message: MessageObject) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.resendMessages(id, listOf(message.id))
                reloadOpenChat()
            } catch (t: Throwable) {
                showToast(L.t("Resend failed: {why}").replace("{why}", t.message ?: t.toString()), 4000)
            }
        }
    }

    /** chat-view _retryOtherRelay (#394): strict pin has no other relay and
     *  nothing to pick is a toast; else the dialog lists the relays. */
    fun retryOtherRelay(message: MessageObject) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                val strict = veltaCore.getConfig(id, "ui.velta.send_strict").orEmpty().trim()
                if (strict == "1") {
                    showToast(L.t("Only the pinned relay can send."))
                    return@launch
                }
                val choices = otherRelayChoices(veltaCore.relaySwitches(id), message.sentVia)
                if (choices.isEmpty()) {
                    showToast(L.t("No other relay is available."))
                    return@launch
                }
                relayRetry = RelayRetry(message, choices)
            } catch (t: Throwable) {
                showToast(L.t("Resend failed: {why}").replace("{why}", t.message ?: t.toString()), 4000)
            }
        }
    }

    fun closeRelayRetry() { relayRetry = null }

    /** chat-view _resendVia: an empty [addr] lets the core pick the next
     *  relay in send order. */
    fun resendVia(message: MessageObject, addr: String) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        relayRetry = null
        scope.launch {
            try {
                veltaCore.resendMessageVia(id, message.id, addr)
                reloadOpenChat()
            } catch (t: Throwable) {
                showToast(L.t("Resend failed: {why}").replace("{why}", t.message ?: t.toString()), 4000)
            }
        }
    }

    /** stable starMessages: one ("Saved") or the selection ("Saved to Saved Messages"). */
    fun saveToSaved(ids: List<Long>, fromSelection: Boolean = false) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.saveMessages(id, ids)
                showToast(if (fromSelection) L.t("Saved to Saved Messages") else L.t("Saved"))
                if (fromSelection) exitSelection()
                refreshChats()
            } catch (t: Throwable) {
                val msg = t.message ?: t.toString()
                showToast((if (fromSelection) L.t("Couldn't save messages: ") else L.t("Couldn't save message: ")) + msg, 4000)
            }
        }
    }

    fun startForward(ids: List<Long>) {
        messageSheet = null
        if (ids.isNotEmpty()) forwardIds = ids
    }

    /** stable forwardFlow pick: forward, leave selection, toast. */
    fun forwardTo(chat: ChatListItem) {
        val ids = forwardIds ?: return
        forwardIds = null
        if (forwardPickerTargets(listOf(chat)).isEmpty()) return
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                veltaCore.forwardMessages(id, ids, chat.id)
                exitSelection()
                showToast(L.t("Forwarded to {name}").replace("{name}", chat.name))
                refreshChats()
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString(), 4000)
            }
        }
    }

    /** Forward targets: same chips as the share picker; special chats stay out. */
    fun forwardTargets(query: String = "", cat: String = "all"): List<ChatListItem> =
        forwardPickerTargets(chats, query, cat, ::chatIsBot, knownContactsOnly)

    fun showInfo(message: MessageObject) {
        messageSheet = null
        val m = msgById(message.id) ?: message
        messageInfo = MessageInfoData(m)
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val extra = runCatching { veltaCore.messageInfoObject(id, m.id) }.getOrNull()
            if (messageInfo?.message?.id == m.id) {
                messageInfo = messageInfo?.copy(rfc724Mid = extra?.first ?: "", serverUrls = extra?.second ?: emptyList())
            }
        }
    }

    fun startSelectText(message: MessageObject) {
        messageSheet = null
        selectTextFor = message
    }

    // ---- Selection mode (stable _enterSelection / _toggleSelect) ----

    fun enterSelection(messageId: Long) {
        messageSheet = null
        if (messageId !in selection) selection = selection + messageId
    }

    fun toggleSelect(messageId: Long) {
        selection = if (messageId in selection) selection - messageId else selection + messageId
    }

    fun exitSelection() { selection = emptyList() }

    /** Selection bar actions (index.html .sel-actions: reply, forward, copy,
     *  star, delete, info). Copy is UI-side (clipboard) — see [selectionText]. */
    fun selectionReply() {
        val first = selection.firstOrNull()?.let { msgById(it) }
        if (first != null) startReply(first)
        exitSelection()
    }

    fun selectionText(): Pair<String, Int> {
        val texts = selection.mapNotNull { msgById(it)?.text?.let { xferVisibleText(it) { L.t(it) } }?.takeIf { s -> s.isNotEmpty() } }
        return texts.joinToString("\n") to texts.size
    }

    fun selectionInfo() {
        selection.firstOrNull()?.let { msgById(it) }?.let { showInfo(it) }
    }

    // ---- Delete with undo (stable _delete / _holdDelete / _commitDelete) ----

    /** Inline sheet confirm or the modal: hold, then commit after the window. */
    fun applyDeleteChoice(ids: List<Long>, choice: DeleteChoice) {
        if (choice == DeleteChoice.Cancel) return
        messageSheet = null
        deleteConfirmIds = null
        holdDelete(ids, choice == DeleteChoice.ForEveryone)
        exitSelection()
    }

    private fun holdDelete(ids0: List<Long>, forAll: Boolean) {
        val chatId = currentChatId() ?: return
        val ids = ids0.filter { msgById(it) != null && it !in deleteHolds }
        if (ids.isEmpty()) return
        val key = ++deleteSeq
        val hold = DeleteHold(key, forAll, wallClockMillis(), DELETE_UNDO_MS)
        deleteHolds = deleteHolds + ids.associateWith { hold }
        deleteBatchIds[key] = chatId to ids
        deleteJobs[key] = scope.launch {
            delay(DELETE_UNDO_MS)
            commitDelete(key)
        }
    }

    /** Undo on any message of a batch restores the whole batch. */
    fun undoDelete(messageId: Long) {
        val hold = deleteHolds[messageId] ?: return
        if (hold.committing) return
        deleteJobs.remove(hold.key)?.cancel()
        val ids = deleteBatchIds.remove(hold.key)?.second ?: listOf(messageId)
        deleteHolds = deleteHolds - ids.toSet()
    }

    /** The sheet's Delete on a held message: commit now (stable _commitDelete). */
    fun commitDeleteNow(messageId: Long) {
        val hold = deleteHolds[messageId] ?: return
        messageSheet = null
        scope.launch { commitDelete(hold.key) }
    }

    private suspend fun commitDelete(key: Int) {
        val (chatId, ids) = deleteBatchIds[key] ?: return
        val hold = ids.firstNotNullOfOrNull { deleteHolds[it] }?.takeIf { it.key == key } ?: return
        if (hold.committing) return
        deleteJobs.remove(key)?.cancel()
        deleteBatchIds.remove(key)
        val veltaCore = core
        val id = accountId
        tombstones = tombstones + ids
        deleteHolds = deleteHolds - ids.toSet()
        if (veltaCore == null || id == null) return
        try {
            veltaCore.deleteMessages(id, ids, hold.forAll)
            exitSelection()
            refreshChats()
            if (currentChatId() == chatId) reloadOpenChat()
        } catch (t: Throwable) {
            tombstones = tombstones - ids.toSet()
            showToast(L.t("Couldn't delete messages: ") + (t.message ?: t.toString()), 4500)
        }
    }

    /** Leaving the chat commits a confirmed delete (stable _flushPendingDeletes). */
    private fun flushPendingDeletes() {
        val keys = deleteBatchIds.keys.toList()
        for (key in keys) {
            deleteJobs.remove(key)?.cancel()
            scope.launch { commitDelete(key) }
        }
    }

    /** Reset per-chat sheet state (open / leave a chat). */
    private fun resetChatActions() {
        flushPendingDeletes()
        messageSheet = null
        selection = emptyList()
        editingMsg = null
        forwardIds = null
        messageInfo = null
        selectTextFor = null
        deleteConfirmIds = null
        tombstones = emptySet()
        chatMenu = null
        chatConfirm = null
        groupInvite = null
    }

    // ---- Chat menus (#334 step 5, app.js chatContextMenu / bindChatHeadMenu) ----

    /** An open chat menu: the list long-press / right-click menu or the ⋮
     *  head menu, anchored at a window point (px). [spans] = the
     *  "Delete old messages…" second menu at the same point. */
    data class ChatMenuState(
        val chat: MenuChat,
        val entries: List<ChatMenuEntry>,
        val x: Float,
        val y: Float,
        val head: Boolean = false,
        val spans: Boolean = false,
    )

    var chatMenu by mutableStateOf<ChatMenuState?>(null)

    /** A stable confirmModal waiting for an answer. */
    data class PendingConfirm(val spec: ConfirmSpec, val onCancel: () -> Unit = {}, val onOk: () -> Unit)

    var chatConfirm by mutableStateOf<PendingConfirm?>(null)

    /** ui.js showInvite for a group: link null while the core works. */
    data class GroupInviteState(val chatId: Long, val name: String, val link: String? = null, val error: String? = null)

    var groupInvite by mutableStateOf<GroupInviteState?>(null)

    private fun chatItemById(chatId: Long): ChatListItem? =
        chats.firstOrNull { it.id == chatId } ?: archivedChats.firstOrNull { it.id == chatId }

    /** The open chat as the head menu sees it (stable activeChat()). */
    fun activeMenuChat(): MenuChat? {
        val open = screen as? Screen.Chat ?: return null
        val adminId = sheetChat.groupAdminId
        chatItemById(open.chatId)?.let { return menuChatOf(it, adminId) }
        return MenuChat(
            id = open.chatId,
            name = open.title,
            kind = when {
                sheetChat.isSaved -> "saved"
                open.isGroup || sheetChat.isGroup -> "group"
                else -> "single"
            },
            groupAdminId = adminId,
        )
    }

    fun openChatListMenu(item: ChatListItem, x: Float, y: Float) {
        val chat = menuChatOf(item)
        chatMenu = ChatMenuState(chat, withLinkPreviewRow(chatListMenu(chat), chat.id), x, y)
    }

    fun openChatHeadMenu(x: Float, y: Float) {
        val chat = activeMenuChat() ?: return
        chatMenu = ChatMenuState(chat, withLinkPreviewRow(chatHeadMenu(chat), chat.id), x, y, head = true)
    }

    fun closeChatMenu() {
        chatMenu = null
    }

    fun onChatMenuAction(action: ChatAction) {
        val menu = chatMenu ?: return
        val chat = menu.chat
        if (action == ChatAction.DeleteOld) {
            // Stable re-opens a second menu at the same point.
            chatMenu = menu.copy(spans = true)
            return
        }
        if (action == ChatAction.CycleLinkPreview) {
            cycleChatLinkPreview(chat.id)
            val base = if (menu.head) chatHeadMenu(chat) else chatListMenu(chat)
            chatMenu = menu.copy(entries = withLinkPreviewRow(base, chat.id))
            return
        }
        chatMenu = null
        when (action) {
            ChatAction.TogglePin -> chatFlags(chat.id, pinned = !chat.pinned)
            ChatAction.ToggleMute -> chatMute(chat.id, !chat.muted)
            ChatAction.ToggleArchive -> chatFlags(chat.id, archived = !chat.archived)
            ChatAction.MarkRead -> markChatRead(chat.id)
            ChatAction.DeleteChat -> chatConfirm = PendingConfirm(deleteChatConfirm(chat)) { deleteChatNow(chat) }
            ChatAction.ChatInfo -> openProfile(chat.id, chat.name)
            ChatAction.StartCall -> startCall(chat.id)
            ChatAction.StartVideoCall -> startCall(chat.id, hasVideo = true)
            ChatAction.GroupInviteQr -> showGroupInvite(chat)
            ChatAction.LeaveGroup -> chatConfirm = PendingConfirm(leaveConfirm(chat)) { leaveGroupNow(chat) }
            ChatAction.ClearHistory -> chatConfirm = PendingConfirm(CLEAR_HISTORY_CONFIRM) { clearHistoryNow(chat) }
            ChatAction.CycleLinkPreview -> Unit
            ChatAction.DeleteOld -> Unit
        }
    }

    /** A span picked in the "Delete old messages…" menu. */
    fun onDeleteOldSpan(label: String, ageMs: Long, translatedLabel: String) {
        val chat = chatMenu?.chat ?: return
        chatMenu = null
        chatConfirm = PendingConfirm(deleteOldConfirm(chat, translatedLabel)) {
            deleteOlderNow(chat, wallClockMillis() - ageMs)
        }
    }

    fun answerChatConfirm(ok: Boolean) {
        val pending = chatConfirm ?: return
        chatConfirm = null
        if (ok) pending.onOk() else pending.onCancel()
    }

    /** Runs [block] for the account that was current when the action began
     *  (stable accountIsCurrent(epoch)); errors go to a toast. */
    private fun chatJob(errorPrefix: String?, block: suspend (VeltaCore, Long) -> Unit) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                block(veltaCore, id)
            } catch (t: Throwable) {
                println("velta-kmp: chat action failed: $t")
                if (errorPrefix != null && accountId == id) showToast(errorPrefix + (t.message ?: t.toString()), 4000)
            } finally {
                if (accountId == id) refreshChats()
            }
        }
    }

    /** rpc-core setChatFlags pin / archive. */
    fun chatFlags(chatId: Long, pinned: Boolean? = null, archived: Boolean? = null) =
        chatJob(null) { c, id -> c.setChatVisibility(id, chatId, visibilityFor(pinned, archived)) }

    /** rpc-core setChatFlags mute (Forever / NotMuted). */
    fun chatMute(chatId: Long, muted: Boolean) =
        chatJob(null) { c, id -> c.setChatMute(id, chatId, muteKind(muted)) }

    /** Read-only channel bar: quick mute toggle (bar state flips at once;
     *  the core call is fire-and-forget like the sheet's mute row). */
    fun toggleChannelMute() {
        val bar = channelBar ?: return
        val chatId = (screen as? Screen.Chat)?.chatId ?: return
        channelBar = bar.copy(muted = !bar.muted)
        chatMute(chatId, !bar.muted)
    }

    /** Read-only channel bar: open a 1:1 with the channel's author (resolved
     *  on open; the button is hidden when the channel has no single contact). */
    fun openChannelAuthorChat() {
        channelBar?.author?.let { openContactChat(it) }
    }

    fun markChatRead(chatId: Long) =
        chatJob(null) { c, id -> c.marknoticedChat(id, chatId) }

    private fun deleteChatNow(chat: MenuChat) = chatJob(L.t("Couldn't delete chat: ")) { c, id ->
        if (deleteChatLeavesFirst(chat)) runCatching { c.leaveGroup(id, chat.id) }
        if (accountId != id) return@chatJob
        c.deleteChat(id, chat.id)
        if (accountId == id && (screen as? Screen.Chat)?.chatId == chat.id) backToChatList()
    }

    private fun leaveGroupNow(chat: MenuChat) = chatJob(L.t("Couldn't leave: ")) { c, id ->
        c.leaveGroup(id, chat.id)
        // The left chat turns read-only in place (stable hides the composer).
        if (accountId == id && (screen as? Screen.Chat)?.chatId == chat.id) sheetChat = sheetChat.copy(readOnly = true)
    }

    private fun profileMenu(p: ProfileData): MenuChat = MenuChat(
        id = p.chatId,
        name = p.chatName,
        kind = stableChatKind(p.isSelfTalk, p.isDeviceTalk, false, p.chatType),
        chatType = p.chatType,
        groupAdminId = p.groupAdminId,
    )

    fun startAddMembers() {
        val p = profile ?: return
        if (!canAddMembers(profileMenu(p))) return
        pendingPickFlow = "members"
        contactPick = ContactPickRequest("Add members", multi = true)
    }

    private fun addMembers(picked: List<Contact>) {
        val chatId = profile?.chatId ?: return
        val ids = chatMembers[chatId]?.map { it.id }?.toSet() ?: emptySet()
        val add = contactsToAdd(picked, ids)
        if (add.isEmpty()) return
        chatJob("") { c, id ->
            add.forEach { c.addContactToChat(id, chatId, it.id) }
            if (accountId == id) loadChatMembers(chatId)
        }
    }

    fun askRemoveMember(member: MentionMember) {
        val p = profile ?: return
        if (!canRemoveMember(profileMenu(p), member.id)) return
        chatConfirm = PendingConfirm(
            ConfirmSpec("Remove member", "Remove {name}", ok = "Remove", args = mapOf("name" to member.name)),
        ) { removeMemberNow(p.chatId, member.id) }
    }

    private fun removeMemberNow(chatId: Long, contactId: Long) = chatJob("") { c, id ->
        c.removeContactFromChat(id, chatId, contactId)
        if (accountId == id) loadChatMembers(chatId)
    }

    private fun parseLanDevices(raw: String): List<LanTransferDevice> = runCatching {
        Json.parseToJsonElement(raw).jsonArray.mapNotNull { el ->
            val obj = el.jsonObject
            val nodeId = obj["node_id"]?.jsonPrimitive?.content ?: return@mapNotNull null
            val name = obj["name"]?.jsonPrimitive?.content ?: "Velta CLI"
            LanTransferDevice(nodeId = nodeId, name = name, rawJson = obj.toString())
        }
    }.getOrDefault(emptyList())

    private fun startLanTransferScan() {
        if (!platform.lanTransferAvailable()) return
        lanScanJob?.cancel()
        lanScanJob = scope.launch {
            val initial = withContext(Dispatchers.IO) { platform.transferLanScanStart() }
            lanTransferDevices = parseLanDevices(initial)
            while (secondDeviceOpen) {
                delay(1200)
                if (!lanTransferBusy && lanTransferPin == null) {
                    val raw = withContext(Dispatchers.IO) { platform.transferLanScanPoll() }
                    val next = parseLanDevices(raw)
                    if (next != lanTransferDevices) lanTransferDevices = next
                }
            }
        }
    }

    private fun stopLanTransferScan() {
        lanScanJob?.cancel()
        lanScanJob = null
        lanOpGen++
        lanTransferDevices = emptyList()
        lanTransferPin = null
        lanTransferBusy = false
        lanTransferConfirming = false
        lanTransferStatus = null
        if (platform.lanTransferAvailable()) {
            scope.launch(Dispatchers.IO) {
                platform.transferLanScanStop()
                platform.transferLanCancel()
            }
        }
    }

    fun tapLanTransferDevice(device: LanTransferDevice) {
        if (lanTransferBusy || !platform.lanTransferAvailable()) return
        val op = ++lanOpGen
        lanTransferBusy = true
        lanTransferStatus = L.t("Connecting to {name}…").replace("{name}", device.name)
        secondDeviceError = null
        val senderName = accountAddr?.takeIf { it.isNotBlank() } ?: "Velta"
        scope.launch {
            val raw = withContext(Dispatchers.IO) {
                platform.transferLanConnect(device.rawJson, senderName)
            }
            if (op != lanOpGen || !secondDeviceOpen) {
                withContext(Dispatchers.IO) { platform.transferLanCancel() }
                return@launch
            }
            val obj = runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull()
            val sas = obj?.get("sas")?.jsonPrimitive?.content
            val rName = obj?.get("receiverName")?.jsonPrimitive?.content ?: device.name
            val err = obj?.get("error")?.jsonPrimitive?.content
            lanTransferBusy = false
            lanTransferStatus = null
            if (sas != null) {
                lanTransferPin = LanTransferPin(receiverName = rName, sas = sas)
            } else {
                secondDeviceError = err ?: (L.t("Couldn't connect: ") + device.name)
            }
        }
    }

    fun cancelLanTransferPin() {
        lanOpGen++
        lanTransferPin = null
        lanTransferStatus = null
        lanTransferBusy = false
        if (platform.lanTransferAvailable()) {
            scope.launch(Dispatchers.IO) { platform.transferLanCancel() }
        }
    }

    private fun restartLanProviderAfterFailure(reason: String) {
        lanTransferBusy = false
        lanTransferConfirming = false
        lanTransferStatus = null
        // confirmLanTransfer stopped provide_backup; show a live QR again and
        // then surface why the LAN attempt failed.
        launchSecondDeviceProvider()
        secondDeviceError = reason
    }

    fun cancelLanTransferConfirm() {
        if (!lanTransferConfirming) return
        lanOpGen++
        lanTransferConfirming = false
        lanTransferBusy = false
        lanTransferStatus = null
        if (platform.lanTransferAvailable()) {
            scope.launch(Dispatchers.IO) { platform.transferLanCancel() }
        }
        // launchSecondDeviceProvider bumps transferGen so the cancelled
        // confirm coroutine cannot overwrite the restarted sheet state.
        if (secondDeviceOpen) launchSecondDeviceProvider() else transferGen++
    }

    fun confirmLanTransfer() {
        val pin = lanTransferPin ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        lanTransferPin = null
        lanTransferBusy = true
        lanTransferConfirming = true
        lanTransferStatus = L.t("Waiting for confirmation on {name}…").replace("{name}", pin.receiverName)
        secondDeviceError = null
        val gen = ++transferGen
        scope.launch {
            runCatching { veltaCore.stopOngoingProcess(id) }
            if (transferGen != gen || !secondDeviceOpen) return@launch
            val raw = withContext(Dispatchers.IO) { platform.transferLanConfirm() }
            if (transferGen != gen || !secondDeviceOpen) return@launch
            val obj = runCatching { Json.parseToJsonElement(raw).jsonObject }.getOrNull()
            val qr = obj?.get("qr")?.jsonPrimitive?.content
            val err = obj?.get("error")?.jsonPrimitive?.content
            if (qr == null) {
                restartLanProviderAfterFailure(err ?: "Transfer rejected")
                return@launch
            }
            lanTransferConfirming = false
            lanTransferStatus = L.t("Sending profile")
            imexKind = "send"
            try {
                veltaCore.sendBackup(id, qr)
                if (transferGen == gen && secondDeviceOpen) {
                    showToast(L.t("Profile sent"))
                    stopLanTransferScan()
                    secondDeviceOpen = false
                    secondDeviceQr = null
                    if (imexKind == "send") imexKind = null
                }
            } catch (t: Throwable) {
                if (transferGen == gen && secondDeviceOpen) {
                    restartLanProviderAfterFailure(t.message ?: t.toString())
                }
            }
        }
    }
    /** Old device: show a QR the new device scans (stable provide_backup). */
    fun startSecondDevice() {
        if (blockAccountOp()) return
        launchSecondDeviceProvider()
    }

    private fun launchSecondDeviceProvider() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val gen = ++transferGen
        secondDeviceOpen = true
        secondDeviceQr = null
        secondDeviceError = null
        transferPercent = null
        imexKind = "send"
        startLanTransferScan()
        scope.launch {
            var transferred = false
            try {
                veltaCore.provideBackup(id)
                transferred = true
                if (transferGen == gen) showToast(L.t("Profile transferred to the second device"))
            } catch (t: Throwable) {
                if (transferGen == gen) secondDeviceError = t.message ?: t.toString()
            } finally {
                if (transferred && transferGen == gen) {
                    // Backup succeeded (e.g. over LAN) even if a QR fetch error
                    // was recorded meanwhile. Clear fields BEFORE publishing
                    // secondDeviceOpen = false so observers never see a closed
                    // sheet with the stale QR error still attached.
                    secondDeviceQr = null
                    secondDeviceError = null
                    if (imexKind == "send") imexKind = null
                    stopLanTransferScan()
                    secondDeviceOpen = false
                }
            }
        }
        scope.launch {
            try {
                val qr = veltaCore.getBackupQr(id)
                if (transferGen == gen && secondDeviceOpen) secondDeviceQr = qr
            } catch (t: Throwable) {
                if (transferGen == gen && secondDeviceOpen && secondDeviceQr == null) {
                    secondDeviceError = t.message ?: t.toString()
                }
            }
        }
    }

    fun cancelSecondDevice() {
        transferGen++
        stopLanTransferScan()
        secondDeviceOpen = false
        secondDeviceQr = null
        secondDeviceError = null
        transferPercent = null
        if (imexKind == "send") imexKind = null
        val veltaCore = core
        val id = accountId
        if (veltaCore != null && id != null) scope.launch { runCatching { veltaCore.stopOngoingProcess(id) } }
    }

    /** Export a backup tar, then hand it to the platform save dialog. */
    fun exportBackup() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val dir = backupExportDir?.invoke() ?: return
        if (blockAccountOp()) return
        backupBusy = true
        imexKind = "export"
        transferPercent = null
        scope.launch {
            try {
                veltaCore.exportBackup(id, dir)
                val file = newestFileIn?.invoke(dir)
                val err = if (file != null) saveFile?.invoke(file.first, file.second, "application/x-tar") else null
                if (accountId == id) {
                    if (err != null && err != "cancelled") showToast(err, 4000)
                    else if (file != null && err == null) showToast(L.t("Backup saved."))
                }
            } catch (t: Throwable) {
                if (accountId == id) showToast(t.message ?: t.toString(), 4000)
            } finally {
                backupBusy = false
                if (imexKind == "export") imexKind = null
                transferPercent = null
            }
        }
    }

    fun refreshProxy() {
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            val url = runCatching { veltaCore.getConfig(id, "proxy_url") }.getOrNull()?.takeIf { it.isNotBlank() }
            if (accountId == id) {
                proxyUrl = url
                if (proxyLabel.isEmpty() || url == null) proxyLabel = url?.let { proxyHostOf(it) } ?: ""
            }
        }
    }

    /** Relay card: confirm, then a new profile. Does not reuse the open account. */
    fun askRelayAccount(host: String, token: String) {
        if (blockAccountOp()) return
        chatConfirm = PendingConfirm(relayAccountConfirm(host)) {
            startRelayAccount(Onboarding.RelayInvite(host, token))
        }
    }

    private fun startRelayAccount(invite: Onboarding.RelayInvite) {
        val veltaCore = core ?: return
        val previous = accountId
        if (blockAccountOp()) return
        obBusy = true
        scope.launch {
            var created: Long? = null
            try {
                val creds = claimInvite(invite)
                val id = veltaCore.addAccount()
                created = id
                prepareFirstConfigure(veltaCore, id)
                veltaCore.addTransport(id, creds.email, creds.password)
                parkedClaim = null
                startMailIoQuiet(veltaCore, id, "startIo after relay account failed")
                switchAccountNow(veltaCore, id)
                showToast(L.t("Account created on {host}").replace("{host}", invite.host))
            } catch (t: Throwable) {
                // ponytail: no previous account leaves the empty profile. Delete-profile is a later box.
                if (created != null && previous != null) runCatching { switchAccountNow(veltaCore, previous) }
                showToast(t.message ?: t.toString(), 6000)
            } finally {
                obBusy = false
            }
        }
    }

    /** SOCKS5 card: one confirm, then the existing apply-to-every-account path. */
    fun askSocksProxy(raw: String) {
        val link = try {
            parseProxyLink(raw)
        } catch (e: ProxyLinkError) {
            showToast(proxyErrorLine(L.t(e.key), e), 4000)
            return
        }
        val current = proxyLabel.takeIf { !proxyUrl.isNullOrBlank() }
        chatConfirm = PendingConfirm(
            ConfirmSpec(
                title = "Add SOCKS5 proxy?",
                text = socksConfirmBody(link, current),
                ok = "Add and use",
                danger = false,
            ),
        ) { applyProxyLink(raw) }
    }

    fun applyProxyLink(raw: String) {
        val link = try {
            parseProxyLink(raw)
        } catch (e: ProxyLinkError) {
            showToast(proxyErrorLine(L.t(e.key), e), 4000)
            return
        }
        val veltaCore = core ?: return
        val url = socksUrl(link)
        scope.launch {
            try {
                for (id in veltaCore.allAccountIds()) {
                    veltaCore.setConfig(id, "proxy_url", url)
                    veltaCore.setConfig(id, "proxy_enabled", "1")
                }
                runCatching { veltaCore.maybeNetwork() }
                proxyUrl = url
                proxyLabel = link.label.ifBlank { "${link.host}:${link.port}" }
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString(), 4000)
            }
        }
    }

    fun clearProxy() {
        val veltaCore = core ?: return
        scope.launch {
            try {
                for (id in veltaCore.allAccountIds()) {
                    veltaCore.setConfig(id, "proxy_url", null)
                    veltaCore.setConfig(id, "proxy_enabled", "0")
                }
                runCatching { veltaCore.maybeNetwork() }
                proxyUrl = null
                proxyLabel = ""
            } catch (t: Throwable) {
                showToast(t.message ?: t.toString(), 4000)
            }
        }
    }

    private fun clearHistoryNow(chat: MenuChat) = chatJob(null) { c, id ->
        val ids = c.messageIds(id, chat.id)
        ids.chunked(DELETE_CHUNK).forEach { if (accountId == id) c.deleteMessages(id, it, forAll = false) }
        if (accountId == id && (screen as? Screen.Chat)?.chatId == chat.id) loadMessages(chat.id)
    }

    private fun deleteOlderNow(chat: MenuChat, cutoffMs: Long) = chatJob(L.t("Couldn't delete: ")) { c, id ->
        val all = c.messageIds(id, chat.id)
        val old = ArrayList<Long>()
        for (page in all.chunked(500)) {
            if (accountId != id) return@chatJob
            old += idsOlderThan(c.messages(id, page).map { Triple(it.id, it.timestamp, it.isPinned) }, cutoffMs)
        }
        var deleted = 0
        for (chunk in old.chunked(DELETE_CHUNK)) {
            if (accountId != id) break
            c.deleteMessages(id, chunk, forAll = false)
            deleted += chunk.size
        }
        if (accountId != id) return@chatJob
        showToast(
            when (deletedToastKey(deleted)) {
                "Nothing older than that" -> L.t("Nothing older than that")
                "1 message deleted" -> L.t("1 message deleted")
                else -> L.t("Messages deleted: {n}").replace("{n}", deleted.toString())
            },
        )
        if ((screen as? Screen.Chat)?.chatId == chat.id) loadMessages(chat.id)
    }

    /** chat-view.js `_sendArchivedAware`: writing in an archived chat
     *  unarchives it (only in the account that sent). */
    private suspend fun unarchiveAfterSend(veltaCore: VeltaCore, id: Long, chatId: Long) {
        if (accountId != id || archivedChats.none { it.id == chatId }) return
        try {
            veltaCore.setChatVisibility(id, chatId, "Normal")
            refreshChats()
        } catch (_: Throwable) { /* core refused — keep the flag as is */ }
    }

    private fun acceptContactRequest(item: ChatListItem) = chatJob(null) { c, id ->
        c.acceptChat(id, item.id)
        if (accountId != id) return@chatJob
        showToast(L.t("Contact request accepted"))
        openChat(item.copy(isContactRequest = false))
    }

    fun showGroupInvite(chat: MenuChat) {
        groupInvite = GroupInviteState(chat.id, chat.name)
        val veltaCore = core ?: return
        val id = accountId ?: return
        scope.launch {
            try {
                val link = veltaCore.inviteQr(id, chat.id).first
                if (groupInvite?.chatId == chat.id) groupInvite = groupInvite?.copy(link = link)
            } catch (t: Throwable) {
                if (groupInvite?.chatId == chat.id) groupInvite = groupInvite?.copy(error = t.message ?: t.toString())
            }
        }
    }

    // ---- Share-in (#334 step 7, app.js offerShare / deliverShare) ----

    /** Shares that arrived before the app could show them (a cold start
     *  from the share sheet): held until the chat list is up, then one
     *  picker per burst, never two at a time (share-in createShareInbox). */
    private val heldShares = ArrayList<ShareItem>()

    /** The open "Share to…" picker's burst. */
    var sharePick by mutableStateOf<SharePlan?>(null)

    fun receiveShare(items: List<ShareItem>) {
        val batch = items.filter { it.text != null || it.file != null }
        if (batch.isEmpty()) return
        synchronized(heldShares) { heldShares += batch }
        flushShares()
    }

    private fun shareReady(): Boolean =
        connected && accountId != null && !locked && screen != Screen.Login

    fun flushShares() {
        if (!shareReady() || sharePick != null) return
        val batch = synchronized(heldShares) {
            if (heldShares.isEmpty()) return
            heldShares.toList().also { heldShares.clear() }
        }
        sharePick = sharePlan(batch)
        ensureContactBots(force = true)
        loadShareAccounts()
    }

    private fun loadShareAccounts() {
        val veltaCore = core ?: return
        scope.launch { runCatching { accounts = veltaCore.allAccounts() } }
    }

    fun cancelShare() {
        sharePick = null
        flushShares()
    }

    /** Picker profile chip: switch, then the picker re-lists that profile. */
    fun pickShareAccount(id: Long) {
        val veltaCore = core ?: return
        scope.launch {
            try {
                switchAccountNow(veltaCore, id)
                ensureContactBots(force = true)
            } catch (t: Throwable) {
                showToast(L.t("Switch failed: ") + (t.message ?: t.toString()), 4000)
            }
        }
    }

    fun shareTargetsFor(query: String, cat: String): List<ChatListItem> = shareTargets(chats, query, cat, ::chatIsBot)

    /** Open the picked chat and hand it the share (chat-view receiveShare):
     *  text and one photo/video go to the composer, documents and several
     *  files are sent right away ("Sent to {name}"). */
    fun pickShareChat(chat: ChatListItem) {
        val plan = sharePick ?: return
        sharePick = null
        val veltaCore = core ?: return
        val id = accountId ?: return
        openChat(chat)
        scope.launch {
            try {
                val full = runCatching { veltaCore.fullChat(id, chat.id) }.getOrNull()
                if (full != null && (full["canSend"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "false") {
                    val msg = "You can't write in this chat" // stable has no translation either
                    throw IllegalStateException(L.t(msg))
                }
                if (accountId != id) return@launch
                val names = plan.files.map { it.name ?: it.file!!.substringAfterLast('/') }
                when (val kind = shareStageKind(names)) {
                    "text", "image", "video" -> {
                        if (kind != "text") pendingAttachment = plan.files[0].file!! to names[0]
                        composerText = composerWithShare(composerText, plan.text)
                    }
                    else -> {
                        if (plan.files.size == 1) {
                            veltaCore.sendMessage(id, chat.id, plan.text, coreViewtype(shareViewtype(names[0])), plan.files[0].file, names[0])
                        } else {
                            if (plan.text.isNotEmpty()) veltaCore.sendMessage(id, chat.id, plan.text)
                            plan.files.forEachIndexed { i, f ->
                                if (accountId == id) veltaCore.sendMessage(id, chat.id, "", coreViewtype(shareViewtype(names[i])), f.file, names[i])
                            }
                        }
                        if (accountId != id) return@launch
                        unarchiveAfterSend(veltaCore, id, chat.id)
                        showToast(L.t("Sent to {name}").replace("{name}", chat.name))
                        refreshChats()
                        if ((screen as? Screen.Chat)?.chatId == chat.id) loadMessages(chat.id)
                    }
                }
            } catch (t: Throwable) {
                println("velta-kmp: share failed: $t")
                if (accountId == id) showToast(L.t("Couldn't share: ") + (t.message ?: t.toString()), 4000)
            } finally {
                flushShares()
            }
        }
    }

    // ---- Mentions: member list per chat (names + fingerprint codes) ----
    var chatMembers by mutableStateOf<Map<Long, List<MentionMember>>>(emptyMap())
        private set

    /** True while a member list is on its way: the picker shows a muted
     * "Loading members…" row instead of nothing (web _mentionLoading). */
    var chatMembersLoading by mutableStateOf(false)
        private set

    /** Jump-to-message request (quote tap); consumed by the chat screen. */
    var pendingJumpToId by mutableStateOf<Long?>(null)

    /** Sticker packs for the composer picker (pack name → file paths). */
    var stickerPacks by mutableStateOf<Map<String, List<String>>>(emptyMap())
        private set

    /** An invite link tapped inside a bubble — routed to the Join flow. */
    fun openInviteLink(url: String) {
        // invites.js: mirror links are normalized onto the canonical
        // i.delta.chat form BEFORE check/secure-join — the core only parses
        // that scheme.
        joinText = parseInviteLink(url) ?: url
        joinChecked = null
        joinError = null
        screen = Screen.Join
        checkJoin()
    }

    /** Quote tap: jump to the quoted message, loading history if needed.
     *  JustText has no id — say so instead of loading history for 0. */
    fun jumpToQuoted(messageId: Long?) {
        val id = quoteJumpTarget(messageId) ?: run {
            showToast(L.t("Message is no longer in this chat's history"))
            return
        }
        jumpToMessage(id)
    }

    /** The row a jump landed on, tinted briefly (stable _flashRow). */
    var flashMsgId by mutableStateOf<Long?>(null)
        private set
    private var flashJob: Job? = null
    private var jumpInFlight = false

    private fun landJump(msgId: Long) {
        pendingJumpToId = msgId
        flashMsgId = msgId
        flashJob?.cancel()
        flashJob = scope.launch {
            delay(1200)
            if (flashMsgId == msgId) flashMsgId = null
        }
    }

    /** #924: resolve a "#V<8hex>" message mention in the current chat
     *  through core (chat-scoped, also finds history outside the loaded
     *  window), then jump to it. */
    fun jumpToMessageRef(ref: String) {
        val chat = screen as? Screen.Chat ?: return
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) {
            showToast(L.t("Message not available on this device"))
            return
        }
        scope.launch {
            val msgId = try {
                veltaCore.findMessageByRef(id, chat.chatId, ref)
            } catch (t: Throwable) {
                null
            }
            if (!stillOn(id, chat.chatId)) return@launch
            if (msgId == null) {
                showToast(L.t("Message not available on this device"))
                return@launch
            }
            jumpToMessage(msgId)
        }
    }

    /** #924: "#V<8hex>" for [m], computed by core from its RFC 5322
     *  Message-ID so every member's device produces the same token; "" when
     *  the message has none. */
    suspend fun messageMentionToken(m: org.velta.kmp.core.MessageObject): String {
        val veltaCore = core ?: return ""
        val id = accountId ?: return ""
        val ref = try {
            veltaCore.messageRef(id, m.id)
        } catch (t: Throwable) {
            ""
        }
        return messageRefToken(ref)
    }

    /** #924: sheet action "Copy message link": resolve the token, then
     *  hand it to [write] (the clipboard) — or say the copy failed. */
    fun copyMessageMention(m: org.velta.kmp.core.MessageObject, write: (String) -> Unit) {
        scope.launch {
            val token = messageMentionToken(m)
            if (token.isEmpty()) {
                showToast(L.t("Couldn't copy"))
            } else {
                write(token)
                showToast(L.t("Copied"))
            }
        }
    }

    /** Stable _jumpToMessage: scroll to [msgId]; when it is older than the
     *  loaded window, load history down to it first. */
    fun jumpToMessage(msgId: Long) {
        if (chatMessages.any { it.id == msgId }) { landJump(msgId); return }
        val chat = screen as? Screen.Chat ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (jumpInFlight) return
        jumpInFlight = true
        scope.launch {
            chatLoading = true
            fun releaseJumpGuards() {
                chatLoading = false
                jumpInFlight = false
            }
            try {
                // A paged window (#799) follows core's chat order and keeps no
                // index: it starts at its oldest row the chat still has.
                val paged = pagedOldestId != null && loadedForChatId == chat.chatId
                // #1011: on a paged window the core can give the anchor's index
                // directly, so the full id list is not loaded.
                val indexed = if (paged) indexedJump(veltaCore, id, chat.chatId, msgId) else null
                if (indexed != null && !stillOn(id, chat.chatId)) return@launch
                val ids = if (indexed != null) emptyList()
                    else veltaCore.messageIds(id, chat.chatId).let { if (paged) it else it.sorted() }
                if (!stillOn(id, chat.chatId)) return@launch
                val loadedFrom = indexed?.loadedFrom ?: when {
                    paged -> {
                        val loadedIds = chatMessages.mapTo(HashSet()) { it.id }
                        ids.indexOfFirst { it in loadedIds }.let { if (it < 0) ids.size else it }
                    }
                    loadedForChatId == chat.chatId -> loadedFromIdx
                    else -> ids.size
                }
                val plan0 = indexed?.plan ?: jumpPlan(ids, loadedFrom, msgId)
                when (val plan = plan0) {
                    JumpPlan.Gone -> {
                        releaseJumpGuards()
                        showToast(L.t("Message is no longer in this chat's history"))
                    }
                    JumpPlan.TooFar -> {
                        releaseJumpGuards()
                        showToast(L.t("Message is higher up in history — scroll up to load it"))
                    }
                    JumpPlan.Loaded -> if (chatMessages.any { it.id == msgId }) {
                        releaseJumpGuards()
                        landJump(msgId)
                    }
                    is JumpPlan.LoadFrom -> if (paged) {
                        val anchor = if (indexed != null) indexed.anchor else ids.getOrNull(loadedFrom)
                        val page = veltaCore.chatHistoryPage(id, chat.chatId, beforeId = anchor, limit = loadedFrom - plan.from)
                        if (page == null || !stillOn(id, chat.chatId)) return@launch
                        // hasNewer false = the anchor was deleted meanwhile (see loadPagedOlder).
                        val older = if (anchor == null || page.hasNewer) {
                            prependPaged(page) { releaseJumpGuards() }
                        } else {
                            releaseJumpGuards()
                            emptyList()
                        }
                        if (chatMessages.any { it.id == msgId }) {
                            landJump(msgId)
                        } else {
                            showToast(L.t("Message is higher up in history — scroll up to load it"))
                        }
                        watchDash(older, chat.chatId, chat.isGroup)
                        if (chat.isGroup) loadSenderNames(veltaCore, id, older)
                    } else {
                        val older = veltaCore.messages(id, ids.subList(plan.from, loadedFrom))
                        if (!stillOn(id, chat.chatId)) return@launch
                        val merged = (older.sortedWith(MESSAGE_CHRONO_ORDER) + chatMessages).distinctBy { it.id }
                        // The page sits entirely before the loaded window and
                        // both are time-ordered — sort the page, not the list (#507).
                        loadedForChatId = chat.chatId
                        loadedFromIdx = plan.from
                        hasMoreMessages = plan.from > 0
                        releaseJumpGuards()
                        pendingPrependCount = older.size
                        chatMessages = merged
                        if (chat.isGroup) loadSenderNames(veltaCore, id, older)
                        landJump(msgId)
                    }
                }
            } catch (t: Throwable) {
                releaseJumpGuards()
                if (stillOn(id, chat.chatId)) showToast(L.t("Couldn't load history: ") + (t.message ?: t.toString()), 4000)
            } finally {
                releaseJumpGuards()
            }
        }
    }

    private fun stillOn(id: Long, chatId: Long) = accountId == id && (screen as? Screen.Chat)?.chatId == chatId

    private class IndexedJump(val plan: JumpPlan, val loadedFrom: Int, val anchor: Long?)

    /** #1011: the jump plan from `get_chat_message_index` instead of the full
     *  id list. Null when the core lacks the op, or when the oldest loaded row
     *  was deleted meanwhile (the id list then finds the next live row). */
    private suspend fun indexedJump(veltaCore: VeltaCore, id: Long, chatId: Long, msgId: Long): IndexedJump? {
        val target = veltaCore.chatMessageIndex(id, chatId, msgId) ?: return null
        val idx = target.index ?: return IndexedJump(JumpPlan.Gone, 0, null)
        val oldest = chatMessages.firstOrNull()
        val loadedFrom: Int
        val anchor: Long?
        if (oldest == null) {
            loadedFrom = target.count
            anchor = null
        } else {
            val at = if (oldest.id == msgId) idx else veltaCore.chatMessageIndex(id, chatId, oldest.id)?.index ?: return null
            loadedFrom = at
            anchor = oldest.id
        }
        return IndexedJump(jumpPlanAt(idx, loadedFrom), loadedFrom, anchor)
    }

    // ---- Search in chat (stable app.js openChatSearch) ----
    var chatSearchOpen by mutableStateOf(false)
        private set
    var chatSearchQuery by mutableStateOf("")
        private set
    var chatSearchBusy by mutableStateOf(false)
        private set
    /** null = nothing searched yet (query too short). */
    var chatSearchHits by mutableStateOf<List<MessageObject>?>(null)
        private set
    var chatSearchError by mutableStateOf<String?>(null)
        private set
    private var searchJob: Job? = null
    private var searchSeq = 0

    /** Header search button, or a tapped #hashtag (prefilled). */
    fun openChatSearch(prefill: String = "") {
        if (screen !is Screen.Chat) return
        chatSearchOpen = true
        searchInChat(prefill)
    }

    fun closeChatSearch() {
        searchJob?.cancel()
        searchSeq++
        chatSearchOpen = false
        chatSearchQuery = ""
        chatSearchHits = null
        chatSearchError = null
        chatSearchBusy = false
    }

    /** Debounced like stable (250 ms); a newer keystroke owns the result. */
    fun searchInChat(raw: String) {
        chatSearchQuery = raw
        searchJob?.cancel()
        val seq = ++searchSeq
        chatSearchHits = null
        chatSearchError = null
        chatSearchBusy = false
        val q = searchQuery(raw) ?: return
        val chat = screen as? Screen.Chat ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        searchJob = scope.launch {
            delay(SEARCH_DEBOUNCE_MS)
            if (seq != searchSeq) return@launch
            chatSearchBusy = true
            try {
                val page = searchPage(veltaCore.searchMessages(id, q, chat.chatId))
                val byId = veltaCore.messages(id, page).associateBy { it.id }
                if (seq != searchSeq || !stillOn(id, chat.chatId)) return@launch
                chatSearchHits = page.mapNotNull { byId[it] }
            } catch (c: kotlinx.coroutines.CancellationException) {
                throw c
            } catch (t: Throwable) {
                if (seq == searchSeq) chatSearchError = t.message ?: t.toString()
            } finally {
                if (seq == searchSeq) chatSearchBusy = false
            }
        }
    }

    fun pickSearchHit(m: MessageObject) {
        closeChatSearch()
        jumpToMessage(m.id)
    }

    // ---- Appearance + language (#321 step 5). The web keeps these in
    // localStorage (dw-theme / velta-amoled / velta-accent / velta-lang);
    // KMP stores the SAME keys via the platform prefs seam. AMOLED is a
    // flag layered on dark (app.js applyTheme), never its own theme value.
    var themeChoice by mutableStateOf(
        when (platform.pref("dw-theme")) {
            "dark" -> VeltaThemeChoice.Dark
            "light" -> VeltaThemeChoice.Light
            "brutal" -> VeltaThemeChoice.Brutal
            else -> VeltaThemeChoice.Auto
        },
    )
        private set
    var amoled by mutableStateOf(platform.pref("velta-amoled") == "1")
        private set
    var accentHex by mutableStateOf(Accent.normHex(platform.pref("velta-accent")))
        private set
    var msgFont by mutableStateOf(clampMsgFont(platform.pref("velta-msg-font-size")))
        private set
    var bubbleRadius by mutableStateOf(storedBubbleRadius(platform.pref("velta-bubble-radius")))
        private set
    var hyphensOn by mutableStateOf(platform.pref("velta-hyphens") != "0")
        private set
    /** Web stores "1" or "0" (absent is off). Unlike hyphens, off is not key removal. */
    var glassComposer by mutableStateOf(platform.pref("velta-glass-composer") == "1")
        private set
    var lang by mutableStateOf(platform.pref("velta-lang")?.takeIf { it in L.LANGS.map { it.first } } ?: "en")
        private set
    var appIconChoice by mutableStateOf(AppIconChoice.fromPref(platform.pref(APP_ICON_PREF)))
        private set

    /** mentions.js notify gate. Absent key = on; "0" = off. */
    var mentionInMuted by mutableStateOf(platform.pref("velta-notify-muted-mentions") != "0")
        private set

    fun onSetMentionInMuted(on: Boolean) {
        mentionInMuted = on
        platform.setPref("velta-notify-muted-mentions", if (on) null else "0")
    }

    init {
        // The web applies the stored language before first paint (i18n.js);
        // the model construction is the KMP equivalent hook.
        L.lang = lang
        recognizedExtraHosts = extraInviteHosts.toSet()
        platform.applyAppIcon(appIconChoice.prefValue)
        scheduledBook.onChange = {
            scheduledDoc = it
            rearmScheduledAlarm()
        }
        scope.launch { runScheduler() }
    }

    fun onSetTheme(c: VeltaThemeChoice) {
        themeChoice = c
        platform.setPref("dw-theme", c.name.lowercase())
        // Stable: summary + toast share the string ("Theme: Dark").
        showToast(L.t(choiceSummary("Theme", themeLabel(c))))
    }

    /** Stable chat-appearance reset (ui.js `[data-ca-reset]`): clear the
     *  stored appearance keys, re-apply the defaults, toast. */
    fun resetChatAppearance() {
        msgFont = clampMsgFont(null as String?)
        bubbleRadius = storedBubbleRadius(null)
        hyphensOn = true
        glassComposer = false
        accentHex = null
        for (key in listOf("velta-msg-font-size", "velta-bubble-radius", "velta-hyphens", "velta-glass-composer", "velta-accent")) {
            platform.setPref(key, null)
        }
        showToast(L.t("Chat appearance reset"))
    }

    fun onSetAmoled(on: Boolean) {
        amoled = on
        platform.setPref("velta-amoled", if (on) "1" else null)
    }

    /** Web write(): null (stock accent) removes the key. */
    fun onSetAccent(hex: String?) {
        accentHex = Accent.normHex(hex)
        platform.setPref("velta-accent", accentHex)
    }

    fun onSetMsgFont(px: Float) {
        msgFont = clampMsgFont(px)
        platform.setPref("velta-msg-font-size", fontPrefValue(px))
    }

    fun onSetBubbleRadius(px: Int, themeRadiusPx: Int) {
        bubbleRadius = bubbleRadiusPref(px, themeRadiusPx)
        platform.setPref("velta-bubble-radius", bubbleRadius?.toString())
    }

    fun onSetHyphens(on: Boolean) {
        hyphensOn = on
        platform.setPref("velta-hyphens", if (on) null else "0")
    }

    fun onSetGlassComposer(on: Boolean) {
        glassComposer = on
        platform.setPref("velta-glass-composer", if (on) "1" else "0")
    }

    /** Web setLang: "en" is stored by REMOVING the key (i18n.js:30). */
    fun onSetLang(l: String) {
        if (l !in L.LANGS.map { it.first }) return
        lang = l
        L.lang = l
        platform.setPref("velta-lang", if (l == "en") null else l)
    }

    /** Default icon removes the pref key (same convention as English / stock accent). */
    fun onSetAppIcon(c: AppIconChoice) {
        if (c == appIconChoice) return
        appIconChoice = c
        platform.setPref(APP_ICON_PREF, if (c == AppIconChoice.Default) null else c.prefValue)
        platform.applyAppIcon(c.prefValue)
        // Posted notifications keep their posted icon until re-posted.
        notifier?.let {
            it.setMessageAlerts(notifyPrefs.sounds, notifyPrefs.vibration)
            it.refreshIcons()
        }
    }

    internal var storageMode by mutableStateOf(StorageMode.Standard)
        private set
    var storageLegacyBytes by mutableStateOf(-1L)
        private set
    var storageShowConvert by mutableStateOf(false)
        private set
    var storageShowOptIn by mutableStateOf(false)
        private set
    var storageShowDelete by mutableStateOf(false)
        private set
    var storageBusy by mutableStateOf(false)
        private set
    var storageCancelable by mutableStateOf(false)
        private set
    var storageProgress by mutableStateOf<String?>(null)
        private set
    var storageError by mutableStateOf<String?>(null)
        private set

    /** Convert is moving the accounts directory. Reconnect would start the wrong tree. */
    private var storageSwap = false
    private var storageCancel = false
    private var storageExportId: Long? = null
    private var storageBack: Screen = Screen.ChatList
    /** resumeSession must not leave Privacy & security after a convert. */
    private var stayOnStorage = false

    fun openStorage() {
        storageBack = when (val current = screen) {
            is Screen.Chat -> current
            Screen.ChatList -> Screen.ChatList
            else -> Screen.ChatList
        }
        storageError = null
        screen = Screen.Storage
        refreshStorage()
    }

    fun backFromStorage() {
        if (storageBusy) return
        val back = storageBack
        screen = if (back is Screen.Chat || back == Screen.ChatList) back else Screen.ChatList
    }

    fun cancelStorageConvert() {
        if (!storageCancelable) return
        storageCancel = true
        storageProgress = L.t("Cancelling… original profiles will remain untouched.")
        val id = storageExportId
        val veltaCore = core
        if (veltaCore != null && id != null) {
            scope.launch { runCatching { veltaCore.stopOngoingProcess(id) } }
        }
    }

    fun convertToStandardStorage() {
        if (storageBusy) return
        if (blockAccountOp()) return
        if (!platform.storageConvertSupported()) {
            storageError = L.t("Plaintext storage mode is retired — Velta keeps profiles encrypted.")
            return
        }
        val veltaCore = core ?: return
        storageBusy = true
        storageError = null
        storageCancel = false
        storageProgress = L.t("Starting non-destructive conversion…")
        scope.launch {
            var parked = false
            var stopped = false
            var committed = false
            /** Export-phase stopIo accounts: a cancelled or failed convert
             *  must put their mail IO back, or the profile stops polling. */
            val stoppedIo = mutableListOf<Long>()
            try {
                val ids = veltaCore.allAccountIds()
                val configured = ids.mapNotNull { id ->
                    val info = veltaCore.accountInfo(id)
                    if (info.configured) id to (info.addr ?: "") else null
                }
                if (configured.isEmpty()) error(L.t("No configured profile to convert."))
                platform.clearStorageStaging()
                val staging = platform.storageStagingDir() ?: error(L.t("This install cannot convert in place."))
                storageCancelable = true
                val tars = mutableListOf<Pair<String, String>>()
                for ((index, pair) in configured.withIndex()) {
                    if (storageCancel) error("cancelled")
                    val (id, addr) = pair
                    storageExportId = id
                    storageProgress = L.t("Exporting profile {n} of {total}").replace("{n}", (index + 1).toString()).replace("{total}", configured.size.toString())
                    runCatching { veltaCore.stopIo(id) }
                    stoppedIo += id
                    veltaCore.exportBackup(id, staging)
                    val tar = platform.takeNewestBackup(staging, index)
                        ?: error(L.t("Export produced no backup."))
                    tars += addr to tar
                }
                storageExportId = null
                storageCancelable = false
                if (storageCancel) error("cancelled")
                storageProgress = L.t("Switching to standard storage…")
                storageSwap = true
                connected = false
                platform.holdStorageRecovery(true)
                stopLoopQuiet()
                stopDashQuiet()
                runCatching { core?.raw?.close() }
                core = null
                transport = null
                platform.stopRpcServer()
                platform.dropDek()
                stopped = true
                var parkedOk = false
                var tries = 0
                while (tries < 20 && !parkedOk) {
                    if (platform.parkAccountsForConvert()) parkedOk = true
                    else {
                        tries++
                        delay(100)
                    }
                }
                if (!parkedOk) error(L.t("Could not move the encrypted profiles aside."))
                parked = true
                val spawned = platform.spawnRpcServerWithKey(platform.accountsDir(), "")
                    ?: error(L.t("Could not start standard storage."))
                val fresh = attachCore(spawned)
                connected = true
                for ((addr, path) in tars) {
                    val newId = fresh.addAccount()
                    fresh.importBackup(newId, path)
                    val info = fresh.accountInfo(newId)
                    if (!info.configured || !importedAddrMatches(addr, info.addr)) {
                        error(L.t("Imported profile does not match the backup."))
                    }
                }
                if (!platform.writeStorageMode(STORAGE_MODE_STANDARD)) {
                    error(L.t("Could not record standard storage."))
                }
                committed = true
                if (!platform.archiveParkedAccounts()) {
                    storageError = L.t("Converted. Restart Velta to finish saving the old encrypted profiles.")
                }
                platform.clearStorageStaging()
                platform.holdStorageRecovery(false)
                storageSwap = false
                stayOnStorage = true
                resumeSession(fresh)
                stayOnStorage = false
                storageBack = Screen.ChatList
                refreshStorage()
                storageProgress = null
                showToast(
                    L.t("Converted {count} profile(s) to upstream-compatible storage. Your old encrypted profiles were preserved until you delete them.")
                        .replace("{count}", tars.size.toString()),
                    8000,
                )
            } catch (c: CancellationException) {
                if (parked && !committed) {
                    runCatching { core?.raw?.close() }
                    platform.stopRpcServer()
                    platform.restoreParkedAccounts()
                } else if (!stopped) {
                    restartExportIo(veltaCore, stoppedIo)
                }
                throw c
            } catch (t: Throwable) {
                storageProgress = null
                if (storageCancel && !parked) {
                    storageError = null
                    showToast(L.t("Cancelling… original profiles will remain untouched."))
                } else if (storageError == null) {
                    val detail = t.message ?: L.t("Conversion failed.")
                    storageError = if (committed) detail else L.t("{detail} The encrypted profiles were kept.").replace("{detail}", detail)
                    showToast(storageError ?: detail, 8000)
                } else {
                    showToast(storageError ?: L.t("Conversion failed."), 8000)
                }
                if (committed) {
                    // Marker is already standard. A failed resume must not roll the new tree back.
                    storageSwap = false
                    platform.holdStorageRecovery(false)
                    val live = core
                    if (live != null) {
                        stayOnStorage = true
                        runCatching { resumeSession(live) }
                        stayOnStorage = false
                        storageBack = Screen.ChatList
                    }
                    refreshStorage()
                } else if (parked && !committed) {
                    recoverEncryptedProfiles()
                } else if (stopped && !committed) {
                    storageSwap = false
                    platform.holdStorageRecovery(false)
                    restartCoreAfterStorage(keyless = false)
                } else {
                    // Export-phase failure or cancel: the core never closed,
                    // but the per-account mail IO it stopped stays stopped.
                    restartExportIo(veltaCore, stoppedIo)
                }
            } finally {
                storageBusy = false
                storageCancelable = false
                storageExportId = null
                storageSwap = false
                stayOnStorage = false
                platform.holdStorageRecovery(false)
            }
        }
    }

    fun switchToEncryptedStorage() {
        if (storageBusy) return
        if (blockAccountOp()) return
        if (!platform.storageOptInSupported()) return
        if (!platform.writeStorageMode(STORAGE_MODE_ENCRYPTED)) {
            storageError = L.t("Could not switch storage mode.")
            return
        }
        storageError = null
        shutdownCore()
        connect()
        refreshStorage()
        showToast(L.t("Switched to Velta-only encrypted storage."))
    }

    fun deleteLegacyEncryptedProfiles() {
        if (storageBusy) return
        if (blockAccountOp()) return
        storageBusy = true
        scope.launch {
            // Recursive size and delete: GBs of files, never the UI thread.
            val before = withContext(Dispatchers.IO) { platform.storageLegacyBytes() }
            if (before < 0) {
                storageBusy = false
                return@launch
            }
            val deleted = withContext(Dispatchers.IO) { platform.deleteLegacyEncrypted() }
            storageBusy = false
            if (!deleted) {
                storageError = L.t("Could not delete the old encrypted profiles.")
                return@launch
            }
            storageError = null
            refreshStorage()
            showToast(
                L.t("Deleted old encrypted profiles ({size} freed).")
                    .replace("{size}", formatStorageBytes(before)),
                6000,
            )
        }
    }

    private fun refreshStorage() {
        val mode = resolvedStorageMode(
            parseStorageMode(platform.readStorageMode()),
            platform.storeSealing(),
        )
        storageMode = mode
        scope.launch {
            storageLegacyBytes = withContext(Dispatchers.IO) { platform.storageLegacyBytes() }
            val legacy = storageLegacyBytes >= 0
            storageShowConvert = showStorageConvert(mode, legacy, platform.storageConvertSupported())
            storageShowOptIn = showStorageOptIn(mode, platform.storageOptInSupported())
            storageShowDelete = showStorageDelete(legacy)
        }
    }

    /** A cancelled or failed export left mail IO stopped on the still-live
     *  core; without this the affected profiles stop polling until restart. */
    private suspend fun restartExportIo(veltaCore: VeltaCore, ids: List<Long>) {
        for (id in ids) startMailIoQuiet(veltaCore, id, "startIo after convert failed")
    }

    private suspend fun recoverEncryptedProfiles() {
        runCatching { core?.raw?.close() }
        core = null
        transport = null
        connected = false
        platform.stopRpcServer()
        platform.restoreParkedAccounts()
        platform.holdStorageRecovery(false)
        storageSwap = false
        restartCoreAfterStorage(keyless = false)
    }

    private suspend fun restartCoreAfterStorage(keyless: Boolean) {
        runCatching { core?.raw?.close() }
        core = null
        transport = null
        connected = false
        platform.stopRpcServer()
        if (!keyless) platform.dropDek()
        val dir = platform.accountsDir()
        val spawned = if (keyless) {
            platform.spawnRpcServerWithKey(dir, "")
        } else {
            platform.spawnRpcServer(dir)
        }
        if (spawned == null) {
            status = platform.connectHint()
            return
        }
        val veltaCore = attachCore(spawned)
        connected = true
        locked = false
        platform.setNativeAppLocked(false)
        stayOnStorage = true
        runCatching { resumeSession(veltaCore) }
        stayOnStorage = false
        refreshStorage()
    }

    fun openSettings() {
        screen = Screen.Settings
        refreshPush()
    }

    fun backFromSettings() {
        screen = Screen.ChatList
    }

    private val memberLoadLock = Any()
    private val dirtyMemberChats = mutableSetOf<Long>()
    private var memberLoadJob: Job? = null
    private var memberLoadGen = 0L

    private fun loadChatMembers(chatId: Long) {
        if (core == null || accountId == null) return
        synchronized(memberLoadLock) {
            dirtyMemberChats += chatId
            if (memberLoadJob == null) {
                val gen = ++memberLoadGen
                val job = scope.launch(start = CoroutineStart.LAZY) { drainMemberLoads(gen) }
                memberLoadJob = job
                job.start()
            }
        }
    }

    private suspend fun drainMemberLoads(gen: Long) {
        chatMembersLoading = true
        try {
            while (true) {
                val next = synchronized(memberLoadLock) {
                    dirtyMemberChats.firstOrNull()?.also { dirtyMemberChats.remove(it) }
                } ?: break
                loadChatMembersNow(next)
            }
        } finally {
            synchronized(memberLoadLock) {
                if (memberLoadGen == gen) {
                    memberLoadJob = null
                    chatMembersLoading = false
                }
            }
        }
    }

    private suspend fun loadChatMembersNow(chatId: Long) {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        try {
            val members = veltaCore.chatContactIds(id, chatId).filter { it > 9L || it == 1L }.mapNotNull { cid ->
                val c = runCatching { veltaCore.contact(id, cid) }.getOrNull() ?: return@mapNotNull null
                val name = contactDisplayName(c).ifBlank { return@mapNotNull null }
                val fpr = runCatching {
                    identityFingerprintFromEncrInfo(veltaCore.contactEncryptionInfo(id, cid) ?: "")
                }.getOrNull()
                MentionMember(cid, name, fprCode(fpr), c.color, c.profileImage, fpr)
            }
            if (accountId == id) chatMembers = chatMembers + (chatId to members)
        } catch (t: CancellationException) {
            throw t
        } catch (t: Throwable) {
            println("velta-kmp: chat members for $chatId failed: $t")
        }
    }

    /** Sticker packs, fetched once per profile on first composer open. */
    /** Every picker open. A session cache hid stickers saved on another device. */
    fun loadStickers() {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        scope.launch {
            try {
                val packs = veltaCore.getStickers(id)
                if (accountId == id) stickerPacks = packs
            } catch (t: Throwable) {
                println("velta-kmp: stickers failed: $t")
            }
        }
    }

    /** send_msg viewtype Sticker, same as stable. send_sticker cannot carry a quote. */
    fun sendSticker(path: String) {
        val veltaCore = core
        val id = accountId
        val chat = screen as? Screen.Chat ?: return
        if (veltaCore == null || id == null) return
        val (quote, prefix) = quoteAndRelock()
        scope.launch {
            try {
                veltaCore.sendMessage(id, chat.chatId, prefix, "Sticker", path, quotedMessageId = quote)
                loadMessages(chat.chatId, chat.isGroup, followBottom = true)
                unarchiveAfterSend(veltaCore, id, chat.chatId)
            } catch (t: Throwable) {
                sendError = t.message ?: t.toString()
            }
        }
    }

    // ---- Chat paging (#223) ----
    // Load the LAST messagePageSize messages on open; scrolling near the top
    // fetches the page before the loaded window (loadOlderMessages). A reload
    // preserves an older window the user already pulled in.
    private var loadedForChatId: Long? = null
    private var loadedFromIdx = 0
    internal var loadingOlder = false
    /** The oldest loaded row, set when this chat's window came from
     * get_chat_history_page (#799). Core answers an id it no longer has with
     * the newest page, so a deleted anchor must be replaced. */
    private var pagedOldestId: Long? = null
    var hasMoreMessages by mutableStateOf(false)
        private set

    /** Rows the last loadOlderMessages PREPENDED — the chat screen uses it to
     * keep the viewport anchored; reset by the UI once consumed. */
    var pendingPrependCount by mutableStateOf(0)

    private fun loadMessages(
        chatId: Long,
        isGroup: Boolean = false,
        opening: Boolean = false,
        anchor: OpenScroll = OpenScroll.Bottom,
        followBottom: Boolean = false,
    ) {
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null) return
        chatLoadJob?.cancel() // #507: a slow earlier load must not overwrite a newer one
        chatLoadJob = scope.launch {
            chatLoading = true
            try {
                val anchorId = (anchor as? OpenScroll.Unread)?.msgId
                // Same chat, already paged, no unread anchor: keep the pulled-in
                // suffix (re-open and event reload). An unread open replaces it.
                if (pagedOldestId != null && loadedForChatId == chatId && anchorId == null) {
                    reloadPaged(veltaCore, id, chatId, isGroup, followBottom, opening)
                    return@launch
                }
                if ((opening || loadedForChatId != chatId) &&
                    openPaged(veltaCore, id, chatId, isGroup, opening, anchorId, anchor, followBottom)
                ) {
                    return@launch
                }
                pagedOldestId = null
                val ids = veltaCore.messageIds(id, chatId).sorted()
                // Preserve history the user already pulled in for THIS chat;
                // fresh opens get the newest window.
                val base = if (loadedForChatId == chatId && loadedFromIdx in 1..ids.size) {
                    loadedFromIdx
                } else {
                    (ids.size - MESSAGE_PAGE_SIZE).coerceAtLeast(0)
                }
                val from = if (opening) minOf(base, openWindowFrom(ids, MESSAGE_PAGE_SIZE, anchorId)) else base
                if (opening && (screen as? Screen.Chat)?.chatId != chatId) return@launch
                loadedForChatId = chatId
                loadedFromIdx = from
                val messages = veltaCore.messages(id, ids.drop(from))
                val sorted = messages.sortedWith(MESSAGE_CHRONO_ORDER)
                if (opening) {
                    if ((screen as? Screen.Chat)?.chatId != chatId) return@launch
                    val loadedAnchor = anchorId?.takeIf { a -> sorted.any { it.id == a } }
                    val line = unreadLineId(loadedAnchor, sorted.filter { isUnseenIncoming(it) }.map { it.id })
                    unreadLineId = line
                    openScroll = if (anchor is OpenScroll.Unread && line != null) OpenScroll.Unread(line) else OpenScroll.Bottom
                }
                hasMoreMessages = from > 0
                chatLoading = false
                chatMessages = sorted
                for (m in sorted) noteBotContact(m.sender)
                watchDash(sorted, chatId, isGroup)
                if (followBottom && !opening && (screen as? Screen.Chat)?.chatId == chatId) {
                    openScroll = OpenScroll.Bottom
                }
                val parent = threadParentId
                if (parent != null && sorted.none { it.id == parent }) closeThread()
                refreshReplyCounts(chatId)
                if (isGroup) loadSenderNames(veltaCore, id, messages)
            } catch (t: Throwable) {
                println("velta-kmp: loadMessages failed: $t")
            } finally {
                chatLoading = false
            }
        }
    }

    /** Fetches the page BEFORE the loaded window and prepends it. Called by
     * the chat screen when the user scrolls near the older end. */
    fun loadOlderMessages() {
        val current = screen as? Screen.Chat ?: return
        val veltaCore = core
        val id = accountId
        if (veltaCore == null || id == null || !hasMoreMessages || loadingOlder || chatLoading) return
        loadingOlder = true
        scope.launch {
            try {
                val oldest = pagedOldestId
                if (oldest != null) {
                    loadPagedOlder(veltaCore, id, current.chatId, current.isGroup, oldest)
                    return@launch
                }
                val ids = veltaCore.messageIds(id, current.chatId).sorted()
                if (!stillOn(id, current.chatId)) return@launch
                val listChanged = ids.size <= loadedFromIdx
                if (listChanged) return@launch
                val from = (loadedFromIdx - MESSAGE_PAGE_SIZE).coerceAtLeast(0)
                val older = veltaCore.messages(id, ids.subList(from, loadedFromIdx))
                if (!stillOn(id, current.chatId)) return@launch
                loadedFromIdx = from
                hasMoreMessages = from > 0
                loadingOlder = false
                // The guard drops before pendingPrependCount shows, so a scroll
                // can start the next page while this one is not prepended yet.
                // Merge under the prepend lock and skip rows already there, so
                // whichever page lands second keeps the other's rows (#511).
                val sortedOlder = older.sortedWith(MESSAGE_CHRONO_ORDER)
                synchronized(prependLock) {
                    if (!stillOn(id, current.chatId)) return@synchronized
                    val loadedIds = chatMessages.mapTo(HashSet()) { it.id }
                    val fresh = sortedOlder.filter { it.id !in loadedIds }
                    // Page-before-window prepend: sort the page only (#507).
                    if (fresh.isNotEmpty()) {
                        // A later (even older) page may already sit in front:
                        // insert before the first row newer than this page.
                        val current = chatMessages
                        val newest = fresh.last()
                        fun key(m: MessageObject) = m.sortTimestamp ?: m.timestamp
                        var at = current.indexOfFirst {
                            key(it) > key(newest) || (key(it) == key(newest) && it.id > newest.id)
                        }
                        if (at < 0) {
                            val last = current.lastOrNull()
                            at = if (last != null && (key(newest) > key(last) || (key(newest) == key(last) && newest.id > last.id))) current.size else 0
                        }
                        // Only rows inserted at index 0 shift the visible index
                        // by their count; an empty page leaves any pending
                        // count from an earlier prepend for the UI to consume.
                        if (at == 0) pendingPrependCount += fresh.size
                        chatMessages = current.subList(0, at) + fresh + current.subList(at, current.size)
                    }
                }
                if (!stillOn(id, current.chatId)) return@launch
                watchDash(older, current.chatId, current.isGroup)
                if (current.isGroup) loadSenderNames(veltaCore, id, older)
            } catch (t: Throwable) {
                println("velta-kmp: loadOlderMessages failed: $t")
            } finally {
                loadingOlder = false
            }
        }
    }

    /** #799 open. False → this core has no history page; the id-list path runs. */
    private suspend fun openPaged(
        veltaCore: VeltaCore,
        id: Long,
        chatId: Long,
        isGroup: Boolean,
        opening: Boolean,
        anchorId: Long?,
        anchor: OpenScroll,
        followBottom: Boolean,
    ): Boolean {
        val near = if (anchorId == null) MESSAGE_PAGE_SIZE else MESSAGE_PAGE_SIZE + OPEN_CONTEXT_ABOVE
        val first = veltaCore.chatHistoryPage(id, chatId, limit = near) ?: return false
        var rows = first.messages
        var hasOlder = first.hasOlder
        // The first unread row is further up: page back to it and the rows
        // above it, keeping what is loaded, up to JUMP_MAX_MESSAGES rows.
        while (anchorId != null && hasOlder && rows.isNotEmpty() && rows.size < JUMP_MAX_MESSAGES) {
            val at = rows.indexOfFirst { it.id == anchorId }
            if (at >= OPEN_CONTEXT_ABOVE) break
            val want = if (at < 0) MESSAGE_PAGE_SIZE else OPEN_CONTEXT_ABOVE - at
            val page = veltaCore.chatHistoryPage(
                id, chatId, beforeId = rows.first().id, limit = minOf(want, JUMP_MAX_MESSAGES - rows.size),
            ) ?: return false
            if (!stillOn(id, chatId)) return true
            if (page.messages.isEmpty()) break // no readable row: the same request would repeat
            if (page.hasNewer) {
                rows = page.messages + rows
                hasOlder = page.hasOlder
            } else {
                // The oldest row was deleted meanwhile (see loadPagedOlder).
                rows = rows.drop(1)
            }
        }
        if ((screen as? Screen.Chat)?.chatId != chatId) return true
        val sorted = rows.sortedWith(MESSAGE_CHRONO_ORDER)
        val fetchedIds = sorted.map { it.id }
        val shown = if (anchorId != null && fetchedIds.none { it == anchorId } && hasOlder) sorted
        else sorted.drop(openWindowFrom(fetchedIds, MESSAGE_PAGE_SIZE, anchorId))
        loadedForChatId = chatId
        loadedFromIdx = 0
        pagedOldestId = shown.firstOrNull()?.id
        if (opening) {
            if ((screen as? Screen.Chat)?.chatId != chatId) return true
            val loadedAnchor = anchorId?.takeIf { a -> shown.any { it.id == a } }
            val line = unreadLineId(loadedAnchor, shown.filter { isUnseenIncoming(it) }.map { it.id })
            unreadLineId = line
            openScroll = if (anchor is OpenScroll.Unread && line != null) OpenScroll.Unread(line) else OpenScroll.Bottom
        }
        hasMoreMessages = hasOlder || shown.size < sorted.size
        chatLoading = false
        chatMessages = shown
        for (m in shown) noteBotContact(m.sender)
        watchDash(shown, chatId, isGroup)
        if (followBottom && !opening && (screen as? Screen.Chat)?.chatId == chatId) {
            openScroll = OpenScroll.Bottom
        }
        val parent = threadParentId
        if (parent != null && shown.none { it.id == parent }) closeThread()
        refreshReplyCounts(chatId)
        if (isGroup) loadSenderNames(veltaCore, id, shown)
        return true
    }

    /** #799 reload of a paged suffix: from the oldest loaded row through the tail.
     * One history fetch is JUMP_MAX_MESSAGES-capped, so a suffix window further
     * than the cap from the newest row cannot reach the tail in one go — the
     * windows are chained instead (each from_id at the previous window's
     * newest row, deduped) until a page reports no rows above it. The old
     * id-list path fetched the whole suffix uncapped and never dropped a
     * middle window; chaining keeps that no-hole shape within the per-fetch cap. */
    private suspend fun reloadPaged(
        veltaCore: VeltaCore,
        id: Long,
        chatId: Long,
        isGroup: Boolean,
        followBottom: Boolean,
        opening: Boolean,
    ) {
        var oldest = pagedOldestId ?: return
        val loaded = mutableListOf<MessageObject>()
        val seen = HashSet<Long>()
        var hasOlder = false
        var cursor = oldest
        while (true) {
            val page = veltaCore.chatHistoryPage(id, chatId, fromId = cursor, limit = JUMP_MAX_MESSAGES) ?: return
            // The anchor row was deleted and core sent the newest page instead:
            // start over at the oldest row that is left, or the window would
            // jump to the newest JUMP_MAX_MESSAGES.
            if (cursor == oldest && page.messages.none { it.id == oldest }) {
                val live = livePagedAnchor(veltaCore, id, chatId)
                if (live != null && live != oldest) {
                    oldest = live
                    cursor = live
                    continue
                }
            }
            for (m in page.messages) if (seen.add(m.id)) loaded.add(m)
            // Only the FIRST page anchors at the loaded oldest row — its
            // hasOlder is the "rows below the pulled-in window" flag that
            // drives hasMoreMessages; every later page's anchor sits above it.
            if (cursor == oldest) hasOlder = page.hasOlder
            if (!page.hasNewer || page.messages.isEmpty()) break
            // Core's from_id is the INCLUSIVE suffix at that row: the next
            // window re-reports the previous window's newest row, deduped
            // above, and history_from returns ids in ascending chat order.
            cursor = page.messages.last().id
        }
        val sorted = loaded.sortedWith(MESSAGE_CHRONO_ORDER)
        if ((screen as? Screen.Chat)?.chatId != chatId) return
        pagedOldestId = sorted.firstOrNull()?.id
        if (opening) openScroll = OpenScroll.Bottom
        hasMoreMessages = hasOlder
        chatLoading = false
        chatMessages = sorted
        for (m in sorted) noteBotContact(m.sender)
        watchDash(sorted, chatId, isGroup)
        if (followBottom && (screen as? Screen.Chat)?.chatId == chatId) openScroll = OpenScroll.Bottom
        val parent = threadParentId
        if (parent != null && sorted.none { it.id == parent }) closeThread()
        refreshReplyCounts(chatId)
        if (isGroup) loadSenderNames(veltaCore, id, sorted)
    }

    /** #799 page strictly before [oldest]. */
    private suspend fun loadPagedOlder(
        veltaCore: VeltaCore,
        id: Long,
        chatId: Long,
        isGroup: Boolean,
        oldest: Long,
    ) {
        var page = veltaCore.chatHistoryPage(id, chatId, beforeId = oldest, limit = MESSAGE_PAGE_SIZE) ?: return
        if (!stillOn(id, chatId)) return
        // A page before a row always has newer rows. Without them core did not
        // find [oldest] (deleted, the event is still on its way) and sent the
        // newest page: ask again from the oldest row that is left.
        if (!page.hasNewer && chatMessages.isNotEmpty()) {
            val live = livePagedAnchor(veltaCore, id, chatId) ?: return
            if (!stillOn(id, chatId)) return
            page = veltaCore.chatHistoryPage(id, chatId, beforeId = live, limit = MESSAGE_PAGE_SIZE) ?: return
            if (!page.hasNewer || !stillOn(id, chatId)) return
        }
        if (!stillOn(id, chatId)) return
        val older = prependPaged(page) { loadingOlder = false }
        if (!stillOn(id, chatId)) return
        watchDash(older, chatId, isGroup)
        if (isGroup) loadSenderNames(veltaCore, id, older)
    }

    /** The oldest loaded row the chat still has; null when none is left. */
    private suspend fun livePagedAnchor(veltaCore: VeltaCore, id: Long, chatId: Long): Long? {
        val ids = veltaCore.messageIds(id, chatId).toHashSet()
        if (!stillOn(id, chatId)) return null
        return chatMessages.firstOrNull { it.id in ids }?.id
    }

    private val prependLock = Any()

    /** Puts [page] in front of the paged window and returns the rows it added.
     * Rows a concurrent load (jump / scroll) already added are skipped: a
     * repeated id is a repeated LazyColumn key, which throws. The model runs
     * on a thread pool, so the check and the write share a lock. [release]
     * drops the caller's guard: after the anchor moved, before the rows show
     * (#511). */
    private fun prependPaged(page: ChatHistoryPage, release: () -> Unit): List<MessageObject> =
        synchronized(prependLock) {
            val loadedIds = chatMessages.mapTo(HashSet()) { it.id }
            val older = page.messages.filter { it.id !in loadedIds }.sortedWith(MESSAGE_CHRONO_ORDER)
            // A page that adds nothing says nothing about the rows above the
            // window, unless it is empty: then there are none.
            if (older.isNotEmpty() || page.messages.isEmpty()) hasMoreMessages = page.hasOlder
            older.firstOrNull()?.let { pagedOldestId = it.id }
            release()
            if (older.isNotEmpty()) {
                pendingPrependCount = older.size
                chatMessages = older + chatMessages
            }
            older
        }

    private suspend fun loadSenderNames(veltaCore: VeltaCore, accountId: Long, messages: List<MessageObject>) {
        // MERGE into the known map: the paging prepend passes only the older
        // page, and a replace would drop every sender already resolved.
        // The message payload already carries sender; contact() is only the
        // fallback when that object was omitted.
        val names = senderNames.toMutableMap()
        for (fromId in messages.map { it.fromId }.distinct()) {
            if (fromId <= 1L) continue // 0/1: special (self/system)
            val contact = messages.firstNotNullOfOrNull { if (it.fromId == fromId) it.sender else null }
                ?: runCatching { veltaCore.contact(accountId, fromId) }.getOrNull()
                ?: continue
            val face = senderFace(contact, null, null, "", names[fromId])
            if (face.name.isEmpty()) continue
            names[fromId] = face
        }
        senderNames = names
    }

    // ---- Reload coalescing ----
    // Message events arrive in bursts (sync fetches several messages at once);
    // reloading the full list / chat per event is the #294 shape. Mark dirty
    // instead and flush once, 200 ms after the last burst started.
    private val reloadLock = Any()
    private val dirtyChatIds = HashSet<Long>()
    private val dirtyMsgIds = HashMap<Long, MutableSet<Long>>()
    private var dirtyAllChats = false
    private var dirtyList = false
    private var dirtyHead = false
    /** #1011: chat-list rows the core named (ChatlistItemChanged with a chat,
     *  or a message event's chat) — refreshed without the whole list. */
    private val dirtyListIds = HashSet<Long>()
    /** #1011: the chat-list order may have changed (ChatlistChanged). */
    private var dirtyListOrder = false
    private var reloadJob: Job? = null

    /** #507: Android onStop pauses UI reloads (desktop never sets this);
     * dirt is dropped and replayed as ONE reload on the next onStart. */
    private var uiReloadsPaused = false
    private var reloadWhileHidden = false

    /** [chatId] null = every chat (core uses 0 / absent for "many"). */
    private fun scheduleChatReload(chatId: Long?, listOnly: Boolean = false, head: Boolean = false) {
        synchronized(reloadLock) {
            when {
                listOnly -> dirtyList = true
                chatId == null -> dirtyAllChats = true
                else -> dirtyChatIds += chatId
            }
            if (head) dirtyHead = true
            if (reloadJob == null) {
                reloadJob = scope.launch { flushReloads() }
            }
        }
    }

    /** #1011: refresh named chat-list rows, or re-read the order (ChatlistChanged). */
    private fun scheduleChatListRowsRefresh(chatId: Long? = null, order: Boolean = false) {
        synchronized(reloadLock) {
            if (chatId != null) dirtyListIds += chatId
            if (order) dirtyListOrder = true
            if (reloadJob == null) {
                reloadJob = scope.launch { flushReloads() }
            }
        }
    }

    /** #507: a single-message event refetches just that message instead of
     * the whole loaded window. Falls back to a full reload without ids. */
    private fun scheduleMsgUpdate(chatId: Long?, msgId: Long?) {
        if (chatId == null || msgId == null || msgId <= 0L) {
            scheduleChatReload(chatId)
            return
        }
        synchronized(reloadLock) {
            if (chatId !in dirtyChatIds && !dirtyAllChats) {
                dirtyMsgIds.getOrPut(chatId) { HashSet() } += msgId
            }
            if (reloadJob == null) {
                reloadJob = scope.launch { flushReloads() }
            }
        }
    }

    private suspend fun flushReloads() {
        delay(200)
        val snapshot = synchronized(reloadLock) {
            val s = ReloadSnapshot(
                dirtyChatIds.toSet(),
                dirtyMsgIds.mapValues { it.value.toSet() },
                dirtyAllChats,
                dirtyList,
                dirtyHead,
                dirtyListIds.toSet(),
                dirtyListOrder,
            )
            dirtyChatIds.clear()
            dirtyMsgIds.clear()
            dirtyAllChats = false
            dirtyList = false
            dirtyHead = false
            dirtyListIds.clear()
            dirtyListOrder = false
            reloadJob = null
            s
        }
        if (uiReloadsPaused) {
            synchronized(reloadLock) { reloadWhileHidden = true }
            return
        }
        when (val current = screen) {
            is Screen.Chat -> {
                val targeted = snapshot.msgs[current.chatId].orEmpty()
                when {
                    snapshot.all || current.chatId in snapshot.ids ->
                        loadMessages(current.chatId, current.isGroup)
                    targeted.isNotEmpty() ->
                        applyMessageUpdates(current.chatId, current.isGroup, targeted)
                }
                if (snapshot.head) refreshOpenChatHead(current)
            }
            Screen.ChatList -> when {
                snapshot.all || snapshot.list -> loadChats()
                snapshot.listOrder || snapshot.listIds.isNotEmpty() ||
                    snapshot.ids.isNotEmpty() || snapshot.msgs.isNotEmpty() ->
                    refreshChatListRows(snapshot.listIds + snapshot.ids + snapshot.msgs.keys, snapshot.listOrder)
            }
            else -> {}
        }
    }

    /**
     * #1011: dirty-id chat list refresh (web `incrementalChatList`). Re-reads
     * the order (`get_chatlist_entries`, ids only) when it may have changed,
     * and full items only for the named chats and chats new to the list.
     * Falls back to the full load when the list was never loaded.
     */
    private suspend fun refreshChatListRows(changed: Set<Long>, order: Boolean) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (chats.isEmpty()) {
            loadChats()
            return
        }
        try {
            val entries = if (order) veltaCore.chatlistEntries(id) else null
            if (accountId != id) return
            val known = chats.mapTo(HashSet()) { it.id }
            val need = LinkedHashSet<Long>()
            for (c in changed) if (entries == null || c in entries) need += c
            if (entries != null) for (e in entries) if (e !in known) need += e
            val fetched = if (need.isEmpty()) emptyList() else veltaCore.chatlistItems(id, need.toList())
            if (accountId != id) return
            val byId = chats.associateByTo(LinkedHashMap()) { it.id }
            val got = fetched.mapTo(HashSet()) { it.id }
            // A named chat the core no longer returns as an item is gone.
            for (c in need) if (c !in got) byId.remove(c)
            for (item in fetched) {
                if (item.isArchived) byId.remove(item.id) else byId[item.id] = item
            }
            val rows = if (entries != null) {
                val listed = entries.toHashSet()
                byId.values.filter { it.id in listed }
            } else {
                byId.values.toList()
            }
            chats = rows.sortedWith(
                compareByDescending<ChatListItem> { it.isPinned }
                    .thenByDescending { it.lastUpdated ?: 0L },
            )
            applyBotNames()
            ensureContactBots()
            scope.launch { loadIdentities(id, chats) }
            if (order) loadArchivedChats()
        } catch (t: kotlinx.coroutines.CancellationException) {
            throw t
        } catch (t: Throwable) {
            println("velta-kmp: chat list rows failed: $t")
            loadChats()
        }
    }

    /** The last window load or targeted update — a newer one cancels it so a
     * slow response can never overwrite fresher rows (#507). */
    private var chatLoadJob: Job? = null

    /**
     * #507: swap the event-named messages into the loaded window instead of
     * refetching it (a reaction after paging back 5 pages refetched ~1,000
     * messages). Requested ids missing from the response were deleted → the
     * row drops out; ids past the window's newest message append (the window
     * always ends at the newest message); ids in an unloaded older gap wait
     * for paging.
     */
    private fun applyMessageUpdates(chatId: Long, isGroup: Boolean, msgIds: Set<Long>) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        chatLoadJob?.cancel()
        chatLoadJob = scope.launch {
            try {
                if ((screen as? Screen.Chat)?.chatId != chatId) return@launch
                val fetched = veltaCore.messages(id, msgIds.toList())
                if ((screen as? Screen.Chat)?.chatId != chatId) return@launch
                for (m in fetched) noteBotContact(m.sender)
                val loaded = chatMessages
                val touchesWindow = loaded.any { it.id in msgIds }
                val loadedIds = loaded.mapTo(HashSet()) { it.id }
                val oldestLoaded = loaded.firstOrNull()
                // Hidden reaction and edit mails come back from get_messages by id
                // and are absent from get_message_ids. Ask for the id list only
                // when a fetched row is new to the window and not older than the
                // unloaded paging boundary.
                val needsVisibility = fetched.any { m ->
                    m.id !in loadedIds &&
                        !(hasMoreMessages && oldestLoaded != null && MESSAGE_CHRONO_ORDER.compare(m, oldestLoaded) < 0)
                }
                val visible = if (needsVisibility) {
                    veltaCore.messageIds(id, chatId).toSet()
                } else {
                    emptySet()
                }
                val (merged, appended) = mergeLiveMessageUpdates(
                    loaded = loaded,
                    requestedIds = msgIds,
                    fetched = fetched,
                    visibleIds = visible,
                    hasMoreMessages = hasMoreMessages,
                )
                if (!touchesWindow && appended.isEmpty()) return@launch
                chatMessages = merged
                // The oldest row may be the one that went: move the paging anchor.
                if (pagedOldestId != null) chatMessages.firstOrNull()?.let { pagedOldestId = it.id }
                watchDash(chatMessages, chatId, isGroup)
                if (appended.isNotEmpty()) {
                    if (isGroup) loadSenderNames(veltaCore, id, appended)
                    refreshReplyCounts(chatId)
                }
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (t: Throwable) {
                println("velta-kmp: applyMessageUpdates failed: $t")
            }
        }
    }

    private data class ReloadSnapshot(
        val ids: Set<Long>,
        val msgs: Map<Long, Set<Long>>,
        val all: Boolean,
        val list: Boolean,
        val head: Boolean,
        val listIds: Set<Long> = emptySet(),
        val listOrder: Boolean = false,
    )

    /** Name/avatar/member changes of the open chat: re-read its list item. */
    private suspend fun refreshOpenChatHead(current: Screen.Chat) {
        val veltaCore = core ?: return
        val id = accountId ?: return
        val item = runCatching { veltaCore.chatlistItems(id, listOf(current.chatId)).firstOrNull() }
            .getOrNull() ?: return
        if ((screen as? Screen.Chat)?.chatId != current.chatId) return
        // Core's item name stays on a local rename. The override is the live one.
        val live = if (!current.isGroup) botLiveName(item.dmChatContact) ?: item.name else item.name
        if (live != current.title) screen = current.copy(title = live)
        loadChatHead(item)
    }

    /**
     * Live updates (#334). Events carry the ACCOUNT in `contextId`: only the
     * account on screen reloads UI; every account notifies. chatId 0/absent
     * means "many chats".
     */
    internal suspend fun handleEvent(event: CoreEvent) {
        coreEventDiagnostic(event)?.let { (level, message) -> appendDiagnosticLine(level, message) }
        val eventAccount = event.accountId ?: accountId
        val forCurrent = eventAccount == accountId
        val chatId = event.chatId()?.takeIf { it > 0L }
        val openChatId = (screen as? Screen.Chat)?.chatId
        if (forCurrent && openChatId != null && pinTrayRefreshes(event.kind)) {
            if (event.kind == "PinnedMessagesChanged") {
                if (chatId == openChatId) refreshPins()
            } else if (chatId == null || chatId == openChatId) {
                queuePinRefresh()
            }
        }
        when (event.kind) {
            "ConnectivityChanged" -> if (forCurrent) refreshRelayLine()
            "SmtpMessageSent" -> if (forCurrent) notePoolSendOk()
            "IncomingCall", "OutgoingCallAccepted", "IncomingCallAccepted", "CallEnded" ->
                if (forCurrent) dispatchCallEvent(event)
            "WebxdcRealtimeData" -> if (forCurrent && webxdcRealtimeSink != null) {
                val o = event.event ?: return
                val msgId = (o["msg_id"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.toLongOrNull() ?: 0L
                val data = (o["data"] as? kotlinx.serialization.json.JsonArray)
                    ?.mapNotNull { (it as? kotlinx.serialization.json.JsonPrimitive)?.content?.toIntOrNull() }
                    ?: return
                webxdcRealtimeSink?.invoke(msgId, data)
            }
            "ConfigureProgress" -> {
                val comment = event.event?.get("comment")?.toString()?.trim('"')
                if (!comment.isNullOrBlank() && comment != "null") loginProgress = comment
                event.event?.get("progress")?.toString()?.toIntOrNull()?.let { onConfigureProgress(it) }
            }
            "ImexProgress" -> event.event?.get("progress")?.toString()?.toIntOrNull()?.let { onImexProgress(it) }
            "IncomingMsg" -> {
                if (forCurrent) scheduleMsgUpdate(chatId, event.msgId())
                if (eventAccount != null && chatId != null) notifyIncoming(eventAccount, chatId, event)
            }
            "MsgsNoticed" -> {
                // Read here or on another device: the notification is stale.
                if (eventAccount != null && chatId != null) clearChatNotice(eventAccount, chatId)
                // Noticed changes only the badge — the open chat's message
                // window cannot change (web rpc-core only invalidates the id
                // cache). The full reload here used to re-run loadMessages on
                // EVERY open: marknoticed fires back as this event and the
                // freshly built window was refetched and rebuilt whole.
                if (forCurrent) scheduleChatReload(null, listOnly = true)
            }
            // Single-message events refetch just the named message (#507);
            // msgId 0/absent means "many" → full reload.
            "MsgsChanged", "MsgDelivered", "MsgFailed", "MsgRead", "MsgReadCountChanged",
            -> if (forCurrent) scheduleMsgUpdate(chatId, event.msgId())
            "MsgDeleted" -> {
                // Decrypted copies live outside core's blobdir: drop them for
                // current-account deletes (incl. background-chat timers), but
                // coalesce an expiry batch into ONE wipe per quiet window and
                // do not wipe for other accounts' events.
                if (forCurrent) {
                    scheduleCoalescedUnsealWipe()
                    scheduleMsgUpdate(chatId, event.msgId())
                }
            }
            // #851: reactions also diff the notice store (self skipped there).
            "ReactionsChanged", "IncomingReaction",
            -> if (forCurrent) scheduleMsgUpdate(chatId, event.msgId())
            "ChatEphemeralTimerModified" -> if (forCurrent) scheduleChatReload(chatId)
            "ChatModified" -> if (forCurrent) {
                scheduleChatReload(chatId, head = chatId != null && (screen as? Screen.Chat)?.chatId == chatId)
                if (chatId != null && (screen as? Screen.Profile)?.chatId == chatId) loadChatMembers(chatId)
                scheduleChatReload(null, listOnly = true)
            }
            "ChatlistItemChanged" -> if (forCurrent) {
                // List refresh only (web app.js does the same): the message
                // window rides IncomingMsg / msg events, not the summary line.
                // #1011: a named chat refreshes only its row on the list screen.
                if (chatId == null) scheduleChatReload(null, listOnly = true) else scheduleChatListRowsRefresh(chatId)
            }
            // #1011: order only, like the web's chatlist-changed handler.
            "ChatlistChanged" -> if (forCurrent) scheduleChatListRowsRefresh(order = true)
            "ContactsChanged", "IncomingMsgBunch" -> if (forCurrent) {
                // Names/avatars may change in any chat (sender names are
                // re-resolved on every group load; the head re-reads).
                if (event.kind == "ContactsChanged") {
                    synchronized(identityCache) { identityCache.clear() }
                    // peer renames ride ContactsChanged: refresh authnames
                    refreshContacts()
                }
                scheduleChatReload(null, head = event.kind == "ContactsChanged")
            }
            "CallEnded" -> if (forCurrent) chatId?.let { recordCallEnded(it) }
        }
        if (!uiVisible && backgroundConnection && event.kind in SENDING_QUEUE_EVENTS) {
            refreshSendingCard(postWhenBusy = !sendingCardUp)
        }
    }

    /** lib.rs: 5 s after backgrounding, then on queue events, post a silent
     *  "Sending…" card while is_sending_finished is false. Resume clears it
     *  at once. Off when background connection is off. */
    private var sendingCardUp = false
    private var sendingCheck: Job? = null

    private fun scheduleSendingCheck() {
        sendingCheck?.cancel()
        if (!backgroundConnection) return
        sendingCheck = scope.launch {
            delay(5_000)
            if (uiVisible || !backgroundConnection) return@launch
            refreshSendingCard(postWhenBusy = true)
        }
    }

    private fun clearSendingCard() {
        if (!sendingCardUp) return
        sendingCardUp = false
        notifier?.sending(false)
    }

    private fun refreshSendingCard(postWhenBusy: Boolean) {
        if (uiVisible || !backgroundConnection) return
        val veltaCore = core ?: return
        scope.launch {
            val finished = try {
                veltaCore.isSendingFinished()
            } catch (t: kotlinx.coroutines.CancellationException) {
                throw t
            } catch (_: Throwable) {
                return@launch
            }
            if (uiVisible) return@launch
            val next = sendingCard(finished, postWhenBusy, sendingCardUp) ?: return@launch
            sendingCardUp = next
            notifier?.sending(next)
        }
    }

    /** Conversation notification for an incoming message — skipped only for
     * the chat on screen while the app is in the foreground, and for muted
     * chats. Works for every account, not just the one on screen. */
    /** Call events into the signaling engine (payload names camelCase with
     *  the snake fallbacks the web keeps). */
    private suspend fun dispatchCallEvent(event: CoreEvent) {
        val o = event.event ?: return
        fun jstr(k: String): String? = (o[k] as? kotlinx.serialization.json.JsonPrimitive)?.content
        fun jlong(k: String): Long = jstr(k)?.toLongOrNull() ?: 0L
        fun jbool(k: String): Boolean = jstr(k) == "true"
        val chatId = jlong("chatId")
        val msgId = jlong("msgId")
        when (event.kind) {
            "IncomingCall" -> calls.onCoreEvent(
                chatId, msgId,
                CallEvent.IncomingCall(chatId, msgId, jstr("placeCallInfo") ?: jstr("place_call_info") ?: "", jbool("hasVideo")),
            )
            "OutgoingCallAccepted" -> calls.onCoreEvent(
                chatId, msgId,
                CallEvent.OutgoingCallAccepted(chatId, msgId, jstr("acceptCallInfo") ?: jstr("accept_call_info") ?: ""),
            )
            "IncomingCallAccepted" -> calls.onCoreEvent(chatId, msgId, CallEvent.IncomingCallAccepted(chatId, msgId))
            "CallEnded" -> calls.onCoreEvent(chatId, msgId, CallEvent.CallEnded(chatId, msgId))
        }
    }

    private suspend fun chatDisplayName(chatId: Long): String? {
        val veltaCore = core ?: return null
        val id = accountId ?: return null
        return runCatching {
            veltaCore.fullChat(id, chatId)?.get("name")?.let { it as? kotlinx.serialization.json.JsonPrimitive }?.content
        }.getOrNull()
    }

    /** Bumped on every clear so a lookup that started before the chat
     *  was opened cannot post afterwards. */
    private val noticeTokens = HashMap<String, Int>()

    private fun noticeToken(accountId: Long, chatId: Long): Int =
        synchronized(noticeTokens) { noticeTokens[notificationKey(accountId, chatId)] ?: 0 }

    private fun clearChatNotice(accountId: Long, chatId: Long) {
        val key = notificationKey(accountId, chatId)
        synchronized(noticeTokens) { noticeTokens[key] = (noticeTokens[key] ?: 0) + 1 }
        notifier?.cancel(accountId, chatId)
    }

    private suspend fun notifyIncoming(eventAccount: Long, chatId: Long, event: CoreEvent) {
        val prefs = notifyPrefs
        if (!messageNoticeAllowed(prefs.enabled, prefs.system)) return
        val captured = noticeToken(eventAccount, chatId)
        val current = screen
        if (appInForeground && eventAccount == accountId && current is Screen.Chat && current.chatId == chatId) return
        val n = notifier ?: return
        val veltaCore = core ?: return
        val item = runCatching { veltaCore.chatlistItems(eventAccount, listOf(chatId)).firstOrNull() }.getOrNull()
        val msg = incomingMessage(veltaCore, eventAccount, event)
        if (eventAccount == accountId) noteBotContact(msg?.sender)
        val text = msg?.text.orEmpty()
        if (item?.isMuted == true && !allowsMutedMention(eventAccount, text)) return
        val fallback = L.t("New message")
        val body = if (msg == null) fallback else noticeText(text, msg.viewType, !msg.file.isNullOrEmpty() || !msg.fileName.isNullOrEmpty(), fallback) { L.t(it) }
        // Replies-only uses the preview body (attachment labels included), before redaction.
        if (prefs.mentionsOnly && !mentionsOnlyAllows(body, selfForMentions(eventAccount)?.name)) return
        val group = item?.isGroup == true || item?.chatType == "Group" || item?.chatType == "Mailinglist"
            || item?.chatType == "OutBroadcast" || item?.chatType == "InBroadcast"
        val chatName = if (group) item?.name?.ifBlank { null } ?: fallback
            else msg?.sender?.let { contactDisplayName(it) }?.ifBlank { null } ?: item?.name?.ifBlank { null } ?: fallback
        val onThisChat = appInForeground && eventAccount == accountId &&
            (screen as? Screen.Chat)?.chatId == chatId
        if (!shouldPostChatNotice(captured, noticeToken(eventAccount, chatId), onThisChat)) return
        n.setMessageAlerts(prefs.sounds, prefs.vibration)
        n.notifyMessage(
            IncomingNotice(
                accountId = eventAccount,
                chatId = chatId,
                chatName = chatName,
                isGroup = item?.chatType == "Group" || item?.chatType == "Mailinglist",
                senderName = noticeSenderName(msg?.overrideSenderName, msg?.sender?.let { contactDisplayName(it) }, null, chatName),
                text = privacyNoticeText(body, prefs.showContent, fallback),
                timestampMs = (msg?.timestamp?.takeIf { it > 0 } ?: wallClockSeconds()) * 1000,
                chatAvatar = item?.avatarPath,
                senderAvatar = msg?.sender?.profileImage,
            ),
        )
    }

    /** #1011: messages of the current event batch, fetched with one
     *  `get_messages` per account. Keyed by (account, msgId); a null value is
     *  a message the batch fetch did not return. */
    private val incomingPrefetch = HashMap<Pair<Long, Long>, MessageObject?>()

    private suspend fun incomingMessage(veltaCore: VeltaCore, accountId: Long, event: CoreEvent): MessageObject? {
        val msgId = event.event?.get("msgId")?.toString()?.trim('"')?.toLongOrNull() ?: return null
        val key = accountId to msgId
        if (incomingPrefetch.containsKey(key)) return incomingPrefetch.remove(key)
        return runCatching { veltaCore.messages(accountId, listOf(msgId)).firstOrNull() }.getOrNull()
    }

    /** #1011: an event batch with several incoming messages that will be
     *  notified fetches them with one `get_messages` per account instead of
     *  one call per event. Only messages [notifyIncoming] would read. */
    private suspend fun prefetchIncoming(events: List<CoreEvent>) {
        incomingPrefetch.clear()
        val prefs = notifyPrefs
        if (!messageNoticeAllowed(prefs.enabled, prefs.system) || notifier == null) return
        val veltaCore = core ?: return
        val byAccount = LinkedHashMap<Long, LinkedHashSet<Long>>()
        for (event in events) {
            if (event.kind != "IncomingMsg") continue
            val eventAccount = event.accountId ?: accountId ?: continue
            val chatId = event.chatId()?.takeIf { it > 0L } ?: continue
            val msgId = event.msgId()?.takeIf { it > 0L } ?: continue
            val current = screen
            if (appInForeground && eventAccount == accountId && current is Screen.Chat && current.chatId == chatId) continue
            byAccount.getOrPut(eventAccount) { LinkedHashSet() } += msgId
        }
        for ((acct, ids) in byAccount) {
            if (ids.size < 2) continue
            val loaded = runCatching { veltaCore.messages(acct, ids.toList()) }.getOrNull() ?: continue
            val byId = loaded.associateBy { it.id }
            for (m in ids) incomingPrefetch[acct to m] = byId[m]
        }
    }

    /** Muted chats stay quiet unless the text @mentions us and the switch is on. */
    private suspend fun allowsMutedMention(accountId: Long, text: String): Boolean {
        if (!mentionInMuted) return false
        val me = selfForMentions(accountId) ?: return false
        return mentionsMe(text, me.name, me.code)
    }

    private var selfMentionAccount = 0L
    private var selfMentionMember: MentionMember? = null

    private suspend fun selfForMentions(accountId: Long): MentionMember? {
        if (selfMentionAccount == accountId) return selfMentionMember
        val veltaCore = core ?: return null
        val c = runCatching { veltaCore.contact(accountId, 1L) }.getOrNull() ?: return null
        val name = c.displayName.ifBlank { c.name }
        val fpr = runCatching {
            identityFingerprintFromEncrInfo(veltaCore.contactEncryptionInfo(accountId, 1L) ?: "")
        }.getOrNull()
        val me = MentionMember(1L, name, fprCode(fpr))
        selfMentionAccount = accountId
        selfMentionMember = me
        return me
    }

    /** Replace the @query at the end of the composer with the member token. */
    fun insertMention(member: MentionMember) {
        val q = mentionQuery(composerText) ?: return
        composerText = composerText.substring(0, q.start) + mentionToken(member)
    }

    // ---- Foreground + read receipts + notification taps (#334) ----

    /** Android onStart/onStop. Coming back with a chat open re-reads it so
     * the visible rows get marked seen and its notification goes away. */
    fun onAppForeground(visible: Boolean) {
        appInForeground = visible
        uiVisible = visible
        uiReloadsPaused = !visible
        if (!visible) {
            hiddenAtMillis = if (!locked && autoLockMins > 0 && lockRootOn()) clockMillis() else null
            scheduleSendingCheck()
            return
        }
        sendingCheck?.cancel()
        clearSendingCard()
        val hiddenAt = hiddenAtMillis
        hiddenAtMillis = null
        if (LockPolicy.shouldAutoLock(hiddenAt, clockMillis(), autoLockMins)) {
            lockNow()
            return
        }
        if (locked) return
        pokeSched(true)
        val missed = synchronized(reloadLock) {
            reloadWhileHidden.also { reloadWhileHidden = false }
        }
        val current = screen as? Screen.Chat
        if (current == null) {
            if (missed && screen is Screen.ChatList) scope.launch { loadChats() }
            return
        }
        accountId?.let { clearChatNotice(it, current.chatId) }
        // A reload missed while hidden goes through the flush (messages + head);
        // otherwise the direct reload marks the visible rows seen as before.
        if (missed) scheduleChatReload(current.chatId, head = true)
        else loadMessages(current.chatId, current.isGroup)
    }

    /**
     * The chat view reports the message ids on screen; unseen incoming ones
     * go to markseen_msgs (read receipts, IMAP \Seen) — once each, only
     * while the app is visible and that chat is open (web markSeen).
     */
    fun onMessagesVisible(ids: Collection<Long>) {
        val current = screen as? Screen.Chat ?: return
        val veltaCore = core ?: return
        val id = accountId ?: return
        if (!appInForeground || ids.isEmpty()) return
        val wanted = ids.toSet()
        val fresh = chatMessages.filter { it.id in wanted && it.chatId == current.chatId && isUnseenIncoming(it) }
            .map { it.id }
            .filter { synchronized(seenSent) { seenSent.add(it) } }
        if (fresh.isEmpty()) return
        readHere = readHere + fresh
        scope.launch {
            try {
                veltaCore.markseenMsgs(id, fresh)
            } catch (t: Throwable) {
                synchronized(seenSent) { seenSent.removeAll(fresh.toSet()) }
                readHere = readHere - fresh.toSet()
                println("velta-kmp: markseen failed: $t")
            }
        }
    }

    /** A notification tap: open [chatId] of [accountId] (switching account
     * if needed) now, or as soon as the core + chat list are up. */
    fun openFromNotification(accountId: Long?, chatId: Long) {
        if (chatId <= 0L) return
        pendingOpen = PendingOpen(accountId, chatId)
        if (connected && this.accountId != null && screen != Screen.Login) consumePendingOpen()
    }

    private fun consumePendingOpen() {
        val wanted = pendingOpen ?: return
        val veltaCore = core ?: return
        pendingOpen = null
        scope.launch {
            val current = accountId
            if (wanted.accountId != null && wanted.accountId != current) {
                switchAccountNow(veltaCore, wanted.accountId)
            }
            val id = accountId ?: return@launch
            val item = chats.firstOrNull { it.id == wanted.chatId }
                ?: archivedChats.firstOrNull { it.id == wanted.chatId }
                ?: runCatching { veltaCore.chatlistItems(id, listOf(wanted.chatId)).firstOrNull() }.getOrNull()
            if (item != null) openChat(item) else println("velta-kmp: notification chat ${wanted.chatId} not found")
        }
    }

    private fun CoreEvent.chatId(): Long? =
        (event?.get("chatId")?.toString())?.trim('"')?.toLongOrNull()
            ?: (event?.get("chat_id")?.toString())?.trim('"')?.toLongOrNull()

    private fun CoreEvent.msgId(): Long? =
        (event?.get("msgId")?.toString())?.trim('"')?.toLongOrNull()
            ?: (event?.get("msg_id")?.toString())?.trim('"')?.toLongOrNull()
}
