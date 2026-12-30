package com.sih26223.app

import android.Manifest
import android.animation.ArgbEvaluator
import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Color
import android.os.Build
import android.os.Bundle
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
import com.sih26223.sensing.model.SensorKind
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding

    private val uiScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var collectorJobs: MutableList<Job> = mutableListOf()
    private var statusPulseAnimator: ObjectAnimator? = null
    private var lastUiUpdateTime = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        SensingRuntime.ensureInitialized(this)

        val pseudonym = SensingRuntime.deviceIdProvider.getOrCreateDeviceId()
        binding.tvNodeIdLabel.text = pseudonym.takeLast(12)
        binding.tvGatewayUrl.text = SensingRuntime.gatewaySyncManager.getGatewayUrl()

        setupUI()

        binding.waveX.setLineColor("#00E5FF")
        binding.waveY.setLineColor("#B388FF")
        binding.waveZ.setLineColor("#00E676")
        binding.waveMag.setLineColor("#00E5FF")
        binding.waveAcoustic.setLineColor("#B388FF")
        binding.waveFft.setLineColor("#00E5FF")

        observeRuntime()
        requestRuntimePermissions()

        if (!SensingRuntime.isSensing.value) {
            SensingRuntime.checkGatewayHealth()
        }

        // Auto-activate all sensing, mesh, telemetry, and FL features on fresh launch
        if (savedInstanceState == null && !SensingRuntime.isSensing.value) {
            SensingForegroundService.start(this)
        }
    }

    private fun requestRuntimePermissions() {
        val requiredPermissions = mutableListOf(
            Manifest.permission.ACCESS_FINE_LOCATION,
            Manifest.permission.CAMERA
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requiredPermissions.add(Manifest.permission.POST_NOTIFICATIONS)
            requiredPermissions.add(Manifest.permission.NEARBY_WIFI_DEVICES)
        }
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

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == 100 &&
            SensingRuntime.isSensing.value &&
            grantResults.any { it == PackageManager.PERMISSION_GRANTED }
        ) {
            SensingForegroundService.refreshPermissions(this)
        }
    }

    private fun showGatewayConfigDialog() {
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(48, 24, 48, 8)
        }
        val input = EditText(this).apply {
            inputType = InputType.TYPE_TEXT_VARIATION_URI
            setText(SensingRuntime.gatewaySyncManager.getGatewayUrl())
            hint = BuildConfig.GATEWAY_BASE_URL
        }
        container.addView(input)

        AlertDialog.Builder(this)
            .setTitle("Gateway Server URL")
            .setMessage(
                "Global Cloud: ${BuildConfig.GATEWAY_BASE_URL}\n" +
                    "USB ADB: http://127.0.0.1:4000\n" +
                    "Wi-Fi LAN: http://10.12.98.225:4000\n" +
                    "Emulator: http://10.0.2.2:4000"
            )
            .setView(container)
            .setPositiveButton("Save & Test") { _, _ ->
                val updated = SensingRuntime.gatewaySyncManager.setGatewayUrl(input.text.toString())
                binding.tvGatewayUrl.text = updated
                SensingRuntime.checkGatewayHealth()
            }
            .setNeutralButton("Cloud Preset") { _, _ ->
                val updated = SensingRuntime.gatewaySyncManager.setGatewayUrl(BuildConfig.GATEWAY_BASE_URL)
                binding.tvGatewayUrl.text = updated
                SensingRuntime.checkGatewayHealth()
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    private fun setupUI() {
        binding.btnToggleSensing.setOnClickListener {
            if (SensingRuntime.isSensing.value) {
                SensingForegroundService.stop(this)
            } else {
                SensingForegroundService.start(this)
            }
        }
        binding.btnConfigGateway.setOnClickListener { showGatewayConfigDialog() }
        binding.btnTestQuake.setOnClickListener { SensingRuntime.triggerTestAlert() }

        binding.btnArEscape.setOnClickListener {
            startActivity(Intent(this, ArEscapeRouteActivity::class.java))
        }

        binding.btnRubbleMode.setOnClickListener {
            startActivity(Intent(this, RubbleModeActivity::class.java))
        }

        binding.btnTriggerFL.setOnClickListener {
            SensingRuntime.appendLog("Triggering Federated Learning Job...")
            val flWorkRequest = OneTimeWorkRequestBuilder<FederatedLearningWorker>().build()
            WorkManager.getInstance(this).enqueue(flWorkRequest)
        }
    }

    private fun observeRuntime() {
        collectorJobs.forEach { it.cancel() }
        collectorJobs.clear()

        // 1. Always-on active state & button/status styling
        collectorJobs += uiScope.launch {
            SensingRuntime.isSensing.collect { active ->
                if (active) {
                    binding.btnToggleSensing.text = "STOP SENSING"
                    binding.btnToggleSensing.backgroundTintList =
                        ColorStateList.valueOf(ContextCompat.getColor(this@MainActivity, R.color.btnStop))
                    binding.tvStatus.setTextColor(ContextCompat.getColor(this@MainActivity, R.color.statusListening))
                    binding.statusDot.backgroundTintList =
                        ColorStateList.valueOf(ContextCompat.getColor(this@MainActivity, R.color.statusListening))
                    startPulseAnimation()
                } else {
                    statusPulseAnimator?.cancel()
                    statusPulseAnimator = null
                    binding.statusDot.alpha = 1f
                    binding.btnToggleSensing.text = "✨ START AI SENSING"
                    binding.btnToggleSensing.backgroundTintList =
                        ColorStateList.valueOf(ContextCompat.getColor(this@MainActivity, R.color.btnStart))
                    binding.tvStatus.setTextColor(ContextCompat.getColor(this@MainActivity, R.color.textSecondary))
                    binding.statusDot.backgroundTintList =
                        ColorStateList.valueOf(ContextCompat.getColor(this@MainActivity, R.color.statusOffline))
                    binding.tvValX.text = "0.00"
                    binding.tvValY.text = "0.00"
                    binding.tvValZ.text = "0.00"
                    binding.tvValMag.text = "0.00 m/s²"
                    binding.tvStaLtaVal.text = "0.00x"
                    binding.tvDominantFreq.text = "0.00 Hz"
                    binding.tvGpsCoords.text = "GPS: Standby (Sensing Stopped)"
                }
            }
        }

        // 2. Runtime status, gateway connection state, wallet badge, and logs
        collectorJobs += uiScope.launch {
            SensingRuntime.statusText.collect { binding.tvStatus.text = it }
        }
        collectorJobs += uiScope.launch {
            SensingRuntime.gatewayStateText.collect { binding.tvGatewayState.text = it }
        }
        collectorJobs += uiScope.launch {
            SensingRuntime.gatewayConnected.collect { connected ->
                val color = when (connected) {
                    true -> ContextCompat.getColor(this@MainActivity, R.color.statusListening)
                    false -> Color.parseColor("#FFAB40")
                    null -> ContextCompat.getColor(this@MainActivity, R.color.colorPrimary)
                }
                binding.tvGatewayState.setTextColor(color)
            }
        }
        collectorJobs += uiScope.launch {
            SensingRuntime.walletStatusText.collect { binding.tvWalletBalance.text = it }
        }
        collectorJobs += uiScope.launch {
            SensingRuntime.logs.collect { lines ->
                binding.tvLogConsole.text = lines.joinToString("\n")
                binding.tvLogConsole.setTextColor(ContextCompat.getColor(this@MainActivity, R.color.neonGreen))
                binding.logScrollView.post {
                    binding.logScrollView.fullScroll(View.FOCUS_DOWN)
                }
            }
        }

        // 3. UI events (critical flash, evacuation shortcut, toasts)
        collectorJobs += uiScope.launch {
            SensingRuntime.uiEvents.collect { evt ->
                when (evt) {
                    RuntimeUiEvent.CriticalFlash -> triggerRedFlash()
                    RuntimeUiEvent.ArEscapeSuggested -> binding.btnArEscape.visibility = View.VISIBLE
                    is RuntimeUiEvent.ToastMessage -> {
                        val dur = if (evt.longDuration) Toast.LENGTH_LONG else Toast.LENGTH_SHORT
                        Toast.makeText(this@MainActivity, evt.message, dur).show()
                    }
                }
            }
        }

        // 4. Live raw accelerometer waveform display
        collectorJobs += uiScope.launch {
            SensingRuntime.sensingLayer.rawSamples.collect { sample ->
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

        // 5. Orientation-invariant features, Welch PSD, and STA/LTA gate telemetry
        collectorJobs += uiScope.launch {
            SensingRuntime.sensingLayer.lastFeatures.collect { features ->
                if (features == null) return@collect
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

        // 6. Real Welch PSD spectral bins waveform
        collectorJobs += uiScope.launch {
            SensingRuntime.sensingLayer.lastPsd.collect { psd ->
                if (psd == null || psd.psd.isEmpty()) return@collect
                val step = (psd.psd.size / 32).coerceAtLeast(1)
                for (i in psd.psd.indices step step) {
                    binding.waveFft.addDataPoint(psd.psd[i])
                }
            }
        }
    }

    private fun startPulseAnimation() {
        if (!SensingRuntime.isSensing.value) return
        if (statusPulseAnimator?.isRunning == true) return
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

    override fun onDestroy() {
        // Keep SensingForegroundService & SensingRuntime alive in background even when Activity closes.
        collectorJobs.forEach { it.cancel() }
        collectorJobs.clear()
        statusPulseAnimator?.cancel()
        uiScope.cancel()
        super.onDestroy()
    }
}
