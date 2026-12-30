package org.velta

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat

// Foreground service that keeps the Velta process alive while the activity
// is gone: the Delta Chat core is linked into this process, so as long as
// the service runs, IMAP/SMTP (and the Rust background event poller that
// posts incoming-message notifications) keep working in the background.
// remoteMessaging (not dataSync) avoids Android 15's 6-hour daily FGS cap.
class CoreService : Service() {
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    // Instance JNI (lib.rs). VeltaApp loads velta_app.so in every process;
    // callers still catch UnsatisfiedLinkError in case that failed.
    private external fun networkAvailable(available: Boolean)

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, getString(R.string.bg_channel_name), NotificationManager.IMPORTANCE_MIN)
        )
        // No wake lock: a permanent PARTIAL_WAKE_LOCK kept the CPU awake all
        // day (Play vitals "excessive wake locks") and Doze ignores it anyway.
        // An IMAP IDLE socket wakes the CPU when data arrives, like upstream
        // Delta Chat's KeepAliveService; the battery exemption covers Doze.
        registerNetworkCallback()
    }

    override fun onDestroy() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        networkCallback?.let { cb ->
            try {
                cm?.unregisterNetworkCallback(cb)
            } catch (_: Exception) {
            }
        }
        networkCallback = null
        super.onDestroy()
    }

    private fun registerNetworkCallback() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = notify(true)
            override fun onLost(network: Network) = notify(false)
            private fun notify(available: Boolean) {
                try {
                    networkAvailable(available)
                } catch (_: UnsatisfiedLinkError) {
                }
            }
        }
        try {
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        } catch (_: Exception) {
        }
    }

    // Tapping the persistent notification opens Velta (#82). Same intent the
    // launcher fires: MAIN/LAUNCHER aimed at MainActivity, which is
    // singleTask, so a running task is brought to the front (onNewIntent)
    // instead of a second instance being created, and a dead activity is
    // started fresh. No data URI and no extras on purpose: the velta://chat
    // deep-link path of the message notifications (#20, Notifications.kt)
    // only reacts to VIEW data, so this tap just opens the app where it was.
    private fun openAppIntent(): PendingIntent {
        val launch = Intent(Intent.ACTION_MAIN)
            .addCategory(Intent.CATEGORY_LAUNCHER)
            .setClass(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED)
        return PendingIntent.getActivity(
            this,
            0,
            launch,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
    }

    private fun buildNotification(syncing: Boolean) =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(applicationInfo.icon)
            // The package label, not a hardcoded name: side-by-side builds
            // (org.velta.test) then self-identify in the shade. loadLabel,
            // not the app_name resource — the i18n gate excludes that
            // resource from Kotlin references on purpose.
            .setContentTitle(applicationInfo.loadLabel(packageManager).toString())
            .setContentText(getString(if (syncing) R.string.bg_syncing else R.string.bg_not_syncing))
            .setContentIntent(openAppIntent())
            .setOngoing(true)
            // Timestamp suppressed and MIN priority: a status card that grows
            // an "1 hour ago" stamp reads as stale sync, and the shade
            // bottom-sorts it like Delta Chat's KeepAliveService
            // (setWhen(0) + PRIORITY_MIN) and the KMP client's FGS already do.
            .setWhen(0)
            .setShowWhen(false)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            // Own group + self-summary (#905 in KMP). Message cards group
            // under "velta-msg.<account>" with no posted summary; without an
            // own group the shade adopts this ongoing card into the bundle.
            .setGroup(SYNC_GROUP)
            .setGroupSummary(true)
            .build()

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // "Use background connection" off: no persistent notification, no
        // background core. startForeground first (a startForegroundService
        // must reach it), then go away.
        if (!UnifiedPushBridge.fallbackEnabled(this)) {
            startForegroundCompat(buildNotification(false))
            stopForegroundCompat()
            stopSelf()
            return START_NOT_STICKY
        }
        // A sticky restart after the process died has no activity: start the
        // core here so the service really syncs (audit item 1). With the UI
        // up this reuses the core Tauri setup created.
        val starting = VeltaCore.ensureStarted(this)
        startForegroundCompat(buildNotification(starting))
        // Never claim to sync while no core runs: re-check once init had
        // time to finish (Accounts::new on a cold start).
        if (starting) {
            Handler(Looper.getMainLooper()).postDelayed({ refreshNotification() }, CORE_CHECK_MS)
        }
        // STICKY: the system restarts the service after a kill, and the
        // restart starts the core again (above).
        return START_STICKY
    }

    private fun startForegroundCompat(notification: android.app.Notification) {
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun stopForegroundCompat() {
        stopForeground(STOP_FOREGROUND_REMOVE) // minSdk 24
    }

    private fun refreshNotification() {
        if (VeltaCore.running()) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        try {
            manager.notify(NOTIFICATION_ID, buildNotification(false))
        } catch (_: SecurityException) {
        }
    }

    companion object {
        const val CHANNEL_ID = "velta-core"
        const val NOTIFICATION_ID = 1
        private const val SYNC_GROUP = "velta-sync"
        private const val CORE_CHECK_MS = 30_000L

        // Static mode entry point: scheduled alarms keep calling start(),
        // while JNI and push callbacks use sync().
        @JvmStatic
        fun start(context: Context) {
            sync(context)
        }

        @JvmStatic
        fun sync(context: Context) {
            BackgroundFetchJob.sync(context)
            // A push wake fetches under this service when it runs: the stop
            // waits until all wakes finish (UnifiedPushBridge.endWake calls
            // sync again once wakesInFlight drops to 0).
            if (!UnifiedPushBridge.fallbackEnabled(context) && !UnifiedPushBridge.wakeInFlight()) {
                context.stopService(Intent(context, CoreService::class.java))
                return
            }
            try {
                androidx.core.content.ContextCompat.startForegroundService(context, Intent(context, CoreService::class.java))
            } catch (e: Exception) {
                Log.w("CoreService", "start failed: $e")
            }
        }

        const val TRANSFER_CHANNEL_ID = "velta-transfer"
        const val TRANSFER_NOTIFICATION_ID = 3

        // Profile export / second-device transfer progress (lib.rs
        // transfer_notify). permille 0..1000 = determinate bar, -2 =
        // indeterminate, -1 = remove. Independent of the background-sync
        // service: posted even when "Use background connection" is off.
        @JvmStatic
        fun transferProgress(context: Context, permille: Int, title: String, text: String) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (permille == -1) {
                manager.cancel(TRANSFER_NOTIFICATION_ID)
                return
            }
            manager.createNotificationChannel(
                NotificationChannel(TRANSFER_CHANNEL_ID, title, NotificationManager.IMPORTANCE_LOW)
            )
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val pending = launch?.let {
                PendingIntent.getActivity(context, 2, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            }
            val b = NotificationCompat.Builder(context, TRANSFER_CHANNEL_ID)
                .setSmallIcon(context.applicationInfo.icon)
                .setContentTitle(title)
                .setContentText(if (permille >= 0) "$text ${permille / 10}%" else text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setProgress(1000, permille.coerceIn(0, 1000), permille < 0)
            if (pending != null) b.setContentIntent(pending)
            try {
                manager.notify(TRANSFER_NOTIFICATION_ID, b.build())
            } catch (_: SecurityException) {
            }
        }

        const val SENDING_CHANNEL_ID = "velta-sending"
        const val SENDING_NOTIFICATION_ID = 4

        // "Sending…" while the outgoing queue drains with the app
        // backgrounded (upstream-parity with Delta Chat's
        // SendingForegroundService, scoped to when this service already
        // keeps the process alive — without it Android would freeze the
        // process mid-upload anyway). lib.rs sending_notify. on=false
        // removes the card regardless of the background-connection pref.
        @JvmStatic
        fun sendingProgress(context: Context, on: Boolean) {
            val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (!on) {
                manager.cancel(SENDING_NOTIFICATION_ID)
                return
            }
            if (!BgPrefs.backgroundConnectionEnabled(context)) return
            manager.createNotificationChannel(
                NotificationChannel(SENDING_CHANNEL_ID, context.getString(R.string.bg_channel_name), NotificationManager.IMPORTANCE_LOW)
            )
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)
            val pending = launch?.let {
                PendingIntent.getActivity(context, 3, it, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            }
            val b = NotificationCompat.Builder(context, SENDING_CHANNEL_ID)
                .setSmallIcon(context.applicationInfo.icon)
                .setContentTitle(context.getString(R.string.bg_sending))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
            if (pending != null) b.setContentIntent(pending)
            try {
                manager.notify(SENDING_NOTIFICATION_ID, b.build())
            } catch (_: SecurityException) {
            }
        }

    }
}
