package com.sih26223.sensing.sensing

import com.sih26223.sensing.model.DeviceTier
import com.sih26223.sensing.model.OrientationInvariantFeatures
import com.sih26223.sensing.model.SensorKind
import com.sih26223.sensing.util.MathUtils
import kotlin.math.abs

/**
 * Computes orientation-invariant, timestamp-resampled features from sensor windows:
 * - Resamples irregular SensorEvent timestamps to a fixed rate via linear interpolation.
 * - Removes static 3D gravity vector per axis + applies zero-phase [0.4..20 Hz] bandpass.
 * - Projects 3D dynamic acceleration onto its dominant PCA axis for Welch PSD peak estimation
 *   (eliminates the 2f frequency doubling caused by rectified |a|-g).
 * - Gates activity with a low-power STA/LTA detector that auto-resets on quiet baseline.
 */
class OrientationIndependentFeatureExtractor(
    private val targetSampleRateHz: Float = 50f
) {
    private var lastBaroHpa: Float? = null
    private var lastBaroTimestampMs: Long = 0L
    private var lastStaLtaTimestampNs: Long = Long.MIN_VALUE
    private var staLtaDetector = StaLtaDetector(sampleRateHz = targetSampleRateHz)

    var lastPsdResult: WelchPsdResult? = null
        private set

    fun extract(
        buffer: SensorSampleBuffer,
        gnssFix: GnssFix?,
        tier: DeviceTier,
        qualitySnapshot: Map<SensorKind, Float>,
        enableFft: Boolean,
        sampleRateHz: Float = targetSampleRateHz
    ): OrientationInvariantFeatures {
        val rawSamples = buffer.peekSamples(SensorKind.ACCELEROMETER, 256)
        val resampled = SignalProcessor.resampleUniform(rawSamples, sampleRateHz)

        var accelMean = 0f
        var accelStd = 0f
        var jerkRms = 0f
        var peakFreqHz = 0f
        var energyLow = 0f
        var energyMid = 0f
        var observedRate = 0f
        var staState = StaLtaDetector.State(
            isAwake = staLtaDetector.isAwake,
            ratio = staLtaDetector.lastRatio,
            sta = staLtaDetector.lastSta,
            lta = staLtaDetector.lastLta
        )

        if (resampled != null) {
            observedRate = resampled.observedRateHz
            val inv = SignalProcessor.extractOrientationInvariantSignals(
                x = resampled.x,
                y = resampled.y,
                z = resampled.z,
                sampleRateHz = resampled.sampleRateHz
            )

            accelMean = MathUtils.mean(inv.dynamicMagnitude)
            accelStd = MathUtils.std(inv.dynamicMagnitude)
            jerkRms = computeJerkRms(inv.dynamicMagnitude, resampled.sampleRateHz)

            // Feed only newly arrived uniform samples into STA/LTA to keep time constants accurate
            for (i in resampled.timestampsNs.indices) {
                if (resampled.timestampsNs[i] > lastStaLtaTimestampNs) {
                    staState = staLtaDetector.update(inv.dynamicMagnitude[i])
                    lastStaLtaTimestampNs = resampled.timestampsNs[i]
                }
            }

            if (enableFft && inv.pcaPrimary.size >= 32) {
                val psd = SignalProcessor.welchPsd(inv.pcaPrimary, resampled.sampleRateHz)
                lastPsdResult = psd
                peakFreqHz = psd.peakFrequencyHz
                energyLow = psd.bandEnergyLowHz
                energyMid = psd.bandEnergyMidHz
            }
        }

        val gyroMag = buffer.peekMagnitudes(SensorKind.GYROSCOPE, 128)
        val gyroMean = MathUtils.mean(gyroMag)
        val gyroStd = MathUtils.std(gyroMag)

        val baroSample = buffer.latest(SensorKind.BAROMETER)
        val baroHpa = baroSample?.magnitude
        val baroDelta = computeBaroDelta(baroHpa, baroSample?.timestampNs?.div(1_000_000) ?: 0L)

        val magSample = buffer.latest(SensorKind.MAGNETOMETER)
        val magStrength = magSample?.magnitude

        return OrientationInvariantFeatures(
            timestampMs = System.currentTimeMillis(),
            accelMagnitudeMean = accelMean,
            accelMagnitudeStd = accelStd,
            accelJerkRms = jerkRms,
            gyroMagnitudeMean = gyroMean,
            gyroMagnitudeStd = gyroStd,
            vibrationEnergyLowBand = energyLow,
            vibrationEnergyMidBand = energyMid,
            baroPressureHpa = baroHpa,
            baroDeltaHpaPerMin = baroDelta,
            magFieldStrengthUt = magStrength,
            latitude = gnssFix?.latitude,
            longitude = gnssFix?.longitude,
            gpsAccuracyM = gnssFix?.accuracyM,
            speedMps = gnssFix?.speedMps,
            deviceTier = tier,
            sensorQualitySnapshot = qualitySnapshot,
            peakFrequencyHz = peakFreqHz,
            observedSampleRateHz = observedRate,
            staLtaRatio = staState.ratio,
            isStaLtaAwake = staState.isAwake
        )
    }

    private fun computeJerkRms(dynamicMag: FloatArray, sampleRateHz: Float): Float {
        if (dynamicMag.size < 3 || sampleRateHz <= 0f) return 0f
        var sum = 0f
        var count = 0
        for (i in 1 until dynamicMag.size) {
            val jerk = (dynamicMag[i] - dynamicMag[i - 1]) * sampleRateHz
            sum += jerk * jerk
            count++
        }
        return if (count > 0) kotlin.math.sqrt(sum / count) else 0f
    }

    private fun computeBaroDelta(currentHpa: Float?, timestampMs: Long): Float? {
        if (currentHpa == null) return null
        val prev = lastBaroHpa ?: run {
            lastBaroHpa = currentHpa
            lastBaroTimestampMs = timestampMs
            return null
        }
        val dtMin = (timestampMs - lastBaroTimestampMs).coerceAtLeast(1L) / 60_000f
        val delta = (currentHpa - prev) / dtMin
        lastBaroHpa = currentHpa
        lastBaroTimestampMs = timestampMs
        return delta
    }
}

/**
 * On-device event detector gated by STA/LTA wake state and orientation-invariant features.
 */
class LocalEventDetector {

    fun detect(features: OrientationInvariantFeatures): LocalDetection? {
        val quality = features.sensorQualitySnapshot[SensorKind.ACCELEROMETER] ?: 0.5f
        val baroDropThreshold = -0.5f // hPa/min — rapid pressure drop

        if (features.isStaLtaAwake && features.accelMagnitudeStd > 0.35f) {
            val stdScore = (features.accelMagnitudeStd / 3.5f).coerceIn(0f, 1f)
            val staScore = ((features.staLtaRatio - 2.0f) / 6.0f).coerceIn(0f, 1f)
            val conf = ((0.6f * stdScore + 0.4f * staScore) * (0.7f + 0.3f * quality)).coerceIn(0f, 1f)
            return LocalDetection("VIBRATION_ANOMALY", confidence = conf)
        }

        if (features.baroDeltaHpaPerMin != null && features.baroDeltaHpaPerMin < baroDropThreshold) {
            return LocalDetection(
                "PRESSURE_DROP",
                confidence = abs(features.baroDeltaHpaPerMin / 2f).coerceIn(0f, 1f)
            )
        }

        return null
    }
}

data class LocalDetection(val type: String, val confidence: Float)
