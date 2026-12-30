package com.sih26223.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Handles the notification "Stop" action reliably via BroadcastReceiver
 * (permitted on Android 12+ even when the app UI is backgrounded).
 */
class SensingStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        SensingForegroundService.stop(context.applicationContext)
    }
}
