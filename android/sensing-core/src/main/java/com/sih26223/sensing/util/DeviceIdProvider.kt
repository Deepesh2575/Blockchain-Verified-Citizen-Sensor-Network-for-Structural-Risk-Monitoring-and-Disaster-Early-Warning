package com.sih26223.sensing.util

import android.content.Context
import android.util.Base64
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * Pure, deterministic salted epoch-pseudonym derivation for Sybil-resistant,
 * privacy-preserving device identifiers that rotate across epochs.
 */
object EpochPseudonymGenerator {
    const val DEFAULT_EPOCH_DURATION_MS: Long = 24L * 60L * 60L * 1000L // 24 hours

    fun epochIndex(nowMs: Long, epochDurationMs: Long = DEFAULT_EPOCH_DURATION_MS): Long {
        require(epochDurationMs > 0L) { "epochDurationMs must be positive" }
        return nowMs / epochDurationMs
    }

    fun derivePseudonym(
        installSecret: ByteArray,
        salt: String,
        epochIndex: Long
    ): String {
        require(installSecret.size >= 16) { "installSecret must be at least 16 bytes" }
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(installSecret, "HmacSHA256"))
        val input = "sih26223:epoch:$epochIndex:$salt".toByteArray(Charsets.UTF_8)
        val digestHex = mac.doFinal(input).joinToString("") { "%02x".format(it) }
        return "did:sih26223:ep${epochIndex}:${digestHex.substring(0, 32)}"
    }
}

class DeviceIdProvider(
    context: Context,
    private val epochDurationMs: Long = EpochPseudonymGenerator.DEFAULT_EPOCH_DURATION_MS
) {

    private val prefs = EncryptedSharedPreferences.create(
        context,
        "sensing_device_prefs",
        MasterKey.Builder(context).setKeyScheme(MasterKey.KeyScheme.AES256_GCM).build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )

    fun currentEpoch(nowMs: Long = System.currentTimeMillis()): Long =
        EpochPseudonymGenerator.epochIndex(nowMs, epochDurationMs)

    fun getOrCreateDeviceId(nowMs: Long = System.currentTimeMillis()): String {
        val secret = getOrCreateInstallSecret()
        val salt = getOrCreateEpochSalt()
        val epoch = currentEpoch(nowMs)
        return EpochPseudonymGenerator.derivePseudonym(secret, salt, epoch)
    }

    fun updateEpochSalt(newSalt: String) {
        require(newSalt.isNotBlank()) { "Salt must not be blank" }
        prefs.edit().putString(KEY_EPOCH_SALT, newSalt).apply()
    }

    private fun getOrCreateInstallSecret(): ByteArray {
        val existing = prefs.getString(KEY_INSTALL_SECRET, null)
        if (existing != null) {
            return Base64.decode(existing, Base64.NO_WRAP)
        }
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        prefs.edit().putString(KEY_INSTALL_SECRET, Base64.encodeToString(bytes, Base64.NO_WRAP)).apply()
        return bytes
    }

    private fun getOrCreateEpochSalt(): String {
        val existing = prefs.getString(KEY_EPOCH_SALT, null)
        if (existing != null) return existing
        val saltBytes = ByteArray(16)
        SecureRandom().nextBytes(saltBytes)
        val salt = Base64.encodeToString(saltBytes, Base64.NO_WRAP)
        prefs.edit().putString(KEY_EPOCH_SALT, salt).apply()
        return salt
    }

    companion object {
        private const val KEY_INSTALL_SECRET = "install_secret_v2"
        private const val KEY_EPOCH_SALT = "epoch_salt_v2"
    }
}

object MathUtils {
    fun magnitude(v: FloatArray, count: Int = v.size): Float {
        var sum = 0f
        for (i in 0 until count) sum += v[i] * v[i]
        return kotlin.math.sqrt(sum)
    }

    fun mean(values: FloatArray): Float {
        if (values.isEmpty()) return 0f
        return values.sum() / values.size
    }

    fun std(values: FloatArray): Float {
        if (values.size < 2) return 0f
        val m = mean(values)
        var sum = 0f
        for (v in values) {
            val d = v - m
            sum += d * d
        }
        return kotlin.math.sqrt(sum / (values.size - 1))
    }
}

object HashUtils {
    fun sha256Hex(data: ByteArray): String {
        val digest = java.security.MessageDigest.getInstance("SHA-256").digest(data)
        return digest.joinToString("") { "%02x".format(it) }
    }
}
