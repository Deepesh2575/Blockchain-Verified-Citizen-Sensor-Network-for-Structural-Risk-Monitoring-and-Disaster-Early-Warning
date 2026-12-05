package com.sih26223.sensing.crypto

import com.sih26223.sensing.util.EpochPseudonymGenerator
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo
import org.bouncycastle.jcajce.spec.MLDSAParameterSpec
import org.bouncycastle.jce.provider.BouncyCastleProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.Security
import java.security.Signature

class TrustLayerTest {

    @Test
    fun canonicalJsonMatchesRfc8785() {
        val input = mapOf(
            "b" to 2.0,
            "a" to -0.0,
            "nested" to mapOf(
                "z" to true,
                "m" to listOf(1, "hi\n")
            )
        )
        assertEquals(
            """{"a":0,"b":2,"nested":{"m":[1,"hi\n"],"z":true}}""",
            CanonicalJson.canonicalize(input)
        )
    }

    @Test
    fun epochPseudonymStableWithinEpochAndRotatesAcrossEpochs() {
        val secret = ByteArray(32) { it.toByte() }
        val dayMs = EpochPseudonymGenerator.DEFAULT_EPOCH_DURATION_MS

        val idEpoch10Start = EpochPseudonymGenerator.derivePseudonym(secret, "salt-a", 10L)
        val idEpoch10Later = EpochPseudonymGenerator.derivePseudonym(
            secret,
            "salt-a",
            EpochPseudonymGenerator.epochIndex(10L * dayMs + 3600_000L)
        )
        val idEpoch11 = EpochPseudonymGenerator.derivePseudonym(secret, "salt-a", 11L)
        val idOtherSalt = EpochPseudonymGenerator.derivePseudonym(secret, "salt-b", 10L)

        assertEquals(idEpoch10Start, idEpoch10Later)
        assertTrue(idEpoch10Start.startsWith("did:sih26223:ep10:"))
        assertNotEquals(idEpoch10Start, idEpoch11)
        assertNotEquals(idEpoch10Start, idOtherSalt)
    }

    @Test
    fun bouncyCastleMlDsa65ProducesStandardFips204SizesAndVerifies() {
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) !is BouncyCastleProvider) {
            Security.removeProvider(BouncyCastleProvider.PROVIDER_NAME)
            Security.addProvider(BouncyCastleProvider())
        }
        val kpg = KeyPairGenerator.getInstance("ML-DSA", BouncyCastleProvider.PROVIDER_NAME)
        kpg.initialize(MLDSAParameterSpec.ml_dsa_65)
        val kp = kpg.generateKeyPair()

        val rawPub = SubjectPublicKeyInfo.getInstance(kp.public.encoded).publicKeyData.bytes
        assertEquals(1952, rawPub.size)

        val msg = """{"eventId":"evt-1","timestamp":1700000000000}""".toByteArray(Charsets.UTF_8)
        val signer = Signature.getInstance("ML-DSA-65", BouncyCastleProvider.PROVIDER_NAME)
        signer.initSign(kp.private)
        signer.update(msg)
        val sigBytes = signer.sign()
        assertEquals(3309, sigBytes.size)

        val verifier = Signature.getInstance("ML-DSA-65", BouncyCastleProvider.PROVIDER_NAME)
        verifier.initVerify(kp.public)
        verifier.update(msg)
        assertTrue(verifier.verify(sigBytes))

        val tampered = """{"eventId":"evt-2","timestamp":1700000000000}""".toByteArray(Charsets.UTF_8)
        verifier.initVerify(kp.public)
        verifier.update(tampered)
        assertFalse(verifier.verify(sigBytes))
    }
}
