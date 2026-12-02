package dev.starhive.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * Pure JVM unit tests verifying byte-for-byte cryptographic & canonical JSON compatibility
 * between Android `CryptoUtils` and `@starhive/protocol` / `@starhive/broker`.
 */
class CryptoAndContractTest {
    @Test
    fun canonicalJsonNeverEscapesForwardSlashAndSortsKeys() {
        val obj = JSONObject()
            .put("zKey", "a/b/c+d=")
            .put("aKey", 1.0)
            .put("mKey", "line1\nline2\"quote\\slash/")
        val canonical = CryptoUtils.canonicalJson(obj)
        assertEquals(
            """{"aKey":1,"mKey":"line1\nline2\"quote\\slash/","zKey":"a/b/c+d="}""",
            canonical,
        )
        assertFalse(canonical.contains("\\/"))
    }

    @Test
    fun spkiPinUsesDoubleSlashMatchingProtocolSchema() {
        val pair = CryptoUtils.generateEd25519KeyPair()
        val pin = CryptoUtils.spkiPinFromPubKeyB64(pair.pubKey)
        assertTrue("SPKI pin must start with sha256//", pin.startsWith("sha256//"))
        assertTrue("SPKI pin must satisfy protocol regex", CryptoUtils.isValidSpkiPin(pin))
        assertFalse(CryptoUtils.isValidSpkiPin(pin.replaceFirst("sha256//", "sha256/")))
    }

    @Test
    fun ed25519SignVerifyAndDeviceIdDerivationWorkRoundTrip() {
        val pair = CryptoUtils.generateEd25519KeyPair()
        val deviceId = CryptoUtils.deriveDeviceId(pair.pubKey)
        assertTrue(deviceId.startsWith("dev_"))
        assertEquals(20, deviceId.length)

        val sas = CryptoUtils.deriveSasCode("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa", pair.pubKey)
        assertTrue(Regex("^\\d{6}$").matches(sas))

        val payload = CryptoUtils.buildDeviceLoginSigningPayload(
            "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            deviceId,
            "nonce-12345",
        )
        assertEquals("starhive.ws.v1.webLogin\nws_aaaaaaaaaaaaaaaaaaaaaaaaaa\n$deviceId\nnonce-12345", payload)

        val sigB64Url = CryptoUtils.signEd25519Base64Url(payload, pair.privKey)
        val sigBytes = Base64.getUrlDecoder().decode(sigB64Url)
        assertTrue(CryptoUtils.verifyEd25519Raw(payload.toByteArray(Charsets.UTF_8), sigBytes, pair.pubKey))
    }
}
