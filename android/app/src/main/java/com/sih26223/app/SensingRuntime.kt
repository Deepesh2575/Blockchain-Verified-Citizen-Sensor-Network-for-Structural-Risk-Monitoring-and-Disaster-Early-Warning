package com.sih26223.app

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.BatteryManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.sih26223.sensing.MobileSensingLayer
import com.sih26223.sensing.comms.BleMeshRouter
import com.sih26223.sensing.model.OrientationInvariantFeatures
import com.sih26223.sensing.network.GatewaySyncManager
import com.sih26223.sensing.network.LocalNetworkScanner
import com.sih26223.sensing.network.RemoteCommand
import com.sih26223.sensing.network.TelemetryHeartbeatResult
import com.sih26223.sensing.util.DeviceIdProvider
import com.sih26223.sensing.util.GeoHash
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
import java.util.concurrent.TimeUnit
import kotlin.math.sqrt

sealed class RuntimeUiEvent {
    data object CriticalFlash : RuntimeUiEvent()
    data object ArEscapeSuggested : RuntimeUiEvent()
    data class ToastMessage(val message: String, val longDuration: Boolean = false) : RuntimeUiEvent()
}

/**
 * Process-scoped always-on runtime that keeps sensing, GNSS, mDNS discovery,
 * BLE Mesh, Federated Learning scheduling, and Verification Gateway sync active
 * continuously across backgrounding and activity recreation.
 */
object SensingRuntime {

    private const val TAG = "SensingRuntime"
    private const val PERIODIC_FL_WORK_NAME = "sih26223_periodic_fl"

    @Volatile
    private var initialized = false

    private lateinit var appContext: Context
    lateinit var sensingLayer: MobileSensingLayer
        private set
    lateinit var gatewaySyncManager: GatewaySyncManager
        private set
    lateinit var bleMeshRouter: BleMeshRouter
        private set
    lateinit var localNetworkScanner: LocalNetworkScanner
        private set
    lateinit var deviceIdProvider: DeviceIdProvider
        private set

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    private var startJob: Job? = null
    private var detectionJob: Job? = null
    private var telemetryJob: Job? = null
    private var featureTrackerJob: Job? = null
    private var sampleTrackerJob: Job? = null

    private val _isSensing = MutableStateFlow(false)
    val isSensing: StateFlow<Boolean> = _isSensing

    private val _statusText = MutableStateFlow("OFFLINE")
    val statusText: StateFlow<String> = _statusText

    private val _gatewayStateText = MutableStateFlow("GATEWAY: CHECKING...")
    val gatewayStateText: StateFlow<String> = _gatewayStateText

    private val _gatewayConnected = MutableStateFlow<Boolean?>(null)
    val gatewayConnected: StateFlow<Boolean?> = _gatewayConnected

    private val _walletStatusText = MutableStateFlow("Connecting...")
    val walletStatusText: StateFlow<String> = _walletStatusText

    private val logLock = Any()

    private val _logs = MutableStateFlow(
        listOf("edge-node:~$ system_init", "[INFO] Always-on Sentinel runtime initialized")
    )
    val logs: StateFlow<List<String>> = _logs

    private val _uiEvents = MutableSharedFlow<RuntimeUiEvent>(extraBufferCapacity = 16)
    val uiEvents: SharedFlow<RuntimeUiEvent> = _uiEvents

    @Volatile
    var currentSessionId: String? = null
        private set

    @Volatile
    var manuallyStopped: Boolean = false
        private set

    @Volatile
    private var lastProfiledLocPerm: Boolean? = null

    @Volatile
    private var lastProfiledBlePerm: Boolean? = null

    private val sessionGeneration = java.util.concurrent.atomic.AtomicLong(0L)

    @Volatile
    var latestFeatures: OrientationInvariantFeatures? = null
        private set

    @Volatile
    var latestAccelX: Float = 0f
        private set

    @Volatile
    var latestAccelY: Float = 0f
        private set

    @Volatile
    var latestAccelZ: Float = 9.81f
        private set

    val deviceModelName: String by lazy {
        val mfg = Build.MANUFACTURER.orEmpty().trim()
        val mdl = Build.MODEL.orEmpty().trim()
        if (mdl.startsWith(mfg, ignoreCase = true)) mdl else "$mfg $mdl".trim().ifEmpty { "Android Node" }
    }

    @Synchronized
    fun ensureInitialized(context: Context) {
        if (initialized) return
        appContext = context.applicationContext
        sensingLayer = MobileSensingLayer.create(appContext)
        gatewaySyncManager = GatewaySyncManager(appContext)
        bleMeshRouter = BleMeshRouter(appContext)
        localNetworkScanner = LocalNetworkScanner(appContext)
        deviceIdProvider = DeviceIdProvider(appContext)
        initialized = true
    }

    fun hasLocationPermission(context: Context = appContext): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    private fun hasBluetoothMeshPermission(context: Context): Boolean =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_ADVERTISE) ==
                PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_SCAN) ==
                PackageManager.PERMISSION_GRANTED &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH_CONNECT) ==
                PackageManager.PERMISSION_GRANTED
        } else {
            ContextCompat.checkSelfPermission(context, Manifest.permission.BLUETOOTH) ==
                PackageManager.PERMISSION_GRANTED
        }

    fun appendLog(message: String) {
        synchronized(logLock) {
            val next = (_logs.value + "> $message").takeLast(60)
            _logs.value = next
        }
    }

    fun checkGatewayHealth() {
        if (!initialized) return
        scope.launch(Dispatchers.IO) {
            _gatewayStateText.value = "GATEWAY: CHECKING..."
            val (ok, msg) = gatewaySyncManager.pingGateway()
            if (ok) {
                _gatewayConnected.value = true
                _gatewayStateText.value = "GATEWAY: CONNECTED ($msg)"
                if (_walletStatusText.value == "Connecting..." || _walletStatusText.value == "Offline Queue") {
                    _walletStatusText.value = "Live Linked"
                }
                appendLog("Gateway connected: ${gatewaySyncManager.getGatewayUrl()}")
            } else {
                _gatewayConnected.value = false
                _gatewayStateText.value = "GATEWAY: OFFLINE ($msg)"
                _walletStatusText.value = "Offline Queue"
                appendLog("Gateway unreachable (${gatewaySyncManager.getGatewayUrl()}): $msg")
            }
        }
    }

    fun startAllFeatures(context: Context) {
        ensureInitialized(context)
        manuallyStopped = false

        if (_isSensing.value && startJob?.isActive == true) {
            return
        }
        if (_isSensing.value && sensingLayer.isRunning.value) {
            return
        }

        _isSensing.value = true
        _statusText.value = "PROFILING..."
        val myGen = sessionGeneration.incrementAndGet()
        schedulePeriodicFederatedLearning(appContext)

        startJob?.cancel()
        startJob = scope.launch {
            try {
                val hasLoc = hasLocationPermission(appContext)
                val hasBle = hasBluetoothMeshPermission(appContext)
                lastProfiledLocPerm = hasLoc
                lastProfiledBlePerm = hasBle
                val report = sensingLayer.profileDevice(hasLocationPermission = hasLoc)
                if (!_isSensing.value || myGen != sessionGeneration.get()) return@launch

                val accelHz = sensingLayer.currentProfile()?.accelHz?.toInt() ?: 50
                _statusText.value = "LISTENING (${accelHz}Hz · ${report.tier.name})"
                appendLog("Device profiled: ${report.tier.name}, RAM=${report.ramClassMb}MB, sampling=${accelHz}Hz")

                sensingLayer.start()
                localNetworkScanner.startScanning()
                startBleMeshIfAllowed()

                val sid = currentSessionId ?: UUID.randomUUID().toString().also { currentSessionId = it }
                launch(Dispatchers.IO) {
                    if (myGen == sessionGeneration.get()) {
                        gatewaySyncManager.startSession(sid, deviceModelName, deviceModelName)
                    }
                }

                startRuntimeLoops(myGen)
                appendLog("All features activated (Edge AI + GNSS + mDNS + BLE Mesh + Cloud Sync + FL)")
            } catch (e: Exception) {
                if (myGen == sessionGeneration.get()) {
                    Log.e(TAG, "Failed to start sensing runtime: ${e.message}", e)
                    appendLog("Startup warning: ${e.message}")
                    _isSensing.value = false
                    _statusText.value = "OFFLINE"
                }
            }
        }
    }

    fun reprofileAfterPermissions(context: Context) {
        ensureInitialized(context)
        if (!_isSensing.value) return
        val hasLoc = hasLocationPermission(appContext)
        val hasBle = hasBluetoothMeshPermission(appContext)
        if (hasLoc == lastProfiledLocPerm && hasBle == lastProfiledBlePerm) {
            return
        }
        scope.launch {
            try {
                val needLocationReprofile = hasLoc != lastProfiledLocPerm
                lastProfiledLocPerm = hasLoc
                lastProfiledBlePerm = hasBle
                if (needLocationReprofile) {
                    val report = sensingLayer.profileDevice(hasLocationPermission = hasLoc)
                    if (!_isSensing.value) return@launch
                    sensingLayer.stop()
                    sensingLayer.start()
                    val accelHz = sensingLayer.currentProfile()?.accelHz?.toInt() ?: 50
                    _statusText.value = "LISTENING (${accelHz}Hz · ${report.tier.name})"
                }
                startBleMeshIfAllowed()
                if (hasLoc) {
                    appendLog("Permissions granted; GNSS & BLE Mesh active.")
                }
            } catch (e: Exception) {
                Log.w(TAG, "Reprofile failed: ${e.message}")
            }
        }
    }

    private fun startBleMeshIfAllowed() {
        if (!hasBluetoothMeshPermission(appContext)) return
        val shortTag = deviceIdProvider.getOrCreateDeviceId().takeLast(8)
        bleMeshRouter.startMeshAdvertising("NODE|ACTIVE|$shortTag")
    }

    private fun startRuntimeLoops(myGen: Long) {
        stopRuntimeLoops()

        sampleTrackerJob = scope.launch {
            sensingLayer.rawSamples.collect { sample ->
                if (sample.raw.size >= 3 && sample.kind.name == "ACCELEROMETER") {
                    latestAccelX = sample.raw[0]
                    latestAccelY = sample.raw[1]
                    latestAccelZ = sample.raw[2]
                }
            }
        }

        featureTrackerJob = scope.launch {
            sensingLayer.lastFeatures.collect { features ->
                if (features != null) {
                    latestFeatures = features
                }
            }
        }

        detectionJob = scope.launch(Dispatchers.IO) {
            sensingLayer.detections.collect { item ->
                val f = item.features
                val hasFix = f.latitude != null && f.longitude != null
                val lat = f.latitude ?: 28.6139
                val lon = f.longitude ?: 77.2090

                val neighbors = localNetworkScanner.getDiscoveredDevices()
                val synced = gatewaySyncManager.submitDetection(
                    anomalyScore = item.detection.confidence,
                    peakFrequencyHz = f.peakFrequencyHz,
                    lat = lat,
                    lon = lon,
                    wifiBssids = neighbors
                )

                appendLog(
                    "STA/LTA ${item.detection.type}: conf=${String.format("%.2f", item.detection.confidence)}, " +
                        "peak=${String.format("%.2f", f.peakFrequencyHz)}Hz, " +
                        "fs=${String.format("%.1f", f.observedSampleRateHz)}Hz" +
                        (if (!hasFix) " [fallback GPS]" else "") +
                        (if (synced) " [synced]" else "")
                )

                if (item.detection.confidence >= 0.75f && hasFix) {
                    _uiEvents.tryEmit(RuntimeUiEvent.ArEscapeSuggested)
                    _uiEvents.tryEmit(RuntimeUiEvent.CriticalFlash)
                    val coarseCell = GeoHash.encode(lat, lon, 6)
                    val shortTag = deviceIdProvider.getOrCreateDeviceId().takeLast(8)
                    if (hasBluetoothMeshPermission(appContext)) {
                        bleMeshRouter.stopMesh()
                        bleMeshRouter.startMeshAdvertising("SOS|CRITICAL_VIB|$shortTag|$coarseCell")
                    }
                }
            }
        }

        telemetryJob = scope.launch(Dispatchers.IO) {
            var errorBackoffMs = 2000L
            while (isActive && _isSensing.value && myGen == sessionGeneration.get()) {
                val f = latestFeatures
                val lat = f?.latitude ?: 28.6139
                val lon = f?.longitude ?: 77.2090
                val mag = f?.accelMagnitudeMean
                    ?: sqrt(
                        (latestAccelX * latestAccelX + latestAccelY * latestAccelY + latestAccelZ * latestAccelZ).toDouble()
                    ).toFloat()
                val staLta = f?.staLtaRatio ?: 1.0f
                val peakHz = f?.peakFrequencyHz ?: 0f
                val speed = f?.speedMps ?: 0f
                val score = ((staLta - 1.0f) / 4.0f).coerceIn(0.05f, 0.99f)
                val peers = localNetworkScanner.getDiscoveredDevices().size

                val res: TelemetryHeartbeatResult = gatewaySyncManager.sendLiveTelemetry(
                    deviceLabel = deviceModelName,
                    deviceModel = deviceModelName,
                    latitude = lat,
                    longitude = lon,
                    sessionId = currentSessionId,
                    accuracyM = f?.gpsAccuracyM,
                    speedMps = speed,
                    batteryPct = getBatteryPct(appContext),
                    isSensing = true,
                    accelX = latestAccelX,
                    accelY = latestAccelY,
                    accelZ = latestAccelZ,
                    accelMag = mag,
                    peakFrequencyHz = peakHz,
                    staLtaRatio = staLta,
                    audioDb = 0f,
                    aiAnomalyScore = score,
                    peersCount = peers
                )

                if (!isActive || !_isSensing.value || myGen != sessionGeneration.get()) break

                if (res.ok) {
                    _gatewayConnected.value = true
                    _gatewayStateText.value = "LIVE TRACE · ${res.latencyMs}ms (${res.status})"
                    _walletStatusText.value = res.sensorRef?.takeLast(8) ?: "Linked"
                    res.commands.forEach { cmd -> handleRemoteCommand(cmd) }
                    errorBackoffMs = 2000L
                } else {
                    _gatewayConnected.value = false
                    _gatewayStateText.value = "SYNC ERR: ${res.error?.take(36) ?: "Offline"}"
                }

                val nextDelayMs = if (res.ok) {
                    if (score >= 0.35f || staLta >= 1.8f || speed > 0.5f) 2000L else 8000L
                } else {
                    val d = errorBackoffMs + (Math.random() * 1000).toLong()
                    errorBackoffMs = (errorBackoffMs * 2).coerceAtMost(30_000L)
                    d
                }
                delay(nextDelayMs)
            }
        }
    }

    private fun handleRemoteCommand(cmd: RemoteCommand) {
        appendLog("COMMAND CENTER -> ${cmd.commandType} ${cmd.payloadJson}")
        when (cmd.commandType) {
            "EVACUATE" -> {
                _uiEvents.tryEmit(RuntimeUiEvent.CriticalFlash)
                _uiEvents.tryEmit(RuntimeUiEvent.ArEscapeSuggested)
                _uiEvents.tryEmit(RuntimeUiEvent.ToastMessage("EVACUATE COMMAND FROM AUTHORITY!", true))
                vibrateAlert()
            }
            "PING" -> {
                _uiEvents.tryEmit(RuntimeUiEvent.ToastMessage("Ping from Command Center", false))
                vibrateAlert()
            }
            "DISASTER_MODE_ON" -> {
                sensingLayer.setDisasterMode(true)
                appendLog("Disaster Mode ENABLED by Command Center (1.5x sampling)")
            }
            "DISASTER_MODE_OFF" -> {
                sensingLayer.setDisasterMode(false)
                appendLog("Disaster Mode DISABLED by Command Center")
            }
        }
    }

    fun triggerTestAlert() {
        if (!initialized) return
        scope.launch(Dispatchers.IO) {
            val f = latestFeatures
            val lat = f?.latitude ?: 28.6139
            val lon = f?.longitude ?: 77.2090
            val neighbors = localNetworkScanner.getDiscoveredDevices()

            val hb = gatewaySyncManager.sendLiveTelemetry(
                deviceLabel = deviceModelName,
                deviceModel = deviceModelName,
                latitude = lat,
                longitude = lon,
                sessionId = currentSessionId,
                accuracyM = 5.0f,
                speedMps = 0.0f,
                batteryPct = getBatteryPct(appContext),
                isSensing = _isSensing.value,
                accelX = 4.2f,
                accelY = -3.8f,
                accelZ = 14.5f,
                accelMag = 15.57f,
                peakFrequencyHz = 2.38f,
                staLtaRatio = 5.4f,
                audioDb = 72f,
                aiAnomalyScore = 0.94f,
                peersCount = neighbors.size
            )
            val ingested = gatewaySyncManager.submitDetection(
                anomalyScore = 0.94f,
                peakFrequencyHz = 2.38f,
                lat = lat,
                lon = lon,
                wifiBssids = neighbors
            )
            if (hb.ok || ingested) {
                _uiEvents.tryEmit(RuntimeUiEvent.CriticalFlash)
                appendLog("TEST CRITICAL ALERT sent (${hb.latencyMs}ms) -> Node=${hb.sensorRef}")
                _uiEvents.tryEmit(RuntimeUiEvent.ToastMessage("Critical Seismic Alert Sent to Dashboard!"))
            } else {
                appendLog("Test alert failed: ${hb.error ?: "check Gateway URL"}")
                _uiEvents.tryEmit(RuntimeUiEvent.ToastMessage("Failed: ${hb.error ?: "Gateway offline"}"))
            }
        }
    }

    fun stopAllFeatures(userRequested: Boolean = true) {
        if (!initialized) return
        sessionGeneration.incrementAndGet()
        manuallyStopped = userRequested
        _isSensing.value = false
        startJob?.cancel()
        startJob = null
        stopRuntimeLoops()
        sensingLayer.stop()
        localNetworkScanner.stopScanning()
        bleMeshRouter.stopMesh()
        try {
            WorkManager.getInstance(appContext).cancelUniqueWork(PERIODIC_FL_WORK_NAME)
        } catch (_: Exception) {
            // Ignore WorkManager cancellation error
        }

        currentSessionId?.let { sid ->
            currentSessionId = null
            scope.launch(Dispatchers.IO) { gatewaySyncManager.endSession(sid) }
        }

        _statusText.value = "OFFLINE"
        _gatewayStateText.value = if (_gatewayConnected.value == true) "GATEWAY: CONNECTED (IDLE)" else "GATEWAY: IDLE"
        appendLog("Stopped always-on sensing runtime.")
    }

    private fun stopRuntimeLoops() {
        sampleTrackerJob?.cancel()
        sampleTrackerJob = null
        featureTrackerJob?.cancel()
        featureTrackerJob = null
        detectionJob?.cancel()
        detectionJob = null
        telemetryJob?.cancel()
        telemetryJob = null
    }

    private fun schedulePeriodicFederatedLearning(context: Context) {
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val periodic = PeriodicWorkRequestBuilder<FederatedLearningWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context).enqueueUniquePeriodicWork(
                PERIODIC_FL_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                periodic
            )
        } catch (e: Exception) {
            Log.w(TAG, "Failed to schedule periodic FL: ${e.message}")
        }
    }

    private fun getBatteryPct(context: Context): Int? {
        return try {
            val bm = context.getSystemService(Context.BATTERY_SERVICE) as BatteryManager
            val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            if (pct in 0..100) pct else null
        } catch (_: Exception) {
            null
        }
    }

    @Suppress("DEPRECATION")
    private fun vibrateAlert() {
        try {
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (appContext.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as VibratorManager).defaultVibrator
            } else {
                appContext.getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator.vibrate(VibrationEffect.createOneShot(400, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                vibrator.vibrate(400)
            }
        } catch (_: Exception) {
            // Ignore if vibrator unavailable
        }
    }
}
