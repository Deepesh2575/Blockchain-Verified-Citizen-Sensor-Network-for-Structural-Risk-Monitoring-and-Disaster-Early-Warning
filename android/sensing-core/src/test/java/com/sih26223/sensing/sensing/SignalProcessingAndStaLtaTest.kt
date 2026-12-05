package com.sih26223.sensing.sensing

import com.sih26223.sensing.model.SensorKind
import com.sih26223.sensing.util.GeoHash
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.random.Random

class SignalProcessingAndStaLtaTest {

    private fun synthesizeJitteredVibration(
        freqHz: Float,
        durationSec: Float = 5.0f,
        nominalRateHz: Float = 46f, // intentionally off from 50 Hz
        jitterFraction: Float = 0.15f,
        axisDir: FloatArray,
        gravityVec: FloatArray,
        amplitude: Float = 1.2f,
        seed: Int = 42
    ): List<SensorSample> {
        val norm = sqrt(axisDir[0] * axisDir[0] + axisDir[1] * axisDir[1] + axisDir[2] * axisDir[2])
        val ux = axisDir[0] / norm
        val uy = axisDir[1] / norm
        val uz = axisDir[2] / norm

        val rng = Random(seed)
        val dtNominalNs = (1_000_000_000.0 / nominalRateHz).toLong()
        val endNs = (durationSec * 1_000_000_000.0).toLong()

        val samples = mutableListOf<SensorSample>()
        var tNs = 0L
        while (tNs <= endNs) {
            val tSec = tNs / 1_000_000_000.0
            val s = amplitude * sin(2.0 * PI * freqHz * tSec).toFloat()
            val ax = gravityVec[0] + ux * s
            val ay = gravityVec[1] + uy * s
            val az = gravityVec[2] + uz * s
            val mag = sqrt(ax * ax + ay * ay + az * az)
            samples.add(
                SensorSample(
                    kind = SensorKind.ACCELEROMETER,
                    timestampNs = tNs,
                    magnitude = mag,
                    raw = floatArrayOf(ax, ay, az)
                )
            )
            val jitter = 1.0 + (rng.nextDouble() * 2.0 - 1.0) * jitterFraction
            tNs += (dtNominalNs * jitter).toLong().coerceAtLeast(1_000_000L)
        }
        return samples
    }

    @Test
    fun horizontal_2_4hz_sway_with_gravity_and_jitter_reads_2_4hz_not_4_8hz() {
        val samples = synthesizeJitteredVibration(
            freqHz = 2.4f,
            durationSec = 5.0f,
            nominalRateHz = 44f, // non-50Hz actual sensor stream
            jitterFraction = 0.15f,
            axisDir = floatArrayOf(1f, 0f, 0f), // pure horizontal sway
            gravityVec = floatArrayOf(0f, 0f, 9.81f), // upright phone gravity on Z
            amplitude = 1.5f,
            seed = 101
        )
        val resampled = SignalProcessor.resampleUniform(samples, targetRateHz = 50f)!!
        val inv = SignalProcessor.extractOrientationInvariantSignals(
            resampled.x, resampled.y, resampled.z, resampled.sampleRateHz
        )
        val psd = SignalProcessor.welchPsd(inv.pcaPrimary, resampled.sampleRateHz)

        assertTrue(
            "Expected ~2.4 Hz (not 4.83 Hz doubled), got ${psd.peakFrequencyHz}",
            abs(psd.peakFrequencyHz - 2.4f) < 0.1f
        )
    }

    @Test
    fun welch_psd_recovers_known_frequencies_across_3d_orientations_and_jitter() {
        val cases = listOf(
            Triple(0.85f, floatArrayOf(0f, 1f, 0f), floatArrayOf(0f, 0f, 9.81f)),
            Triple(1.75f, floatArrayOf(0.48f, -0.64f, 0.60f), floatArrayOf(3.2f, -5.1f, 7.74f)),
            Triple(6.25f, floatArrayOf(-0.3f, 0.7f, 0.64f), floatArrayOf(-6.1f, 2.5f, 7.26f)),
            Triple(11.4f, floatArrayOf(0.8f, 0.5f, -0.33f), floatArrayOf(1.9f, -8.8f, 3.9f))
        )

        cases.forEachIndexed { idx, (freq, axis, grav) ->
            val samples = synthesizeJitteredVibration(
                freqHz = freq,
                durationSec = 5.0f,
                nominalRateHz = 47f + idx * 3f,
                jitterFraction = 0.15f,
                axisDir = axis,
                gravityVec = grav,
                amplitude = 1.0f,
                seed = 200 + idx
            )
            val resampled = SignalProcessor.resampleUniform(samples, targetRateHz = 50f)!!
            val inv = SignalProcessor.extractOrientationInvariantSignals(
                resampled.x, resampled.y, resampled.z, resampled.sampleRateHz
            )
            val psd = SignalProcessor.welchPsd(inv.pcaPrimary, resampled.sampleRateHz)

            assertTrue(
                "Freq $freq Hz estimated as ${psd.peakFrequencyHz} Hz (error > 0.1 Hz)",
                abs(psd.peakFrequencyHz - freq) < 0.1f
            )
        }
    }

    @Test
    fun features_are_orientation_invariant_under_3d_rotation() {
        val samplesUpright = synthesizeJitteredVibration(
            freqHz = 3.1f,
            axisDir = floatArrayOf(1f, 0f, 0f),
            gravityVec = floatArrayOf(0f, 0f, 9.81f),
            seed = 77
        )
        // Same physical motion rotated to an arbitrary tilted phone pose
        val samplesTilted = synthesizeJitteredVibration(
            freqHz = 3.1f,
            axisDir = floatArrayOf(0.36f, 0.48f, -0.80f),
            gravityVec = floatArrayOf(5.8f, -6.2f, 4.9f),
            seed = 77
        )

        val r1 = SignalProcessor.resampleUniform(samplesUpright, 50f)!!
        val r2 = SignalProcessor.resampleUniform(samplesTilted, 50f)!!
        val i1 = SignalProcessor.extractOrientationInvariantSignals(r1.x, r1.y, r1.z, 50f)
        val i2 = SignalProcessor.extractOrientationInvariantSignals(r2.x, r2.y, r2.z, 50f)

        val p1 = SignalProcessor.welchPsd(i1.pcaPrimary, 50f)
        val p2 = SignalProcessor.welchPsd(i2.pcaPrimary, 50f)

        assertTrue("Tilted freq mismatch: ${p1.peakFrequencyHz} vs ${p2.peakFrequencyHz}", abs(p1.peakFrequencyHz - p2.peakFrequencyHz) < 0.05f)
        val mean1 = i1.dynamicMagnitude.average().toFloat()
        val mean2 = i2.dynamicMagnitude.average().toFloat()
        assertTrue("Dynamic magnitude not orientation invariant: $mean1 vs $mean2", abs(mean1 - mean2) < 0.05f)
    }

    @Test
    fun sta_lta_fires_on_stationary_phone_shaking_and_resets_isAwake_on_quiet() {
        val detector = StaLtaDetector(
            sampleRateHz = 50f,
            shortWindowSec = 0.5f,
            longWindowSec = 8.0f,
            triggerRatio = 3.0f,
            detriggerRatio = 1.5f,
            minStaMagnitude = 0.08f,
            holdoverSec = 1.5f
        )
        val rng = Random(99)

        // 1. Stationary quiet phone for 12 s (600 samples @ 50 Hz) -> stays asleep
        for (i in 0 until 600) {
            val noise = abs(rng.nextFloat() * 0.03f)
            val state = detector.update(noise)
            assertFalse("Should remain asleep during quiet baseline at sample $i", state.isAwake)
        }

        // 2. Stationary phone experiences sudden shaking (1.2 m/s^2 @ 2.4 Hz) -> fires within 0.5 s
        var triggeredWithinHalfSec = false
        for (i in 0 until 150) {
            val quakeMag = abs(1.2f * sin(2.0 * PI * 2.4 * i / 50.0).toFloat())
            val state = detector.update(quakeMag)
            if (i < 25 && state.isAwake) triggeredWithinHalfSec = true
        }
        assertTrue("STA/LTA did not fire within 0.5 s of stationary-phone shaking", triggeredWithinHalfSec)
        assertTrue("STA/LTA should stay awake during active shaking", detector.isAwake)

        // 3. Return to quiet baseline for 5 s (250 samples) -> must reset isAwake=false
        for (i in 0 until 250) {
            detector.update(abs(rng.nextFloat() * 0.02f))
        }
        assertFalse("STA/LTA must reset isAwake=false after shaking subsides", detector.isAwake)

        // 4. Second shaking episode -> must re-arm and fire again!
        var refired = false
        for (i in 0 until 50) {
            val quakeMag = abs(1.0f * sin(2.0 * PI * 3.0 * i / 50.0).toFloat())
            if (detector.update(quakeMag).isAwake) refired = true
        }
        assertTrue("STA/LTA must re-arm and fire on subsequent shaking", refired)
    }

    @Test
    fun geohash_coarsening_produces_6_char_cell() {
        val hash = GeoHash.encode(28.61391, 77.20902, 6)
        assertEquals(6, hash.length)
        assertEquals("ttnfuc", hash)
    }
}
