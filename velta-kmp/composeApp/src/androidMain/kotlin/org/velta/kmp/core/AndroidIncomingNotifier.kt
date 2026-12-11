package org.velta.kmp.core

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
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
 */
class AndroidIncomingNotifier(private val context: Context) : AppModel.IncomingNotifier {

    companion object {
        const val CHANNEL_ID = "messages"

        /** Sound or vibration off. A new id: Android freezes channel sound
         *  and vibration after the first create, and the loud channel may
         *  already exist from older builds. */
        private const val CHANNEL_QUIET = "messages-quiet"

        /** All message notifications share this id; the TAG makes them unique
         * (the sync service's ongoing notification uses id 1, no tag). */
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
            .build()
        manager.notify(key, NOTIFICATION_ID, notification)
    }

    /** Live conversation per chat key, so follow-ups append. */
    private val styles = ConcurrentHashMap<String, NotificationCompat.MessagingStyle>()

    /** Chat avatar per live key — refreshIcons re-posts need it back. */
    private val largeIcons = ConcurrentHashMap<String, android.graphics.Bitmap>()

    override fun notifyMessage(notice: IncomingNotice) {
        val manager = manager
        ensureChannel(manager)
        val key = AppModel.notificationKey(notice.accountId, notice.chatId)
        val sender = Person.Builder()
            .setName(notice.senderName)
            .setKey("${notice.accountId}:${notice.senderName}")
            .apply { decode(notice.senderAvatar)?.let { setIcon(IconCompat.createWithBitmap(it)) } }
            .build()
        // Swiped away or tapped since: start a fresh conversation.
        val showing = try {
            manager.activeNotifications.any { it.tag == key && it.id == NOTIFICATION_ID }
        } catch (_: RuntimeException) {
            true
        }
        if (!showing) {
            styles.remove(key)
            largeIcons.remove(key)
        }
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
            .setGroup("velta-msg.${notice.accountId}")
            .setWhen(notice.timestampMs)
            .setShowWhen(true)
        decode(notice.chatAvatar)?.let {
            builder.setLargeIcon(it)
            largeIcons[key] = it
        }
        manager.notify(key, NOTIFICATION_ID, builder.build())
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
        styles.remove(key)
        largeIcons.remove(key)
        manager.cancel(key, NOTIFICATION_ID)
    }

    /** Re-post every live conversation with the current icon choice. The
     *  sync-service notification rebuilds itself on the next service start;
     *  these cards persist for hours and must not wait for a new message. */
    override fun refreshIcons() {
        ensureChannel(manager)
        val channelId = messageChannelId()
        for ((key, style) in styles) {
            val parts = key.split(":")
            val accountId = parts.getOrNull(1)?.toLongOrNull() ?: continue
            val chatId = parts.getOrNull(2)?.toLongOrNull() ?: continue
            val builder = NotificationCompat.Builder(context, channelId)
                .setSmallIcon(context.appIconSmallIconRes(context.currentAppIcon()))
                .setStyle(style)
                .setContentIntent(openChat(accountId, chatId, key))
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setWhen(style.messages.lastOrNull()?.timestamp ?: 0L)
                .setShowWhen(true)
                // Same messages re-posted: never re-alert on an icon refresh.
                .setOnlyAlertOnce(true)
            largeIcons[key]?.let { builder.setLargeIcon(it) }
            manager.notify(key, NOTIFICATION_ID, builder.build())
        }
    }

    private fun messageChannelId(): String =
        if (alertSound && alertVibrate) CHANNEL_ID else CHANNEL_QUIET

    private fun ensureChannel(manager: NotificationManager) {
        val id = messageChannelId()
        val existing = manager.getNotificationChannel(id)
        if (id == CHANNEL_QUIET && org.velta.kmp.ui.quietChannelStale(
                existing != null,
                existing?.sound != null,
                existing?.shouldVibrate() == true,
                alertSound,
                alertVibrate,
            )
        ) {
            manager.deleteNotificationChannel(id)
        } else if (existing != null) {
            return
        }
        val channel = NotificationChannel(id, L.t("Messages"), NotificationManager.IMPORTANCE_HIGH)
        if (id == CHANNEL_QUIET) {
            if (!alertSound) channel.setSound(null, null)
            if (!alertVibrate) channel.enableVibration(false)
        }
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
}
