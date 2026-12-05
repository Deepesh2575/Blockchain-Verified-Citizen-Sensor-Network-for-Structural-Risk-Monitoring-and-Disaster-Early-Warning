package com.sih26223.sensing.ml

import android.content.Context
import com.sih26223.sensing.model.AnomalyModelConfig
import com.sih26223.sensing.model.AnomalyModelSize
import com.sih26223.sensing.model.DeviceCapabilityReport
import com.sih26223.sensing.model.SensorKind
import com.sih26223.sensing.model.VibrationAnomalyResult
import com.sih26223.sensing.model.VibrationFeatureVector
import com.sih26223.sensing.sensing.BatteryAwareSamplingController
import com.sih26223.sensing.sensing.SensorSampleBuffer
import com.sih26223.sensing.sensing.SignalProcessor

/**
 * End-to-end Edge AI pipeline orchestrator:
 *
 * ```
 * Timestamped XYZ → Resample 50Hz → Gravity/Bandpass/PCA1 → Features → int8 TFLite → AnomalyResult
 * ```
 */
class VibrationAnomalyPipeline(
    context: Context,
    report: DeviceCapabilityReport,
    batteryController: BatteryAwareSamplingController,
    forceModelSize: AnomalyModelSize? = null
) : AutoCloseable {

    val config: AnomalyModelConfig = AnomalyModelSelector.select(
        report = report,
        batteryMode = batteryController.currentBatteryMode(),
        forceSize = forceModelSize
    )

    private val detector = TfliteVibrationAnomalyDetector(context, config)

    val warmupSamples: Int = config.windowSamples

    fun process(
        sampleBuffer: SensorSampleBuffer,
        timestampMs: Long = System.currentTimeMillis()
    ): VibrationAnomalyResult? {
        val rawSamples = sampleBuffer.peekSamples(SensorKind.ACCELEROMETER, config.windowSamples * 2)
        val resampled = SignalProcessor.resampleUniform(rawSamples, config.sampleRateHz) ?: return null
        val inv = SignalProcessor.extractOrientationInvariantSignals(
            x = resampled.x,
            y = resampled.y,
            z = resampled.z,
            sampleRateHz = resampled.sampleRateHz
        )
        if (inv.pcaPrimary.size < config.windowSamples) return null

        val latestWindow = inv.pcaPrimary.copyOfRange(
            inv.pcaPrimary.size - config.windowSamples,
            inv.pcaPrimary.size
        )

        val featureValues = VibrationFeatureExtractor.extract(
            accelWindow = latestWindow,
            sampleRateHz = config.sampleRateHz,
            gyroWindow = null,
            sensorQuality = 1f,
            featureCount = config.inputFeatureDim
        )

        val featureVector = VibrationFeatureVector(
            timestampMs = timestampMs,
            values = featureValues,
            featureNames = VibrationFeatureExtractor.ALL_FEATURE_NAMES.take(config.inputFeatureDim),
            rawWindow = if (config.useRawWindow) latestWindow else null,
            spectrogramPatch = null
        )

        return detector.infer(featureVector)
    }

    override fun close() {
        detector.close()
    }
}
