package dev.starhive.app

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedInputStream
import java.io.ByteArrayInputStream
import java.security.ProviderException
import java.time.Instant
import java.util.Base64

/**
 * Pure JVM unit tests verifying byte-for-byte cryptographic & canonical JSON compatibility
 * between Android `CryptoUtils` and `@starhive/protocol` / `@starhive/broker`, plus
 * security invariants for WebMessage bridge isolation, revocation detection, HTTP framing,
 * and multi-node SPKI pin resolution.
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

    @Test
    fun webMessageBridgeRejectsSubframesAndOpaqueOrigins() {
        assertTrue(StarhiveBridgePlugin.isAllowedWebMessageOrigin(true, "http://127.0.0.1:43210", 43210))
        assertFalse(StarhiveBridgePlugin.isAllowedWebMessageOrigin(false, "http://127.0.0.1:43210", 43210))
        assertFalse(StarhiveBridgePlugin.isAllowedWebMessageOrigin(true, "null", 43210))
        assertFalse(StarhiveBridgePlugin.isAllowedWebMessageOrigin(true, "http://127.0.0.1:9999", 43210))
        assertFalse(StarhiveBridgePlugin.isAllowedWebMessageOrigin(true, "https://127.0.0.1:43210", 43210))

        val parsedInvoke = StarhiveBridgePlugin.parseWebMessage(
            """{"type":"invokeAsync","id":7,"method":"getBackendInfo","argJson":""}""",
        )
        assertNotNull(parsedInvoke)
        assertEquals("invokeAsync", parsedInvoke?.type)
        assertEquals(7, parsedInvoke?.id)
        assertEquals("getBackendInfo", parsedInvoke?.method)

        val parsedExit = StarhiveBridgePlugin.parseWebMessage("""{"type":"exitApp"}""")
        assertNotNull(parsedExit)
        assertEquals("exitApp", parsedExit?.type)

        assertNull(StarhiveBridgePlugin.parseWebMessage("""{"type":"invokeAsync","id":0,"method":"x"}"""))
        assertNull(StarhiveBridgePlugin.parseWebMessage("""{"type":"unknown"}"""))
        assertNull(StarhiveBridgePlugin.parseWebMessage("not-json"))
    }

    @Test
    fun revocationDetectionNeverTriggersOnGenericUnauthorizedOrPlainWs4001() {
        assertFalse(LocalProxyServer.isRevocationResponse("""{"error":{"code":"UNAUTHORIZED","message":"unauthorized"}}"""))
        assertFalse(LocalProxyServer.isRevocationResponse("session expired"))
        assertTrue(LocalProxyServer.isRevocationResponse("""{"error":"device_revoked"}"""))
        assertTrue(LocalProxyServer.isRevocationResponse("Device has been revoked"))
        assertTrue(LocalProxyServer.isRevocationResponse("设备已被吊销"))
        assertTrue(LocalProxyServer.isRevocationResponse("not a member of workspace"))
        assertTrue(LocalProxyServer.isRevocationResponse("unknown device"))

        assertTrue(LoopbackWsBridge.isRevocationClose(4002, ""))
        assertTrue(LoopbackWsBridge.isRevocationClose(4001, "device_revoked"))
        assertTrue(LoopbackWsBridge.isRevocationClose(4001, "Device Revoked by admin"))
        assertFalse(LoopbackWsBridge.isRevocationClose(4001, "unauthorized"))
        assertFalse(LoopbackWsBridge.isRevocationClose(4001, "session expired"))
        assertFalse(LoopbackWsBridge.isRevocationClose(4001, ""))
    }

    @Test
    fun loopbackHttpIoRejectsChunkOverflowAndInvalidContentLength() {
        val validChunked = "5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n"
        val parsed = LoopbackHttpIo.readRequestBody(
            BufferedInputStream(ByteArrayInputStream(validChunked.toByteArray(Charsets.ISO_8859_1))),
            mapOf("transfer-encoding" to "chunked"),
        )
        assertArrayEquals("hello world".toByteArray(Charsets.ISO_8859_1), parsed)

        // 32-bit signed overflow attempt: first chunk 5 bytes, second chunk 0x7fffffff -> must throw PayloadTooLargeException
        val overflowChunked = "5\r\nhello\r\n7fffffff\r\n"
        try {
            LoopbackHttpIo.readRequestBody(
                BufferedInputStream(ByteArrayInputStream(overflowChunked.toByteArray(Charsets.ISO_8859_1))),
                mapOf("transfer-encoding" to "chunked"),
            )
            fail("expected PayloadTooLargeException for 0x7fffffff chunk")
        } catch (_: PayloadTooLargeException) {
            // expected
        }

        // Negative or non-hex chunk size must throw BadRequestException
        val negChunked = "-1\r\n"
        try {
            LoopbackHttpIo.readRequestBody(
                BufferedInputStream(ByteArrayInputStream(negChunked.toByteArray(Charsets.ISO_8859_1))),
                mapOf("transfer-encoding" to "chunked"),
            )
            fail("expected BadRequestException for negative chunk size")
        } catch (_: BadRequestException) {
            // expected
        }

        // Non-numeric / duplicate Content-Length must throw BadRequestException instead of silently reading 0 bytes
        for (badCl in listOf("abc", "-5", "10, 10")) {
            try {
                LoopbackHttpIo.readRequestBody(
                    BufferedInputStream(ByteArrayInputStream(ByteArray(0))),
                    mapOf("content-length" to badCl),
                )
                fail("expected BadRequestException for Content-Length: $badCl")
            } catch (_: BadRequestException) {
                // expected
            }
        }

        // Huge 64-bit Content-Length must throw PayloadTooLargeException
        try {
            LoopbackHttpIo.readRequestBody(
                BufferedInputStream(ByteArrayInputStream(ByteArray(0))),
                mapOf("content-length" to "99999999999999999"),
            )
            fail("expected PayloadTooLargeException for huge Content-Length")
        } catch (_: PayloadTooLargeException) {
            // expected
        }
    }

    @Test
    fun resolveNodeSpkiPinPrioritizesNs4WebServerPinOverHintAndSignKey() {
        val pair = CryptoUtils.generateEd25519KeyPair()
        val ns1Fallback = CryptoUtils.spkiPinFromPubKeyB64(pair.pubKey)
        val ns4Pin = "sha256//${"A".repeat(43)}="
        val hintPin = "sha256//${"B".repeat(43)}="

        assertEquals(ns4Pin, IdentityVault.resolveNodeSpkiPin(ns4Pin, hintPin, pair.pubKey))
        assertEquals(hintPin, IdentityVault.resolveNodeSpkiPin("invalid-pin", hintPin, pair.pubKey))
        assertEquals(ns1Fallback, IdentityVault.resolveNodeSpkiPin("", null, pair.pubKey))
    }

    @Test
    fun localProxySanitizeRequestPathBlocksDotSegmentsAndEncodedTraversal() {
        assertEquals("/", LocalProxyServer.sanitizeRequestPath("/"))
        assertEquals("/api/devices", LocalProxyServer.sanitizeRequestPath("/api/devices"))
        assertEquals("/api/desktop/status", LocalProxyServer.sanitizeRequestPath("/api/desktop/status"))

        val rejected = listOf(
            "",
            "api/devices",
            "/api/../../secret",
            "/api/foo/../desktop/status",
            "/api/./devices",
            "/api/%2e%2e/secret",
            "/api/%2E%2E/secret",
            "/api/foo%2fbar",
            "/api/foo%5cbar",
            "/api/foo\\bar",
            "/api/foo%00bar",
            "/api//devices",
        )
        for (bad in rejected) {
            assertNull("Expected path to be rejected: $bad", LocalProxyServer.sanitizeRequestPath(bad))
        }
    }

    @Test
    fun identityVaultStrongBoxFallbackHandlesProviderException() {
        var cleanedUp = false
        val attempts = ArrayList<Boolean>()
        val result = IdentityVault.generateWithStrongBoxFallback(
            tryStrongBox = true,
            onBeforeFallback = { cleanedUp = true },
        ) { strongBox ->
            attempts.add(strongBox)
            if (strongBox) throw ProviderException("OEM Keymaster StrongBox failure")
            "tee-key"
        }
        assertEquals("tee-key", result)
        assertTrue(cleanedUp)
        assertEquals(listOf(true, false), attempts)
    }

    @Test
    fun legacyBridgeTokenValidationRejectsMissingOrMismatchedTokens() {
        val expected = CryptoUtils.randomTokenHex(24)
        assertTrue(StarhiveBridgePlugin.isValidLegacyBridgeToken(expected, expected))
        assertFalse(StarhiveBridgePlugin.isValidLegacyBridgeToken("", expected))
        assertFalse(StarhiveBridgePlugin.isValidLegacyBridgeToken(null, expected))
        assertFalse(StarhiveBridgePlugin.isValidLegacyBridgeToken("wrong-token", expected))
        assertFalse(StarhiveBridgePlugin.isValidLegacyBridgeToken(expected, ""))
    }

    @Test
    fun insetsCssScriptComputesSafeAreaAndImeInsetWithoutDoubleCountingNavBar() {
        val closed = MainActivity.computeInsetsCssScript(
            systemBarTopPx = 90,
            systemBarBottomPx = 60,
            imeBottomPx = 0,
            density = 3.0f,
        )
        assertTrue(closed.contains("'--safe-area-top','30.0px'"))
        assertTrue(closed.contains("'--safe-area-bottom','20.0px'"))
        assertTrue(closed.contains("'--ime-inset-bottom','0.0px'"))

        val opened = MainActivity.computeInsetsCssScript(
            systemBarTopPx = 90,
            systemBarBottomPx = 60,
            imeBottomPx = 960,
            density = 3.0f,
        )
        assertTrue(opened.contains("'--safe-area-bottom','20.0px'"))
        assertTrue(opened.contains("'--ime-inset-bottom','300.0px'"))

        // File chooser MIME strictly remains image/*
        assertEquals("image/*", MainActivity.resolveAcceptedImageMime(null))
        assertEquals("image/*", MainActivity.resolveAcceptedImageMime(arrayOf("image/png")))
        assertEquals("image/*", MainActivity.resolveAcceptedImageMime(arrayOf("*/*")))
    }

    @Test
    fun localNotificationHelperValidatesPayloadsAndSanitizesTargets() {
        val parsedBot = LocalNotificationHelper.parsePayload(
            """{"id":"att-1","title":"待确认","body":"Bot A 需要确认","target":{"kind":"bot","botId":"bot-alpha","extra":"ignored"}}""",
        )
        assertNotNull(parsedBot)
        assertEquals("att-1", parsedBot?.id)
        assertEquals("待确认", parsedBot?.title)
        val targetObj = JSONObject(parsedBot?.targetJson!!)
        assertEquals("bot", targetObj.getString("kind"))
        assertEquals("bot-alpha", targetObj.getString("botId"))
        assertFalse(targetObj.has("extra"))

        val parsedBadTarget = LocalNotificationHelper.parsePayload(
            """{"id":"att-2","title":"提醒","body":"desc","target":{"kind":"javascript","url":"evil"}}""",
        )
        assertNotNull(parsedBadTarget)
        assertNull(parsedBadTarget?.targetJson)

        val parsedRemovedHostTarget = LocalNotificationHelper.parsePayload(
            """{"id":"att-host","title":"提醒","body":"desc","target":{"kind":"host","deviceId":"dev-1"}}""",
        )
        assertNotNull(parsedRemovedHostTarget)
        assertNull(parsedRemovedHostTarget?.targetJson)

        assertNull(LocalNotificationHelper.parsePayload("""{"id":"att-3","title":"   "}"""))
        assertNull(LocalNotificationHelper.parsePayload("not-json"))
        assertTrue(LocalNotificationHelper.notificationIdFor("att-1") > 0)
    }

    @Test
    fun pairingTokenDecoderHandlesWhitespaceCaseNullWebPinAndRejectsInvalidInputs() {
        val now = Instant.parse("2026-12-23T00:00:00Z")
        val pin = "sha256//${"A".repeat(43)}="
        val json = """
            {
              "v": 1,
              "workspaceId": "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
              "inviteCode": "inv_123456",
              "serverPin": "$pin",
              "webServerPin": null,
              "expiresAt": "2026-12-23T01:00:00Z",
              "endpoints": [{"host": "100.64.0.10", "port": 8445, "webPort": 8443}]
            }
        """.trimIndent()
        val b64Url = Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray(Charsets.UTF_8))
        val noisyToken = "  STARHIVE-PAIR-V1:${b64Url.chunked(32).joinToString("\n ")}  "

        val parsed = PairingClient.decodePairingTokenPayload(noisyToken, now)
        assertEquals("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa", parsed.workspaceId)
        assertEquals("inv_123456", parsed.inviteCode)
        assertEquals(pin, parsed.serverPin)
        assertNull(parsed.webServerPin)
        assertEquals(1, parsed.endpoints.size)
        assertEquals(8443, parsed.endpoints[0].webPort)

        // Standard base64 with padding should also decode cleanly
        val stdB64 = Base64.getEncoder().encodeToString(json.toByteArray(Charsets.UTF_8))
        val parsedStd = PairingClient.decodePairingTokenPayload("starhive-pair-v1:$stdB64", now)
        assertEquals("inv_123456", parsedStd.inviteCode)

        // Invalid prefix, corrupt base64, and expired token must fail with readable Chinese messages
        for (bad in listOf("https://example.com", "starhive-pair-v1:!!!not-base64!!!")) {
            try {
                PairingClient.decodePairingTokenPayload(bad, now)
                fail("expected IllegalArgumentException for: $bad")
            } catch (e: IllegalArgumentException) {
                assertTrue(e.message?.isNotBlank() == true)
            }
        }
        try {
            PairingClient.decodePairingTokenPayload("starhive-pair-v1:$b64Url", Instant.parse("2026-12-23T02:00:00Z"))
            fail("expected expired token error")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message?.contains("已过期") == true)
        }
    }

    @Test
    fun pairingFiltersLoopbackEndpointsAndMapsNetworkErrorsTo502() {
        assertTrue(PairingClient.isLoopbackHost("127.0.0.1"))
        assertTrue(PairingClient.isLoopbackHost("127.0.1.1"))
        assertTrue(PairingClient.isLoopbackHost("localhost"))
        assertTrue(PairingClient.isLoopbackHost("LOCALHOST"))
        assertTrue(PairingClient.isLoopbackHost("::1"))
        assertTrue(PairingClient.isLoopbackHost("[::1]"))
        assertFalse(PairingClient.isLoopbackHost("100.64.0.42"))

        val filtered = PairingClient.filterRemoteEndpoints(
            listOf(
                PairingEndpoint("100.64.0.42", 8445, 8443),
                PairingEndpoint("127.0.0.1", 8445, 8443),
                PairingEndpoint("localhost", 8445, null),
                PairingEndpoint("::1", 8445, null),
            ),
        )
        assertEquals(listOf(PairingEndpoint("100.64.0.42", 8445, 8443)), filtered)
        assertTrue(
            PairingClient.filterRemoteEndpoints(
                listOf(PairingEndpoint("127.0.0.1", 8445, null), PairingEndpoint("::1", 8445, null)),
            ).isEmpty(),
        )

        val netMsg = PairingClient.formatNetworkFailureMessage(PairingEndpoint("100.64.0.42", 8445, 8443))
        assertTrue(netMsg.contains("100.64.0.42:8445"))
        assertTrue(netMsg.contains("Tailscale"))

        val (badReqStatus, badReqCode, badReqMsg) = LocalProxyServer.mapDesktopApiException(
            IllegalArgumentException(PairingClient.LOOPBACK_ONLY_MESSAGE),
        )
        assertEquals(400, badReqStatus)
        assertEquals("BAD_REQUEST", badReqCode)
        assertEquals(PairingClient.LOOPBACK_ONLY_MESSAGE, badReqMsg)

        val (netStatus, netCode, mappedNetMsg) = LocalProxyServer.mapDesktopApiException(
            PairingNetworkException(netMsg),
        )
        assertEquals(502, netStatus)
        assertEquals("BAD_GATEWAY", netCode)
        assertEquals(netMsg, mappedNetMsg)
    }
}
