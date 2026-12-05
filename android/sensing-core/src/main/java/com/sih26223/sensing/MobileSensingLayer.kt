package com.sih26223.sensing

import android.content.Context
import android.hardware.SensorManager
import com.sih26223.sensing.ml.VibrationAnomalyPipeline
import com.sih26223.sensing.model.DeviceCapabilityReport
import com.sih26223.sensing.model.ObservationEvent
import com.sih26223.sensing.model.OrientationInvariantFeatures
import com.sih26223.sensing.model.SamplingProfile
import com.sih26223.sensing.model.SensorKind
import com.sih26223.sensing.profiler.DeviceCapabilityProfiler
import com.sih26223.sensing.profiler.SamplingProfileFactory
import com.sih26223.sensing.sensing.BatteryAwareSamplingController
import com.sih26223.sensing.sensing.GnssAcquisitionManager
import com.sih26223.sensing.sensing.LocalDetection
import com.sih26223.sensing.sensing.LocalEventDetector
import com.sih26223.sensing.sensing.OrientationIndependentFeatureExtractor
import com.sih26223.sensing.sensing.SensorAcquisitionManager
import com.sih26223.sensing.sensing.SensorSample
import com.sih26223.sensing.sensing.SensorSampleBuffer
import com.sih26223.sensing.sensing.WelchPsdResult
import com.sih26223.sensing.storage.SecureObservationStore
import com.sih26223.sensing.storage.StorageStats
import com.sih26223.sensing.util.HashUtils
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.util.UUID

data class VerifiedLocalDetection(
    val eventId: String,
    val detection: LocalDetection,
    val features: OrientationInvariantFeatures,
    val psd: WelchPsdResult?
)

/**
 * Top-level facade combining Device Capability Profiler and Mobile Sensing Layer.
 */
class MobileSensingLayer private constructor(
    private val context: Context,
    private val profiler: DeviceCapabilityProfiler,
    private val batteryController: BatteryAwareSamplingController,
    private val sampleBuffer: SensorSampleBuffer,
    private var sensorManager: SensorAcquisitionManager,
    private val gnssManager: GnssAcquisitionManager,
    private val featureExtractor: OrientationIndependentFeatureExtractor,
    private val eventDetector: LocalEventDetector,
    private val observationStore: SecureObservationStore,
    private val scope: CoroutineScope
) {
    private var capabilityReport: DeviceCapabilityReport? = null
    private var activeProfile: SamplingProfile? = null
    private var mlPipeline: VibrationAnomalyPipeline? = null
    private var sensingJob: Job? = null
    private var profileRefreshJob: Job? = null

    private val _isRunning = MutableStateFlow(false)
    val isRunning: StateFlow<Boolean> = _isRunning

    private val _lastFeatures = MutableStateFlow<OrientationInvariantFeatures?>(null)
    val lastFeatures: StateFlow<OrientationInvariantFeatures?> = _lastFeatures

    private val _lastPsd = MutableStateFlow<WelchPsdResult?>(null)
    val lastPsd: StateFlow<WelchPsdResult?> = _lastPsd

    private val _rawSamples = MutableSharedFlow<SensorSample>(extraBufferCapacity = 64)
    val rawSamples: SharedFlow<SensorSample> = _rawSamples

    private val _detections = MutableSharedFlow<VerifiedLocalDetection>(extraBufferCapacity = 16)
    val detections: SharedFlow<VerifiedLocalDetection> = _detections

    suspend fun profileDevice(hasLocationPermission: Boolean = true): DeviceCapabilityReport {
        val report = profiler.profile(hasLocationPermission)
        capabilityReport = report
        activeProfile = SamplingProfileFactory.forTier(report.tier, report.ramClassMb)

        val usable = report.sensors
            .filterValues { it.isUsable }
            .keys
            .toSet()
        val androidSensorManager = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
        sensorManager.stop()
        sensorManager = SensorAcquisitionManager(
            sensorManager = androidSensorManager,
            buffer = sampleBuffer,
            availableSensors = usable,
            onSample = { sample -> _rawSamples.tryEmit(sample) }
        )

        return report
    }

    fun currentProfile(): SamplingProfile? = activeProfile

    fun currentReport(): DeviceCapabilityReport? = capabilityReport

    fun start() {
        val report = capabilityReport
            ?: throw IllegalStateException("Call profileDevice() before start()")
        if (_isRunning.value) return

        val baseProfile = activeProfile ?: SamplingProfileFactory.forTier(report.tier, report.ramClassMb)
        val adjusted = batteryController.adjustProfile(baseProfile)
        activeProfile = adjusted

        mlPipeline?.close()
        mlPipeline = try {
            VibrationAnomalyPipeline(context, report, batteryController)
        } catch (_: Exception) {
            null
        }

        sensorManager.start(adjusted)
        if (report.gnss.isUsable) {
            gnssManager.start(adjusted.gpsIntervalMs)
        }

        _isRunning.value = true
        sensingJob = scope.launch { sensingLoop(report, adjusted) }
        profileRefreshJob = scope.launch { periodicProfileRefresh() }
    }

    fun stop() {
        sensingJob?.cancel()
        profileRefreshJob?.cancel()
        sensorManager.stop()
        gnssManager.stop()
        mlPipeline?.close()
        mlPipeline = null
        _isRunning.value = false
    }

    fun setDisasterMode(enabled: Boolean) {
        batteryController.disasterOverride = enabled
        if (_isRunning.value) {
            stop()
            start()
        }
    }

    suspend fun storageStats(): StorageStats = observationStore.storageStats()

    private suspend fun sensingLoop(report: DeviceCapabilityReport, profile: SamplingProfile) {
        val qualitySnapshot = report.sensors.mapValues { (_, v) -> v.qualityScore }
        val targetRateHz = profile.accelHz.coerceAtLeast(25f)
        while (scope.isActive) {
            val features = featureExtractor.extract(
                buffer = sampleBuffer,
                gnssFix = gnssManager.latestFix.value,
                tier = report.tier,
                qualitySnapshot = qualitySnapshot,
                enableFft = true, // Welch PSD runs on resampled PCA1 across all tiers
                sampleRateHz = targetRateHz
            )
            _lastFeatures.value = features
            _lastPsd.value = featureExtractor.lastPsdResult

            var detection = eventDetector.detect(features)
            if (features.isStaLtaAwake) {
                val mlResult = try {
                    mlPipeline?.process(sampleBuffer, features.timestampMs)
                } catch (_: Exception) {
                    null
                }
                if (mlResult != null) {
                    detection = if (mlResult.isAnomaly) {
                        LocalDetection("VIBRATION_ANOMALY", confidence = mlResult.anomalyScore)
                    } else {
                        null // Suppress false positives when int8 TFLite model classifies as non-seismic
                    }
                }
            }
            if (detection != null) {
                val eventId = UUID.randomUUID().toString()
                val payloadBytes = featuresToCanonicalBytes(features, detection.type)
                val event = ObservationEvent(
                    id = eventId,
                    createdAtEpochMs = System.currentTimeMillis(),
                    eventType = detection.type,
                    confidence = detection.confidence,
                    features = features,
                    payloadHashHex = HashUtils.sha256Hex(payloadBytes),
                    tierAtCapture = report.tier
                )
                observationStore.enqueue(event)
                _detections.tryEmit(
                    VerifiedLocalDetection(
                        eventId = eventId,
                        detection = detection,
                        features = features,
                        psd = featureExtractor.lastPsdResult
                    )
                )
            }

            delay(profile.featureWindowMs)
        }
    }

    private suspend fun periodicProfileRefresh() {
        while (scope.isActive) {
            delay(24 * 60 * 60 * 1000L)
            try {
                profileDevice(hasLocationPermission = true)
            } catch (_: Exception) {
                // Non-fatal; continue with existing profile
            }
        }
    }

    private fun featuresToCanonicalBytes(
        f: OrientationInvariantFeatures,
        eventType: String
    ): ByteArray {
        val canonical = buildString {
            append(eventType); append('|')
            append(f.timestampMs); append('|')
            append("%.4f".format(f.accelMagnitudeMean)); append('|')
            append("%.4f".format(f.accelJerkRms)); append('|')
            append("%.4f".format(f.peakFrequencyHz)); append('|')
            append(f.baroPressureHpa?.let { "%.2f".format(it) } ?: "null"); append('|')
            append(f.latitude ?: "null"); append('|')
            append(f.longitude ?: "null")
        }
        return canonical.toByteArray(Charsets.UTF_8)
    }

    companion object {
        fun create(context: Context): MobileSensingLayer {
            val appContext = context.applicationContext
            val androidSensorManager = appContext.getSystemService(Context.SENSOR_SERVICE) as SensorManager
            val buffer = SensorSampleBuffer(maxPerSensor = 512)

            return MobileSensingLayer(
                context = appContext,
                profiler = DeviceCapabilityProfiler(appContext),
                batteryController = BatteryAwareSamplingController(appContext),
                sampleBuffer = buffer,
                sensorManager = SensorAcquisitionManager(
                    sensorManager = androidSensorManager,
                    buffer = buffer,
                    availableSensors = emptySet()
                ),
                gnssManager = GnssAcquisitionManager(appContext),
                featureExtractor = OrientationIndependentFeatureExtractor(),
                eventDetector = LocalEventDetector(),
                observationStore = SecureObservationStore(
                    context = appContext,
                    passphrase = SecureObservationStore.derivePassphrase(appContext)
                ),
                scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
            )
        }
    }
}

suspend fun MobileSensingLayer.createAndProfile(
    context: Context,
    hasLocationPermission: Boolean
): Pair<MobileSensingLayer, DeviceCapabilityReport> {
    val layer = MobileSensingLayer.create(context)
    val report = layer.profileDevice(hasLocationPermission)
    return layer to report
}
