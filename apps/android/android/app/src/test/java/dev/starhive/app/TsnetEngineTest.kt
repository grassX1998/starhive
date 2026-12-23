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
}
