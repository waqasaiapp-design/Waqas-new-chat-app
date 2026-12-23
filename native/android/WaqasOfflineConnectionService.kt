package com.waqaspos.waqaschat.nearby

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Foreground service (`connectedDevice`) that keeps active offline peer-to-peer
 * connections (Google Nearby Connections / Wi-Fi Direct / BLE GATT) alive when
 * the phone screen locks or the user switches to another app.
 *
 * Only runs while at least one peer is connected or actively reconnecting, and
 * exposes a manual Disconnect action in the persistent notification.
 */
class WaqasOfflineConnectionService : Service() {

    companion object {
        const val CHANNEL_ID = "waqas_offline_connection_channel"
        const val NOTIFICATION_ID = 4208

        const val ACTION_START_OR_UPDATE = "com.waqaspos.waqaschat.nearby.ACTION_START_OR_UPDATE"
        const val ACTION_STOP = "com.waqaspos.waqaschat.nearby.ACTION_STOP"
        const val ACTION_DISCONNECT_ALL = "com.waqaspos.waqaschat.nearby.ACTION_DISCONNECT_ALL"

        const val EXTRA_CONNECTED_COUNT = "connectedCount"
        const val EXTRA_RECONNECTING_COUNT = "reconnectingCount"
        const val EXTRA_PRIMARY_PEER_NAME = "primaryPeerName"

        @Volatile
        var isServiceActive: Boolean = false
            private set

        @Volatile
        var onManualDisconnectAll: (() -> Unit)? = null

        @Volatile
        private var lastConnectedCount: Int = -1

        @Volatile
        private var lastReconnectingCount: Int = -1

        @Volatile
        private var lastPeerName: String = ""

        fun startOrUpdate(
            context: Context,
            connectedCount: Int,
            reconnectingCount: Int,
            primaryPeerName: String
        ) {
            if (connectedCount <= 0 && reconnectingCount <= 0) {
                stop(context)
                return
            }

            // Avoid redundant startForegroundService / notification churn when nothing changed.
            if (
                isServiceActive &&
                lastConnectedCount == connectedCount &&
                lastReconnectingCount == reconnectingCount &&
                lastPeerName == primaryPeerName
            ) {
                return
            }

            lastConnectedCount = connectedCount
            lastReconnectingCount = reconnectingCount
            lastPeerName = primaryPeerName

            val intent = Intent(context, WaqasOfflineConnectionService::class.java).apply {
                action = ACTION_START_OR_UPDATE
                putExtra(EXTRA_CONNECTED_COUNT, connectedCount)
                putExtra(EXTRA_RECONNECTING_COUNT, reconnectingCount)
                putExtra(EXTRA_PRIMARY_PEER_NAME, primaryPeerName)
            }
            try {
                if (isServiceActive) {
                    context.startService(intent)
                } else {
                    ContextCompat.startForegroundService(context, intent)
                }
            } catch (_: Exception) {
                // Background start restrictions on some OEM skins; keep state consistent.
            }
        }

        fun stop(context: Context) {
            lastConnectedCount = -1
            lastReconnectingCount = -1
            lastPeerName = ""
            if (!isServiceActive) return
            try {
                context.stopService(Intent(context, WaqasOfflineConnectionService::class.java))
            } catch (_: Exception) {
            }
        }
    }

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var currentConnectedCount: Int = 0
    private var currentReconnectingCount: Int = 0
    private var currentPeerName: String = ""

    override fun onCreate() {
        super.onCreate()
        ensureNotificationChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_DISCONNECT_ALL -> {
                onManualDisconnectAll?.invoke()
                releaseLocks()
                stopForegroundCompat()
                isServiceActive = false
                stopSelf()
                return START_NOT_STICKY
            }

            ACTION_STOP -> {
                releaseLocks()
                stopForegroundCompat()
                isServiceActive = false
                stopSelf()
                return START_NOT_STICKY
            }

            ACTION_START_OR_UPDATE -> {
                currentConnectedCount = intent.getIntExtra(EXTRA_CONNECTED_COUNT, currentConnectedCount)
                currentReconnectingCount = intent.getIntExtra(EXTRA_RECONNECTING_COUNT, currentReconnectingCount)
                currentPeerName = intent.getStringExtra(EXTRA_PRIMARY_PEER_NAME) ?: currentPeerName

                if (currentConnectedCount <= 0 && currentReconnectingCount <= 0) {
                    releaseLocks()
                    stopForegroundCompat()
                    isServiceActive = false
                    stopSelf()
                    return START_NOT_STICKY
                }

                acquireLocks()
                val notification = buildNotification(
                    currentConnectedCount,
                    currentReconnectingCount,
                    currentPeerName
                )
                if (!isServiceActive) {
                    promoteToForeground(notification)
                } else {
                    updateNotification(notification)
                }
                return START_STICKY
            }

            else -> {
                // Restarted by OS (START_STICKY) — keep alive only if prior peer counts remain active.
                if (currentConnectedCount <= 0 && currentReconnectingCount <= 0) {
                    releaseLocks()
                    isServiceActive = false
                    stopSelf()
                    return START_NOT_STICKY
                }
                acquireLocks()
                promoteToForeground(
                    buildNotification(
                        currentConnectedCount,
                        currentReconnectingCount,
                        currentPeerName
                    )
                )
                return START_STICKY
            }
        }
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Keep the offline peer link alive when the user swipes the app from recents
        // until the user taps Disconnect manually.
        if (currentConnectedCount > 0 || currentReconnectingCount > 0) {
            acquireLocks()
            updateNotification(
                buildNotification(
                    currentConnectedCount,
                    currentReconnectingCount,
                    currentPeerName
                )
            )
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        releaseLocks()
        isServiceActive = false
        lastConnectedCount = -1
        lastReconnectingCount = -1
        lastPeerName = ""
        super.onDestroy()
    }

    private fun promoteToForeground(notification: Notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE
                }
                startForeground(NOTIFICATION_ID, notification, fgsType)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            isServiceActive = true
        } catch (_: Exception) {
            // Avoid crashing if notification permission or OEM FGS policy denies start.
            isServiceActive = false
            stopSelf()
        }
    }

    private fun stopForegroundCompat() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE)
            } else {
                @Suppress("DEPRECATION")
                stopForeground(true)
            }
        } catch (_: Exception) {
        }
    }

    private fun updateNotification(notification: Notification) {
        try {
            val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            mgr?.notify(NOTIFICATION_ID, notification)
        } catch (_: Exception) {
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        if (mgr.getNotificationChannel(CHANNEL_ID) != null) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "WAQAS Offline Connection",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps offline Bluetooth and Wi-Fi Direct chat connections active."
            setShowBadge(false)
        }
        mgr.createNotificationChannel(channel)
    }

    private fun buildNotification(
        connectedCount: Int,
        reconnectingCount: Int,
        peerName: String
    ): Notification {
        val openAppIntent = packageManager.getLaunchIntentForPackage(packageName)?.apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPendingIntent = openAppIntent?.let {
            PendingIntent.getActivity(
                this,
                4201,
                it,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }

        val disconnectIntent = Intent(this, WaqasOfflineConnectionService::class.java).apply {
            action = ACTION_DISCONNECT_ALL
        }
        val disconnectPendingIntent = PendingIntent.getService(
            this,
            4202,
            disconnectIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val title = when {
            connectedCount > 0 && reconnectingCount > 0 ->
                "Offline Chat: $connectedCount Connected, $reconnectingCount Reconnecting"
            connectedCount == 1 && peerName.isNotBlank() ->
                "Offline Chat Connected: $peerName"
            connectedCount > 0 ->
                "Offline Chat Connected ($connectedCount devices)"
            else ->
                "Offline Chat Reconnecting..."
        }

        val body = if (connectedCount > 0) {
            "Local connection stays active in the background until you disconnect."
        } else {
            "Attempting to restore your nearby device link automatically."
        }

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle(title)
            .setContentText(body)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .apply {
                if (contentPendingIntent != null) setContentIntent(contentPendingIntent)
            }
            .addAction(
                android.R.drawable.ic_menu_close_clear_cancel,
                "Disconnect",
                disconnectPendingIntent
            )
            .build()
    }

    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "WaqasChat::OfflineConnectionWakeLock"
                )?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wakeLock?.isHeld == false) {
                // Keep CPU awake for Nearby heartbeats & sockets during screen lock without hard-timeout drop.
                wakeLock?.acquire()
            }
        } catch (_: Exception) {
        }

        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm?.createWifiLock(mode, "WaqasChat::OfflineConnectionWifiLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseLocks() {
        try {
            wakeLock?.let { if (it.isHeld) it.release() }
        } catch (_: Exception) {
        }
        try {
            wifiLock?.let { if (it.isHeld) it.release() }
        } catch (_: Exception) {
        }
    }
}
