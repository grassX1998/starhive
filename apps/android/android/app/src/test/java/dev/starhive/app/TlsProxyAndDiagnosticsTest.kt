package dev.starhive.app

import okhttp3.Request
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.ConnectException
import java.net.InetAddress
import java.net.ServerSocket
import java.net.SocketTimeoutException
import java.security.cert.CertificateException
import java.security.cert.CertificateExpiredException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLHandshakeException

class TlsProxyAndDiagnosticsTest {
    private val validPin = "sha256//${"A".repeat(43)}="
    private val validToken = "0123456789abcdef".repeat(4)

    @Test
    fun parsesGoTlsProxyInfoAndValidatesLoopbackOnly() {
        val ok = GoTlsProxyInfo.fromJson("""{"host":"127.0.0.1","port":43210,"token":"$validToken"}""")
        assertNotNull(ok)
        assertEquals("127.0.0.1", ok!!.host)
        assertEquals(43210, ok.port)
        assertEquals(validToken, ok.token)
        assertTrue(ok.isValid)

        assertNull(GoTlsProxyInfo.fromJson("""{"host":"0.0.0.0","port":43210,"token":"$validToken"}"""))
        assertNull(GoTlsProxyInfo.fromJson("""{"host":"127.0.0.1","port":0,"token":"$validToken"}"""))
        assertNull(GoTlsProxyInfo.fromJson("""{"host":"127.0.0.1","port":43210,"token":""}"""))
        assertNull(GoTlsProxyInfo.fromJson("not-json"))
    }

    @Test
    fun interceptorRewritesHttpsRequestToLoopbackProxyAndPreservesAppHeaders() {
        val capturedRequestLine = AtomicReference<String>("")
        val capturedHeaders = AtomicReference<Map<String, String>>(emptyMap())

        val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
        val exec = Executors.newSingleThreadExecutor()
        exec.execute {
            server.use { ss ->
                ss.accept().use { sock ->
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.US_ASCII))
                    val reqLine = reader.readLine() ?: ""
                    capturedRequestLine.set(reqLine)
                    val hdrs = LinkedHashMap<String, String>()
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                        val idx = line.indexOf(':')
                        if (idx > 0) {
                            hdrs[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
                        }
                    }
                    capturedHeaders.set(hdrs)
                    val body = """{"ok":true}"""
                    val resp = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: application/json\r\n" +
                        "Content-Length: ${body.length}\r\n" +
                        "Connection: close\r\n\r\n$body"
                    sock.getOutputStream().write(resp.toByteArray(Charsets.US_ASCII))
                    sock.getOutputStream().flush()
                }
            }
        }

        try {
            val proxyInfo = GoTlsProxyInfo("127.0.0.1", server.localPort, validToken)
            val client = CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = validPin,
                wsMode = false,
                tlsProxyInfo = proxyInfo,
                useTsnetRoute = true,
                connectTimeoutSec = 5L,
            )
            val req = Request.Builder()
                .url("https://100.64.0.3:8445/peer/pair/request?v=2")
                .header("Host", "control.hive.internal")
                .header("X-Starhive-Features", "ws-v2")
                .get()
                .build()

            client.newCall(req).execute().use { res ->
                assertEquals(200, res.code)
                assertEquals("""{"ok":true}""", res.body?.string())
            }

            assertTrue(capturedRequestLine.get().startsWith("GET /peer/pair/request?v=2 HTTP/1.1"))
            val hdrs = capturedHeaders.get()
            assertEquals(validToken, hdrs[GoTlsProxyInterceptor.HEADER_TOKEN.lowercase()])
            assertEquals("100.64.0.3:8445", hdrs[GoTlsProxyInterceptor.HEADER_TARGET.lowercase()])
            assertEquals(validPin, hdrs[GoTlsProxyInterceptor.HEADER_SPKI_PIN.lowercase()])
            assertEquals(GoTlsProxyInterceptor.ROUTE_TSNET, hdrs[GoTlsProxyInterceptor.HEADER_ROUTE.lowercase()])
            assertEquals("5000", hdrs[GoTlsProxyInterceptor.HEADER_TIMEOUT_MS.lowercase()])
            assertEquals("control.hive.internal", hdrs[GoTlsProxyInterceptor.HEADER_SERVER_NAME.lowercase()])
            assertEquals("ws-v2", hdrs["x-starhive-features"])
        } finally {
            CryptoUtils.clearClientCache()
            exec.shutdownNow()
        }
    }

    @Test
    fun interceptorParsesStructured502HeadersIntoGoTlsProxyException() {
        val server = ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
        val exec = Executors.newSingleThreadExecutor()
        exec.execute {
            server.use { ss ->
                ss.accept().use { sock ->
                    val reader = BufferedReader(InputStreamReader(sock.getInputStream(), Charsets.US_ASCII))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val resp = "HTTP/1.1 502 Bad Gateway\r\n" +
                        "${GoTlsProxyInterceptor.ERROR_CODE_HEADER}: ${GoTlsProxyInterceptor.CODE_SPKI_PIN_MISMATCH}\r\n" +
                        "${GoTlsProxyInterceptor.ERROR_DETAIL_HEADER}: server certificate SPKI pin mismatch\r\n" +
                        "Content-Length: 0\r\n" +
                        "Connection: close\r\n\r\n"
                    sock.getOutputStream().write(resp.toByteArray(Charsets.US_ASCII))
                    sock.getOutputStream().flush()
                }
            }
        }

        try {
            val proxyInfo = GoTlsProxyInfo("127.0.0.1", server.localPort, validToken)
            val client = CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = validPin,
                wsMode = false,
                tlsProxyInfo = proxyInfo,
                useTsnetRoute = false,
                connectTimeoutSec = 5L,
            )
            val req = Request.Builder()
                .url("https://192.168.1.10:8445/peer/pair/request")
                .get()
                .build()
            try {
                client.newCall(req).execute()
                fail("expected GoTlsProxyException on structured 502")
            } catch (e: GoTlsProxyException) {
                assertEquals(GoTlsProxyInterceptor.CODE_SPKI_PIN_MISMATCH, e.code)
                assertEquals("192.168.1.10:8445", e.target)
                assertEquals(GoTlsProxyInterceptor.ROUTE_DIRECT, e.route)
                val msg = TlsDiagnostics.formatPairingFailureMessage(
                    endpoint = PairingEndpoint("192.168.1.10", 8445, 8443),
                    cause = e,
                    hasEmbeddedTsnet = true,
                )
                assertTrue(msg.contains("SPKI Pin"))
                assertFalse(msg.contains("ACL"))
            }
        } finally {
            CryptoUtils.clearClientCache()
            exec.shutdownNow()
        }
    }

    @Test
    fun diagnosticsClassifiesTlsPinExpiredHandshakeAndNetworkErrorsAccurately() {
        val ep = PairingEndpoint("100.64.0.3", 8445, 8443)

        val pinMsg = TlsDiagnostics.formatPairingFailureMessage(
            ep,
            GoTlsProxyException(GoTlsProxyInterceptor.CODE_SPKI_PIN_MISMATCH, "mismatch", "100.64.0.3:8445", "tsnet"),
            hasEmbeddedTsnet = true,
        )
        assertTrue(pinMsg.contains("证书指纹（SPKI Pin）校验失败"))
        assertFalse(pinMsg.contains("ACL"))

        val expiredMsg = TlsDiagnostics.formatPairingFailureMessage(
            ep,
            CertificateExpiredException("cert expired"),
            hasEmbeddedTsnet = true,
        )
        assertTrue(expiredMsg.contains("TLS 证书已过期"))
        assertFalse(expiredMsg.contains("ACL"))

        val handshakeMsg = TlsDiagnostics.formatPairingFailureMessage(
            ep,
            SSLHandshakeException("Handshake failed: alert 40 authKey=hskey-secret-leak"),
            hasEmbeddedTsnet = true,
        )
        assertTrue(handshakeMsg.contains("TLS 安全握手失败"))
        assertFalse(handshakeMsg.contains("ACL"))
        assertFalse(handshakeMsg.contains("hskey-secret-leak"))

        val directPinMsg = TlsDiagnostics.formatUpstreamFailureMessage(
            "100.64.0.3",
            8443,
            CertificateException("SPKI pin mismatch"),
        )
        assertTrue(directPinMsg.contains("SPKI Pin"))

        val refusedMsg = TlsDiagnostics.formatPairingFailureMessage(
            ep,
            ConnectException("Connection refused"),
            hasEmbeddedTsnet = true,
        )
        assertTrue(refusedMsg.contains("拒绝连接"))

        val timeoutEmbeddedMsg = TlsDiagnostics.formatPairingFailureMessage(
            ep,
            SocketTimeoutException("connect timed out"),
            hasEmbeddedTsnet = true,
        )
        assertTrue(timeoutEmbeddedMsg.contains("Tailnet ACL"))
    }
}
