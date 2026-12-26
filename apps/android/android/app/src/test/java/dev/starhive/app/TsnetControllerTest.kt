package dev.starhive.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream
import java.nio.file.Files
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.util.Base64

class TsnetControllerTest {
    private class FakeBridge : TsnetNativeBridge {
        var available = true
        var running = false
        var lastStartJson: String? = null
        var lastInterfacesJson: String? = null
        var stopCount = 0
        var rebindCount = 0

        override fun isAvailable(): Boolean = available

        override fun start(configJson: String) {
            lastStartJson = configJson
            running = true
        }

        override fun stop() {
            stopCount += 1
            running = false
        }

        override fun rebind() {
            rebindCount += 1
        }

        override fun notifyNetworkChanged() {
            rebindCount += 1
        }

        override fun statusJson(): String {
            if (!running) return """{"running":false,"state":"stopped"}"""
            return """{
                "running": true,
                "state": "running",
                "proxyHost": "127.0.0.1",
                "proxyPort": 49152,
                "proxyUser": "starhive",
                "proxyPassword": "secret-password",
                "tailnetIp": "100.64.0.77",
                "tailnetIps": ["100.64.0.77"],
                "backendState": "Running"
            }"""
        }

        override fun setInterfacesJson(interfacesJson: String) {
            lastInterfacesJson = interfacesJson
        }
    }

    private fun testCaSha256B64Url(): String {
        val pemBytes = CryptoAndContractTest.TEST_CA_PEM.toByteArray(Charsets.UTF_8)
        val cert = CertificateFactory.getInstance("X.509")
            .generateCertificate(ByteArrayInputStream(pemBytes)) as X509Certificate
        return Base64.getUrlEncoder().withoutPadding().encodeToString(CryptoUtils.sha256(cert.encoded))
    }

    @Test
    fun fetchCaVerifiesSha256PersistsAtomicallyAndCaches() {
        val tmpDir = Files.createTempDirectory("starhive-tsnet-ctl-test").toFile()
        try {
            val pemBytes = CryptoAndContractTest.TEST_CA_PEM.toByteArray(Charsets.UTF_8)
            val expectedSha = testCaSha256B64Url()
            val controlPin = "sha256//${"E".repeat(43)}="
            var fetchCalls = 0
            val controller = TsnetController(
                stateDir = tmpDir,
                readStoredConfig = { null },
                saveStoredConfig = {},
                wipeStoredConfig = {},
                engine = TsnetEngine(FakeBridge()),
                caFetcher = { url, hostHeader, pin ->
                    fetchCalls += 1
                    assertEquals("https://203.0.113.10:8444/bootstrap/ca.crt", url)
                    assertEquals("control.hive.internal", hostHeader)
                    assertEquals(controlPin, pin)
                    pemBytes
                },
            )

            val file1 = controller.fetchAndPersistVerifiedCa(
                controlHost = "control.hive.internal",
                controlIp = "203.0.113.10",
                controlPort = 8444,
                controlPin = controlPin,
                caSha256 = expectedSha,
            )
            assertTrue(file1.exists())
            assertEquals(1, fetchCalls)

            // Second call reuses verified on-disk CA without fetching again
            val file2 = controller.fetchAndPersistVerifiedCa(
                controlHost = "control.hive.internal",
                controlIp = "203.0.113.10",
                controlPort = 8444,
                controlPin = controlPin,
                caSha256 = expectedSha,
            )
            assertEquals(file1.absolutePath, file2.absolutePath)
            assertEquals(1, fetchCalls)

            // Mismatched fingerprint fails closed with SecurityException
            val mismatchDir = Files.createTempDirectory("starhive-tsnet-ctl-mismatch").toFile()
            try {
                val badController = TsnetController(
                    stateDir = mismatchDir,
                    readStoredConfig = { null },
                    saveStoredConfig = {},
                    wipeStoredConfig = {},
                    engine = TsnetEngine(FakeBridge()),
                    caFetcher = { _, _, _ -> pemBytes },
                )
                try {
                    badController.fetchAndPersistVerifiedCa(
                        controlHost = "control.hive.internal",
                        controlIp = "203.0.113.10",
                        controlPort = 8444,
                        controlPin = controlPin,
                        caSha256 = "F".repeat(43),
                    )
                    fail("expected SecurityException on CA SHA-256 mismatch")
                } catch (_: SecurityException) {
                    assertFalse(badController.caCertFile().exists())
                }
            } finally {
                mismatchDir.deleteRecursively()
            }
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun startWithBootstrapColdStartAndRevocationWipeWorkEndToEnd() {
        val tmpDir = Files.createTempDirectory("starhive-tsnet-ctl-e2e").toFile()
        try {
            val pemBytes = CryptoAndContractTest.TEST_CA_PEM.toByteArray(Charsets.UTF_8)
            val expectedSha = testCaSha256B64Url()
            val controlPin = "sha256//${"G".repeat(43)}="
            val bridge = FakeBridge()
            var stored: TsnetStoredConfig? = null
            var wiped = false

            val controller = TsnetController(
                stateDir = tmpDir,
                readStoredConfig = { stored },
                saveStoredConfig = { stored = it },
                wipeStoredConfig = {
                    wiped = true
                    stored = null
                },
                engine = TsnetEngine(bridge),
                caFetcher = { _, _, _ -> pemBytes },
            )

            val proxy = controller.startWithBootstrap(
                tn = PairingTailnetBootstrap(
                    host = "control.hive.internal",
                    ip = "203.0.113.10",
                    port = 8444,
                    pin = controlPin,
                    caSha256 = expectedSha,
                    preAuthKey = "hskey-one-time-123",
                ),
                hostname = "Pixel 9 Pro",
                timeoutMs = 5_000L,
            )
            assertEquals("127.0.0.1", proxy.host)
            assertEquals(49152, proxy.port)
            assertEquals("starhive", proxy.username)
            assertNotNull(stored)
            assertEquals("control.hive.internal", stored?.controlHost)
            assertTrue(controller.caCertFile().exists())

            val startJson = JSONObject(bridge.lastStartJson!!)
            assertEquals("hskey-one-time-123", startJson.getString("authKey"))
            assertEquals(controller.caCertFile().absolutePath, startJson.getString("caCertPath"))
            assertEquals("pixel-9-pro", startJson.getString("hostname"))

            // Simulate cold start after process restart (engine stopped, stored metadata present)
            bridge.running = false
            assertTrue(controller.ensureStartedFromVaultBlocking("Pixel 9 Pro"))
            assertTrue(bridge.running)
            val coldStartJson = JSONObject(bridge.lastStartJson!!)
            assertFalse(coldStartJson.has("authKey"))
            assertEquals(controller.caCertFile().absolutePath, coldStartJson.getString("caCertPath"))

            // Revocation wipe stops engine, clears stored metadata, and removes stateDir/ca.crt
            controller.stopAndWipeState()
            assertTrue(wiped)
            assertNull(stored)
            assertFalse(bridge.running)
            assertFalse(tmpDir.exists())
            assertTrue(bridge.stopCount >= 1)
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun wrapsCaFetchStartAndAwaitReadyFailuresWithChineseStageDiagnostics() {
        val tmpDir = Files.createTempDirectory("starhive-tsnet-ctl-err").toFile()
        try {
            val expectedSha = testCaSha256B64Url()
            val controlPin = "sha256//${"H".repeat(43)}="
            val failingCaController = TsnetController(
                stateDir = tmpDir,
                readStoredConfig = { null },
                saveStoredConfig = {},
                wipeStoredConfig = {},
                engine = TsnetEngine(FakeBridge()),
                caFetcher = { _, _, _ ->
                    throw java.net.SocketTimeoutException("connect timed out authKey=hskey-leak-123")
                },
            )
            try {
                failingCaController.fetchAndPersistVerifiedCa(
                    controlHost = "control.hive.internal",
                    controlIp = "203.0.113.10",
                    controlPort = 8444,
                    controlPin = controlPin,
                    caSha256 = expectedSha,
                )
                fail("expected IllegalStateException for CA fetch timeout")
            } catch (e: IllegalStateException) {
                assertTrue(e.message!!.startsWith("拉取私有 CA 证书失败"))
                assertTrue(e.message!!.contains("SocketTimeoutException"))
                assertFalse(e.message!!.contains("hskey-leak-123"))
            }

            val errorBridge = object : TsnetNativeBridge {
                override fun isAvailable(): Boolean = true
                override fun start(configJson: String) = Unit
                override fun stop() = Unit
                override fun rebind() = Unit
                override fun notifyNetworkChanged() = Unit
                override fun setInterfacesJson(interfacesJson: String) {
            lastInterfacesJson = interfacesJson
        }
                override fun statusJson(): String = """{
                    "running": true,
                    "state": "error",
                    "lastError": "context deadline exceeded",
                    "lastControlError": "control: unsupported cap version",
                    "health": ["control plane unreachable"]
                }"""
            }
            val pemBytes = CryptoAndContractTest.TEST_CA_PEM.toByteArray(Charsets.UTF_8)
            val errController = TsnetController(
                stateDir = tmpDir,
                readStoredConfig = { null },
                saveStoredConfig = {},
                wipeStoredConfig = {},
                engine = TsnetEngine(errorBridge),
                caFetcher = { _, _, _ -> pemBytes },
            )
            try {
                errController.startWithBootstrap(
                    tn = PairingTailnetBootstrap(
                        host = "control.hive.internal",
                        ip = "203.0.113.10",
                        port = 8444,
                        pin = controlPin,
                        caSha256 = expectedSha,
                        preAuthKey = "hskey-test-1",
                    ),
                    timeoutMs = 5_000L,
                )
                fail("expected IllegalStateException on tsnet error state")
            } catch (e: IllegalStateException) {
                assertTrue(e.message!!.startsWith("内嵌安全网络接入失败："))
                assertTrue(e.message!!.contains("control: unsupported cap version"))
                assertTrue(e.message!!.contains("control plane unreachable"))
            }
        } finally {
            tmpDir.deleteRecursively()
        }
    }

    @Test
    fun buildsAndSyncsAndroidNetworkInterfacesAndAclFailureHints() {
        val json = TsnetController.buildInterfacesJsonFromLinkProperties(
            ifName = "rmnet_data0",
            mtu = 1400,
            linkAddresses = listOf("198.51.100.56/24", "2001:db8::1/64"),
            defaultGateway = "198.51.100.1",
        )
        val arr = org.json.JSONArray(json)
        assertEquals(2, arr.length())
        assertEquals("lo", arr.getJSONObject(0).getString("name"))
        val active = arr.getJSONObject(1)
        assertEquals("rmnet_data0", active.getString("name"))
        assertEquals(1400, active.getInt("mtu"))
        assertTrue(active.getBoolean("defaultRoute"))
        assertEquals("198.51.100.1", active.getString("gateway"))
        assertEquals(2, active.getJSONArray("addrs").length())
        assertEquals("[]", TsnetController.buildInterfacesJsonFromLinkProperties(null, 0, emptyList(), null))

        val tmpDir = Files.createTempDirectory("starhive-tsnet-ctl-iface").toFile()
        try {
            val bridge = FakeBridge()
            val pemBytes = CryptoAndContractTest.TEST_CA_PEM.toByteArray(Charsets.UTF_8)
            val expectedSha = testCaSha256B64Url()
            val controller = TsnetController(
                stateDir = tmpDir,
                readStoredConfig = { null },
                saveStoredConfig = {},
                wipeStoredConfig = {},
                engine = TsnetEngine(bridge),
                caFetcher = { _, _, _ -> pemBytes },
                networkInterfacesProvider = { json },
            )
            controller.startWithBootstrap(
                tn = PairingTailnetBootstrap(
                    host = "control.hive.internal",
                    ip = "203.0.113.10",
                    port = 8444,
                    pin = "sha256//${"K".repeat(43)}=",
                    caSha256 = expectedSha,
                    preAuthKey = "hskey-one-time-iface",
                ),
                timeoutMs = 5_000L,
            )
            assertEquals(json, bridge.lastInterfacesJson)

            controller.notifyNetworkChanged("[]")
            assertEquals("[]", bridge.lastInterfacesJson)
        } finally {
            tmpDir.deleteRecursively()
        }

        val aclHint = PairingClient.formatNetworkFailureMessage(
            PairingEndpoint("100.64.0.5", 8445, 8443),
            hasEmbeddedTsnet = true,
        )
        assertTrue(aclHint.contains("tag:starhive-client"))
        assertTrue(aclHint.contains("VPN"))
    }
}
