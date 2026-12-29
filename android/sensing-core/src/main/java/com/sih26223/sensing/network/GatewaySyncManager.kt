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

data class RemoteCommand(
    val id: Long,
    val commandType: String,
    val payloadJson: String
)

data class TelemetryHeartbeatResult(
    val ok: Boolean,
    val sensorRef: String? = null,
    val status: String? = null,
    val signatureStatus: String? = null,
    val commands: List<RemoteCommand> = emptyList(),
    val latencyMs: Long = 0L,
    val error: String? = null
)

/**
 * GatewaySyncManager
 *
 * Handles device attestation enrollment, RFC 8785-canonicalized anomaly reporting,
 * and continuous live location + sensor telemetry streaming to the Verification Gateway.
 */
class GatewaySyncManager(
    context: Context,
    initialBaseUrl: String = BuildConfig.GATEWAY_BASE_URL.trimEnd('/')
) {

    private val appContext = context.applicationContext
    private val prefs = appContext.getSharedPreferences("sih_gateway_prefs", Context.MODE_PRIVATE)
    private val cryptoSigner = CryptoSigner(appContext)
    private val deviceIdProvider = DeviceIdProvider(appContext)
    private val offlineDao = OfflineDatabase.getDatabase(appContext).offlineEventDao()

    @Volatile
    private var defaultBaseUrl: String = normalizeUrl(initialBaseUrl)

    companion object {
        private const val TAG = "GatewaySyncManager"
        private const val PREF_GATEWAY_URL = "gateway_base_url"
        private const val PREF_CLOUD_MIGRATED_V1 = "gateway_cloud_default_migrated_v1"

        private val LEGACY_LOCAL_URLS = setOf(
            "http://10.0.2.2:4000",
            "http://127.0.0.1:4000",
            "http://10.12.98.225:4000"
        )

        fun normalizeUrl(raw: String): String {
            var trimmed = raw.trim().trimEnd('/')
            if (trimmed.isEmpty()) return BuildConfig.GATEWAY_BASE_URL.trimEnd('/')
            if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) {
                trimmed = if (trimmed.startsWith("localhost") || trimmed.firstOrNull()?.isDigit() == true) {
                    "http://$trimmed"
                } else {
                    "https://$trimmed"
                }
            }
            return trimmed
        }
    }

    init {
        // Migrate phones that previously cached an emulator/LAN dev URL so they use the global cloud gateway.
        if (!prefs.getBoolean(PREF_CLOUD_MIGRATED_V1, false)) {
            val saved = prefs.getString(PREF_GATEWAY_URL, null)?.trim()?.trimEnd('/')
            if (saved != null && saved in LEGACY_LOCAL_URLS) {
                prefs.edit().remove(PREF_GATEWAY_URL).apply()
            }
            prefs.edit().putBoolean(PREF_CLOUD_MIGRATED_V1, true).apply()
        }
    }

    private data class HttpResponse(val code: Int, val body: String)

    fun getGatewayUrl(): String {
        val saved = prefs.getString(PREF_GATEWAY_URL, null)
        return if (!saved.isNullOrBlank()) normalizeUrl(saved) else defaultBaseUrl
    }

    fun setGatewayUrl(url: String): String {
        val normalized = normalizeUrl(url)
        prefs.edit().putString(PREF_GATEWAY_URL, normalized).apply()
        return normalized
    }

    suspend fun pingGateway(): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val url = "${getGatewayUrl()}/api/health"
        val isHttps = url.startsWith("https://")
        try {
            val conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = if (isHttps) 30000 else 3500
                readTimeout = if (isHttps) 55000 else 3500
            }
            try {
                val code = conn.responseCode
                val stream = if (code in 200..299) conn.inputStream else conn.errorStream
                val body = stream?.use { BufferedReader(InputStreamReader(it, Charsets.UTF_8)).readText() } ?: ""
                Pair(code in 200..299, if (code in 200..299) "Online ($code)" else "HTTP $code: $body")
            } finally {
                conn.disconnect()
            }
        } catch (e: Exception) {
            Pair(false, e.message ?: "Connection failed")
        }
    }

    private fun gatewayScope(baseUrl: String): String =
        HashUtils.sha256Hex(baseUrl.toByteArray(Charsets.UTF_8)).take(12)

    private fun authTicketPrefKey(baseUrl: String, deviceId: String, epoch: Long): String =
        "auth_ticket_${gatewayScope(baseUrl)}_${deviceId}_$epoch"

    private fun clearCachedEnrollment(baseUrl: String, deviceId: String, epoch: Long) {
        cryptoSigner.clearEnrolled(deviceId, epoch, gatewayScope(baseUrl))
        prefs.edit().remove(authTicketPrefKey(baseUrl, deviceId, epoch)).apply()
    }

    private fun isReenrollError(code: Int, body: String): Boolean {
        if (code != 401 && code != 403) return false
        return body.contains("DEVICE_NOT_ENROLLED") ||
            body.contains("INVALID_TELEMETRY_SIGNATURE") ||
            body.contains("INVALID_ECDSA_SIGNATURE") ||
            body.contains("INVALID_PQC_SIGNATURE") ||
            body.contains("UNKNOWN_DEVICE")
    }

    /**
     * Ensures the current epoch's pseudonymous deviceId and hardware-attested keys
     * are enrolled with the Verification Gateway.
     */
    suspend fun ensureEnrolled(
        nowMs: Long = System.currentTimeMillis(),
        forceReenroll: Boolean = false
    ): Boolean =
        withContext(Dispatchers.IO) {
            val baseUrl = getGatewayUrl()
            val scope = gatewayScope(baseUrl)
            val epoch = deviceIdProvider.currentEpoch(nowMs)
            val deviceId = deviceIdProvider.getOrCreateDeviceId(nowMs)

            if (forceReenroll) {
                clearCachedEnrollment(baseUrl, deviceId, epoch)
            } else if (cryptoSigner.hasEnrolledKey(deviceId, epoch, scope)) {
                return@withContext true
            }

            try {
                val challengeBody = JSONObject().put("deviceId", deviceId).toString()
                val challengeResp = postJson("$baseUrl/api/devices/challenge", challengeBody)
                if (challengeResp.code !in 200..299) {
                    Log.w(TAG, "Challenge request failed (${challengeResp.code}): ${challengeResp.body}")
                    return@withContext false
                }
                val challenge = JSONObject(challengeResp.body).getString("challenge")

                val certChain = cryptoSigner.generateAttestedEcKey(
                    epoch = epoch,
                    attestationChallenge = challenge.toByteArray(Charsets.UTF_8)
                )
                val pqcPubB64 = cryptoSigner.getOrCreatePqcPublicKeyBase64(epoch)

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
                    cryptoSigner.markEnrolled(deviceId, epoch, scope)
                    try {
                        val ticket = JSONObject(enrollResp.body).optString("authTicket", "")
                        if (ticket.isNotEmpty()) {
                            prefs.edit().putString(authTicketPrefKey(baseUrl, deviceId, epoch), ticket).apply()
                        }
                    } catch (_: Exception) {
                        // Ignore optional authTicket parse failure
                    }
                    Log.i(TAG, "Device enrolled for epoch $epoch")
                    return@withContext true
                }

                Log.w(TAG, "Enrollment rejected (${enrollResp.code}): ${enrollResp.body}")
                false
            } catch (e: Exception) {
                Log.e(TAG, "Enrollment failed: ${e.message}", e)
                false
            }
        }

    suspend fun startSession(
        sessionId: String,
        deviceLabel: String,
        deviceModel: String,
        latitude: Double? = null,
        longitude: Double? = null
    ) = withContext(Dispatchers.IO) {
        try {
            val nowMs = System.currentTimeMillis()
            val baseUrl = getGatewayUrl()
            val epoch = deviceIdProvider.currentEpoch(nowMs)
            val deviceId = deviceIdProvider.getOrCreateDeviceId(nowMs)
            ensureEnrolled(nowMs)

            fun buildBody(ticket: String?): String = JSONObject().apply {
                put("deviceId", deviceId)
                put("sessionId", sessionId)
                put("deviceLabel", deviceLabel.take(64))
                put("deviceModel", deviceModel.take(64))
                put("sourceType", "android")
                if (latitude != null) put("latitude", latitude)
                if (longitude != null) put("longitude", longitude)
                if (!ticket.isNullOrEmpty()) put("authTicket", ticket)
            }.toString()

            var ticket = prefs.getString(authTicketPrefKey(baseUrl, deviceId, epoch), null)
            val resp = postJson("$baseUrl/api/sessions/start", buildBody(ticket))
            if (isReenrollError(resp.code, resp.body) && ensureEnrolled(nowMs, forceReenroll = true)) {
                ticket = prefs.getString(authTicketPrefKey(baseUrl, deviceId, epoch), null)
                postJson("$baseUrl/api/sessions/start", buildBody(ticket))
            }
        } catch (_: Exception) {
            // Heartbeat auto-opens session if offline during start
        }
    }

    suspend fun endSession(sessionId: String) = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("sessionId", sessionId).toString()
            postJson("${getGatewayUrl()}/api/sessions/end", body)
        } catch (_: Exception) {
            // Server idle TTL expires stale sessions automatically
        }
    }

    /**
     * Streams live GPS location, accelerometer, frequency, battery, and anomaly state
     * with adaptive cadence for real-time multi-phone tracing on the Command Center map.
     */
    suspend fun sendLiveTelemetry(
        deviceLabel: String,
        deviceModel: String,
        latitude: Double,
        longitude: Double,
        sessionId: String? = null,
        accuracyM: Float? = null,
        speedMps: Float = 0f,
        bearing: Float = 0f,
        batteryPct: Int? = null,
        isSensing: Boolean = true,
        accelX: Float = 0f,
        accelY: Float = 0f,
        accelZ: Float = 0f,
        accelMag: Float = 0f,
        peakFrequencyHz: Float = 0f,
        staLtaRatio: Float = 1f,
        audioDb: Float = 0f,
        aiAnomalyScore: Float = 0f,
        peersCount: Int = 0
    ): TelemetryHeartbeatResult = withContext(Dispatchers.IO) {
        val startedAt = System.currentTimeMillis()
        val baseUrl = getGatewayUrl()
        val epoch = deviceIdProvider.currentEpoch(startedAt)
        val deviceId = deviceIdProvider.getOrCreateDeviceId(startedAt)

        try {
            fun buildTelemetryBody(enrolled: Boolean): String {
                val cachedTicket = prefs.getString(authTicketPrefKey(baseUrl, deviceId, epoch), null)
                val json = JSONObject().apply {
                    put("deviceId", deviceId)
                    if (!sessionId.isNullOrBlank()) put("sessionId", sessionId)
                    if (!cachedTicket.isNullOrBlank()) put("authTicket", cachedTicket)
                    put("deviceLabel", deviceLabel.take(64))
                    put("deviceModel", deviceModel.take(64))
                    put("sourceType", "android")
                    put("timestamp", startedAt)
                    put("latitude", latitude)
                    put("longitude", longitude)
                    if (accuracyM != null) put("accuracyM", accuracyM.toDouble())
                    put("speedMps", speedMps.toDouble())
                    put("bearing", bearing.toDouble())
                    if (batteryPct != null) put("batteryPct", batteryPct)
                    put("isSensing", isSensing)
                    put("accelX", accelX.toDouble())
                    put("accelY", accelY.toDouble())
                    put("accelZ", accelZ.toDouble())
                    put("accelMag", accelMag.toDouble())
                    put("peakFrequencyHz", peakFrequencyHz.toDouble())
                    put("staLtaRatio", staLtaRatio.toDouble())
                    put("audioDb", audioDb.toDouble())
                    put("aiAnomalyScore", aiAnomalyScore.toDouble().coerceIn(0.0, 1.0))
                    put("peersCount", peersCount)
                }

                if (enrolled && cachedTicket.isNullOrBlank()) {
                    val signableMap = linkedMapOf<String, Any?>(
                        "aiAnomalyScore" to aiAnomalyScore.toDouble().coerceIn(0.0, 1.0),
                        "deviceId" to deviceId,
                        "latitude" to latitude,
                        "longitude" to longitude,
                        "peakFrequencyHz" to peakFrequencyHz.toDouble(),
                        "timestamp" to startedAt
                    )
                    val canonicalBytes = CanonicalJson.canonicalizeBytes(signableMap)
                    val ecSig = cryptoSigner.signCanonicalEcdsa(epoch, canonicalBytes)
                    val pqcSig = cryptoSigner.signCanonicalPqc(epoch, canonicalBytes)
                    if (ecSig != null && pqcSig != null) {
                        json.put("signature", ecSig)
                        json.put("signature_pqc", pqcSig)
                    }
                }
                return json.toString()
            }

            val enrolled = ensureEnrolled(startedAt)
            var resp = postJson("$baseUrl/api/telemetry/heartbeat", buildTelemetryBody(enrolled))
            if (isReenrollError(resp.code, resp.body) && ensureEnrolled(startedAt, forceReenroll = true)) {
                resp = postJson("$baseUrl/api/telemetry/heartbeat", buildTelemetryBody(true))
            }
            val latencyMs = System.currentTimeMillis() - startedAt
            if (resp.code in 200..299) {
                val parsed = JSONObject(resp.body)
                val cmds = mutableListOf<RemoteCommand>()
                val cmdArr = parsed.optJSONArray("commands")
                if (cmdArr != null) {
                    for (i in 0 until cmdArr.length()) {
                        val c = cmdArr.getJSONObject(i)
                        cmds += RemoteCommand(
                            id = c.optLong("id"),
                            commandType = c.optString("commandType"),
                            payloadJson = c.optJSONObject("payload")?.toString() ?: "{}"
                        )
                    }
                }
                TelemetryHeartbeatResult(
                    ok = true,
                    sensorRef = parsed.optString("sensorRef"),
                    status = parsed.optString("status"),
                    signatureStatus = parsed.optString("signatureStatus"),
                    commands = cmds,
                    latencyMs = latencyMs
                )
            } else {
                TelemetryHeartbeatResult(
                    ok = false,
                    latencyMs = latencyMs,
                    error = "HTTP ${resp.code}: ${resp.body}"
                )
            }
        } catch (e: Exception) {
            TelemetryHeartbeatResult(
                ok = false,
                latencyMs = System.currentTimeMillis() - startedAt,
                error = e.message ?: "Network error"
            )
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
        val baseUrl = getGatewayUrl()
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

            fun buildIngestBody(): String? {
                val ecdsaSignature = cryptoSigner.signCanonicalEcdsa(epoch, canonicalBytes)
                val pqcSignature = cryptoSigner.signCanonicalPqc(epoch, canonicalBytes)
                if (ecdsaSignature == null || pqcSignature == null) {
                    return null
                }
                return JSONObject().apply {
                    put("deviceId", deviceId)
                    put("signature", ecdsaSignature)
                    put("signature_pqc", pqcSignature)
                    put("payload", JSONObject(canonicalPayload))
                }.toString()
            }

            var requestBody = buildIngestBody()
            if (requestBody == null) {
                Log.e(TAG, "Cryptographic signing failed; refusing to transmit unsigned/mock payload")
                return@withContext false
            }

            Log.i(TAG, "Syncing attested anomaly to Gateway: $eventId")
            var response = try {
                postJson("$baseUrl/api/ingest", requestBody)
            } catch (netErr: Exception) {
                Log.w(TAG, "Network failure during sync (${netErr.message}). Queuing offline...")
                offlineDao.insertEvent(OfflineEventEntity(eventId, requestBody, nowMs))
                return@withContext false
            }

            if (isReenrollError(response.code, response.body) && ensureEnrolled(nowMs, forceReenroll = true)) {
                val resignedBody = buildIngestBody()
                if (resignedBody != null) {
                    requestBody = resignedBody
                    response = try {
                        postJson("$baseUrl/api/ingest", requestBody)
                    } catch (netErr: Exception) {
                        Log.w(TAG, "Network failure on retry (${netErr.message}). Queuing offline...")
                        offlineDao.insertEvent(OfflineEventEntity(eventId, requestBody, nowMs))
                        return@withContext false
                    }
                }
            }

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
            val isHttps = endpointUrl.startsWith("https://")
            connection.connectTimeout = if (isHttps) 30000 else 5000
            connection.readTimeout = if (isHttps) 55000 else 5000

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
        val baseUrl = getGatewayUrl()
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
                offlineDao.deleteEvent(event)
                Log.w(TAG, "Dropped rejected offline event ${event.eventId} (${resp.code})")
            } else {
                break
            }
        }
    }
}
