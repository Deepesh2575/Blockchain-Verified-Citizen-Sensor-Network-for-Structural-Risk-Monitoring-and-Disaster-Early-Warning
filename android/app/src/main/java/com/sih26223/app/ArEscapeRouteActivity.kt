package com.sih26223.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import io.github.sceneview.ar.ARSceneView
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class ArEscapeRouteActivity : AppCompatActivity() {

    private lateinit var sceneView: ARSceneView
    private lateinit var tvArStatus: TextView
    private lateinit var btnExitAr: Button
    private val activityScope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_ar_escape_route)

        sceneView = findViewById(R.id.sceneView)
        tvArStatus = findViewById(R.id.tvArStatus)
        btnExitAr = findViewById(R.id.btnExitAr)

        btnExitAr.setOnClickListener {
            finish()
        }

        val hasCamera = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        if (!hasCamera) {
            tvArStatus.text = "Camera permission required for AR Escape Pathfinder."
            return
        }

        // Simulate GenAI Vision analyzing the AR Camera Feed for structural hazards
        activityScope.launch {
            tvArStatus.text = "Initializing GenAI Vision Engine..."
            delay(1500)
            tvArStatus.text = "Scanning physical structure geometry..."
            delay(2000)
            
            // Mock output from an edge AI or cloud Gemini API call
            val hazardsFound = listOf(
                "CRITICAL: Unstable load-bearing beam detected directly ahead.",
                "WARNING: Exposed 220V electrical wires on left wall.",
                "SAFE ROUTE: Turn right towards North Fire Exit."
            )
            
            // Iterate and display the hazards dynamically
            for (hazard in hazardsFound) {
                tvArStatus.text = "GenAI Analysis: $hazard"
                delay(3000)
            }
            
            tvArStatus.text = "Floor plan mapped. Follow the glowing AR arrows to the North Exit."
            
            // In a real implementation:
            // 1. Capture CameraX frame -> Convert to Bitmap
            // 2. Send to Gemini Vision API: "Identify structural hazards in this rubble."
            // 3. Parse JSON response and anchor 3D warning nodes (e.g., sceneView.addChild(ModelNode(modelInstance = ...)))
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        activityScope.cancel()
    }
}
