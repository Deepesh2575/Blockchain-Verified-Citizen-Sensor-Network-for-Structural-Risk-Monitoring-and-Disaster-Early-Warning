package com.sih26223.sensing.sensing

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import kotlin.math.tan

data class ResampledTriaxialSignal(
    val sampleRateHz: Float,
    val observedRateHz: Float,
    val timestampsNs: LongArray,
    val x: FloatArray,
    val y: FloatArray,
    val z: FloatArray
)

data class GravityRemovedSignal(
    val xDyn: FloatArray,
    val yDyn: FloatArray,
    val zDyn: FloatArray,
    val dynamicMagnitude: FloatArray,
    val pcaPrimary: FloatArray
)

data class WelchPsdResult(
    val sampleRateHz: Float,
    val fftSize: Int,
    val freqsHz: FloatArray,
    val psd: FloatArray,
    val peakFrequencyHz: Float,
    val peakPower: Float,
    val bandEnergyLowHz: Float, // 0.5 - 5.0 Hz
    val bandEnergyMidHz: Float  // 5.0 - 20.0 Hz
)

/**
 * Pure signal-processing pipeline:
 * 1. Timestamp-based uniform resampling (handles Android SensorEvent.timestamp jitter).
 * 2. 3-axis DC removal + zero-phase 2nd-order Butterworth bandpass [0.4, 20.0] Hz.
 * 3. SO(3) orientation-invariant dynamic magnitude and 1st-PCA projection (eliminates 2f harmonic doubling).
 * 4. Radix-2 FFT + Hann-windowed Welch PSD with parabolic peak frequency interpolation.
 */
object SignalProcessor {

    fun resampleUniform(
        samples: List<SensorSample>,
        targetRateHz: Float = 50f
    ): ResampledTriaxialSignal? {
        if (samples.size < 4 || targetRateHz <= 0f) return null

        val sorted = samples
            .filter { it.raw.size >= 3 }
            .sortedBy { it.timestampNs }
        if (sorted.size < 4) return null

        // Deduplicate strictly non-increasing timestamps
        val dedup = ArrayList<SensorSample>(sorted.size)
        var lastTs = Long.MIN_VALUE
        for (s in sorted) {
            if (s.timestampNs > lastTs) {
                dedup.add(s)
                lastTs = s.timestampNs
            }
        }
        if (dedup.size < 4) return null

        val tStart = dedup.first().timestampNs
        val tEnd = dedup.last().timestampNs
        val durationNs = tEnd - tStart
        if (durationNs <= 0L) return null

        val observedRateHz = ((dedup.size - 1) * 1_000_000_000.0 / durationNs).toFloat()
        val dtNs = 1_000_000_000.0 / targetRateHz
        val outCount = ((durationNs / dtNs).toInt() + 1).coerceAtLeast(4)

        val outTs = LongArray(outCount)
        val outX = FloatArray(outCount)
        val outY = FloatArray(outCount)
        val outZ = FloatArray(outCount)

        var idx = 0
        for (k in 0 until outCount) {
            val tTarget = tStart + k * dtNs
            outTs[k] = tTarget.toLong()
            while (idx + 1 < dedup.size && dedup[idx + 1].timestampNs.toDouble() < tTarget) {
                idx++
            }
            if (idx + 1 >= dedup.size) {
                val last = dedup.last().raw
                outX[k] = last[0]
                outY[k] = last[1]
                outZ[k] = last[2]
            } else {
                val s0 = dedup[idx]
                val s1 = dedup[idx + 1]
                val span = (s1.timestampNs - s0.timestampNs).toDouble().coerceAtLeast(1.0)
                val frac = ((tTarget - s0.timestampNs) / span).coerceIn(0.0, 1.0).toFloat()
                outX[k] = s0.raw[0] + frac * (s1.raw[0] - s0.raw[0])
                outY[k] = s0.raw[1] + frac * (s1.raw[1] - s0.raw[1])
                outZ[k] = s0.raw[2] + frac * (s1.raw[2] - s0.raw[2])
            }
        }

        return ResampledTriaxialSignal(
            sampleRateHz = targetRateHz,
            observedRateHz = observedRateHz,
            timestampsNs = outTs,
            x = outX,
            y = outY,
            z = outZ
        )
    }

    /**
     * Removes static gravity per axis (DC subtraction + zero-phase bandpass [lowHz, highHz])
     * and projects dynamic 3D acceleration onto its principal vibration axis (PCA1)
     * as well as dynamic vector magnitude |a_dyn|.
     */
    fun extractOrientationInvariantSignals(
        x: FloatArray,
        y: FloatArray,
        z: FloatArray,
        sampleRateHz: Float,
        lowCutHz: Float = 0.4f,
        highCutHz: Float = 20.0f
    ): GravityRemovedSignal {
        val n = minOf(x.size, y.size, z.size)
        if (n == 0) {
            return GravityRemovedSignal(
                FloatArray(0), FloatArray(0), FloatArray(0), FloatArray(0), FloatArray(0)
            )
        }

        val xBp = bandPassZeroPhase(demean(x.copyOf(n)), sampleRateHz, lowCutHz, highCutHz)
        val yBp = bandPassZeroPhase(demean(y.copyOf(n)), sampleRateHz, lowCutHz, highCutHz)
        val zBp = bandPassZeroPhase(demean(z.copyOf(n)), sampleRateHz, lowCutHz, highCutHz)

        val mag = FloatArray(n) { i ->
            sqrt(xBp[i] * xBp[i] + yBp[i] * yBp[i] + zBp[i] * zBp[i])
        }

        val v1 = dominantPcaAxis(xBp, yBp, zBp)
        val pca1 = FloatArray(n) { i ->
            xBp[i] * v1[0] + yBp[i] * v1[1] + zBp[i] * v1[2]
        }

        return GravityRemovedSignal(
            xDyn = xBp,
            yDyn = yBp,
            zDyn = zBp,
            dynamicMagnitude = mag,
            pcaPrimary = pca1
        )
    }

    fun demean(signal: FloatArray): FloatArray {
        if (signal.isEmpty()) return signal
        var sum = 0.0
        for (v in signal) sum += v
        val mean = (sum / signal.size).toFloat()
        return FloatArray(signal.size) { i -> signal[i] - mean }
    }

    /**
     * Zero-phase (forward-backward) 2nd-order Butterworth bandpass filter.
     */
    fun bandPassZeroPhase(
        signal: FloatArray,
        sampleRateHz: Float,
        lowCutHz: Float = 0.4f,
        highCutHz: Float = 20.0f
    ): FloatArray {
        if (signal.size < 8 || sampleRateHz <= 2f) return signal
        val nyquist = sampleRateHz * 0.45f
        val safeLow = lowCutHz.coerceIn(0.05f, nyquist * 0.5f)
        val safeHigh = highCutHz.coerceIn(safeLow * 1.5f, nyquist)

        val hp = filtfiltBiquad(signal, butterworthBiquad(sampleRateHz, safeLow, highPass = true))
        return filtfiltBiquad(hp, butterworthBiquad(sampleRateHz, safeHigh, highPass = false))
    }

    private data class BiquadCoeffs(
        val b0: Double,
        val b1: Double,
        val b2: Double,
        val a1: Double,
        val a2: Double
    )

    private fun butterworthBiquad(fs: Float, fc: Float, highPass: Boolean): BiquadCoeffs {
        val k = tan(PI * fc / fs)
        val k2 = k * k
        val sqrt2 = sqrt(2.0)
        val norm = 1.0 / (1.0 + sqrt2 * k + k2)
        return if (highPass) {
            BiquadCoeffs(
                b0 = norm,
                b1 = -2.0 * norm,
                b2 = norm,
                a1 = 2.0 * (k2 - 1.0) * norm,
                a2 = (1.0 - sqrt2 * k + k2) * norm
            )
        } else {
            BiquadCoeffs(
                b0 = k2 * norm,
                b1 = 2.0 * k2 * norm,
                b2 = k2 * norm,
                a1 = 2.0 * (k2 - 1.0) * norm,
                a2 = (1.0 - sqrt2 * k + k2) * norm
            )
        }
    }

    private fun filtfiltBiquad(signal: FloatArray, c: BiquadCoeffs): FloatArray {
        val n = signal.size
        val pad = min(16, n - 1)
        val padded = DoubleArray(n + 2 * pad)
        for (i in 0 until pad) {
            padded[i] = (2.0 * signal[0] - signal[pad - i])
        }
        for (i in 0 until n) {
            padded[pad + i] = signal[i].toDouble()
        }
        for (i in 0 until pad) {
            padded[pad + n + i] = (2.0 * signal[n - 1] - signal[n - 2 - i])
        }

        val forward = runBiquad(padded, c)
        forward.reverse()
        val backward = runBiquad(forward, c)
        backward.reverse()

        return FloatArray(n) { i -> backward[pad + i].toFloat() }
    }

    private fun runBiquad(x: DoubleArray, c: BiquadCoeffs): DoubleArray {
        val y = DoubleArray(x.size)
        var x1 = x[0]
        var x2 = x[0]
        var y1 = x[0] * (c.b0 + c.b1 + c.b2) / (1.0 + c.a1 + c.a2)
        var y2 = y1
        for (i in x.indices) {
            val xi = x[i]
            val yi = c.b0 * xi + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2
            y[i] = yi
            x2 = x1
            x1 = xi
            y2 = y1
            y1 = yi
        }
        return y
    }

    /**
     * Exact 3x3 Jacobi eigensolver returning unit vector along the principal variance axis.
     */
    fun dominantPcaAxis(x: FloatArray, y: FloatArray, z: FloatArray): FloatArray {
        val n = minOf(x.size, y.size, z.size)
        if (n == 0) return floatArrayOf(1f, 0f, 0f)

        var cxx = 0.0
        var cyy = 0.0
        var czz = 0.0
        var cxy = 0.0
        var cxz = 0.0
        var cyz = 0.0
        for (i in 0 until n) {
            val xi = x[i].toDouble()
            val yi = y[i].toDouble()
            val zi = z[i].toDouble()
            cxx += xi * xi
            cyy += yi * yi
            czz += zi * zi
            cxy += xi * yi
            cxz += xi * zi
            cyz += yi * zi
        }

        val a = arrayOf(
            doubleArrayOf(cxx, cxy, cxz),
            doubleArrayOf(cxy, cyy, cyz),
            doubleArrayOf(cxz, cyz, czz)
        )
        val v = arrayOf(
            doubleArrayOf(1.0, 0.0, 0.0),
            doubleArrayOf(0.0, 1.0, 0.0),
            doubleArrayOf(0.0, 0.0, 1.0)
        )

        val pairs = arrayOf(intArrayOf(0, 1), intArrayOf(0, 2), intArrayOf(1, 2))
        for (sweep in 0 until 12) {
            for (pair in pairs) {
                val p = pair[0]
                val q = pair[1]
                val apq = a[p][q]
                if (abs(apq) < 1e-15) continue
                val tau = (a[q][q] - a[p][p]) / (2.0 * apq)
                val t = if (tau >= 0.0) {
                    1.0 / (tau + sqrt(1.0 + tau * tau))
                } else {
                    -1.0 / (-tau + sqrt(1.0 + tau * tau))
                }
                val c = 1.0 / sqrt(1.0 + t * t)
                val s = t * c

                val app = a[p][p]
                val aqq = a[q][q]
                a[p][p] = app - t * apq
                a[q][q] = aqq + t * apq
                a[p][q] = 0.0
                a[q][p] = 0.0

                for (r in 0..2) {
                    if (r != p && r != q) {
                        val arp = a[r][p]
                        val arq = a[r][q]
                        a[r][p] = c * arp - s * arq
                        a[p][r] = a[r][p]
                        a[r][q] = s * arp + c * arq
                        a[q][r] = a[r][q]
                    }
                    val vrp = v[r][p]
                    val vrq = v[r][q]
                    v[r][p] = c * vrp - s * vrq
                    v[r][q] = s * vrp + c * vrq
                }
            }
        }

        var bestCol = 0
        if (a[1][1] > a[bestCol][bestCol]) bestCol = 1
        if (a[2][2] > a[bestCol][bestCol]) bestCol = 2

        val vx = v[0][bestCol].toFloat()
        val vy = v[1][bestCol].toFloat()
        val vz = v[2][bestCol].toFloat()
        val norm = sqrt(vx * vx + vy * vy + vz * vz)
        return if (norm > 1e-6f) floatArrayOf(vx / norm, vy / norm, vz / norm) else floatArrayOf(1f, 0f, 0f)
    }

    /**
     * In-place radix-2 Cooley-Tukey FFT. Length must be a power of 2.
     */
    fun fftRadix2(re: DoubleArray, im: DoubleArray) {
        val n = re.size
        require(n > 0 && (n and (n - 1)) == 0) { "FFT length must be a power of 2, got $n" }

        var j = 0
        for (i in 1 until n) {
            var bit = n shr 1
            while ((j and bit) != 0) {
                j = j xor bit
                bit = bit shr 1
            }
            j = j xor bit
            if (i < j) {
                val tr = re[i]; re[i] = re[j]; re[j] = tr
                val ti = im[i]; im[i] = im[j]; im[j] = ti
            }
        }

        var len = 2
        while (len <= n) {
            val ang = -2.0 * PI / len
            val wlenRe = cos(ang)
            val wlenIm = sin(ang)
            var i = 0
            while (i < n) {
                var wRe = 1.0
                var wIm = 0.0
                val half = len shr 1
                for (k in 0 until half) {
                    val uRe = re[i + k]
                    val uIm = im[i + k]
                    val vRe = re[i + k + half] * wRe - im[i + k + half] * wIm
                    val vIm = re[i + k + half] * wIm + im[i + k + half] * wRe
                    re[i + k] = uRe + vRe
                    im[i + k] = uIm + vIm
                    re[i + k + half] = uRe - vRe
                    im[i + k + half] = uIm - vIm
                    val nextWRe = wRe * wlenRe - wIm * wlenIm
                    wIm = wRe * wlenIm + wIm * wlenRe
                    wRe = nextWRe
                }
                i += len
            }
            len = len shl 1
        }
    }

    /**
     * Welch averaged periodogram with Hann window, zero-padding, and parabolic peak interpolation.
     */
    fun welchPsd(
        signal: FloatArray,
        sampleRateHz: Float,
        segmentLength: Int = 128,
        overlapRatio: Float = 0.5f,
        minFftSize: Int = 1024,
        minSearchHz: Float = 0.4f,
        maxSearchHz: Float = 20.0f
    ): WelchPsdResult {
        if (signal.isEmpty() || sampleRateHz <= 0f) {
            return WelchPsdResult(sampleRateHz, 0, FloatArray(0), FloatArray(0), 0f, 0f, 0f, 0f)
        }

        val segLen = min(signal.size, max(16, segmentLength))
        val step = max(1, (segLen * (1f - overlapRatio)).toInt())
        var fftSize = nextPowerOfTwo(max(minFftSize, segLen))
        if (fftSize < segLen) fftSize = nextPowerOfTwo(segLen)

        val window = DoubleArray(segLen) { i ->
            if (segLen == 1) 1.0 else 0.5 * (1.0 - cos(2.0 * PI * i / (segLen - 1)))
        }
        val winEnergy = window.sumOf { it * it }.coerceAtLeast(1e-12)

        val numBins = fftSize / 2 + 1
        val accum = DoubleArray(numBins)
        var segments = 0

        var start = 0
        while (start + segLen <= signal.size || segments == 0) {
            val re = DoubleArray(fftSize)
            val im = DoubleArray(fftSize)
            val end = min(signal.size, start + segLen)
            for (i in 0 until (end - start)) {
                re[i] = signal[start + i].toDouble() * window[i]
            }
            fftRadix2(re, im)

            for (k in 0 until numBins) {
                val mag2 = re[k] * re[k] + im[k] * im[k]
                val scale = if (k == 0 || k == fftSize / 2) 1.0 else 2.0
                accum[k] += scale * mag2 / (winEnergy * sampleRateHz)
            }
            segments++
            if (start + segLen >= signal.size) break
            start += step
        }

        val psd = FloatArray(numBins) { k -> (accum[k] / segments).toFloat() }
        val df = sampleRateHz / fftSize
        val freqs = FloatArray(numBins) { k -> k * df }

        val minBin = max(1, (minSearchHz / df).toInt())
        val maxBin = min(numBins - 2, (min(maxSearchHz, sampleRateHz * 0.45f) / df).toInt())

        var bestBin = minBin
        var bestVal = -1f
        if (minBin <= maxBin) {
            for (k in minBin..maxBin) {
                if (psd[k] > bestVal) {
                    bestVal = psd[k]
                    bestBin = k
                }
            }
        }

        // Parabolic peak interpolation across neighboring bins
        val peakFreqHz = if (bestVal > 0f && bestBin > 0 && bestBin < numBins - 1) {
            val y0 = psd[bestBin - 1].toDouble()
            val y1 = psd[bestBin].toDouble()
            val y2 = psd[bestBin + 1].toDouble()
            val denom = y0 - 2.0 * y1 + y2
            val delta = if (abs(denom) > 1e-20) (0.5 * (y0 - y2) / denom).coerceIn(-0.5, 0.5) else 0.0
            ((bestBin + delta) * df).toFloat()
        } else {
            bestBin * df
        }

        var energyLow = 0f
        var energyMid = 0f
        for (k in 1 until numBins) {
            val f = freqs[k]
            val p = psd[k] * df
            if (f in 0.5f..5.0f) energyLow += p
            else if (f > 5.0f && f <= 20.0f) energyMid += p
        }

        return WelchPsdResult(
            sampleRateHz = sampleRateHz,
            fftSize = fftSize,
            freqsHz = freqs,
            psd = psd,
            peakFrequencyHz = peakFreqHz,
            peakPower = max(0f, bestVal),
            bandEnergyLowHz = energyLow,
            bandEnergyMidHz = energyMid
        )
    }

    private fun nextPowerOfTwo(v: Int): Int {
        var p = 1
        while (p < v) p = p shl 1
        return p
    }
}
