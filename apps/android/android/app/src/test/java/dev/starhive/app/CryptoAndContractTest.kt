package dev.starhive.app

import org.json.JSONArray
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
import java.io.File
import java.nio.file.Files
import java.security.ProviderException
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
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

        // File chooser MIME: image/* only when acceptTypes explicitly restricts to images; otherwise */*
        assertEquals("*/*", MainActivity.resolveAcceptedImageMime(null))
        assertEquals("*/*", MainActivity.resolveAcceptedImageMime(emptyArray()))
        assertEquals("*/*", MainActivity.resolveAcceptedImageMime(arrayOf("")))
        assertEquals("image/*", MainActivity.resolveAcceptedImageMime(arrayOf("image/*")))
        assertEquals("image/*", MainActivity.resolveAcceptedImageMime(arrayOf("image/png", "image/jpeg")))
        assertEquals("*/*", MainActivity.resolveAcceptedImageMime(arrayOf("*/*")))
        assertEquals("*/*", MainActivity.resolveAcceptedImageMime(arrayOf("image/png", "application/pdf")))
        assertEquals("*/*", MainActivity.resolveAcceptedImageMime(arrayOf(".pdf", ".txt")))
    }

    @Test
    fun localNotificationHelperValidatesPayloadsAndSanitizesTargets() {
        val parsedConfirm = LocalNotificationHelper.parsePayload(
            """{"id":"confirm:bot-alpha:chat-1:42","title":"待确认 · 发布管家","body":"请确认是否合并 PR","channel":"confirmations","target":{"kind":"bot","botId":"bot-alpha","reportSeq":42,"confirmationId":"conf-1","chatId":"chat-1","extra":"ignored"}}""",
        )
        assertNotNull(parsedConfirm)
        assertEquals("confirm:bot-alpha:chat-1:42", parsedConfirm?.id)
        assertEquals("待确认 · 发布管家", parsedConfirm?.title)
        assertEquals(LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID, parsedConfirm?.channelId)
        val confirmTarget = JSONObject(parsedConfirm?.targetJson!!)
        assertEquals("bot", confirmTarget.getString("kind"))
        assertEquals("bot-alpha", confirmTarget.getString("botId"))
        assertEquals(42, confirmTarget.getInt("reportSeq"))
        assertEquals("conf-1", confirmTarget.getString("confirmationId"))
        assertEquals("chat-1", confirmTarget.getString("chatId"))
        assertFalse(confirmTarget.has("extra"))

        // Invalid reportSeq (negative/zero/string/float) is stripped while valid botId remains
        val parsedBadSeq = LocalNotificationHelper.parsePayload(
            """{"id":"att-seq","title":"待确认","body":"desc","channel":"decisions","target":{"kind":"bot","botId":"bot-beta","reportSeq":-5,"confirmationId":"   ","chatId":""}}""",
        )
        assertNotNull(parsedBadSeq)
        assertEquals(LocalNotificationHelper.CHANNEL_DECISIONS_ID, parsedBadSeq?.channelId)
        val badSeqTarget = JSONObject(parsedBadSeq?.targetJson!!)
        assertEquals("bot-beta", badSeqTarget.getString("botId"))
        assertFalse(badSeqTarget.has("reportSeq"))
        assertFalse(badSeqTarget.has("confirmationId"))
        assertFalse(badSeqTarget.has("chatId"))

        // Missing or unknown channel defaults to starhive_decisions
        assertEquals(LocalNotificationHelper.CHANNEL_DECISIONS_ID, LocalNotificationHelper.resolveChannelId(null))
        assertEquals(LocalNotificationHelper.CHANNEL_DECISIONS_ID, LocalNotificationHelper.resolveChannelId("unknown"))
        assertEquals(LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID, LocalNotificationHelper.resolveChannelId("confirmations"))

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
        assertEquals(
            LocalNotificationHelper.notificationIdFor("confirm:bot-alpha:chat-1:42"),
            LocalNotificationHelper.notificationIdFor("confirm:bot-alpha:chat-1:42"),
        )

        // Cancel ID parsing & bridge message parsing
        assertEquals("confirm:bot-alpha:chat-1:42", LocalNotificationHelper.parseCancelId("""{"id":"confirm:bot-alpha:chat-1:42"}"""))
        assertNull(LocalNotificationHelper.parseCancelId("""{"id":"   "}"""))
        assertNull(LocalNotificationHelper.parseCancelId("not-json"))

        val parsedCancelMsg = StarhiveBridgePlugin.parseWebMessage(
            """{"type":"invokeAsync","id":9,"method":"cancelAttentionNotification","argJson":"{\"id\":\"confirm:bot-alpha:chat-1:42\"}"}""",
        )
        assertNotNull(parsedCancelMsg)
        assertEquals("cancelAttentionNotification", parsedCancelMsg?.method)
        assertEquals("confirm:bot-alpha:chat-1:42", LocalNotificationHelper.parseCancelId(parsedCancelMsg?.argJson))
    }

    @Test
    fun pairingTokenDecoderHandlesWhitespaceCaseNullWebPinAndRejectsInvalidInputs() {
        val now = Instant.parse("2026-12-23T00:00:00Z")
        val pin = "sha256//${"A".repeat(43)}="
        val json = """
            {
              "v": 2,
              "workspaceId": "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
              "inviteCode": "inv_123456",
              "serverPin": "$pin",
              "webServerPin": null,
              "expiresAt": "2026-12-23T01:00:00Z",
              "endpoints": [{"host": "100.64.0.10", "port": 8445, "webPort": 8443}]
            }
        """.trimIndent()
        val b64Url = Base64.getUrlEncoder().withoutPadding().encodeToString(json.toByteArray(Charsets.UTF_8))
        val noisyToken = "  STARHIVE-PAIR-V2:${b64Url.chunked(32).joinToString("\n ")}  "

        val parsed = PairingClient.decodePairingTokenPayload(noisyToken, now)
        assertEquals("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa", parsed.workspaceId)
        assertEquals("inv_123456", parsed.inviteCode)
        assertEquals(pin, parsed.serverPin)
        assertNull(parsed.webServerPin)
        assertEquals(1, parsed.endpoints.size)
        assertEquals(8443, parsed.endpoints[0].webPort)

        // Standard base64 with padding should also decode cleanly
        val stdB64 = Base64.getEncoder().encodeToString(json.toByteArray(Charsets.UTF_8))
        val parsedStd = PairingClient.decodePairingTokenPayload("starhive-pair-v2:$stdB64", now)
        assertEquals("inv_123456", parsedStd.inviteCode)

        // Invalid prefix (including removed v1), corrupt base64, and expired token must fail with readable Chinese messages
        for (bad in listOf("https://example.com", "starhive-pair-v1:$b64Url", "starhive-pair-v2:!!!not-base64!!!")) {
            try {
                PairingClient.decodePairingTokenPayload(bad, now)
                fail("expected IllegalArgumentException for: $bad")
            } catch (e: IllegalArgumentException) {
                assertTrue(e.message?.isNotBlank() == true)
            }
        }
        try {
            PairingClient.decodePairingTokenPayload("starhive-pair-v2:$b64Url", Instant.parse("2026-12-23T02:00:00Z"))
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

    @Test
    fun decodePairingTokenSupportsPairV2WithLanAndTailnetBootstrapAndRejectsLegacyV1() {
        val futureIso = Instant.now().plusSeconds(600).toString()
        val serverPin = "sha256//${"A".repeat(43)}="
        val controlPin = "sha256//${"B".repeat(43)}="
        val caSha = "C".repeat(43)

        val v2Json = JSONObject()
            .put("v", 2)
            .put("workspaceId", "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa")
            .put("endpoints", JSONArray().put(JSONObject().put("host", "100.64.0.2").put("port", 8445).put("webPort", 8443)))
            .put("lanEndpoints", JSONArray().put(JSONObject().put("host", "192.168.1.50").put("port", 8445).put("webPort", 8443)))
            .put("serverPin", serverPin)
            .put("inviteCode", "inv_v2_secret")
            .put("expiresAt", futureIso)
            .put(
                "tn",
                JSONObject()
                    .put("h", "control.hive.internal")
                    .put("ip", "203.0.113.10")
                    .put("p", 8444)
                    .put("pin", controlPin)
                    .put("ca", caSha)
                    .put("k", "hskey-test-one-time"),
            )
        val v2Token = "  STARHIVE-PAIR-V2:" +
            Base64.getUrlEncoder().withoutPadding().encodeToString(v2Json.toString().toByteArray(Charsets.UTF_8)) +
            "\n"
        val decodedV2 = PairingClient.decodePairingToken(v2Token)
        assertEquals(2, decodedV2.version)
        assertEquals("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa", decodedV2.workspaceId)
        assertEquals(1, decodedV2.lanEndpoints.size)
        assertEquals("192.168.1.50", decodedV2.lanEndpoints[0].host)
        assertEquals(1, decodedV2.endpoints.size)
        assertEquals("100.64.0.2", decodedV2.endpoints[0].host)
        assertNotNull(decodedV2.tailnetBootstrap)
        assertEquals("control.hive.internal", decodedV2.tailnetBootstrap?.host)
        assertEquals("203.0.113.10", decodedV2.tailnetBootstrap?.ip)
        assertEquals(8444, decodedV2.tailnetBootstrap?.port)
        assertEquals(controlPin, decodedV2.tailnetBootstrap?.pin)
        assertEquals(caSha, decodedV2.tailnetBootstrap?.caSha256)
        assertEquals("hskey-test-one-time", decodedV2.tailnetBootstrap?.preAuthKey)

        // Legacy v1 token must be rejected
        val v1Json = JSONObject()
            .put("v", 1)
            .put("workspaceId", "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa")
            .put("endpoints", JSONArray().put(JSONObject().put("host", "100.64.0.9").put("port", 8445).put("webPort", 8443)))
            .put("serverPin", serverPin)
            .put("inviteCode", "inv_v1_secret")
            .put("expiresAt", futureIso)
        val v1B64 = Base64.getUrlEncoder().withoutPadding().encodeToString(v1Json.toString().toByteArray(Charsets.UTF_8))
        try {
            PairingClient.decodePairingToken("starhive-pair-v1:$v1B64")
            fail("expected IllegalArgumentException for removed starhive-pair-v1 prefix")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message?.contains("starhive-pair-v2:") == true)
        }

        // Forged v2 prefix with v1 payload version must also be rejected
        try {
            PairingClient.decodePairingToken("starhive-pair-v2:$v1B64")
            fail("expected IllegalArgumentException for v1 payload under v2 prefix")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message?.contains("版本") == true)
        }

        // Invalid prefix rejected
        try {
            PairingClient.decodePairingToken("starhive-pair-v9:abc")
            fail("expected IllegalArgumentException for unsupported prefix")
        } catch (_: IllegalArgumentException) {
            // expected
        }
    }

    @Test
    fun buildOrderedOnlineWebNodesAndFailoverPrioritizeLanOverTailnet() {
        val pair = CryptoUtils.generateEd25519KeyPair()
        val pin = "sha256//${"D".repeat(43)}="
        val snap = JSONObject()
            .put(
                "ns1",
                JSONObject()
                    .put("workspaceId", "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa")
                    .put(
                        "members",
                        JSONObject().put(
                            "dev_node1",
                            JSONObject().put(
                                "data",
                                JSONObject()
                                    .put("deviceKind", "node")
                                    .put("signPubKey", pair.pubKey)
                                    .put("label", "Mac Studio"),
                            ),
                        ),
                    )
                    .put("revoked", JSONObject()),
            )
            .put(
                "ns4",
                JSONObject().put(
                    "dev_node1",
                    JSONObject().put(
                        "data",
                        JSONObject()
                            .put("webEnabled", true)
                            .put("webBind", "tailnet")
                            .put("webPort", 8443)
                            .put("webServerPin", pin)
                            .put("tailnetIp", "100.64.0.2")
                            .put("lanIps", JSONArray().put("127.0.0.1").put("192.168.1.88")),
                    ),
                ),
            )

        val nodes = IdentityVault.buildOrderedOnlineWebNodes(
            snap = snap,
            selfId = "dev_self_android",
            hints = listOf(
                PairingWebHint("192.168.1.99", 8443, pin, isLan = true),
                PairingWebHint("100.64.0.3", 8443, pin, isLan = false),
            ),
        )
        assertEquals(4, nodes.size)
        // All LAN endpoints come before Tailnet endpoints, and loopback is excluded
        assertTrue(nodes[0].isLan)
        assertEquals("192.168.1.88", nodes[0].host)
        assertTrue(nodes[1].isLan)
        assertEquals("192.168.1.99", nodes[1].host)
        assertFalse(nodes[2].isLan)
        assertEquals("100.64.0.2", nodes[2].host)
        assertFalse(nodes[3].isLan)
        assertEquals("100.64.0.3", nodes[3].host)

        // Active node stays pinned first, followed by remaining LAN, then remaining Tailnet
        val reordered = LocalProxyServer.orderCandidateNodes(nodes, active = nodes[2])
        assertEquals("100.64.0.2", reordered[0].host)
        assertEquals("192.168.1.88", reordered[1].host)
        assertEquals("192.168.1.99", reordered[2].host)
        assertEquals("100.64.0.3", reordered[3].host)
    }

    @Test
    fun networkAddressClassifierHandlesTailnetLinkLocalAndLoopbackBoundaries() {
        val belowCgnat = listOf(100, 63, 255, 255).joinToString(".")
        val aboveCgnat = listOf(100, 128, 0, 0).joinToString(".")
        assertFalse(NetworkAddressClassifier.isTailnetIp(belowCgnat))
        assertTrue(NetworkAddressClassifier.isTailnetIp("100.64.0.0"))
        assertTrue(NetworkAddressClassifier.isTailnetIp("100.64.0.3"))
        assertTrue(NetworkAddressClassifier.isTailnetIp("100.127.255.255"))
        assertFalse(NetworkAddressClassifier.isTailnetIp(aboveCgnat))
        assertTrue(NetworkAddressClassifier.isTailnetIp("::ffff:100.64.0.3"))
        assertTrue(NetworkAddressClassifier.isTailnetIp("fd7a:115c:a1e0::1"))
        assertTrue(NetworkAddressClassifier.isTailnetIp("[FD7A:115C:A1E0::2]"))
        assertFalse(NetworkAddressClassifier.isTailnetIp("192.168.1.50"))

        assertTrue(NetworkAddressClassifier.isLinkLocalIp("169.254.1.2"))
        assertTrue(NetworkAddressClassifier.isLinkLocalIp("fe80::1%eth0"))
        assertFalse(NetworkAddressClassifier.isLinkLocalIp("192.168.1.50"))

        assertTrue(NetworkAddressClassifier.isLoopbackOrUnspecified("127.0.0.1"))
        assertTrue(NetworkAddressClassifier.isLoopbackOrUnspecified("localhost"))
        assertTrue(NetworkAddressClassifier.isLoopbackOrUnspecified("::1"))
        assertTrue(NetworkAddressClassifier.isLoopbackOrUnspecified("0.0.0.0"))
        assertTrue(NetworkAddressClassifier.isLoopbackOrUnspecified("::"))
        assertFalse(NetworkAddressClassifier.isLoopbackOrUnspecified("192.168.1.50"))
    }

    @Test
    fun buildOrderedOnlineWebNodesReclassifiesLegacyBrokerTailnetLanIpsAndHints() {
        val pair = CryptoUtils.generateEd25519KeyPair()
        val pin = "sha256//${"E".repeat(43)}="
        fun makeSnap(tailnetIp: String?, lanIps: List<String>): JSONObject = JSONObject()
            .put(
                "ns1",
                JSONObject()
                    .put("workspaceId", "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa")
                    .put(
                        "members",
                        JSONObject().put(
                            "dev_node1",
                            JSONObject().put(
                                "data",
                                JSONObject()
                                    .put("deviceKind", "node")
                                    .put("signPubKey", pair.pubKey)
                                    .put("label", "Legacy Broker"),
                            ),
                        ),
                    )
                    .put("revoked", JSONObject()),
            )
            .put(
                "ns4",
                JSONObject().put(
                    "dev_node1",
                    JSONObject().put(
                        "data",
                        JSONObject()
                            .put("webEnabled", true)
                            .put("webBind", "tailnet")
                            .put("webPort", 8443)
                            .put("webServerPin", pin)
                            .apply { if (tailnetIp != null) put("tailnetIp", tailnetIp) }
                            .put("lanIps", JSONArray(lanIps)),
                    ),
                ),
            )

        // Legacy Broker advertising same Tailnet IP in both lanIps and tailnetIp -> single Tailnet endpoint (isLan=false)
        val sameHostNodes = IdentityVault.buildOrderedOnlineWebNodes(
            snap = makeSnap(tailnetIp = "100.64.0.3", lanIps = listOf("100.64.0.3")),
            selfId = "dev_self_android",
            hints = emptyList(),
        )
        assertEquals(1, sameHostNodes.size)
        assertEquals("100.64.0.3", sameHostNodes[0].host)
        assertFalse(sameHostNodes[0].isLan)

        // Legacy Broker with Tailnet IP only in lanIps + real LAN IP + misclassified PairingWebHint
        val mixedNodes = IdentityVault.buildOrderedOnlineWebNodes(
            snap = makeSnap(tailnetIp = null, lanIps = listOf("100.64.0.3", "169.254.1.2", "0.0.0.0", "192.168.1.88")),
            selfId = "dev_self_android",
            hints = listOf(PairingWebHint("100.64.0.9", 8443, pin, isLan = true)),
        )
        assertEquals(3, mixedNodes.size)
        assertEquals("192.168.1.88", mixedNodes[0].host)
        assertTrue(mixedNodes[0].isLan)
        assertEquals("100.64.0.3", mixedNodes[1].host)
        assertFalse(mixedNodes[1].isLan)
        assertEquals("100.64.0.9", mixedNodes[2].host)
        assertFalse(mixedNodes[2].isLan)
    }

    @Test
    fun shouldUseEmbeddedTsnetRouteAndOrderCandidateNodesCoverAllNetworkMatrices() {
        val pin = "sha256//${"F".repeat(43)}="
        val realLan = UpstreamNodeEndpoint("dev_1", "Node", "192.168.1.50", 8443, pin, isLan = true)
        val cleanTailnet = UpstreamNodeEndpoint("dev_1", "Node", "100.64.0.3", 8443, pin, isLan = false)
        val mislabeledTailnet = UpstreamNodeEndpoint("dev_1", "Node", "100.64.0.3", 8443, pin, isLan = true)

        // 1. Pure Tailnet + embedded tsnet -> tsnet
        assertTrue(NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(cleanTailnet, hasEmbeddedTsnetProxy = true))
        // 2. Mislabeled Tailnet (isLan=true) + embedded tsnet -> still tsnet
        assertTrue(NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(mislabeledTailnet, hasEmbeddedTsnetProxy = true))
        // 3. Real LAN + embedded tsnet -> direct LAN first
        assertFalse(NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(realLan, hasEmbeddedTsnetProxy = true))
        // 4. Tailnet + external system Tailscale VPN (no embedded tsnet proxy) -> direct
        assertFalse(NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(cleanTailnet, hasEmbeddedTsnetProxy = false))

        // orderCandidateNodes places real LAN before mislabeled Tailnet
        val ordered = LocalProxyServer.orderCandidateNodes(listOf(mislabeledTailnet, realLan), active = null)
        assertEquals(listOf(realLan, mislabeledTailnet), ordered)
    }

    @Test
    fun verifyCaCertSha256AcceptsMatchingDerAndPemAndRejectsMismatch() {
        val pemBytes = TEST_CA_PEM.toByteArray(Charsets.UTF_8)
        val cert = CertificateFactory.getInstance("X.509")
            .generateCertificate(ByteArrayInputStream(pemBytes)) as X509Certificate
        val derShaB64Url = Base64.getUrlEncoder().withoutPadding().encodeToString(CryptoUtils.sha256(cert.encoded))
        val pemShaB64Url = Base64.getUrlEncoder().withoutPadding().encodeToString(CryptoUtils.sha256(pemBytes))

        assertTrue(CryptoUtils.verifyCaCertSha256(pemBytes, derShaB64Url))
        assertTrue(CryptoUtils.verifyCaCertSha256(pemBytes, pemShaB64Url))
        assertFalse(CryptoUtils.verifyCaCertSha256(pemBytes, "A".repeat(43)))
        assertFalse(CryptoUtils.verifyCaCertSha256("not-a-cert".toByteArray(), derShaB64Url))
    }

    @Test
    fun wsModeOkHttpClientsConfigurePingIntervalAndHardResumePolicyWorks() {
        CryptoUtils.clearClientCache()
        val pin = "sha256//${"C".repeat(43)}="
        val wsClient = CryptoUtils.getPinnedOkHttpClient(expectedSpkiPin = pin, wsMode = true)
        val httpClient = CryptoUtils.getPinnedOkHttpClient(expectedSpkiPin = pin, wsMode = false)
        assertEquals(45_000, wsClient.pingIntervalMillis)
        assertEquals(0, httpClient.pingIntervalMillis)

        val tlsProxyInfo = GoTlsProxyInfo(host = "127.0.0.1", port = 49188, token = "tok-1")
        val goWsClient = CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = pin,
            wsMode = true,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = true,
        )
        val goBgWsClient = CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = pin,
            wsMode = true,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = true,
            wsPingIntervalSec = CryptoUtils.WS_PING_INTERVAL_BG_SEC,
        )
        val goHttpClient = CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = pin,
            wsMode = false,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = true,
        )
        assertEquals(45_000, goWsClient.pingIntervalMillis)
        assertEquals(90_000, goBgWsClient.pingIntervalMillis)
        assertEquals(0, goHttpClient.pingIntervalMillis)

        // Hard resume policy: >= 90s background with WS disconnected, or substantive network change
        assertFalse(MainActivity.shouldHardResetOnResume(null, 20_000L, false, webSocketsDisconnected = true))
        assertFalse(MainActivity.shouldHardResetOnResume(10_000L, 99_999L, false, webSocketsDisconnected = true))
        assertFalse(MainActivity.shouldHardResetOnResume(10_000L, 100_000L, false, webSocketsDisconnected = false))
        assertTrue(MainActivity.shouldHardResetOnResume(10_000L, 100_000L, false, webSocketsDisconnected = true))
        assertTrue(MainActivity.shouldHardResetOnResume(10_000L, 10_500L, true))
        assertTrue(MainActivity.shouldHardResetOnResume(null, 10_500L, true))

        // LocalProxyServer.cancelWebSockets cancels all tracked WebSockets and clears the set
        val cancelledIds = ArrayList<Int>()
        fun fakeWs(id: Int): okhttp3.WebSocket = object : okhttp3.WebSocket {
            override fun request(): okhttp3.Request = okhttp3.Request.Builder().url("https://127.0.0.1").build()
            override fun queueSize(): Long = 0L
            override fun send(text: String): Boolean = false
            override fun send(bytes: okio.ByteString): Boolean = false
            override fun close(code: Int, reason: String?): Boolean = false
            override fun cancel() { cancelledIds.add(id) }
        }
        val active = LinkedHashSet<okhttp3.WebSocket>().apply {
            add(fakeWs(1))
            add(fakeWs(2))
        }
        assertEquals(2, LocalProxyServer.cancelWebSockets(active))
        assertTrue(active.isEmpty())
        assertEquals(listOf(1, 2), cancelledIds)
    }

    @Test
    fun localFileHelperSanitizesFilenamesValidatesMimeLimitsSizeAndCleansExpiredCache() {
        // Filename sanitization: path traversal, control chars, hidden dots, unsafe chars, length cap
        assertEquals("report.pdf", LocalFileHelper.sanitizeFilename("../../etc/report.pdf"))
        assertEquals("rules_v1.pdf", LocalFileHelper.sanitizeFilename("C:\\Users\\docs\\rules_v1.pdf"))
        assertEquals("secret.txt", LocalFileHelper.sanitizeFilename("...secret.txt"))
        assertEquals("a_b_c.pdf", LocalFileHelper.sanitizeFilename("a:b?c\u0000\n.pdf"))
        assertEquals("download", LocalFileHelper.sanitizeFilename("   "))
        assertEquals("download", LocalFileHelper.sanitizeFilename("..."))
        val longName = "${"x".repeat(240)}.pdf"
        val truncated = LocalFileHelper.sanitizeFilename(longName)
        assertTrue(truncated.length <= 180)
        assertTrue(truncated.endsWith(".pdf"))

        // MIME validation & APK downgrade when opening
        assertEquals("application/pdf", LocalFileHelper.normalizeMimeType("Application/PDF; charset=utf-8"))
        assertEquals("application/octet-stream", LocalFileHelper.normalizeMimeType("not a mime"))
        assertEquals("application/octet-stream", LocalFileHelper.normalizeMimeType(""))
        assertEquals(
            "application/octet-stream",
            LocalFileHelper.normalizeMimeType("application/vnd.android.package-archive", blockApkInstallMime = true),
        )
        assertEquals(
            "application/vnd.android.package-archive",
            LocalFileHelper.normalizeMimeType("application/vnd.android.package-archive", blockApkInstallMime = false),
        )

        // Payload decode & 16 MiB size cap
        val sampleBytes = "%PDF-1.4\n%%EOF".toByteArray(Charsets.UTF_8)
        val sampleB64 = Base64.getEncoder().encodeToString(sampleBytes)
        val decoded = LocalFileHelper.decodePayload(
            JSONObject()
                .put("base64", sampleB64)
                .put("filename", "../handbook_v1.pdf")
                .put("mimeType", "application/pdf")
                .toString(),
            blockApkInstallMime = true,
        )
        assertArrayEquals(sampleBytes, decoded.bytes)
        assertEquals("handbook_v1.pdf", decoded.filename)
        assertEquals("application/pdf", decoded.mimeType)

        // Reject invalid base64 and > 16 MiB payload
        try {
            LocalFileHelper.decodePayload("""{"base64":"!!!invalid!!!","filename":"a.pdf"}""")
            fail("expected IllegalArgumentException for invalid base64")
        } catch (_: IllegalArgumentException) {
            // expected
        }
        val oversized = ByteArray(LocalFileHelper.MAX_FILE_BYTES + 1)
        val oversizedB64 = Base64.getEncoder().encodeToString(oversized)
        try {
            LocalFileHelper.decodePayload(
                JSONObject().put("base64", oversizedB64).put("filename", "huge.pdf").toString(),
            )
            fail("expected IllegalArgumentException for > 16 MiB payload")
        } catch (e: IllegalArgumentException) {
            assertTrue(e.message?.contains("16 MB") == true)
        }

        // Cache cleanup removes files older than 24h while preserving recent files
        val tmpCache = Files.createTempDirectory("starhive-shared-files-test-").toFile()
        try {
            val sharedDir = File(tmpCache, LocalFileHelper.SHARED_FILES_DIR_NAME).apply { mkdirs() }
            val nowMs = 1_800_000_000_000L
            val expiredFile = File(sharedDir, "old.pdf").apply {
                writeBytes(sampleBytes)
                setLastModified(nowMs - LocalFileHelper.CACHE_MAX_AGE_MS - 60_000L)
            }
            val freshFile = File(sharedDir, "fresh.pdf").apply {
                writeBytes(sampleBytes)
                setLastModified(nowMs - 60_000L)
            }
            val written = LocalFileHelper.writeSharedCacheFile(tmpCache, "new_doc.pdf", sampleBytes, nowMs)
            assertFalse(expiredFile.exists())
            assertTrue(freshFile.exists())
            assertTrue(written.exists())
            assertArrayEquals(sampleBytes, written.readBytes())
        } finally {
            tmpCache.deleteRecursively()
        }

        // WebMessage bridge parsing for openLocalFile & saveLocalFile
        val openMsg = StarhiveBridgePlugin.parseWebMessage(
            """{"type":"invokeAsync","id":11,"method":"openLocalFile","argJson":"{\"filename\":\"a.pdf\"}"}""",
        )
        assertEquals("openLocalFile", openMsg?.method)
        val saveMsg = StarhiveBridgePlugin.parseWebMessage(
            """{"type":"invokeAsync","id":12,"method":"saveLocalFile","argJson":"{\"filename\":\"a.pdf\"}"}""",
        )
        assertEquals("saveLocalFile", saveMsg?.method)
    }

    companion object {
        internal val TEST_CA_PEM = """
            -----BEGIN CERTIFICATE-----
            MIIDITCCAgmgAwIBAgIUa/4KqH5JgaQ0ZhsNnfJVW+0P2b0wDQYJKoZIhvcNAQEL
            BQAwIDEeMBwGA1UEAwwVc3RhcmhpdmUtdW5pdC10ZXN0LWNhMB4XDTI2MTIyMzA1
            MzMwMVoXDTM2MTIyMDA1MzMwMVowIDEeMBwGA1UEAwwVc3RhcmhpdmUtdW5pdC10
            ZXN0LWNhMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA1FELIlhiYWTG
            ppBtg/mWQDJ4sohO0DEgAzJ4CQA+xJRyvGYWPRBu18n3vTW5Mxtmvfd5e3Q8Jaeg
            8ZMe0G3zr3WOrx395/iIFgH6fKtB8USVYwwQP50lUBB+dfvuqmkymhEqFRcaXLD9
            ki8FNrJPpiptPxK7GdGsrmiktyHE/CzcFn9zHSPo7QUEUzwkFmNK3A1mnabiw0KQ
            ZWouWB20RCi7x2ff0CbbNwMZ64T9mIivd0GWnStTkSnmGWXIjuGWJAK0PbJY+piN
            G1oZOFmGVdc2AjI4RDesNpLJBC2grQq3gDaCRIYCZKYPDHk/ek2CNA8b2EY5zV7s
            DfbekDI2UQIDAQABo1MwUTAdBgNVHQ4EFgQUnm/oFKuYD/2OXCIVVSTVbAsBC/Aw
            HwYDVR0jBBgwFoAUnm/oFKuYD/2OXCIVVSTVbAsBC/AwDwYDVR0TAQH/BAUwAwEB
            /zANBgkqhkiG9w0BAQsFAAOCAQEAU9zeUu3RTIm4hQf0cYbo+ydvflttl3wQnnKN
            GN2QpWRHtMhHJjkg9lt0X++N3r5g8SkNRYJqQ0vEt3o/T3MvuccXUdN0FHbPoPyj
            +oZk7bQ7Of2X0SCMohbYQR2fvsrSSBW0X/ukb6un8H6yKjcQaRkJOlBvcuhqtxrq
            4inCHbX3U3dyIySV7XiEnfpJYWkLUOVJS20+MP2+Dv5T7p8nJ5DhPNnDk+hBTMsw
            gXVe6A82zD8CDAAK32jim/jzRnob6Rj2U22JG/hnIt4mMHgwMYtSCwdEjrc+smGa
            XMgqvhdJOiBreX5g7xEiL1tk6LZ/0q+Bkp/8PH8cVHB/p8SsuQ==
            -----END CERTIFICATE-----
        """.trimIndent() + "\n"
    }
}
