package com.sih26223.app

import android.Manifest
import android.animation.ArgbEvaluator
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.BatteryManager
import android.os.Build
import android.os.Bundle
import android.os.VibrationEffect
import android.os.Vibrator
import android.text.InputType
import android.view.View
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.sih26223.app.databinding.ActivityMainBinding
import com.sih26223.sensing.BuildConfig
import com.sih26223.sensing.MobileSensingLayer
import com.sih26223.sensing.comms.BleMeshRouter
import com.sih26223.sensing.model.OrientationInvariantFeatures
import com.sih26223.sensing.model.SensorKind
import com.sih26223.sensing.network.GatewaySyncManager
import com.sih26223.sensing.network.LocalNetworkScanner
import com.sih26223.sensing.util.DeviceIdProvider
import com.sih26223.sensing.util.GeoHash
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var sensingLayer: MobileSensingLayer
    private lateinit var gatewaySyncManager: GatewaySyncManager
    private lateinit var bleMeshRouter: BleMeshRouter
    private lateinit var localNetworkScanner: LocalNetworkScanner
    private lateinit var deviceIdProvider: DeviceIdProvider

    private val uiScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var collectorJobs: MutableList<Job> = mutableListOf()
    private var statusPulseAnimator: ObjectAnimator? = null

    private var isSensing = false
    private var lastUiUpdateTime = 0L
    private var currentSessionId: String? = null

    @Volatile
    private var latestAccelX = 0f
    @Volatile
    private var latestAccelY = 0f
    @Volatile
    private var latestAccelZ = 9.81f
    @Volatile
    private var latestFeatures: OrientationInvariantFeatures? = null

    private val deviceModelName: String by lazy {
        val mfg = Build.MANUFACTURER.orEmpty().trim()
        val mdl = Build.MODEL.orEmpty().trim()
        if (mdl.startsWith(mfg, ignoreCase = true)) mdl else "$mfg $mdl".trim().ifEmpty { "Android Node" }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        sensingLayer = MobileSensingLayer.create(this)
        gatewaySyncManager = GatewaySyncManager(this)
        bleMeshRouter = BleMeshRouter(this)
        localNetworkScanner = LocalNetworkScanner(this)
        deviceIdProvider = DeviceIdProvider(this)

        val pseudonym = deviceIdProvider.getOrCreateDeviceId()
        binding.tvNodeIdLabel.text = pseudonym.takeLast(12)
        binding.tvWalletBalance.text = "Connecting..."
        binding.tvGatewayUrl.text = gatewaySyncManager.getGatewayUrl()

        setupUI()
        checkGatewayHealth()

        binding.waveX.setLineColor("#00E5FF")
        binding.waveY.setLineColor("#B388FF")
        binding.waveZ.setLineColor("#00E676")
        binding.waveMag.setLineColor("#00E5FF")
        binding.waveAcoustic.setLineColor("#B388FF")
        binding.waveFft.setLineColor("#00E5FF")

        val requiredPermissions = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.CAMERA
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            requiredPermissions.add(Manifest.permission.BLUETOOTH_ADVERTISE)
            requiredPermissions.add(Manifest.permission.BLUETOOTH_CONNECT)
            requiredPermissions.add(Manifest.permission.BLUETOOTH_SCAN)
        } else {
            requiredPermissions.add(Manifest.permission.BLUETOOTH)
            requiredPermissions.add(Manifest.permission.BLUETOOTH_ADMIN)
        }

        val missingPermissions = requiredPermissions.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missingPermissions.isNotEmpty()) {
            ActivityCompat.requestPermissions(this, missingPermissions.toTypedArray(), 100)
        }
    }

    private fun hasLocationPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 100 && isSensing && hasLocationPermission()) {
            uiScope.launch {
                sensingLayer.profileDevice(hasLocationPermission = true)
                sensingLayer.stop()
                sensingLayer.start()
                log("Location permission granted; GNSS acquisition enabled.")
            }
        }
    }

    private fun getBatteryPct(): Int? {
        return try {
            val bm = getSystemService(Context.BATTERY_SERVICE) as BatteryManager
            val pct = bm.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)
            if (pct in 0..100) pct else null
        } catch (_: Exception) {
            null
        }
    }

    private fun checkGatewayHealth() {
        uiScope.launch {
            binding.tvGatewayState.text = "GATEWAY: CHECKING..."
            var (ok, msg) = gatewaySyncManager.pingGateway()
            if (!ok && gatewaySyncManager.getGatewayUrl().contains("10.0.2.2")) {
                // Physical phone fallback: try USB adb reverse (127.0.0.1:4000) then LAN IP
                for (candidate in listOf("http://127.0.0.1:4000", "http://10.12.98.225:4000")) {
                    gatewaySyncManager.setGatewayUrl(candidate)
                    val probe = gatewaySyncManager.pingGateway()
                    if (probe.first) {
                        ok = true
                        msg = probe.second
                        binding.tvGatewayUrl.text = candidate
                        break
                    }
                }
                if (!ok) {
                    gatewaySyncManager.setGatewayUrl("http://10.0.2.2:4000")
                }
            }
            if (ok) {
                binding.tvGatewayState.text = "GATEWAY: CONNECTED ($msg)"
                binding.tvGatewayState.setTextColor(ContextCompat.getColor(this@MainActivity, R.color.statusListening))
                binding.tvWalletBalance.text = "Live Linked"
                log("Gateway connected: ${gatewaySyncManager.getGatewayUrl()}")
            } else {
                binding.tvGatewayState.text = "GATEWAY: OFFLINE ($msg)"
                binding.tvGatewayState.setTextColor(Color.parseColor("#FFAB40"))
                binding.tvWalletBalance.text = "Offline Queue"
                log("Gateway unreachable (${gatewaySyncManager.getGatewayUrl()}): $msg")
            }
        }
    }

    private fun showGatewayConfigDialog() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
        }
        val input = EditText(this).apply {
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(gatewaySyncManager.getGatewayUrl())
            hint = BuildConfig.GATEWAY_BASE_URL
        }
        container.addView(input)

        AlertDialog.Builder(this)
            .setTitle("Gateway Server URL")
            .setMessage("Global Cloud: ${BuildConfig.GATEWAY_BASE_URL}\nUSB ADB: http://127.0.0.1:4000\nWi-Fi LAN: http://10.12.98.225:4000\nEmulator: http://10.0.2.2:4000")
            .setView(container)
            .setPositiveButton("Save & Test") { _, _ ->
                val updated = gatewaySyncManager.setGatewayUrl(input.text.toString())
                binding.tvGatewayUrl.text = updated
                checkGatewayHealth()
            }
            .setNeutralButton("Cloud Preset") { _, _ ->
                val updated = gatewaySyncManager.setGatewayUrl(BuildConfig.GATEWAY_BASE_URL)
                binding.tvGatewayUrl.text = updated
                checkGatewayHealth()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun triggerTestAlert() {
        uiScope.launch(Dispatchers.IO) {
            val f = latestFeatures
            val lat = f?.latitude ?: 28.6139
            val lon = f?.longitude ?: 77.2090
            val neighbors = localNetworkScanner.getDiscoveredDevices()

            val hb = gatewaySyncManager.sendLiveTelemetry(
                deviceLabel = deviceModelName,
                deviceModel = deviceModelName,
                latitude = lat,
                longitude = lon,
                accuracyM = 5.0f,
                speedMps = 0.0f,
                batteryPct = getBatteryPct(),
                isSensing = isSensing,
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
            uiScope.launch(Dispatchers.Main) {
                if (hb.ok || ingested) {
                    triggerRedFlash()
                    log("TEST CRITICAL ALERT sent (${hb.latencyMs}ms) -> Node=${hb.sensorRef}")
                    Toast.makeText(this@MainActivity, "Critical Seismic Alert Sent to Dashboard!", Toast.LENGTH_SHORT).show()
                } else {
                    log("Test alert failed: ${hb.error ?: "check Gateway URL"}")
                    Toast.makeText(this@MainActivity, "Failed: ${hb.error ?: "Gateway offline"}", Toast.LENGTH_SHORT).show()
                }
            }
        }
    }

    private fun setupUI() {
        binding.btnToggleSensing.setOnClickListener { toggleSensing() }
        binding.btnConfigGateway.setOnClickListener { showGatewayConfigDialog() }
        binding.btnTestQuake.setOnClickListener { triggerTestAlert() }

        binding.btnArEscape.setOnClickListener {
            startActivity(Intent(this, ArEscapeRouteActivity::class.java))
        }

        binding.btnRubbleMode.setOnClickListener {
            startActivity(Intent(this, RubbleModeActivity::class.java))
        }

        binding.btnTriggerFL.setOnClickListener {
            log("Triggering Federated Learning Job...")
            val flWorkRequest = OneTimeWorkRequestBuilder<FederatedLearningWorker>().build()
            WorkManager.getInstance(this).enqueue(flWorkRequest)
        }
    }

    private fun toggleSensing() {
        if (isSensing) stopSensing() else startSensing()
    }

    private fun startSensing() {
        isSensing = true
        binding.btnToggleSensing.text = "STOP SENSING"
        binding.btnToggleSensing.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, R.color.btnStop))
        binding.tvStatus.text = "PROFILING..."
        binding.tvStatus.setTextColor(ContextCompat.getColor(this, R.color.statusListening))
        binding.statusDot.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, R.color.statusListening))
        startPulseAnimation()

        uiScope.launch {
            val report = sensingLayer.profileDevice(hasLocationPermission = hasLocationPermission())
            if (!isSensing) return@launch

            val accelHz = sensingLayer.currentProfile()?.accelHz?.toInt() ?: 50
            binding.tvStatus.text = "LISTENING (${accelHz}Hz · ${report.tier.name})"
            log("Device profiled: ${report.tier.name}, RAM=${report.ramClassMb}MB, sampling=${accelHz}Hz")

            sensingLayer.start()
            localNetworkScanner.startScanning()
            val sid = java.util.UUID.randomUUID().toString()
            currentSessionId = sid
            uiScope.launch(Dispatchers.IO) {
                gatewaySyncManager.startSession(sid, deviceModelName, deviceModelName)
            }
            startStreamCollectors()
        }
    }

    private fun startStreamCollectors() {
        stopStreamCollectors()

        // 1. Live raw accelerometer waveform display
        collectorJobs += uiScope.launch {
            sensingLayer.rawSamples.collect { sample ->
                if (sample.kind != SensorKind.ACCELEROMETER || sample.raw.size < 3) return@collect
                val x = sample.raw[0]
                val y = sample.raw[1]
                val z = sample.raw[2]
                latestAccelX = x
                latestAccelY = y
                latestAccelZ = z
                binding.waveX.addDataPoint(x)
                binding.waveY.addDataPoint(y)
                binding.waveZ.addDataPoint(z)

                val now = System.currentTimeMillis()
                if (now - lastUiUpdateTime > 100L) {
                    lastUiUpdateTime = now
                    binding.tvValX.text = String.format("%.2f", x)
                    binding.tvValY.text = String.format("%.2f", y)
                    binding.tvValZ.text = String.format("%.2f", z)
                }
            }
        }

        // 2. Orientation-invariant features, Welch PSD, and STA/LTA gate telemetry
        collectorJobs += uiScope.launch {
            sensingLayer.lastFeatures.collect { features ->
                if (features == null) return@collect
                latestFeatures = features
                binding.waveMag.addDataPoint(features.accelMagnitudeMean)
                binding.waveAcoustic.addDataPoint(features.staLtaRatio)
                binding.tvValMag.text = String.format("%.2f m/s²", features.accelMagnitudeMean)
                binding.tvStaLtaVal.text = String.format("%.2fx", features.staLtaRatio)
                binding.tvDominantFreq.text = String.format("%.2f Hz", features.peakFrequencyHz)
                if (features.latitude != null && features.longitude != null) {
                    binding.tvGpsCoords.text = String.format(
                        "GPS: %.5f, %.5f (%.1f m/s)",
                        features.latitude,
                        features.longitude,
                        features.speedMps ?: 0f
                    )
                } else {
                    binding.tvGpsCoords.text = "GPS: Acquiring fix (default 28.6139, 77.2090)..."
                }
            }
        }

        // 3. Real Welch PSD spectral bins waveform
        collectorJobs += uiScope.launch {
            sensingLayer.lastPsd.collect { psd ->
                if (psd == null || psd.psd.isEmpty()) return@collect
                val step = (psd.psd.size / 32).coerceAtLeast(1)
                for (i in psd.psd.indices step step) {
                    binding.waveFft.addDataPoint(psd.psd[i])
                }
            }
        }

        // 4. Verified local STA/LTA detections -> attested Gateway sync + coarsened BLE SOS
        collectorJobs += uiScope.launch(Dispatchers.IO) {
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

                uiScope.launch(Dispatchers.Main) {
                    log(
                        "STA/LTA ${item.detection.type}: conf=${String.format("%.2f", item.detection.confidence)}, " +
                            "peak=${String.format("%.2f", f.peakFrequencyHz)}Hz, " +
                            "fs=${String.format("%.1f", f.observedSampleRateHz)}Hz" +
                            (if (!hasFix) " [fallback GPS]" else "") +
                            (if (synced) " [synced]" else "")
                    )
                    if (item.detection.confidence >= 0.75f && hasFix) {
                        binding.tvLogConsole.setTextColor(Color.RED)
                        binding.btnArEscape.visibility = View.VISIBLE
                        val coarseCell = GeoHash.encode(lat, lon, 6)
                        val shortTag = deviceIdProvider.getOrCreateDeviceId().takeLast(8)
                        bleMeshRouter.startMeshAdvertising("SOS|CRITICAL_VIB|$shortTag|$coarseCell")
                        triggerRedFlash()
                    }
                }
            }
        }

        // 5. Continuous Adaptive Live Multi-Phone Location & Telemetry Loop (with backoff + jitter)
        collectorJobs += uiScope.launch(Dispatchers.IO) {
            var errorBackoffMs = 2000L
            while (isActive && isSensing) {
                val f = latestFeatures
                val lat = f?.latitude ?: 28.6139
                val lon = f?.longitude ?: 77.2090
                val mag = f?.accelMagnitudeMean
                    ?: kotlin.math.sqrt(
                        (latestAccelX * latestAccelX + latestAccelY * latestAccelY + latestAccelZ * latestAccelZ).toDouble()
                    ).toFloat()
                val staLta = f?.staLtaRatio ?: 1.0f
                val peakHz = f?.peakFrequencyHz ?: 0f
                val speed = f?.speedMps ?: 0f
                val score = ((staLta - 1.0f) / 4.0f).coerceIn(0.05f, 0.99f)
                val peers = localNetworkScanner.getDiscoveredDevices().size

                val res = gatewaySyncManager.sendLiveTelemetry(
                    deviceLabel = deviceModelName,
                    deviceModel = deviceModelName,
                    latitude = lat,
                    longitude = lon,
                    sessionId = currentSessionId,
                    accuracyM = f?.gpsAccuracyM,
                    speedMps = speed,
                    batteryPct = getBatteryPct(),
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

                uiScope.launch(Dispatchers.Main) {
                    if (res.ok) {
                        binding.tvGatewayState.text = "LIVE TRACE · ${res.latencyMs}ms (${res.status})"
                        binding.tvGatewayState.setTextColor(ContextCompat.getColor(this@MainActivity, R.color.statusListening))
                        binding.tvWalletBalance.text = res.sensorRef?.takeLast(8) ?: "Linked"
                        res.commands.forEach { cmd -> handleRemoteCommand(cmd.commandType, cmd.payloadJson) }
                    } else {
                        binding.tvGatewayState.text = "SYNC ERR: ${res.error?.take(36) ?: "Offline"}"
                        binding.tvGatewayState.setTextColor(Color.parseColor("#FFAB40"))
                    }
                }

                val nextDelayMs = if (res.ok) {
                    errorBackoffMs = 2000L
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

    private fun handleRemoteCommand(commandType: String, payloadJson: String) {
        log("COMMAND CENTER -> $commandType $payloadJson")
        when (commandType) {
            "EVACUATE" -> {
                triggerRedFlash()
                vibrateAlert()
                binding.btnArEscape.visibility = View.VISIBLE
                Toast.makeText(this, "EVACUATE COMMAND FROM AUTHORITY!", Toast.LENGTH_LONG).show()
            }
            "PING" -> {
                vibrateAlert()
                Toast.makeText(this, "Ping from Command Center", Toast.LENGTH_SHORT).show()
            }
            "DISASTER_MODE_ON" -> {
                sensingLayer.setDisasterMode(true)
                log("Disaster Mode ENABLED by Command Center (1.5x sampling)")
            }
            "DISASTER_MODE_OFF" -> {
                sensingLayer.setDisasterMode(false)
                log("Disaster Mode DISABLED by Command Center")
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun vibrateAlert() {
        try {
            val v = getSystemService(Context.VIBRATOR_SERVICE) as Vibrator
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                v.vibrate(VibrationEffect.createOneShot(400, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                v.vibrate(400)
            }
        } catch (_: Exception) {
            // Ignore if vibrator unavailable
        }
    }

    private fun stopStreamCollectors() {
        collectorJobs.forEach { it.cancel() }
        collectorJobs.clear()
    }

    private fun stopSensing() {
        isSensing = false
        statusPulseAnimator?.cancel()
        statusPulseAnimator = null
        binding.statusDot.alpha = 1f
        stopStreamCollectors()
        sensingLayer.stop()
        localNetworkScanner.stopScanning()
        currentSessionId?.let { sid ->
            currentSessionId = null
            uiScope.launch(Dispatchers.IO) { gatewaySyncManager.endSession(sid) }
        }

        binding.btnToggleSensing.text = "START SENSING"
        binding.btnToggleSensing.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, R.color.btnStart))
        binding.tvStatus.text = "OFFLINE"
        binding.tvStatus.setTextColor(ContextCompat.getColor(this, R.color.textSecondary))
        binding.statusDot.backgroundTintList =
            ColorStateList.valueOf(ContextCompat.getColor(this, R.color.statusOffline))

        binding.tvValX.text = "0.00"
        binding.tvValY.text = "0.00"
        binding.tvValZ.text = "0.00"
        binding.tvValMag.text = "0.00 m/s²"
        binding.tvStaLtaVal.text = "0.00x"
        binding.tvDominantFreq.text = "0.00 Hz"
        log("Stopped MobileSensingLayer.")
    }

    private fun startPulseAnimation() {
        if (!isSensing) return
        statusPulseAnimator?.cancel()
        val anim = ObjectAnimator.ofFloat(binding.statusDot, "alpha", 1f, 0.2f, 1f)
        anim.duration = 1000
        anim.repeatCount = ValueAnimator.INFINITE
        anim.start()
        statusPulseAnimator = anim
    }

    private fun triggerRedFlash() {
        val originalColor = ContextCompat.getColor(this, R.color.backgroundDark)
        val flashColor = ContextCompat.getColor(this, R.color.alertBackground)
        val colorAnimation = ValueAnimator.ofObject(ArgbEvaluator(), originalColor, flashColor, originalColor)
        colorAnimation.duration = 600
        colorAnimation.addUpdateListener { animator ->
            binding.rootLayout.setBackgroundColor(animator.animatedValue as Int)
        }
        colorAnimation.start()
    }

    private fun log(message: String) {
        runOnUiThread {
            val currentText = binding.tvLogConsole.text.toString()
            val newText = if (currentText.length > 2000) {
                currentText.substring(currentText.length - 1000)
            } else {
                currentText
            }
            binding.tvLogConsole.text = "$newText\n> $message"
            binding.tvLogConsole.setTextColor(ContextCompat.getColor(this, R.color.neonGreen))
            binding.logScrollView.post {
                binding.logScrollView.fullScroll(View.FOCUS_DOWN)
            }
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        if (isSensing) stopSensing()
        bleMeshRouter.stopMesh()
        uiScope.cancel()
    }
}
