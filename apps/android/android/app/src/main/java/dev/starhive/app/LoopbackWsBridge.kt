package dev.starhive.app

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.OutputStream
import java.net.Socket
import java.security.MessageDigest
import java.util.Base64
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

sealed class WsConnectOutcome {
    data object Bridged : WsConnectOutcome()
    data object Unauthorized401 : WsConnectOutcome()
    data class Failed(val reason: String) : WsConnectOutcome()
}

/**
 * RFC 6455 loopback WebSocket bridge between the in-app WebView (`127.0.0.1`) and an SPKI-pinned
 * upstream Starhive node (`wss://<tailnet-host>:<webPort>/ws/ui`).
 *
 * Guarantees:
 * - Connects upstream WITH matching `Origin` and `Cookie` BEFORE replying `101 Switching Protocols`
 *   to WebView, enabling transparent `401` re-authentication and multi-node failover.
 * - Full RFC 6455 fragmented frame reassembly (`FIN` + continuation opcode `0x0`) for text & binary.
 * - Triggers `onRevoked` ONLY on explicit revocation close codes (`4002`, or `4001` whose reason indicates
 *   revocation); ordinary `4001` only clears the cached upstream session cookie without wiping keys.
 */
object LoopbackWsBridge {
    private const val WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
    private const val MAX_MESSAGE_BYTES = 16 * 1024 * 1024
    private const val CONNECT_TIMEOUT_SEC = 8L

    internal fun isRevocationClose(code: Int, reason: String): Boolean {
        return code == 4002 || (code == 4001 && reason.lowercase().contains("revoked"))
    }

    fun computeAcceptKey(secKey: String): String {
        val sha1 = MessageDigest.getInstance("SHA-1")
            .digest("$secKey$WS_MAGIC_GUID".toByteArray(Charsets.US_ASCII))
        return Base64.getEncoder().encodeToString(sha1)
    }

    fun connectAndBridge(
        clientSocket: Socket,
        clientIn: BufferedInputStream,
        clientOut: OutputStream,
        secWebSocketKey: String,
        upstreamUrl: String,
        upstreamOrigin: String,
        upstreamCookie: String,
        upstreamClient: OkHttpClient,
        onRevoked: (reason: String) -> Unit,
        onSessionExpired: () -> Unit = {},
        onUpstreamCreated: (WebSocket) -> Unit = {},
        onUpstreamClosed: (WebSocket) -> Unit = {},
    ): WsConnectOutcome {
        val openLatch = CountDownLatch(1)
        val opened = AtomicBoolean(false)
        val failureCode = AtomicReference<Int?>(null)
        val failureReason = AtomicReference<String?>("upstream websocket failed")
        val closed = AtomicBoolean(false)
        val outLock = Any()

        fun writeServerFrame(opcode: Int, payload: ByteArray) {
            synchronized(outLock) {
                if (closed.get() || !opened.get()) return
                try {
                    clientOut.write(0x80 or (opcode and 0x0F))
                    val len = payload.size
                    when {
                        len <= 125 -> clientOut.write(len)
                        len <= 65535 -> {
                            clientOut.write(126)
                            clientOut.write((len ushr 8) and 0xFF)
                            clientOut.write(len and 0xFF)
                        }
                        else -> {
                            clientOut.write(127)
                            val l = len.toLong()
                            for (shift in 56 downTo 0 step 8) {
                                clientOut.write(((l ushr shift) and 0xFF).toInt())
                            }
                        }
                    }
                    clientOut.write(payload)
                    clientOut.flush()
                } catch (_: Exception) {
                    closed.set(true)
                }
            }
        }

        val upstreamReq = Request.Builder()
            .url(upstreamUrl)
            .header("Origin", upstreamOrigin)
            .header("Cookie", "starhive_session=$upstreamCookie")
            .build()

        val accept = computeAcceptKey(secWebSocketKey)
        val handshakeBytes = ("HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: $accept\r\n\r\n").toByteArray(Charsets.US_ASCII)

        val upstreamWs = upstreamClient.newWebSocket(
            upstreamReq,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    // Atomically negotiate 101 handshake vs connect timeout under `outLock`
                    // so 101 and 502 can never interleave on `clientOut`.
                    val ok = synchronized(outLock) {
                        if (closed.get()) {
                            false
                        } else {
                            runCatching {
                                clientOut.write(handshakeBytes)
                                clientOut.flush()
                                opened.set(true)
                                true
                            }.getOrElse {
                                closed.set(true)
                                false
                            }
                        }
                    }
                    if (!ok) {
                        failureReason.compareAndSet(
                            "upstream websocket failed",
                            "failed to write 101 handshake to client",
                        )
                        runCatching { webSocket.cancel() }
                    }
                    openLatch.countDown()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    writeServerFrame(0x1, text.toByteArray(Charsets.UTF_8))
                }

                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    writeServerFrame(0x2, bytes.toByteArray())
                }

                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    if (isRevocationClose(code, reason)) {
                        onRevoked(reason.ifBlank { "device_revoked" })
                    } else if (code == 4001) {
                        onSessionExpired()
                    }
                    // RFC 6455 §5.5: control frame payload max 125 bytes (2-byte code + max 123-byte UTF-8 reason)
                    val trimmedReason = truncateUtf8(reason, 123)
                    val payload = ByteArray(2 + trimmedReason.size)
                    payload[0] = ((code ushr 8) and 0xFF).toByte()
                    payload[1] = (code and 0xFF).toByte()
                    System.arraycopy(trimmedReason, 0, payload, 2, trimmedReason.size)
                    writeServerFrame(0x8, payload)
                    closed.set(true)
                    runCatching { clientSocket.close() }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (!opened.get()) {
                        failureCode.set(response?.code)
                        val reason = when {
                            response != null -> "HTTP ${response.code}"
                            t is GoTlsProxyException -> {
                                val classified = TlsDiagnostics.classify(t)
                                "${classified.code}: ${classified.detail}"
                            }
                            else -> ReflectionTsnetNativeBridge.formatSanitizedFailure(t)
                        }
                        failureReason.set(reason)
                        openLatch.countDown()
                    }
                    closed.set(true)
                    if (opened.get()) {
                        runCatching { clientSocket.close() }
                    }
                }
            },
        )

        onUpstreamCreated(upstreamWs)
        try {
            openLatch.await(CONNECT_TIMEOUT_SEC, TimeUnit.SECONDS)
            val isOpened = synchronized(outLock) {
                if (!opened.get()) {
                    closed.set(true)
                    false
                } else {
                    true
                }
            }
            if (!isOpened) {
                runCatching { upstreamWs.cancel() }
                if (failureCode.get() == 401) return WsConnectOutcome.Unauthorized401
                return WsConnectOutcome.Failed(failureReason.get() ?: "upstream websocket timeout")
            }

            // Pump client frames with full RFC 6455 fragmentation reassembly
            var fragOpcode = 0
            val fragBuf = ByteArrayOutputStream()
            try {
                val dis = DataInputStream(clientIn)
                while (!closed.get()) {
                    val b0 = dis.read()
                    if (b0 == -1) break
                    val b1 = dis.read()
                    if (b1 == -1) break

                    val fin = (b0 and 0x80) != 0
                    val opcode = b0 and 0x0F
                    val masked = (b1 and 0x80) != 0
                    var len = (b1 and 0x7F).toLong()
                    if (len == 126L) {
                        len = dis.readUnsignedShort().toLong()
                    } else if (len == 127L) {
                        len = dis.readLong()
                    }
                    if (len < 0 || len > MAX_MESSAGE_BYTES) break

                    val mask = if (masked) ByteArray(4).also { dis.readFully(it) } else null
                    val payload = ByteArray(len.toInt())
                    dis.readFully(payload)
                    if (mask != null) {
                        for (i in payload.indices) {
                            payload[i] = (payload[i].toInt() xor mask[i % 4].toInt()).toByte()
                        }
                    }

                    when (opcode) {
                        0x8 -> {
                            val code = if (payload.size >= 2) {
                                ((payload[0].toInt() and 0xFF) shl 8) or (payload[1].toInt() and 0xFF)
                            } else {
                                1000
                            }
                            upstreamWs.close(code, "")
                            break
                        }
                        0x9 -> writeServerFrame(0xA, payload) // Ping -> Pong
                        0xA -> {} // Pong
                        0x1, 0x2 -> {
                            if (fin && fragOpcode == 0) {
                                if (opcode == 0x1) upstreamWs.send(String(payload, Charsets.UTF_8))
                                else upstreamWs.send(payload.toByteString())
                            } else {
                                fragOpcode = opcode
                                fragBuf.reset()
                                fragBuf.write(payload)
                                if (fin) {
                                    val full = fragBuf.toByteArray()
                                    fragBuf.reset()
                                    val op = fragOpcode
                                    fragOpcode = 0
                                    if (op == 0x1) upstreamWs.send(String(full, Charsets.UTF_8))
                                    else upstreamWs.send(full.toByteString())
                                }
                            }
                        }
                        0x0 -> {
                            if (fragOpcode == 0) break // Protocol error: continuation without start frame
                            if (fragBuf.size() + payload.size > MAX_MESSAGE_BYTES) break
                            fragBuf.write(payload)
                            if (fin) {
                                val full = fragBuf.toByteArray()
                                fragBuf.reset()
                                val op = fragOpcode
                                fragOpcode = 0
                                if (op == 0x1) upstreamWs.send(String(full, Charsets.UTF_8))
                                else upstreamWs.send(full.toByteString())
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                // Client socket closed
            } finally {
                closed.set(true)
                runCatching { upstreamWs.close(1000, "client_closed") }
                runCatching { clientSocket.close() }
            }
            return WsConnectOutcome.Bridged
        } finally {
            onUpstreamClosed(upstreamWs)
        }
    }

    private fun truncateUtf8(text: String, maxBytes: Int): ByteArray {
        val raw = text.toByteArray(Charsets.UTF_8)
        if (raw.size <= maxBytes) return raw
        var end = maxBytes
        while (end > 0 && (raw[end].toInt() and 0xC0) == 0x80) {
            end -= 1
        }
        return raw.copyOf(end)
    }
}
