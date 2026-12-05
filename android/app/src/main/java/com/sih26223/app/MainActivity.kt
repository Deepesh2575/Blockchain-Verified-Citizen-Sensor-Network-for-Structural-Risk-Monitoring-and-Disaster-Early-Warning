package com.sih26223.app

import android.Manifest
import android.animation.ArgbEvaluator
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Bundle
import android.view.View
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.sih26223.app.databinding.ActivityMainBinding
import com.sih26223.sensing.MobileSensingLayer
import com.sih26223.sensing.comms.BleMeshRouter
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

    private var isSensing = false
    private var lastUiUpdateTime = 0L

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
        binding.tvWalletBalance.text = "Server-Verified"

        setupUI()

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
        if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.S) {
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

    private fun setupUI() {
        binding.btnToggleSensing.setOnClickListener { toggleSensing() }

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
                binding.waveMag.addDataPoint(features.accelMagnitudeMean)
                binding.waveAcoustic.addDataPoint(features.staLtaRatio)
                binding.tvValMag.text = String.format("%.2f m/s²", features.accelMagnitudeMean)
                binding.tvStaLtaVal.text = String.format("%.2fx", features.staLtaRatio)
                binding.tvDominantFreq.text = String.format("%.2f Hz", features.peakFrequencyHz)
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
                val lat = f.latitude
                val lon = f.longitude
                val hasFix = lat != null && lon != null

                if (hasFix) {
                    val neighbors = localNetworkScanner.getDiscoveredDevices()
                    gatewaySyncManager.submitDetection(
                        anomalyScore = item.detection.confidence,
                        peakFrequencyHz = f.peakFrequencyHz,
                        lat = lat!!,
                        lon = lon!!,
                        wifiBssids = neighbors
                    )
                }

                uiScope.launch(Dispatchers.Main) {
                    log(
                        "STA/LTA ${item.detection.type}: conf=${String.format("%.2f", item.detection.confidence)}, " +
                            "peak=${String.format("%.2f", f.peakFrequencyHz)}Hz, " +
                            "fs=${String.format("%.1f", f.observedSampleRateHz)}Hz"
                    )
                    if (item.detection.confidence >= 0.75f && hasFix) {
                        binding.tvLogConsole.setTextColor(Color.RED)
                        binding.btnArEscape.visibility = View.VISIBLE
                        val coarseCell = GeoHash.encode(lat!!, lon!!, 6)
                        val shortTag = deviceIdProvider.getOrCreateDeviceId().takeLast(8)
                        bleMeshRouter.startMeshAdvertising("SOS|CRITICAL_VIB|$shortTag|$coarseCell")
                        triggerRedFlash()
                    }
                }
            }
        }
    }

    private fun stopStreamCollectors() {
        collectorJobs.forEach { it.cancel() }
        collectorJobs.clear()
    }

    private fun stopSensing() {
        isSensing = false
        stopStreamCollectors()
        sensingLayer.stop()
        localNetworkScanner.stopScanning()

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
        val anim = ObjectAnimator.ofFloat(binding.statusDot, "alpha", 1f, 0.2f, 1f)
        anim.duration = 1000
        anim.repeatCount = ValueAnimator.INFINITE
        anim.start()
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
