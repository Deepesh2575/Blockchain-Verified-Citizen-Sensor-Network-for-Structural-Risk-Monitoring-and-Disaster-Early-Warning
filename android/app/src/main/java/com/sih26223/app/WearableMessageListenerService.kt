package com.sih26223.app

import android.util.Log
import com.google.android.gms.wearable.MessageEvent
import com.google.android.gms.wearable.WearableListenerService

/**
 * Handles genuine casualty alerts received from a paired Wear OS device.
 * Does not synthesize mock accelerometer buffers.
 */
class WearableMessageListenerService : WearableListenerService() {

    private val tag = "WearableListener"

    override fun onMessageReceived(messageEvent: MessageEvent) {
        if (messageEvent.path == "/casualty_event") {
            val payload = String(messageEvent.data, Charsets.UTF_8)
            Log.w(tag, "Received Wearable Casualty Event: $payload")
        } else {
            super.onMessageReceived(messageEvent)
        }
    }
}
