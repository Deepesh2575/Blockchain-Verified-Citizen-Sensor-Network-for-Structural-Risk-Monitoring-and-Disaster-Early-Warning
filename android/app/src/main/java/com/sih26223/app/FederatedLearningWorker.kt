package com.sih26223.app

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.sih26223.sensing.crypto.CanonicalJson
import com.sih26223.sensing.crypto.CryptoSigner
import com.sih26223.sensing.network.GatewaySyncManager
import com.sih26223.sensing.storage.SecureObservationStore
import com.sih26223.sensing.util.DeviceIdProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import kotlin.math.abs
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.sign

/**
 * Executes genuine local SGD updates on the 13-parameter (bias + 12 compressed features)
 * linear classification head over locally buffered observations, signs the delta, and
 * uploads it to the Federated Learning coordinator (/api/upload-gradients).
 */
class FederatedLearningWorker(appContext: Context, workerParams: WorkerParameters) :
    CoroutineWorker(appContext, workerParams) {

    companion object {
        private const val TAG = "FederatedLearning"
        private const val DIM = 13 // [bias + 12 features]
    }

    private fun signedLog1p(v: Float): Float = sign(v) * ln(1f + abs(v))

    private fun sigmoid(z: Float): Float = 1f / (1f + exp(-z.coerceIn(-30f, 30f)))

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val ctx = applicationContext
        val deviceIdProvider = DeviceIdProvider(ctx)
        val cryptoSigner = CryptoSigner(ctx)
        val syncManager = GatewaySyncManager(ctx)
        val baseUrl = syncManager.getGatewayUrl()

        if (!syncManager.ensureEnrolled()) {
            Log.w(TAG, "Skipping FL round: device not enrolled with gateway.")
            return@withContext Result.retry()
        }

        val store = SecureObservationStore(ctx, SecureObservationStore.derivePassphrase(ctx))
        val stats = store.storageStats()
        if (stats.eventCount < 4) {
            Log.i(TAG, "Insufficient local observations (${stats.eventCount}) for FL update.")
            return@withContext Result.success()
        }

        // Download latest global head weights & round number
        val isHttps = baseUrl.startsWith("https://")
        val modelJson = try {
            val conn = (URL("$baseUrl/api/download-model").openConnection() as HttpURLConnection).apply {
                connectTimeout = if (isHttps) 15000 else 5000
                readTimeout = if (isHttps) 20000 else 5000
            }
            conn.inputStream.bufferedReader().use { JSONObject(it.readText()) }
        } catch (e: Exception) {
            Log.w(TAG, "Unable to fetch global FL model: ${e.message}")
            return@withContext Result.retry()
        }

        val round = modelJson.optInt("round", 1)
        val weightsArr = modelJson.optJSONArray("weights")
        val globalW = FloatArray(DIM) { i ->
            if (weightsArr != null && i < weightsArr.length()) weightsArr.optDouble(i, 0.0).toFloat() else 0f
        }

        val batch = store.pendingBatch(limit = 64)
        if (batch.isEmpty()) return@withContext Result.success()

        // Local mini-batch SGD over buffered local observations
        val localW = globalW.copyOf()
        val lr = 0.05f
        val xRows = ArrayList<FloatArray>(batch.size)
        val yRows = ArrayList<Float>(batch.size)

        for (obs in batch) {
            val root = JSONObject(obs.payloadJson)
            val f = root.optJSONObject("features") ?: root
            val x = FloatArray(DIM)
            x[0] = 1f
            x[1] = signedLog1p(f.optDouble("accelMagMean", 0.0).toFloat())
            x[2] = signedLog1p(f.optDouble("accelMagStd", 0.0).toFloat())
            x[3] = signedLog1p(f.optDouble("accelJerkRms", 0.0).toFloat())
            x[4] = signedLog1p(f.optDouble("vibrationLow", 0.0).toFloat())
            x[5] = signedLog1p(f.optDouble("vibrationMid", 0.0).toFloat())
            x[6] = signedLog1p(f.optDouble("peakFrequencyHz", 0.0).toFloat())
            xRows.add(x)
            yRows.add(if (obs.confidence >= 0.70f) 1f else 0f)
        }

        for (epoch in 0 until 5) {
            val grad = FloatArray(DIM)
            for (i in xRows.indices) {
                var z = 0f
                for (j in 0 until DIM) z += localW[j] * xRows[i][j]
                val err = sigmoid(z) - yRows[i]
                for (j in 0 until DIM) grad[j] += err * xRows[i][j]
            }
            for (j in 0 until DIM) {
                localW[j] -= lr * (grad[j] / xRows.size + 1e-4f * localW[j])
            }
        }

        val deltaList = List(DIM) { j -> (localW[j] - globalW[j]).toDouble() }
        val nowMs = System.currentTimeMillis()
        val epoch = deviceIdProvider.currentEpoch(nowMs)
        val deviceId = deviceIdProvider.getOrCreateDeviceId(nowMs)

        val bodyMap = mapOf(
            "deviceId" to deviceId,
            "round" to round,
            "sampleCount" to xRows.size,
            "gradients" to deltaList
        )
        val sig = cryptoSigner.signCanonicalEcdsa(epoch, CanonicalJson.canonicalizeBytes(bodyMap))
            ?: return@withContext Result.failure()

        val uploadJson = JSONObject().apply {
            put("deviceId", deviceId)
            put("signature", sig)
            put("round", round)
            put("sampleCount", xRows.size)
            put("gradients", JSONArray(deltaList))
        }

        val respCode = try {
            val conn = (URL("$baseUrl/api/upload-gradients").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                doOutput = true
                connectTimeout = if (isHttps) 15000 else 5000
                readTimeout = if (isHttps) 20000 else 5000
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(uploadJson.toString()) }
            conn.responseCode
        } catch (e: Exception) {
            Log.w(TAG, "FL upload failed: ${e.message}")
            return@withContext Result.retry()
        }

        if (respCode in 200..299) {
            Log.i(TAG, "Uploaded real FL delta (${xRows.size} samples, round=$round)")
            Result.success()
        } else {
            Log.w(TAG, "FL upload rejected ($respCode)")
            Result.failure()
        }
    }
}
