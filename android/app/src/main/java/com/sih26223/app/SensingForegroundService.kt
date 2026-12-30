package com.sih26223.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

/**
 * Always-on Foreground Service that keeps Edge AI sensing, GNSS tracking,
 * BLE Mesh, mDNS scanning, and Gateway telemetry active even when the app
 * is backgrounded or the screen is locked.
 */
class SensingForegroundService : Service() {

    companion object {
        const val ACTION_START = "com.sih26223.app.ACTION_START_SENSING"
        const val ACTION_REFRESH_PERMISSIONS = "com.sih26223.app.ACTION_REFRESH_PERMISSIONS"
        const val ACTION_STOP = "com.sih26223.app.ACTION_STOP_SENSING"

        private const val CHANNEL_ID = "sih26223_sentinel_channel"
        private const val NOTIFICATION_ID = 26223

        fun start(context: Context) {
            val intent = Intent(context, SensingForegroundService::class.java).setAction(ACTION_START)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun refreshPermissions(context: Context) {
            val intent = Intent(context, SensingForegroundService::class.java).setAction(ACTION_REFRESH_PERMISSIONS)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            SensingRuntime.stopAllFeatures(userRequested = true)
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            nm?.cancel(NOTIFICATION_ID)
            context.stopService(Intent(context, SensingForegroundService::class.java))
        }
    }

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var observerJob: kotlinx.coroutines.Job? = null

    override fun onCreate() {
        super.onCreate()
        SensingRuntime.ensureInitialized(this)
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                SensingRuntime.stopAllFeatures(userRequested = true)
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_REFRESH_PERMISSIONS -> {
                promoteToForeground(
                    buildNotification(
                        "${SensingRuntime.statusText.value} · ${SensingRuntime.gatewayStateText.value}"
                    )
                )
                SensingRuntime.reprofileAfterPermissions(this)
            }
            else -> {
                promoteToForeground(
                    buildNotification("SIH 2026 Sentinel Active · Initializing sensors & cloud link")
                )
                SensingRuntime.startAllFeatures(this)
                observeStatusForNotification()
            }
        }
        return START_STICKY
    }

    private fun promoteToForeground(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val hasLoc = SensingRuntime.hasLocationPermission(this)
            val fgsType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                if (hasLoc) {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION or ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                } else {
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
                }
            } else {
                if (hasLoc) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            }
            startForeground(NOTIFICATION_ID, notification, fgsType)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun observeStatusForNotification() {
        if (observerJob?.isActive == true) return
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        observerJob = serviceScope.launch {
            combine(SensingRuntime.statusText, SensingRuntime.gatewayStateText) { status, gw ->
                "$status · $gw"
            }.collect { summary ->
                if (SensingRuntime.isSensing.value) {
                    nm.notify(NOTIFICATION_ID, buildNotification(summary))
                }
            }
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "SIH 2026 Always-On Sensing",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "Keeps seismic sensing, GNSS tracking, and emergency mesh active."
                setShowBadge(false)
            }
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            nm.createNotificationChannel(channel)
        }
    }

    private fun buildNotification(contentText: String): Notification {
        val openAppIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val stopIntent = PendingIntent.getBroadcast(
            this,
            1,
            Intent(this, SensingStopReceiver::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_menu_compass)
            .setContentTitle("SIH 2026 Citizen Sensor Active")
            .setContentText(contentText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(openAppIntent)
            .addAction(android.R.drawable.ic_media_pause, "Stop", stopIntent)
            .build()
    }

    override fun onDestroy() {
        observerJob?.cancel()
        observerJob = null
        stopForeground(STOP_FOREGROUND_REMOVE)
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null
}
