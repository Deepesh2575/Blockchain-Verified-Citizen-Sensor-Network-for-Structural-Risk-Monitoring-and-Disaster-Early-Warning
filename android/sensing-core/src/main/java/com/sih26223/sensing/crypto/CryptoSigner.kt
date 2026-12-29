package com.sih26223.sensing.crypto

import android.content.Context
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import android.util.Base64
import android.util.Log
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo
import org.bouncycastle.jcajce.spec.MLDSAParameterSpec
import org.bouncycastle.jce.provider.BouncyCastleProvider
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Security
import java.security.Signature
import java.security.spec.ECGenParameterSpec
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec

/**
 * Manages hardware-attested ECDSA P-256 keys (Android Keystore with StrongBox preference
 * and server-challenge attestation) alongside persistent epoch-scoped ML-DSA-65 keys
 * (bound to the hardware key during enrollment; stored in Keystore-wrapped EncryptedSharedPreferences).
 */
class CryptoSigner(context: Context) {

    private val prefs = EncryptedSharedPreferences.create(
        context.applicationContext,
        "sensing_crypto_keys_v2",
        MasterKey.Builder(context.applicationContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build(),
        EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
        EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
    )

    companion object {
        private const val TAG = "CryptoSigner"
        private const val KEY_ALIAS_PREFIX = "SIH26223_Event_Key_ep_"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val ML_DSA_RAW_PUB_BYTES = 1952

        init {
            if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) !is BouncyCastleProvider) {
                Security.removeProvider(BouncyCastleProvider.PROVIDER_NAME)
                Security.addProvider(BouncyCastleProvider())
            }
        }

        fun extractRawMlDsaPublicKey(spkiEncoded: ByteArray): ByteArray {
            val spki = SubjectPublicKeyInfo.getInstance(spkiEncoded)
            val raw = spki.publicKeyData.bytes
            require(raw.size == ML_DSA_RAW_PUB_BYTES) {
                "Expected $ML_DSA_RAW_PUB_BYTES-byte ML-DSA-65 public key, got ${raw.size}"
            }
            return raw
        }
    }

    private fun ecAliasForEpoch(epoch: Long): String = "$KEY_ALIAS_PREFIX$epoch"

    fun hasEnrolledKey(deviceId: String, epoch: Long, gatewayScope: String = "default"): Boolean {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        val alias = ecAliasForEpoch(epoch)
        val hasEc = keyStore.containsAlias(alias)
        val hasPqc = prefs.contains("pqc_priv_$epoch") && prefs.contains("pqc_pub_$epoch")
        val enrolledFor = prefs.getString("enrolled_device_${gatewayScope}_$epoch", null)
        return hasEc && hasPqc && enrolledFor == deviceId
    }

    fun markEnrolled(deviceId: String, epoch: Long, gatewayScope: String = "default") {
        prefs.edit().putString("enrolled_device_${gatewayScope}_$epoch", deviceId).apply()
    }

    fun clearEnrolled(deviceId: String, epoch: Long, gatewayScope: String = "default") {
        val key = "enrolled_device_${gatewayScope}_$epoch"
        if (prefs.getString(key, null) == deviceId) {
            prefs.edit().remove(key).apply()
        }
    }

    /**
     * Generates a fresh ECDSA P-256 key in Android Keystore with the server's
     * attestation challenge, preferring StrongBox when available and falling back to TEE.
     * Returns Base64 DER-encoded X.509 certificate chain [leaf, ..., root].
     */
    fun generateAttestedEcKey(epoch: Long, attestationChallenge: ByteArray): List<String> {
        val alias = ecAliasForEpoch(epoch)
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        if (keyStore.containsAlias(alias)) {
            keyStore.deleteEntry(alias)
        }

        fun buildSpec(useStrongBox: Boolean): KeyGenParameterSpec {
            val builder = KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_SIGN or KeyProperties.PURPOSE_VERIFY
            )
                .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
                .setDigests(KeyProperties.DIGEST_SHA256)
                .setAttestationChallenge(attestationChallenge)

            if (useStrongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                builder.setIsStrongBoxBacked(true)
            }
            return builder.build()
        }

        val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                kpg.initialize(buildSpec(useStrongBox = true))
                kpg.generateKeyPair()
                Log.i(TAG, "Generated StrongBox-backed ECDSA P-256 key for epoch $epoch")
            } catch (e: StrongBoxUnavailableException) {
                Log.w(TAG, "StrongBox unavailable; falling back to TEE Keystore for epoch $epoch", e)
                kpg.initialize(buildSpec(useStrongBox = false))
                kpg.generateKeyPair()
            } catch (e: Exception) {
                // Some OEMs throw ProviderException instead of StrongBoxUnavailableException
                Log.w(TAG, "StrongBox init failed (${e.message}); falling back to TEE Keystore", e)
                kpg.initialize(buildSpec(useStrongBox = false))
                kpg.generateKeyPair()
            }
        } else {
            kpg.initialize(buildSpec(useStrongBox = false))
            kpg.generateKeyPair()
        }

        val chain = keyStore.getCertificateChain(alias)
            ?: throw IllegalStateException("Keystore returned null attestation chain for $alias")
        return chain.map { cert -> Base64.encodeToString(cert.encoded, Base64.NO_WRAP) }
    }

    /**
     * Returns Base64 raw 1952-byte ML-DSA-65 public key for the given epoch, generating &
     * persisting the keypair in EncryptedSharedPreferences if not already present.
     */
    fun getOrCreatePqcPublicKeyBase64(epoch: Long): String {
        val existingPub = prefs.getString("pqc_pub_$epoch", null)
        val existingPriv = prefs.getString("pqc_priv_$epoch", null)
        if (existingPub != null && existingPriv != null) {
            val spkiBytes = Base64.decode(existingPub, Base64.NO_WRAP)
            return Base64.encodeToString(extractRawMlDsaPublicKey(spkiBytes), Base64.NO_WRAP)
        }

        val kpg = KeyPairGenerator.getInstance("ML-DSA", BouncyCastleProvider.PROVIDER_NAME)
        kpg.initialize(MLDSAParameterSpec.ml_dsa_65)
        val kp: KeyPair = kpg.generateKeyPair()

        prefs.edit()
            .putString("pqc_pub_$epoch", Base64.encodeToString(kp.public.encoded, Base64.NO_WRAP))
            .putString("pqc_priv_$epoch", Base64.encodeToString(kp.private.encoded, Base64.NO_WRAP))
            .apply()

        return Base64.encodeToString(extractRawMlDsaPublicKey(kp.public.encoded), Base64.NO_WRAP)
    }

    fun signCanonicalEcdsa(epoch: Long, canonicalBytes: ByteArray): String? {
        return try {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val privateKey = keyStore.getKey(ecAliasForEpoch(epoch), null) as? PrivateKey ?: return null
            val sig = Signature.getInstance("SHA256withECDSA")
            sig.initSign(privateKey)
            sig.update(canonicalBytes)
            Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
        } catch (e: Exception) {
            Log.e(TAG, "ECDSA signing failed for epoch $epoch", e)
            null
        }
    }

    fun signCanonicalPqc(epoch: Long, canonicalBytes: ByteArray): String? {
        return try {
            val privB64 = prefs.getString("pqc_priv_$epoch", null) ?: return null
            val privBytes = Base64.decode(privB64, Base64.NO_WRAP)
            val kf = KeyFactory.getInstance("ML-DSA", BouncyCastleProvider.PROVIDER_NAME)
            val privateKey = kf.generatePrivate(PKCS8EncodedKeySpec(privBytes))
            val sig = Signature.getInstance("ML-DSA-65", BouncyCastleProvider.PROVIDER_NAME)
            sig.initSign(privateKey)
            sig.update(canonicalBytes)
            Base64.encodeToString(sig.sign(), Base64.NO_WRAP)
        } catch (e: Exception) {
            Log.e(TAG, "ML-DSA-65 signing failed for epoch $epoch", e)
            null
        }
    }

    fun verifyLocalPqcForDebug(epoch: Long, canonicalBytes: ByteArray, signatureB64: String): Boolean {
        return try {
            val pubB64 = prefs.getString("pqc_pub_$epoch", null) ?: return false
            val pubBytes = Base64.decode(pubB64, Base64.NO_WRAP)
            val kf = KeyFactory.getInstance("ML-DSA", BouncyCastleProvider.PROVIDER_NAME)
            val pubKey = kf.generatePublic(X509EncodedKeySpec(pubBytes))
            val sig = Signature.getInstance("ML-DSA-65", BouncyCastleProvider.PROVIDER_NAME)
            sig.initVerify(pubKey)
            sig.update(canonicalBytes)
            sig.verify(Base64.decode(signatureB64, Base64.NO_WRAP))
        } catch (_: Exception) {
            false
        }
    }
}
