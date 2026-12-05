package com.sih26223.sensing.network

import android.content.Context
import android.util.Log
import com.sih26223.sensing.BuildConfig
import com.sih26223.sensing.crypto.CanonicalJson
import com.sih26223.sensing.crypto.CryptoSigner
import com.sih26223.sensing.offline.OfflineDatabase
import com.sih26223.sensing.offline.OfflineEventEntity
import com.sih26223.sensing.util.DeviceIdProvider
import com.sih26223.sensing.util.HashUtils
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

/**
 * GatewaySyncManager
 *
 * Handles device attestation enrollment and authenticated, RFC 8785-canonicalized
 * transmission of vibration anomalies to the Verification Gateway.
 */
class GatewaySyncManager(
    context: Context,
    private val baseUrl: String = BuildConfig.GATEWAY_BASE_URL.trimEnd('/')
) {

    private val appContext = context.applicationContext
    private val cryptoSigner = CryptoSigner(appContext)
    private val deviceIdProvider = DeviceIdProvider(appContext)
    private val offlineDao = OfflineDatabase.getDatabase(appContext).offlineEventDao()

    companion object {
        private const val TAG = "GatewaySyncManager"
    }

    private data class HttpResponse(val code: Int, val body: String)

    /**
     * Ensures the current epoch's pseudonymous deviceId and hardware-attested keys
     * are enrolled with the Verification Gateway.
     */
    suspend fun ensureEnrolled(nowMs: Long = System.currentTimeMillis()): Boolean =
        withContext(Dispatchers.IO) {
            val epoch = deviceIdProvider.currentEpoch(nowMs)
            val deviceId = deviceIdProvider.getOrCreateDeviceId(nowMs)

            if (cryptoSigner.hasEnrolledKey(deviceId, epoch)) {
                return@withContext true
            }

            try {
                // Step 1: Request single-use server attestation challenge
                val challengeBody = JSONObject().put("deviceId", deviceId).toString()
                val challengeResp = postJson("$baseUrl/api/devices/challenge", challengeBody)
                if (challengeResp.code !in 200..299) {
                    Log.w(TAG, "Challenge request failed (${challengeResp.code}): ${challengeResp.body}")
                    return@withContext false
                }
                val challenge = JSONObject(challengeResp.body).getString("challenge")

                // Step 2: Generate StrongBox/TEE EC key bound to challenge + ML-DSA-65 key
                val certChain = cryptoSigner.generateAttestedEcKey(
                    epoch = epoch,
                    attestationChallenge = challenge.toByteArray(Charsets.UTF_8)
                )
                val pqcPubB64 = cryptoSigner.getOrCreatePqcPublicKeyBase64(epoch)

                // Step 3: Sign canonical enrollment binding proof with BOTH keys
                val bindingMap = mapOf(
                    "action" to "enroll",
                    "challenge" to challenge,
                    "deviceId" to deviceId,
                    "pqcPublicKey" to pqcPubB64
                )
                val bindingBytes = CanonicalJson.canonicalizeBytes(bindingMap)
                val ecBindSig = cryptoSigner.signCanonicalEcdsa(epoch, bindingBytes)
                val pqcBindSig = cryptoSigner.signCanonicalPqc(epoch, bindingBytes)
                if (ecBindSig == null || pqcBindSig == null) {
                    Log.e(TAG, "Failed to sign enrollment binding proof")
                    return@withContext false
                }

                val enrollJson = JSONObject().apply {
                    put("deviceId", deviceId)
                    put("challenge", challenge)
                    put("certificateChain", JSONArray(certChain))
                    put("pqcPublicKey", pqcPubB64)
                    put("bindingSignatureEc", ecBindSig)
                    put("bindingSignaturePqc", pqcBindSig)
                }

                val enrollResp = postJson("$baseUrl/api/devices/enroll", enrollJson.toString())
                if (enrollResp.code in 200..299) {
                    cryptoSigner.markEnrolled(deviceId, epoch)
                    Log.i(TAG, "Device enrolled with hardware attestation for epoch $epoch")
                    return@withContext true
                }

                Log.w(TAG, "Enrollment rejected (${enrollResp.code}): ${enrollResp.body}")
                false
            } catch (e: Exception) {
                Log.e(TAG, "Enrollment failed: ${e.message}", e)
                false
            }
        }

    /**
     * Forwards a verified local detection from MobileSensingLayer to the Verification Gateway.
     */
    suspend fun submitDetection(
        anomalyScore: Float,
        peakFrequencyHz: Float,
        lat: Double,
        lon: Double,
        wifiBssids: List<String> = emptyList(),
        cellIds: List<String> = emptyList(),
        blePeers: List<String> = emptyList()
    ): Boolean {
        return syncAnomalyToGateway(
            anomalyScore = anomalyScore,
            peakFrequency = peakFrequencyHz,
            lat = lat,
            lon = lon,
            wifiBssids = wifiBssids,
            cellIds = cellIds,
            blePeers = blePeers
        )
    }

    /**
     * Sends a verified anomaly payload signed over RFC 8785 canonical JSON bytes.
     * No client-asserted trust fields are included.
     */
    suspend fun syncAnomalyToGateway(
        anomalyScore: Float,
        peakFrequency: Float,
        lat: Double,
        lon: Double,
        overrideDeviceId: String? = null,
        wifiBssids: List<String> = emptyList(),
        cellIds: List<String> = emptyList(),
        blePeers: List<String> = emptyList()
    ): Boolean = withContext(Dispatchers.IO) {
        try {
            val nowMs = System.currentTimeMillis()
            val epoch = deviceIdProvider.currentEpoch(nowMs)
            val deviceId = overrideDeviceId ?: deviceIdProvider.getOrCreateDeviceId(nowMs)

            if (!ensureEnrolled(nowMs)) {
                Log.w(TAG, "Cannot sync before hardware enrollment succeeds")
                return@withContext false
            }

            val eventId = UUID.randomUUID().toString()
            val payloadMap = linkedMapOf<String, Any?>(
                "eventId" to eventId,
                "timestamp" to nowMs,
                "latitude" to lat,
                "longitude" to lon,
                "aiAnomalyScore" to anomalyScore.toDouble(),
                "peakFrequencyHz" to peakFrequency.toDouble()
            )
            val hashedWifi = wifiBssids.take(16).map { HashUtils.sha256Hex(it.toByteArray(Charsets.UTF_8)).take(32) }
            val hashedCells = cellIds.take(8).map { HashUtils.sha256Hex(it.toByteArray(Charsets.UTF_8)).take(32) }
            val hashedBle = blePeers.take(16).map { HashUtils.sha256Hex(it.toByteArray(Charsets.UTF_8)).take(32) }
            if (hashedWifi.isNotEmpty() || hashedCells.isNotEmpty() || hashedBle.isNotEmpty()) {
                val locCtx = linkedMapOf<String, Any?>()
                if (hashedWifi.isNotEmpty()) locCtx["wifiBssids"] = hashedWifi
                if (hashedCells.isNotEmpty()) locCtx["cellIds"] = hashedCells
                if (hashedBle.isNotEmpty()) locCtx["blePeers"] = hashedBle
                payloadMap["locationContext"] = locCtx
            }
            val canonicalPayload = CanonicalJson.canonicalize(payloadMap)
            val canonicalBytes = canonicalPayload.toByteArray(Charsets.UTF_8)

            val ecdsaSignature = cryptoSigner.signCanonicalEcdsa(epoch, canonicalBytes)
            val pqcSignature = cryptoSigner.signCanonicalPqc(epoch, canonicalBytes)
            if (ecdsaSignature == null || pqcSignature == null) {
                Log.e(TAG, "Cryptographic signing failed; refusing to transmit unsigned/mock payload")
                return@withContext false
            }

            val requestBody = JSONObject().apply {
                put("deviceId", deviceId)
                put("signature", ecdsaSignature)
                put("signature_pqc", pqcSignature)
                put("payload", JSONObject(canonicalPayload))
            }.toString()

            Log.i(TAG, "Syncing attested anomaly to Gateway: $eventId")
            val response = postJson("$baseUrl/api/ingest", requestBody)
            if (response.code in 200..299) {
                flushOfflineQueue()
                return@withContext true
            }

            if (response.code >= 500 || response.code == 0) {
                Log.w(TAG, "Gateway unreachable (${response.code}). Queuing offline...")
                offlineDao.insertEvent(OfflineEventEntity(eventId, requestBody, nowMs))
            } else {
                Log.w(TAG, "Gateway rejected event (${response.code}): ${response.body}")
            }
            false
        } catch (e: Exception) {
            Log.e(TAG, "Network failure during sync: ${e.message}")
            false
        }
    }

    private fun postJson(endpointUrl: String, jsonBody: String): HttpResponse {
        val url = URL(endpointUrl)
        val connection = url.openConnection() as HttpURLConnection
        return try {
            connection.requestMethod = "POST"
            connection.setRequestProperty("Content-Type", "application/json; charset=utf-8")
            connection.setRequestProperty("Accept", "application/json")
            connection.doOutput = true
            connection.connectTimeout = 5000
            connection.readTimeout = 5000

            OutputStreamWriter(connection.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(jsonBody)
                writer.flush()
            }

            val code = connection.responseCode
            val stream = if (code in 200..299) connection.inputStream else connection.errorStream
            val body = stream?.use { BufferedReader(InputStreamReader(it, Charsets.UTF_8)).readText() } ?: ""
            HttpResponse(code, body)
        } finally {
            connection.disconnect()
        }
    }

    suspend fun flushOfflineQueue() = withContext(Dispatchers.IO) {
        val pendingEvents = offlineDao.getAllPendingEvents()
        if (pendingEvents.isEmpty()) return@withContext

        Log.i(TAG, "Flushing ${pendingEvents.size} events from Offline Queue...")
        for (event in pendingEvents) {
            val resp = try {
                postJson("$baseUrl/api/ingest", event.payloadJson)
            } catch (_: Exception) {
                break
            }
            if (resp.code in 200..299) {
                offlineDao.deleteEvent(event)
                Log.i(TAG, "Synced offline event: ${event.eventId}")
            } else if (resp.code in 400..499) {
                // Drop permanently invalid/expired offline events rather than looping forever
                offlineDao.deleteEvent(event)
                Log.w(TAG, "Dropped rejected offline event ${event.eventId} (${resp.code})")
            } else {
                break
            }
        }
    }
}
