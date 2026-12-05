package com.sih26223.sensing.sensing

import kotlin.math.abs

/**
 * Low-power Short-Term Average / Long-Term Average (STA/LTA) seismic trigger gate.
 * Replaces the one-shot Android TYPE_SIGNIFICANT_MOTION trigger:
 * - Works when a phone is stationary on a table or mounted on a structure.
 * - Automatically resets isAwake=false once shaking subsides for holdoverSamples.
 * - Freezes LTA adaptation while awake so sustained earthquakes do not self-mask.
 */
class StaLtaDetector(
    sampleRateHz: Float = 50f,
    shortWindowSec: Float = 0.5f,
    longWindowSec: Float = 10.0f,
    private val triggerRatio: Float = 3.0f,
    private val detriggerRatio: Float = 1.5f,
    private val minStaMagnitude: Float = 0.08f,
    holdoverSec: Float = 2.0f
) {
    private val staAlpha: Float = (1f / (shortWindowSec * sampleRateHz).coerceAtLeast(1f)).coerceIn(0.001f, 1f)
    private val ltaAlpha: Float = (1f / (longWindowSec * sampleRateHz).coerceAtLeast(1f)).coerceIn(0.0005f, 0.5f)
    private val holdoverSamples: Int = (holdoverSec * sampleRateHz).toInt().coerceAtLeast(1)

    private var sta = 0f
    private var lta = 0.05f
    private var sampleCount = 0
    private var quietSamplesSinceTrigger = 0

    var isAwake: Boolean = false
        private set

    var lastRatio: Float = 0f
        private set

    var lastSta: Float = 0f
        private set

    var lastLta: Float = lta
        private set

    fun update(dynamicAccelMag: Float): State {
        val x = abs(dynamicAccelMag)
        sampleCount++

        sta = if (sampleCount == 1) x else sta + staAlpha * (x - sta)

        // Freeze LTA while awake so the quake energy doesn't pull LTA up and prematurely sleep
        if (!isAwake) {
            lta = if (sampleCount == 1) maxOf(0.03f, x) else lta + ltaAlpha * (x - lta)
        }

        val denom = lta.coerceAtLeast(0.02f)
        val ratio = sta / denom
        lastRatio = ratio
        lastSta = sta
        lastLta = lta

        // Warmup period of 10 samples before permitting triggers
        if (sampleCount >= 10) {
            if (!isAwake) {
                if (sta >= minStaMagnitude && ratio >= triggerRatio) {
                    isAwake = true
                    quietSamplesSinceTrigger = 0
                }
            } else {
                if (ratio <= detriggerRatio || sta < minStaMagnitude * 0.5f) {
                    quietSamplesSinceTrigger++
                    if (quietSamplesSinceTrigger >= holdoverSamples) {
                        isAwake = false
                        quietSamplesSinceTrigger = 0
                    }
                } else {
                    quietSamplesSinceTrigger = 0
                }
            }
        }

        return State(isAwake = isAwake, ratio = ratio, sta = sta, lta = lta)
    }

    fun updateBatch(dynamicMagnitudes: FloatArray): State {
        var state = State(isAwake, lastRatio, sta, lta)
        for (m in dynamicMagnitudes) {
            state = update(m)
        }
        return state
    }

    fun reset() {
        sta = 0f
        lta = 0.05f
        sampleCount = 0
        quietSamplesSinceTrigger = 0
        isAwake = false
        lastRatio = 0f
    }

    data class State(
        val isAwake: Boolean,
        val ratio: Float,
        val sta: Float,
        val lta: Float
    )
}
