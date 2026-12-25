package dev.starhive.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TsnetEngineTest {
    private class FakeTsnetNativeBridge : TsnetNativeBridge {
        var lastConfigJson: String? = null
        var lastInterfacesJson: String? = null
        var stoppedCount = 0
        var rebindCount = 0
        var networkChangedCount = 0
        var nextStatusJson = """{"running":false,"state":"stopped"}"""

        override fun isAvailable(): Boolean = true

        override fun start(configJson: String) {
            lastConfigJson = configJson
            nextStatusJson = """{
                "running": true,
                "state": "running",
                "proxyHost": "127.0.0.1",
                "proxyPort": 45678,
                "proxyUser": "starhive",
                "proxyPassword": "secret-password-hex",
                "tailnetIp": "100.64.0.42",
                "tailnetIps": ["100.64.0.42"],
                "backendState": "Running",
                "controlUrl": "https://control.hive.internal:8444",
                "caCertPath": "/data/user/0/dev.starhive.app/files/tsnet/ca.crt",
                "lastError": ""
            }"""
        }

        override fun stop() {
            stoppedCount += 1
            nextStatusJson = """{"running":false,"state":"stopped"}"""
        }

        override fun rebind() {
            rebindCount += 1
        }

        override fun notifyNetworkChanged() {
            networkChangedCount += 1
        }

        override fun statusJson(): String = nextStatusJson

        override fun setInterfacesJson(interfacesJson: String) {
            lastInterfacesJson = interfacesJson
        }
    }

    @Test
    fun startSerializesConfigAndParsesRunningStatus() {
        val fake = FakeTsnetNativeBridge()
        val engine = TsnetEngine(fake)
        assertTrue(engine.isNativeAvailable())

        engine.start(
            TsnetStartConfig(
                stateDir = "/data/user/0/dev.starhive.app/files/tsnet",
                controlHost = "control.hive.internal",
                controlIp = "198.51.100.10",
                controlPort = 8444,
                controlPin = "sha256//AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                caSha256 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
                authKey = "hskey-test-123",
            ),
        )

        val sent = JSONObject(fake.lastConfigJson!!)
        assertEquals("/data/user/0/dev.starhive.app/files/tsnet", sent.getString("stateDir"))
        assertEquals("control.hive.internal", sent.getString("controlHost"))
        assertEquals("198.51.100.10", sent.getString("controlIp"))
        assertEquals(8444, sent.getInt("controlPort"))
        assertEquals("hskey-test-123", sent.getString("authKey"))

        val status = engine.status()
        assertTrue(status.running)
        assertEquals("running", status.state)
        assertTrue(status.hasLoopbackProxy)
        assertEquals("127.0.0.1", status.proxyHost)
        assertEquals(45678, status.proxyPort)
        assertEquals("100.64.0.42", status.tailnetIp)
        assertEquals(listOf("100.64.0.42"), status.tailnetIps)

        engine.rebind()
        engine.notifyNetworkChanged()
        engine.setInterfacesJson("[]")
        assertEquals(1, fake.rebindCount)
        assertEquals(1, fake.networkChangedCount)
        assertEquals("[]", fake.lastInterfacesJson)

        engine.stop()
        assertEquals(1, fake.stoppedCount)
        assertFalse(engine.status().running)
    }

    @Test
    fun reflectionBridgeDegradesGracefullyWhenAarNotBundled() {
        val missing = ReflectionTsnetNativeBridge("dev.starhive.app.tsnet.NonExistentBridge")
        val engine = TsnetEngine(missing)
        assertFalse(engine.isNativeAvailable())
        assertFalse(engine.status().running)
        engine.stop() // Must be a safe no-op when AAR is absent

        try {
            engine.start(
                TsnetStartConfig(
                    stateDir = "/tmp/tsnet",
                    controlHost = "control.hive.internal",
                ),
            )
            fail("Expected IllegalStateException when AAR is missing")
        } catch (err: IllegalStateException) {
            assertTrue(err.message!!.contains("AAR"))
        }
    }

    @Test
    fun reflectionBridgeCatchesLinkageErrorAndCachesFailure() {
        val bridge = ReflectionTsnetNativeBridge(FailingNativeBridgeFixture::class.java.name)
        val engine = TsnetEngine(bridge)

        // First call triggers <clinit> UnsatisfiedLinkError -> ExceptionInInitializerError (java.lang.Error)
        assertFalse(engine.isNativeAvailable())
        // Second call must hit cached failure instead of re-throwing NoClassDefFoundError
        assertFalse(engine.isNativeAvailable())

        val reason = engine.loadFailureReason()
        assertTrue(reason != null && reason.contains("UnsatisfiedLinkError"))
        assertFalse(reason!!.contains("hskey-secret-value"))

        assertFalse(engine.status().running)
        engine.stop()

        try {
            engine.start(
                TsnetStartConfig(
                    stateDir = "/tmp/tsnet",
                    controlHost = "control.hive.internal",
                ),
            )
            fail("Expected IllegalStateException rather than LinkageError")
        } catch (err: IllegalStateException) {
            assertTrue(err.message!!.contains("UnsatisfiedLinkError"))
        }
    }

    @Test
    fun reflectionBridgeInitializesGoSeqContextSafely() {
        FakeGoSeqFixture.lastContext = null
        val sentinelCtx = "fake-app-context"
        val bridge = ReflectionTsnetNativeBridge(
            className = "dev.starhive.app.tsnet.NonExistentBridge",
            appContext = sentinelCtx,
            seqClassName = FakeGoSeqFixture::class.java.name,
        )
        assertFalse(bridge.isAvailable())
        assertEquals(sentinelCtx, FakeGoSeqFixture.lastContext)
    }

    @Test
    fun openTailscaleIntentCatchesStartActivityFailures() {
        val failedInstalled = StarhiveBridgePlugin.launchTailscaleIntent(
            launchIntent = "tailscale-intent",
            startActivity = { throw SecurityException("blocked by ROM") },
            playStoreIntentFactory = { "play-store-intent" },
        )
        assertTrue(failedInstalled.isFailure)
        assertTrue(failedInstalled.exceptionOrNull()!!.message!!.contains("无法打开 Tailscale"))

        val failedStore = StarhiveBridgePlugin.launchTailscaleIntent<String>(
            launchIntent = null,
            startActivity = { throw IllegalStateException("no store installed") },
            playStoreIntentFactory = { "play-store-intent" },
        )
        assertTrue(failedStore.isFailure)
        assertTrue(failedStore.exceptionOrNull()!!.message!!.contains("未安装 Tailscale"))

        val okInstalled = StarhiveBridgePlugin.launchTailscaleIntent(
            launchIntent = "tailscale-intent",
            startActivity = {},
            playStoreIntentFactory = { "play-store-intent" },
        )
        assertTrue(okInstalled.isSuccess)
    }

    @Test
    fun statusDeserializesHealthLastControlErrorAndBuildsDiagnosticSummary() {
        val status = TsnetStatus.fromJson(
            """{
                "running": true,
                "state": "error",
                "backendState": "NeedsLogin",
                "lastError": "context deadline exceeded",
                "lastControlError": "control: register failed",
                "health": ["Tailscale is logged out.", "not connected to control"],
                "clientCapVersion": 135
            }""",
        )
        assertEquals(listOf("Tailscale is logged out.", "not connected to control"), status.health)
        assertEquals("control: register failed", status.lastControlError)
        assertEquals(135, status.clientCapVersion)
        val summary = status.diagnosticSummary()
        assertTrue(summary.contains("context deadline exceeded"))
        assertTrue(summary.contains("control: register failed"))
        assertTrue(summary.contains("Tailscale is logged out."))
    }
}

internal object FailingNativeBridgeFixture {
    init {
        throw UnsatisfiedLinkError("dlopen failed: 16KB page alignment mismatch authKey=hskey-secret-value")
    }
}

internal object FakeGoSeqFixture {
    @JvmField
    var lastContext: Any? = null

    @JvmStatic
    fun setContext(ctx: Any) {
        lastContext = ctx
    }
}
