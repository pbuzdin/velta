package org.velta

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.app.NotificationCompat.MessagingStyle
import androidx.core.graphics.drawable.IconCompat
import java.util.concurrent.ConcurrentHashMap

// Incoming-message notifications with the official Delta Chat look:
// MessagingStyle conversations (group name as title, sender name as the
// second line, plain message text below — never a "Group: text" prefix),
// the sender's avatar in the left slot via the messaging Person, and the
// chat avatar as largeIcon on the right. Consecutive messages for the same
// chat append to one conversation notification instead of stacking cards.
//
// Called from Rust (bg_notify_incoming) over JNI, like InAppBrowser.open.
object Notifications {
    private const val CHANNEL_ID = "velta-messages"
    private const val CHANNEL_ID_QUIET = "velta-messages-quiet"
    private const val BASE_NOTIFICATION_ID = 20000

    // Per-account group summary (#433 follow-up, KMP #906 parity). Posted
    // under the tag velta-msg.<accountId>, so its id never meets a chat
    // card's untagged id (20000..119999).
    private const val SUMMARY_NOTIFICATION_ID = 30000
    internal const val EXTRA_ID = "id"

    // Live conversation state per chat ("account:chatId") so follow-up
    // messages append to the existing notification instead of resetting it.
    private val styles = ConcurrentHashMap<String, MessagingStyle>()

    // Drawer notification prefs, written by Rust (set_notify_prefs) into the
    // app files dir as JSON; missing file or keys = defaults (all on).
    private fun pref(context: Context, key: String, default: Boolean): Boolean =
        try {
            val file = java.io.File(context.filesDir, "notify-prefs.json")
            if (file.exists()) {
                val obj = org.json.JSONObject(file.readText())
                if (obj.has(key)) obj.getBoolean(key) else default
            } else default
        } catch (_: Exception) { default }

    // Vibration/sound live on the CHANNEL: Android freezes most channel
    // settings after creation, so prefs pick the channel id — flipping a
    // switch lands in a fresh channel whose settings apply immediately.
    private fun channelFor(context: Context): String {
        val vibration = pref(context, "vibration", true)
        val sound = pref(context, "in_chat_sounds", true)
        val id = if (vibration && sound) CHANNEL_ID else CHANNEL_ID_QUIET
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (Build.VERSION.SDK_INT >= 26) {
            val channel = NotificationChannel(id, "Messages", NotificationManager.IMPORTANCE_HIGH)
            if (!sound) channel.setSound(null, null)
            if (!vibration) channel.enableVibration(false)
            manager.createNotificationChannel(channel)
        }
        return id
    }

    @JvmStatic
    fun show(
        context: Context,
        chatKey: String,
        isGroup: Boolean,
        chatName: String,
        chatAvatarPath: String?,
        senderName: String,
        senderAvatarPath: String?,
        text: String,
        timestampMs: Long,
        chatLinkToken: String,
    ) {
        val channelId = channelFor(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        val senderBitmap = decode(senderAvatarPath)
        val senderBuilder = Person.Builder().setName(senderName)
        if (senderBitmap != null) senderBuilder.setIcon(IconCompat.createWithBitmap(senderBitmap))
        val sender = senderBuilder.build()

        val existing = styles[chatKey]
        val style: MessagingStyle
        if (existing != null) {
            style = existing
        } else {
            style = MessagingStyle(sender)
            if (isGroup) style.setConversationTitle(chatName)
            style.setGroupConversation(isGroup)
        }
        style.addMessage(text, timestampMs, sender)

        val builder = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(context.applicationInfo.icon)
            .setStyle(style)
            .setAutoCancel(true)
        // Message notifications share a per-account group (Delta Chat
        // parity: NotificationCenter.setGroup(GRP_MSG + accountId)) so the
        // shade bundles them apart from the ungrouped background-sync card.
        builder.setCategory(NotificationCompat.CATEGORY_MESSAGE)
        val group = groupFor(chatKey)
        val id = BASE_NOTIFICATION_ID + stableId(chatKey)
        builder.setGroup(group)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setDeleteIntent(dismissIntent(context, id))
        val chatBitmap = decode(chatAvatarPath)
        if (chatBitmap != null) builder.setLargeIcon(chatBitmap)
        // Tap opens the chat (issue #20): an explicit VIEW intent carrying
        // velta://chat?account=<id>&chat=<id>&t=<token>. The runtime (tao)
        // turns VIEW data into RunEvent::Opened on both cold start (onCreate)
        // and warm start (singleTask -> onNewIntent); lib.rs forwards it to
        // the WebView's existing deep-link path, which checks the token,
        // selects the account, and opens the chat.
        val open = Intent(Intent.ACTION_VIEW, Uri.parse(chatLink(chatKey, chatLinkToken)))
            .setClass(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        builder.setContentIntent(
            android.app.PendingIntent.getActivity(
                context,
                chatKey.hashCode(),
                open,
                android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
            )
        )

        manager.notify(id, builder.build())
        styles[chatKey] = style
        postSummary(context, manager, group, channelId)
    }

    /** Drop conversation state (called when notifications are cleared). */
    @JvmStatic
    fun clear(chatKey: String) {
        styles.remove(chatKey)
    }

    private fun groupFor(chatKey: String) = "velta-msg." + chatKey.substringBefore(":")

    // Without a summary of its own, Android leaves the group's cards
    // unbundled (#433 set the group only). Silent: the children alert.
    private fun postSummary(context: Context, manager: NotificationManager, group: String, channelId: String) {
        val launch = Intent(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .setClass(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        val note = NotificationCompat.Builder(context, channelId)
            .setSmallIcon(context.applicationInfo.icon)
            .setContentTitle("Velta")
            .setContentText(context.getString(R.string.notification_group_messages))
            .setContentIntent(
                android.app.PendingIntent.getActivity(
                    context,
                    group.hashCode(),
                    launch,
                    android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
                )
            )
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setGroup(group)
            .setGroupSummary(true)
            .setGroupAlertBehavior(NotificationCompat.GROUP_ALERT_CHILDREN)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .build()
        try {
            manager.notify(group, SUMMARY_NOTIFICATION_ID, note)
        } catch (_: SecurityException) {
        }
    }

    private fun dismissIntent(context: Context, id: Int): android.app.PendingIntent {
        val intent = Intent(context, MessageGroupDismissReceiver::class.java)
            .putExtra(EXTRA_ID, id)
        return android.app.PendingIntent.getBroadcast(
            context,
            id,
            intent,
            android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** Cancel each account summary that has no chat card left on the shade.
     *  [goneId] is a card being dismissed whose deleteIntent may arrive
     *  while the shade still lists it. */
    fun dropEmptySummaries(context: Context, goneId: Int = -1) {
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val active = try {
            manager.activeNotifications
        } catch (_: RuntimeException) {
            return
        }
        fun isSummary(n: Notification) = n.flags and Notification.FLAG_GROUP_SUMMARY != 0
        for (summary in active) {
            val group = summary.notification.group ?: continue
            if (summary.tag != group || !group.startsWith("velta-msg.") || !isSummary(summary.notification)) continue
            val children = active.count {
                it.tag == null && it.id != goneId && it.notification.group == group && !isSummary(it.notification)
            }
            if (children == 0) manager.cancel(group, summary.id)
        }
    }

    // chatKey is "account:chatId" (kotlin_notify_incoming in lib.rs).
    // The token is the shell's chat-link-token; the page rejects a tap
    // without it (issue #23).
    private fun chatLink(chatKey: String, token: String): String =
        "velta://chat?account=${chatKey.substringBefore(':')}&chat=${chatKey.substringAfter(':')}&t=${Uri.encode(token)}"

    private fun stableId(key: String): Int = (key.hashCode() and 0x7fffffff) % 100000

    private fun decode(path: String?): android.graphics.Bitmap? {
        if (path.isNullOrEmpty()) return null
        return try {
            BitmapFactory.decodeFile(path)
        } catch (_: Throwable) {
            null
        }
    }
}

/** A chat card was swiped away or cleared: drop its account summary if it
 *  was the last one (KMP #906 MessageGroupDismissReceiver parity). */
class MessageGroupDismissReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        Notifications.dropEmptySummaries(context, intent.getIntExtra(Notifications.EXTRA_ID, -1))
    }
}
