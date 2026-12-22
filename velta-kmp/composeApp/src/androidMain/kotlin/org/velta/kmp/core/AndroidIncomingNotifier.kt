package org.velta.kmp.core

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.graphics.drawable.IconCompat
import org.velta.kmp.ui.IncomingNotice
import java.util.concurrent.ConcurrentHashMap
import org.velta.kmp.MainActivity
import org.velta.kmp.appIconSmallIconRes
import org.velta.kmp.currentAppIcon
import org.velta.kmp.ui.AppModel
import org.velta.kmp.ui.L
import org.velta.kmp.ui.messageGroupSummaryId
import org.velta.kmp.ui.messageNotificationGroup

/**
 * Conversation notifications: one "Messages" channel, one notification per
 * (account, chat) — the tag is [AppModel.notificationKey], so a new message
 * replaces that chat's previous one and chats of different accounts never
 * collide (#334). Tap deep-opens the chat through [MainActivity]'s
 * `accountId` + `chatId` extras.
 *
 * [notifyMessage] posts a MessagingStyle conversation (stable
 * Notifications.kt, the official Delta Chat look): group name as the
 * conversation title, the sender as the message's person with their avatar,
 * plain text, the chat avatar as large icon; consecutive messages of one chat
 * append to the same notification until it is read or cleared.
 *
 * Each account's cards share [messageNotificationGroup] under a silent
 * summary ([messageGroupSummaryId]). That summary is not the sync
 * service card, which has its own group (#905).
 *
 * The style kept for that appending holds the bodies it was posted with,
 * so "Show message content" going off rebuilds every conversation on the
 * shade with its bodies replaced ([redactPosted]) — the next message and
 * an icon refresh would otherwise re-post them.
 */
class AndroidIncomingNotifier(private val context: Context) : AppModel.IncomingNotifier {

    companion object {
        const val CHANNEL_ID = "messages"

        /** Pre-release single quiet channel; deleted once, never recreated. */
        private const val LEGACY_QUIET = "messages-quiet"

        /** Cards posted before per-chat ids. Cancelled alongside the new id
         *  so an upgrade clears a shade that still holds the old card. */
        private const val NOTIFICATION_ID = 1000
        private const val SENDING_CHANNEL = "velta-sending"
        private const val SENDING_ID = 4

        /** Messages kept per conversation notification. */
        private const val MAX_MESSAGES = 7
    }

    private val manager: NotificationManager
        get() = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    @Volatile private var alertSound = true
    @Volatile private var alertVibrate = true

    override fun setMessageAlerts(sound: Boolean, vibrate: Boolean) {
        alertSound = sound
        alertVibrate = vibrate
    }

    override fun notifyIncoming(accountId: Long, chatId: Long, chatName: String, text: String) {
        val manager = manager
        ensureChannel(manager)
        val key = AppModel.notificationKey(accountId, chatId)
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("accountId", accountId)
            putExtra("chatId", chatId)
        }
        val pending = PendingIntent.getActivity(
            context,
            key.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, messageChannelId())
            .setSmallIcon(context.appIconSmallIconRes(context.currentAppIcon()))
            .setContentTitle(chatName)
            .setContentText(text)
            .setContentIntent(pending)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .asMessageChild(accountId, key)
            .build()
        synchronized(styles) {
            plainKeys.add(key)
            // A card from an older build still sits at the shared id 1000:
            // post the per-chat card without cancelling it and the chat
            // shows twice.
            manager.cancel(key, NOTIFICATION_ID)
            manager.notify(key, messageId(accountId, chatId), notification)
            syncSummary(manager, accountId)
        }
    }

    /** Live conversation per chat key, so follow-ups append. Guarded by
     *  itself: core events append from a coroutine while settings redact
     *  from the UI thread. */
    private val styles = ConcurrentHashMap<String, NotificationCompat.MessagingStyle>()

    /** Chat avatar per live key — refreshIcons re-posts need it back. */
    private val largeIcons = ConcurrentHashMap<String, android.graphics.Bitmap>()

    /** Plain cards (no MessagingStyle) still belong to the account group. */
    private val plainKeys = ConcurrentHashMap.newKeySet<String>()

    override fun notifyMessage(notice: IncomingNotice) {
        val manager = manager
        ensureChannel(manager)
        val key = AppModel.notificationKey(notice.accountId, notice.chatId)
        val sender = Person.Builder()
            .setName(notice.senderName)
            .setKey("${notice.accountId}:${notice.senderName}")
            .apply { decode(notice.senderAvatar)?.let { setIcon(IconCompat.createWithBitmap(it)) } }
            .build()
        synchronized(styles) {
            // Swiped away or tapped since: start a fresh conversation.
            if (!showing(manager, key)) drop(key)
            plainKeys.remove(key)
            val style = styles.getOrPut(key) {
                NotificationCompat.MessagingStyle(Person.Builder().setName(L.t("You")).build())
            }
            style.setGroupConversation(notice.isGroup)
            style.conversationTitle = if (notice.isGroup) notice.chatName else null
            style.addMessage(notice.text, notice.timestampMs, sender)
            // Keep the conversation bounded (the system shows the last few).
            while (style.messages.size > MAX_MESSAGES) style.messages.removeAt(0)
            val builder = NotificationCompat.Builder(context, messageChannelId())
                .setSmallIcon(context.appIconSmallIconRes(context.currentAppIcon()))
                .setStyle(style)
                .setContentIntent(openChat(notice.accountId, notice.chatId, key))
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .asMessageChild(notice.accountId, key)
                .setWhen(notice.timestampMs)
                .setShowWhen(true)
            decode(notice.chatAvatar)?.let {
                builder.setLargeIcon(it)
                largeIcons[key] = it
            }
            // Same migration as notifyIncoming: drop the pre-upgrade card at
            // the shared id so the shade never holds two cards for one chat.
            manager.cancel(key, NOTIFICATION_ID)
            manager.notify(key, messageId(notice.accountId, notice.chatId), builder.build())
            syncSummary(manager, notice.accountId)
        }
    }

    override fun sending(on: Boolean) {
        if (!on) {
            manager.cancel(SENDING_ID)
            return
        }
        val manager = manager
        if (manager.getNotificationChannel(SENDING_CHANNEL) == null) {
            manager.createNotificationChannel(
                NotificationChannel(SENDING_CHANNEL, L.t("Sending…"), NotificationManager.IMPORTANCE_LOW),
            )
        }
        val launch = Intent(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .setClass(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        val pending = PendingIntent.getActivity(
            context, 3, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val note = NotificationCompat.Builder(context, SENDING_CHANNEL)
            .setSmallIcon(context.appIconSmallIconRes(context.currentAppIcon()))
            .setContentTitle(L.t("Sending…"))
            .setContentIntent(pending)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .build()
        try {
            manager.notify(SENDING_ID, note)
        } catch (_: SecurityException) {
        }
    }

    override fun cancel(accountId: Long, chatId: Long) {
        val key = AppModel.notificationKey(accountId, chatId)
        synchronized(styles) {
            drop(key)
            cancelPosted(manager, key)
            syncSummary(manager, accountId)
        }
    }

    /** Re-post every live conversation with the current icon choice. The
     *  sync-service notification rebuilds itself on the next service start;
     *  these cards persist for hours and must not wait for a new message. */
    override fun refreshIcons() {
        val manager = manager
        ensureChannel(manager)
        synchronized(styles) {
            for ((key, style) in styles) repost(manager, key, style)
            for (account in trackedAccounts()) syncSummary(manager, account)
        }
    }

    /** Show-content just went off. Every conversation on the shade was
     *  posted with its bodies, so each is rebuilt with the body replaced —
     *  from the style held here, or from the card itself when the process
     *  died since (then the styles are gone and only the system still has
     *  it). A card that cannot be rebuilt is removed instead: better gone
     *  than readable. Nothing here alerts again. */
    override fun redactPosted(hidden: String) {
        val manager = manager
        ensureChannel(manager)
        val onShade = runCatching { manager.activeNotifications }.getOrDefault(emptyArray())
            .filter { post -> post.tag?.let { post.id in idsFor(it) } == true }
        synchronized(styles) {
            val accounts = HashSet<Long>()
            for (post in onShade) accountOf(post.tag)?.let { accounts.add(it) }
            for (account in trackedAccounts()) accounts.add(account)
            for (post in onShade) {
                val key = post.tag ?: continue
                val shown = styles[key] ?: recoverStyle(post.notification)
                if (shown == null) {
                    drop(key)
                    cancelPosted(manager, key)
                    continue
                }
                val redacted = NotificationCompat.MessagingStyle(shown.user)
                redacted.setGroupConversation(shown.isGroupConversation)
                redacted.conversationTitle = shown.conversationTitle
                for (message in shown.messages) redacted.addMessage(hidden, message.timestamp, message.person)
                styles[key] = redacted
                // A recovered card has no avatar here any more; keep the one
                // it is showing. (Not `key !in largeIcons`: on a
                // ConcurrentHashMap that is Java's contains, which looks at
                // values.)
                if (!largeIcons.containsKey(key)) postedAvatar(post.notification)?.let { largeIcons[key] = it }
                try {
                    repost(manager, key, redacted)
                } catch (_: RuntimeException) {
                    drop(key)
                    cancelPosted(manager, key)
                }
            }
            // No longer on the shade (swiped away, tapped, cleared): nothing
            // to re-post, and its bodies must not wait here for the next
            // message to put them back.
            for (key in styles.keys.toList()) {
                if (onShade.none { it.tag == key }) drop(key)
            }
            for (key in plainKeys.toList()) {
                if (onShade.none { it.tag == key }) plainKeys.remove(key)
            }
            for (account in accounts) syncSummary(manager, account)
        }
    }

    /** Still on the shade; swiped away or tapped since means false.
     *  Either the per-chat id or the old shared id counts. */
    private fun showing(manager: NotificationManager, key: String): Boolean = try {
        val ids = idsFor(key)
        manager.activeNotifications.any { it.tag == key && it.id in ids }
    } catch (_: RuntimeException) {
        true
    }

    private fun messageId(accountId: Long, chatId: Long): Int =
        AppModel.messageNotificationId(accountId, chatId)

    /** Per-chat id, plus 1000 so a card posted by an older build still matches. */
    private fun idsFor(key: String): List<Int> {
        val parts = key.split(":")
        val accountId = parts.getOrNull(1)?.toLongOrNull()
        val chatId = parts.getOrNull(2)?.toLongOrNull()
        val current = if (accountId != null && chatId != null) messageId(accountId, chatId) else null
        return listOfNotNull(current, NOTIFICATION_ID).distinct()
    }

    private fun cancelPosted(manager: NotificationManager, key: String) {
        for (id in idsFor(key)) manager.cancel(key, id)
    }

    private fun drop(key: String) {
        styles.remove(key)
        largeIcons.remove(key)
        plainKeys.remove(key)
    }

    /** The conversation a posted card is showing, for a process that no
     *  longer holds its style. */
    private fun recoverStyle(notification: android.app.Notification): NotificationCompat.MessagingStyle? =
        runCatching {
            NotificationCompat.MessagingStyle.extractMessagingStyleFromNotification(notification)
        }.getOrNull()

    /** The avatar that card is showing. `Icon.loadBitmap` is not public
     *  API, so its drawable is drawn once into a bitmap. */
    private fun postedAvatar(notification: android.app.Notification): android.graphics.Bitmap? = runCatching {
        val drawable = notification.getLargeIcon()?.loadDrawable(context) ?: return null
        val bitmap = android.graphics.Bitmap.createBitmap(
            drawable.intrinsicWidth.coerceAtLeast(1),
            drawable.intrinsicHeight.coerceAtLeast(1),
            android.graphics.Bitmap.Config.ARGB_8888,
        )
        drawable.setBounds(0, 0, bitmap.width, bitmap.height)
        drawable.draw(android.graphics.Canvas(bitmap))
        bitmap
    }.getOrNull()

    /** Re-post a live conversation as stored: same card, so never a new
     *  alert. The icon refresh and a redaction both go through here. */
    private fun repost(manager: NotificationManager, key: String, style: NotificationCompat.MessagingStyle) {
        val parts = key.split(":")
        val accountId = parts.getOrNull(1)?.toLongOrNull() ?: return
        val chatId = parts.getOrNull(2)?.toLongOrNull() ?: return
        val builder = NotificationCompat.Builder(context, messageChannelId())
            .setSmallIcon(context.appIconSmallIconRes(context.currentAppIcon()))
            .setStyle(style)
            .setContentIntent(openChat(accountId, chatId, key))
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .asMessageChild(accountId, key)
            .setWhen(style.messages.lastOrNull()?.timestamp ?: 0L)
            .setShowWhen(true)
            // Same messages re-posted: never re-alert on an icon refresh.
            .setOnlyAlertOnce(true)
        largeIcons[key]?.let { builder.setLargeIcon(it) }
        manager.cancel(key, NOTIFICATION_ID)
        manager.notify(key, messageId(accountId, chatId), builder.build())
    }

    private fun messageChannelId(): String = org.velta.kmp.ui.messageChannelFor(alertSound, alertVibrate)

    /** One channel id per sound/vibration combination: Android freezes a
     *  channel's sound and vibration at create, and recreating a deleted id
     *  can bring its old settings back, so ids are never reused. */
    private fun ensureChannel(manager: NotificationManager) {
        if (manager.getNotificationChannel(LEGACY_QUIET) != null) {
            manager.deleteNotificationChannel(LEGACY_QUIET)
        }
        val id = messageChannelId()
        if (manager.getNotificationChannel(id) != null) return
        val channel = NotificationChannel(
            id,
            L.t(org.velta.kmp.ui.messageChannelName(alertSound, alertVibrate)),
            NotificationManager.IMPORTANCE_HIGH,
        )
        if (!alertSound) channel.setSound(null, null)
        if (!alertVibrate) channel.enableVibration(false)
        manager.createNotificationChannel(channel)
    }

    private fun openChat(accountId: Long, chatId: Long, key: String): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
            putExtra("accountId", accountId)
            putExtra("chatId", chatId)
        }
        return PendingIntent.getActivity(context, key.hashCode(), intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }

    private fun decode(path: String?): android.graphics.Bitmap? {
        if (path.isNullOrEmpty()) return null
        return try {
            BitmapFactory.decodeFile(path)
        } catch (_: Throwable) {
            null
        }
    }

    private fun NotificationCompat.Builder.asMessageChild(accountId: Long, key: String): NotificationCompat.Builder =
        setGroup(messageNotificationGroup(accountId))
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setDeleteIntent(dismissIntent(accountId, key))

    private fun dismissIntent(accountId: Long, key: String): PendingIntent {
        val intent = Intent(context, MessageGroupDismissReceiver::class.java)
            .putExtra(MessageGroupDismissReceiver.EXTRA_ACCOUNT, accountId)
            .putExtra(MessageGroupDismissReceiver.EXTRA_TAG, key)
        return PendingIntent.getBroadcast(
            context,
            key.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** Post the account summary, or remove it when nothing of that account remains.
     *  The map is the source of truth: a just-cancelled card can still be listed
     *  by the shade. A swipe with no map entry is [MessageGroupDismissReceiver]. */
    private fun syncSummary(manager: NotificationManager, accountId: Long) {
        val summaryId = messageGroupSummaryId(accountId)
        // Ids alias across accounts (low 16 bits only); the group tag makes
        // the shade identity unique.
        val summaryTag = messageNotificationGroup(accountId)
        if (trackedChildren(accountId) == 0) {
            manager.cancel(summaryTag, summaryId)
            return
        }
        val launch = Intent(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .setClass(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        val pending = PendingIntent.getActivity(
            context,
            summaryId,
            launch,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val note = NotificationCompat.Builder(context, messageChannelId())
            .setSmallIcon(context.appIconSmallIconRes(context.currentAppIcon()))
            .setContentTitle("Velta")
            .setContentText(L.t("Messages"))
            .setContentIntent(pending)
            .setGroup(messageNotificationGroup(accountId))
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .build()
        try {
            manager.notify(summaryTag, summaryId, note)
        } catch (_: SecurityException) {
        }
    }

    private fun trackedChildren(accountId: Long): Int {
        val keys = HashSet<String>(styles.size + plainKeys.size)
        keys.addAll(styles.keys)
        keys.addAll(plainKeys)
        return keys.count { accountOf(it) == accountId }
    }

    private fun trackedAccounts(): Set<Long> {
        val accounts = HashSet<Long>()
        for (key in styles.keys) accountOf(key)?.let { accounts.add(it) }
        for (key in plainKeys) accountOf(key)?.let { accounts.add(it) }
        return accounts
    }

    private fun accountOf(key: String?): Long? =
        key?.split(":")?.getOrNull(1)?.toLongOrNull()
}

/** Last chat card of an account left the shade: drop that account's summary. */
class MessageGroupDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val accountId = intent.getLongExtra(EXTRA_ACCOUNT, Long.MIN_VALUE)
        if (accountId == Long.MIN_VALUE) return
        val tag = intent.getStringExtra(EXTRA_TAG)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val group = messageNotificationGroup(accountId)
        val left = try {
            manager.activeNotifications.count { status ->
                // Per-chat ids vary (40000..47999, plus the legacy 1000):
                // group + not-the-summary + not-this-card is the filter.
                status.tag != tag &&
                    status.notification.group == group &&
                    !status.notification.extras.getBoolean(EXTRA_GROUP_SUMMARY)
            }
        } catch (_: RuntimeException) {
            return
        }
        if (left == 0) manager.cancel(group, messageGroupSummaryId(accountId))
    }

    companion object {
        const val EXTRA_ACCOUNT = "accountId"
        const val EXTRA_TAG = "tag"
        private const val EXTRA_GROUP_SUMMARY = "android.isGroupSummary"
    }
}
