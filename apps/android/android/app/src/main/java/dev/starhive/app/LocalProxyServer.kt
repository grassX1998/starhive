package dev.starhive.app

import android.content.Context
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.EOFException
import java.io.File
import java.io.OutputStream
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.time.Instant
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadFactory
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Loopback-only (`127.0.0.1:0`) HTTP + WebSocket proxy running inside the Android app process.
 *
 * Security & Protocol Invariants:
 * - Binds strictly to `127.0.0.1` on an ephemeral port using a bounded thread pool.
 * - Exchanges a single-use `bootToken` (`/?__sh_boot=...`) for an `HttpOnly; SameSite=Strict`
 *   in-memory `starhive_desktop_session` cookie.
 * - Enforces `Host == 127.0.0.1:<port>` on all requests and `Origin == http://127.0.0.1:<port>`
 *   on all non-GET/HEAD `/api/...` requests and `/ws/ui` upgrades (defeating cross-port loopback CSRF).
 * - Serves strict `@starhive/protocol` responses for unpaired cold-start (`/api/devices`, `/api/gateway`,
 *   `/api/desktop/...`) and proxies paired requests to online nodes over SPKI-pinned TLS (`sha256//...`)
 *   with transparent Ed25519 `/api/login/device/{challenge,verify}`, upstream `Origin` + `X-Starhive-Features`,
 *   multi-node failover, and identity-rotating revocation cleanup.
 */
class LocalProxyServer(
    private val context: Context,
    private val vault: IdentityVault,
    private val pairingClient: PairingClient,
    private val tsnetController: TsnetController? = null,
    private val webBundleManager: AndroidWebBundleManager? = null,
    private val sessionStore: UpstreamSessionStore = UpstreamSessionStore(),
    private val onRevokedCallback: (reason: String) -> Unit,
) {
    companion object {
        const val DESKTOP_COOKIE_NAME = "starhive_desktop_session"
        const val PREFERRED_LOOPBACK_PORT = LoopbackPortBinder.PREFERRED_LOOPBACK_PORT
        private const val PROTOCOL_VERSION = 2
        private const val HTTP_HEADER_TIMEOUT_MS = 5_000
        private const val HTTP_BODY_TIMEOUT_MS = 30_000
        private const val TSNET_COLD_START_WAIT_MS = 8_000L
        private const val MAX_CONCURRENT_HTTP = 16
        private const val MAX_CONCURRENT_WS = 16
        internal const val WORKER_POOL_KEEP_ALIVE_SEC = 30L

        /**
         * Creates a bounded elastic thread pool that spawns up to [maxThreads] workers on demand
         * and reclaims all idle threads (including core threads) after [keepAliveSeconds].
         */
        internal fun createElasticBoundedPool(
            maxThreads: Int,
            threadPrefix: String,
            keepAliveSeconds: Long = WORKER_POOL_KEEP_ALIVE_SEC,
        ): ThreadPoolExecutor {
            val safeMax = maxThreads.coerceAtLeast(1)
            val safeKeepAlive = keepAliveSeconds.coerceAtLeast(1L)
            val seq = AtomicInteger(0)
            return ThreadPoolExecutor(
                safeMax,
                safeMax,
                safeKeepAlive,
                TimeUnit.SECONDS,
                LinkedBlockingQueue(),
                ThreadFactory { r ->
                    Thread(r, "$threadPrefix-${seq.incrementAndGet()}").apply { isDaemon = true }
                },
            ).apply {
                allowCoreThreadTimeOut(true)
            }
        }

        private val FORBIDDEN_ENCODED_PATH_SEQ = Regex("%(?:00|2e|2f|5c)", RegexOption.IGNORE_CASE)

        /**
         * Validates and normalizes the request path before routing or proxying upstream.
         * Rejects dot segments (`.` / `..`), backslashes, NUL/control chars, and encoded equivalents
         * (`%2e`, `%2f`, `%5c`, `%00`) so `/api/../../` can never bypass `/api/` prefix routing.
         */
        internal fun sanitizeRequestPath(rawPath: String): String? {
            if (rawPath.isEmpty() || !rawPath.startsWith('/')) return null
            if (rawPath.contains('\\') || rawPath.contains('\u0000')) return null
            if (rawPath.any { it.code < 0x20 || it.code == 0x7f }) return null
            if (FORBIDDEN_ENCODED_PATH_SEQ.containsMatchIn(rawPath)) return null
            val segments = rawPath.split('/')
            for (i in 1 until segments.size) {
                val seg = segments[i]
                if (seg == "." || seg == "..") return null
                if (seg.isEmpty() && i < segments.size - 1) return null
            }
            return rawPath
        }

        /**
         * Returns true ONLY when the upstream auth rejection explicitly denotes permanent device
         * revocation/removal (never on generic `unauthorized` / expired nonce / transient 401).
         */
        internal fun isRevocationResponse(rawBody: String): Boolean {
            val lower = rawBody.lowercase()
            return lower.contains("device_revoked") ||
                lower.contains("revoked") ||
                lower.contains("吊销") ||
                lower.contains("not a member") ||
                lower.contains("unknown device")
        }

        internal fun mapDesktopApiException(e: Exception): Triple<Int, String, String> = when (e) {
            is PairingNetworkException -> Triple(
                502,
                "BAD_GATEWAY",
                e.message ?: "无法连接到配对节点，请确认与电脑在同一局域网或网络连接正常",
            )
            is IllegalArgumentException -> Triple(
                400,
                "BAD_REQUEST",
                e.message ?: "desktop api error",
            )
            else -> Triple(
                400,
                "BAD_REQUEST",
                e.message ?: "desktop api error",
            )
        }

        internal fun cancelWebSockets(active: MutableSet<WebSocket>): Int {
            val wsSnapshot = active.toList()
            active.clear()
            var cancelled = 0
            for (ws in wsSnapshot) {
                runCatching { ws.cancel() }
                cancelled += 1
            }
            return cancelled
        }

        /**
         * Sends a standard WebSocket Close frame (1000) to all active upstream WebView sockets
         * before falling back to `cancel()`, allowing Broker `MeshUiHub` to drop the foreground
         * session immediately instead of waiting for TCP/ping timeout.
         */
        internal fun closeWebSocketsGracefully(
            active: MutableSet<WebSocket>,
            reason: String = "app_backgrounded",
        ): Int {
            val wsSnapshot = active.toList()
            active.clear()
            var closed = 0
            for (ws in wsSnapshot) {
                val ok = runCatching { ws.close(1000, reason) }.getOrDefault(false)
                if (!ok) {
                    runCatching { ws.cancel() }
                }
                closed += 1
            }
            return closed
        }

        /**
         * Orders candidate upstream nodes for multi-node failover:
         * 1. Currently healthy active endpoint first (avoids unnecessary switching);
         * 2. Persisted last-connected endpoint on the same network (cold-start optimistic direct);
         * 3. Remaining LAN endpoints (skipped on cellular when Tailnet endpoints exist);
         * 4. Remaining Tailnet endpoints (embedded tsnet or external Tailscale).
         */
        internal fun orderCandidateNodes(
            all: List<UpstreamNodeEndpoint>,
            active: UpstreamNodeEndpoint?,
            isCellularNetwork: Boolean = false,
            preferredEndpoint: LastConnectedEndpoint? = null,
            currentNetworkSignature: String = "",
        ): List<UpstreamNodeEndpoint> {
            val hasTailnet = all.any { !NetworkAddressClassifier.isEffectiveLanHost(it.host, it.isLan) }
            val skipLan = isCellularNetwork && hasTailnet
            val canUsePreferred = preferredEndpoint != null &&
                (currentNetworkSignature.isBlank() ||
                    preferredEndpoint.networkSignature.isBlank() ||
                    preferredEndpoint.networkSignature == currentNetworkSignature)

            val lan = ArrayList<UpstreamNodeEndpoint>()
            val tailnet = ArrayList<UpstreamNodeEndpoint>()
            var activeMatch: UpstreamNodeEndpoint? = null
            var preferredMatch: UpstreamNodeEndpoint? = null
            for (node in all) {
                val isLan = NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)
                if (skipLan && isLan) continue
                if (active != null &&
                    node.deviceId == active.deviceId &&
                    node.host == active.host &&
                    node.webPort == active.webPort
                ) {
                    activeMatch = node
                } else if (canUsePreferred &&
                    preferredEndpoint != null &&
                    preferredMatch == null &&
                    node.deviceId == preferredEndpoint.deviceId &&
                    node.host == preferredEndpoint.host &&
                    node.webPort == preferredEndpoint.webPort
                ) {
                    preferredMatch = node
                } else if (isLan) {
                    lan.add(node)
                } else {
                    tailnet.add(node)
                }
            }
            val result = ArrayList<UpstreamNodeEndpoint>(all.size)
            if (activeMatch != null) result.add(activeMatch)
            if (preferredMatch != null) result.add(preferredMatch)
            result.addAll(lan)
            result.addAll(tailnet)
            return result
        }
    }

    private val startedAtIso = Instant.now().toString()
    private val mobileSecret = CryptoUtils.randomTokenHex(32)
    private val bootToken = AtomicReference<String?>(CryptoUtils.randomTokenHex(24))
    private val running = AtomicBoolean(false)
    private val acceptExecutor: ExecutorService = Executors.newSingleThreadExecutor()
    private val httpExecutor: ThreadPoolExecutor =
        createElasticBoundedPool(MAX_CONCURRENT_HTTP, "starhive-proxy-http")
    private val wsExecutor: ThreadPoolExecutor =
        createElasticBoundedPool(MAX_CONCURRENT_WS, "starhive-proxy-ws")
    private val activeWsCount = AtomicInteger(0)
    private val activeSockets: MutableSet<Socket> = Collections.newSetFromMap(ConcurrentHashMap())
    private val activeUpstreamWs: MutableSet<WebSocket> = Collections.newSetFromMap(ConcurrentHashMap())

    @Volatile
    private var serverSocket: ServerSocket? = null

    val port: Int
        get() = serverSocket?.localPort ?: 0

    fun bootstrapUrl(): String {
        val token = bootToken.get() ?: CryptoUtils.randomTokenHex(24).also { bootToken.set(it) }
        return "http://127.0.0.1:$port/?__sh_boot=$token"
    }

    fun activeNodeLabel(): String? = sessionStore.getActiveNode()?.label

    fun activeNodeEndpoint(): UpstreamNodeEndpoint? {
        sessionStore.getActiveNode()?.let { return it }
        return vault.listOnlineWebNodes().firstOrNull()
    }

    fun pairingProgressMessage(): String? = pairingClient.currentProgressMessage()

    fun start(): Int {
        if (!running.compareAndSet(false, true)) return port
        val portFile = File(File(context.filesDir, "workspace"), LoopbackPortBinder.PORT_STATE_FILE_NAME)
        val ss = LoopbackPortBinder.bindLoopbackSocket(portFile)
        serverSocket = ss
        acceptExecutor.execute {
            while (running.get() && !ss.isClosed) {
                try {
                    val sock = ss.accept()
                    sock.soTimeout = HTTP_HEADER_TIMEOUT_MS
                    activeSockets.add(sock)
                    if (!running.get()) {
                        activeSockets.remove(sock)
                        runCatching { sock.close() }
                        break
                    }
                    try {
                        httpExecutor.execute { handleConnection(sock) }
                    } catch (_: Exception) {
                        activeSockets.remove(sock)
                        runCatching { sock.close() }
                    }
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }
        return ss.localPort
    }

    /**
     * Cancels all active upstream WebSocket tunnels without stopping the loopback server.
     * Used after long background resume or network transition so stale TCP half-open sockets
     * unblock immediately and WebView can re-establish `/ws/ui` on the fresh route.
     */
    fun cancelActiveWebSockets(): Int = cancelWebSockets(activeUpstreamWs)

    /**
     * Gracefully closes all active upstream WebView `/ws/ui` tunnels (Close 1000) so Broker
     * immediately drops the foreground connection and stops suppressing FCM wakeups.
     */
    fun closeActiveWebSocketsGracefully(reason: String = "app_backgrounded"): Int =
        closeWebSocketsGracefully(activeUpstreamWs, reason)

    fun stop() {
        running.set(false)
        runCatching { serverSocket?.close() }
        serverSocket = null
        // Proactively cancel active upstream WebSockets and close all client sockets so
        // blocked InputStream.read() calls unblock immediately instead of leaking threads.
        cancelActiveWebSockets()
        val sockSnapshot = activeSockets.toList()
        activeSockets.clear()
        for (sock in sockSnapshot) {
            runCatching { sock.close() }
        }
        CryptoUtils.clearClientCache()
        acceptExecutor.shutdownNow()
        httpExecutor.shutdownNow()
        wsExecutor.shutdownNow()
    }

    /** Wipes workspace + embedded tsnet state + rotates device identity so a revoked client can re-pair cleanly. */
    fun handleRevocation(reason: String) {
        pairingClient.cancelPairing()
        runCatching {
            val app = StarhiveApplication.from(context)
            app.fcmPushRegistrar.unregisterOnLogoutOrRevocation(app)
        }
        sessionStore.clearAll(clearPersistedEndpoint = true)
        runCatching { tsnetController?.stopAndWipeState() }
        vault.wipeAllIdentityAndWorkspace()
        onRevokedCallback(reason)
    }

    private fun tryAcquireWsSlot(): Boolean {
        while (true) {
            val cur = activeWsCount.get()
            if (cur >= MAX_CONCURRENT_WS) return false
            if (activeWsCount.compareAndSet(cur, cur + 1)) return true
        }
    }

    private fun handleConnection(socket: Socket) {
        var handedOffToWs = false
        try {
            val input = BufferedInputStream(socket.getInputStream(), 16 * 1024)
            val output = socket.getOutputStream()

            val rawHead = LoopbackHttpIo.readHttpHeaders(input) ?: return
            val lines = rawHead.split("\r\n")
            val requestLine = lines.firstOrNull()?.split(" ") ?: return
            if (requestLine.size < 2) return
            val method = requestLine[0].uppercase()
            val fullTarget = requestLine[1]

            val headers = LinkedHashMap<String, String>()
            for (i in 1 until lines.size) {
                val idx = lines[i].indexOf(':')
                if (idx > 0) {
                    val k = lines[i].substring(0, idx).trim().lowercase()
                    val v = lines[i].substring(idx + 1).trim()
                    val prev = headers[k]
                    headers[k] = if (prev == null) v else if (k == "cookie") "$prev; $v" else "$prev, $v"
                }
            }

            val expectedHost = "127.0.0.1:$port"
            val expectedOrigin = "http://$expectedHost"
            if (headers["host"] != expectedHost) {
                LoopbackHttpIo.writeApiError(output, 403, "FORBIDDEN", "forbidden host")
                return
            }

            val qIdx = fullTarget.indexOf('?')
            val rawPathOnly = if (qIdx >= 0) fullTarget.substring(0, qIdx) else fullTarget
            val query = if (qIdx >= 0) fullTarget.substring(qIdx + 1) else ""
            val pathOnly = sanitizeRequestPath(rawPathOnly)
            if (pathOnly == null) {
                LoopbackHttpIo.writeApiError(output, 400, "BAD_REQUEST", "invalid request path")
                return
            }
            val safeTarget = if (query.isEmpty()) pathOnly else "$pathOnly?$query"

            // One-time bootstrap token exchange -> HttpOnly SameSite=Strict cookie
            if (method == "GET" && pathOnly == "/" && query.startsWith("__sh_boot=")) {
                val candidate = URLDecoder.decode(query.removePrefix("__sh_boot="), "UTF-8")
                val expected = bootToken.get()
                if (expected != null && CryptoUtils.constantTimeEquals(candidate, expected) &&
                    bootToken.compareAndSet(expected, null)
                ) {
                    val redirect = "HTTP/1.1 302 Found\r\n" +
                        "Location: /\r\n" +
                        "Set-Cookie: $DESKTOP_COOKIE_NAME=$mobileSecret; HttpOnly; SameSite=Strict; Path=/\r\n" +
                        "Content-Length: 0\r\nConnection: close\r\n\r\n"
                    output.write(redirect.toByteArray(Charsets.US_ASCII))
                    output.flush()
                    return
                }
                LoopbackHttpIo.writeApiError(output, 403, "FORBIDDEN", "invalid or expired bootstrap token")
                return
            }

            val isAuthenticated = hasValidSessionCookie(headers["cookie"])

            // WebSocket upgrade (/ws/ui) -> hand off to dedicated bounded WS pool so long-lived
            // sockets can never starve short-lived HTTP requests.
            if (method == "GET" && pathOnly == "/ws/ui" &&
                headers["upgrade"]?.equals("websocket", ignoreCase = true) == true
            ) {
                if (!isAuthenticated || headers["origin"] != expectedOrigin) {
                    LoopbackHttpIo.writeApiError(output, 403, "FORBIDDEN", "unauthorized websocket")
                    return
                }
                val secKey = headers["sec-websocket-key"] ?: run {
                    LoopbackHttpIo.writeApiError(output, 400, "BAD_REQUEST", "missing websocket key")
                    return
                }
                if (!tryAcquireWsSlot()) {
                    LoopbackHttpIo.writeApiError(output, 503, "SERVICE_UNAVAILABLE", "too many active websocket connections")
                    return
                }
                try {
                    wsExecutor.execute {
                        try {
                            handleWebSocketUpgrade(socket, input, output, safeTarget, secKey)
                        } catch (_: Exception) {
                            // WebSocket closed or failed
                        } finally {
                            activeWsCount.decrementAndGet()
                            activeSockets.remove(socket)
                            runCatching { socket.close() }
                        }
                    }
                    handedOffToWs = true
                } catch (_: Exception) {
                    activeWsCount.decrementAndGet()
                    LoopbackHttpIo.writeApiError(output, 503, "SERVICE_UNAVAILABLE", "websocket service unavailable")
                }
                return
            }

            // API routes strictly require HttpOnly cookie + same-origin on mutating methods
            if (pathOnly.startsWith("/api/")) {
                if (!isAuthenticated) {
                    LoopbackHttpIo.writeApiError(output, 401, "UNAUTHORIZED", "unauthorized")
                    return
                }
                if (method != "GET" && method != "HEAD" && headers["origin"] != expectedOrigin) {
                    LoopbackHttpIo.writeApiError(output, 403, "FORBIDDEN", "cross-origin request rejected")
                    return
                }
                socket.soTimeout = HTTP_BODY_TIMEOUT_MS
                val bodyBytes = try {
                    LoopbackHttpIo.readRequestBody(input, headers)
                } catch (e: PayloadTooLargeException) {
                    LoopbackHttpIo.writeApiError(output, 413, "BAD_REQUEST", e.message ?: "payload too large")
                    return
                } catch (e: BadRequestException) {
                    LoopbackHttpIo.writeApiError(output, 400, "BAD_REQUEST", e.message ?: "bad request")
                    return
                } catch (_: EOFException) {
                    LoopbackHttpIo.writeApiError(output, 400, "BAD_REQUEST", "incomplete request body")
                    return
                }
                if (pathOnly.startsWith("/api/desktop/")) {
                    handleLocalDesktopApi(method, pathOnly, bodyBytes, output)
                } else {
                    handleUpstreamApiProxy(method, safeTarget, pathOnly, headers, bodyBytes, output)
                }
                return
            }

            serveStaticAsset(pathOnly, output)
        } catch (_: Exception) {
            // Connection closed or malformed
        } finally {
            if (!handedOffToWs) {
                activeSockets.remove(socket)
                runCatching { socket.close() }
            }
        }
    }

    private fun buildDesktopStatusJson(): JSONObject {
        val paired = vault.isPaired()
        return JSONObject()
            .put("mode", if (paired) "paired" else "unpaired")
            .put("localBrokerAvailable", false)
            .put("pairing", pairingClient.currentState().toProtocolJson())
    }

    private fun handleLocalDesktopApi(
        method: String,
        path: String,
        bodyBytes: ByteArray,
        output: OutputStream,
    ) {
        try {
            when {
                method == "GET" && path == "/api/desktop/status" -> {
                    LoopbackHttpIo.writeJson(output, 200, buildDesktopStatusJson().toString())
                }
                method == "POST" && path == "/api/desktop/pair/start" -> {
                    val req = JSONObject(String(bodyBytes, Charsets.UTF_8))
                    pairingClient.startPairing(req.getString("pairingToken"), req.optString("label", ""))
                    LoopbackHttpIo.writeJson(output, 200, buildDesktopStatusJson().toString())
                }
                method == "POST" && path == "/api/desktop/pair/cancel" -> {
                    pairingClient.cancelPairing()
                    LoopbackHttpIo.writeJson(output, 200, buildDesktopStatusJson().toString())
                }
                method == "POST" && path == "/api/desktop/import-bundle" -> {
                    val req = JSONObject(String(bodyBytes, Charsets.UTF_8))
                    val (wsId, role) = vault.importMemberBundle(req.getString("bundleJson"))
                    sessionStore.clearAll(clearPersistedEndpoint = true)
                    pairingClient.markApprovedFromBundle(wsId, role)
                    LoopbackHttpIo.writeJson(output, 200, buildDesktopStatusJson().toString())
                }
                else -> LoopbackHttpIo.writeApiError(output, 404, "NOT_FOUND", "unknown desktop api route")
            }
        } catch (e: Exception) {
            val (status, code, message) = mapDesktopApiException(e)
            LoopbackHttpIo.writeApiError(output, status, code, message)
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            LoopbackHttpIo.writeApiError(output, 500, "INTERNAL_ERROR", "desktop api internal error")
        }
    }

    private fun handleUpstreamApiProxy(
        method: String,
        fullTarget: String,
        pathOnly: String,
        headers: Map<String, String>,
        bodyBytes: ByteArray,
        output: OutputStream,
    ) {
        if (!vault.isPaired()) {
            if (method == "GET" && pathOnly == "/api/devices") {
                LoopbackHttpIo.writeJson(output, 200, """{"devices":[]}""")
                return
            }
            if (method == "GET" && pathOnly == "/api/gateway") {
                val info = JSONObject()
                    .put("version", BuildConfig.VERSION_NAME)
                    .put("protocol", PROTOCOL_VERSION)
                    .put("startedAt", startedAtIso)
                    .put(
                        "principal",
                        JSONObject()
                            .put("kind", "desktop")
                            .put("id", vault.getDeviceId())
                            .put("role", "member")
                            .put("authMethod", "desktop-ipc"),
                    )
                    .put("clientMode", "unpaired")
                LoopbackHttpIo.writeJson(output, 200, info.toString())
                return
            }
            LoopbackHttpIo.writeApiError(output, 503, "SERVICE_UNAVAILABLE", "client not paired")
            return
        }

        val candidates = orderedCandidateNodes()
        if (candidates.isEmpty()) {
            LoopbackHttpIo.writeApiError(output, 503, "SERVICE_UNAVAILABLE", "no online workspace node with local web available")
            return
        }

        var lastError: String? = null
        var revokedReason: String? = null
        for (node in candidates) {
            try {
                val result = forwardOnceToNode(node, method, fullTarget, headers, bodyBytes, allowReauth = true)
                if (result != null) {
                    sessionStore.markActiveNode(node, currentNetworkSignature())
                    LoopbackHttpIo.writeRawResponse(output, result.first, result.second, result.third)
                    return
                }
            } catch (revoked: UpstreamDeviceRevokedException) {
                // Defer wipe until all candidate nodes are tried (avoids false wipe when 1 node lags NS1 sync)
                revokedReason = revoked.message ?: "device_revoked"
                sessionStore.clearActiveNodeIfMatches(node.deviceId)
            } catch (e: Exception) {
                lastError = TlsDiagnostics.formatUpstreamFailureMessage(node.host, node.webPort, e)
                sessionStore.clearActiveNodeIfMatches(node.deviceId)
            }
        }
        if (revokedReason != null) {
            handleRevocation(revokedReason)
            LoopbackHttpIo.writeApiError(output, 401, "UNAUTHORIZED", "device revoked")
            return
        }
        LoopbackHttpIo.writeApiError(output, 502, "BAD_GATEWAY", lastError ?: "all workspace nodes unreachable")
    }

    private fun resolveClientForNode(node: UpstreamNodeEndpoint, wsMode: Boolean): okhttp3.OkHttpClient {
        val tlsProxyInfo = tsnetController?.ensureTlsProxy()
        if (NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)) {
            return CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = node.spkiPin,
                wsMode = wsMode,
                tlsProxyInfo = tlsProxyInfo,
                useTsnetRoute = false,
                fallbackProxyConfig = null,
                connectTimeoutSec = if (wsMode) 4L else 3L,
            )
        }
        val proxyConfig = tsnetController?.activeProxyConfig()
            ?: tsnetController?.ensureStartedOnDemandForTailnet(TSNET_COLD_START_WAIT_MS)
        return CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = node.spkiPin,
            wsMode = wsMode,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
        )
    }

    private fun forwardOnceToNode(
        node: UpstreamNodeEndpoint,
        method: String,
        fullTarget: String,
        headers: Map<String, String>,
        bodyBytes: ByteArray,
        allowReauth: Boolean,
    ): Triple<Int, String, ByteArray>? {
        val cookie = ensureUpstreamCookie(node)
        val client = resolveClientForNode(node, wsMode = false)
        val baseOrigin = "https://${formatHost(node.host)}:${node.webPort}"
        val reqBuilder = Request.Builder()
            .url("$baseOrigin$fullTarget")
            .header("Cookie", "starhive_session=$cookie")
        if (method != "GET" && method != "HEAD") {
            reqBuilder.header("Origin", baseOrigin)
        }
        headers["accept"]?.let { reqBuilder.header("Accept", it) }
        headers["x-starhive-features"]?.let { reqBuilder.header("X-Starhive-Features", it) }

        val contentType = headers["content-type"]?.toMediaTypeOrNull()
        val reqBody = if (method == "GET" || method == "HEAD") null else bodyBytes.toRequestBody(contentType)
        reqBuilder.method(method, reqBody)

        client.newCall(reqBuilder.build()).execute().use { res ->
            if (res.code == 401 && allowReauth) {
                sessionStore.invalidateCookie(node.deviceId)
                return forwardOnceToNode(node, method, fullTarget, headers, bodyBytes, allowReauth = false)
            }
            if (res.code == 502 || res.code == 503) return null
            val respBytes = LoopbackHttpIo.readBoundedUpstreamBody(res.body?.byteStream())
            val respType = res.header("Content-Type") ?: "application/json; charset=utf-8"
            return Triple(res.code, respType, respBytes)
        }
    }

    private fun handleWebSocketUpgrade(
        socket: Socket,
        input: BufferedInputStream,
        output: OutputStream,
        fullTarget: String,
        secKey: String,
    ) {
        if (!vault.isPaired()) {
            LoopbackHttpIo.writeApiError(output, 503, "SERVICE_UNAVAILABLE", "client not paired")
            return
        }
        val candidates = orderedCandidateNodes()
        var revokedReason: String? = null
        var lastError: String? = null
        for (node in candidates) {
            var attempt = 0
            while (attempt < 2) {
                attempt += 1
                try {
                    val cookie = ensureUpstreamCookie(node)
                    val client = resolveClientForNode(node, wsMode = true)
                    val baseOrigin = "https://${formatHost(node.host)}:${node.webPort}"
                    val wsUrl = "wss://${formatHost(node.host)}:${node.webPort}$fullTarget"
                    socket.soTimeout = 0
                    val outcome = LoopbackWsBridge.connectAndBridge(
                        clientSocket = socket,
                        clientIn = input,
                        clientOut = output,
                        secWebSocketKey = secKey,
                        upstreamUrl = wsUrl,
                        upstreamOrigin = baseOrigin,
                        upstreamCookie = cookie,
                        upstreamClient = client,
                        onRevoked = { reason -> handleRevocation(reason) },
                        onSessionExpired = { sessionStore.invalidateCookie(node.deviceId) },
                        onUpstreamCreated = { ws ->
                            activeUpstreamWs.add(ws)
                            if (!running.get()) {
                                activeUpstreamWs.remove(ws)
                                runCatching { ws.cancel() }
                            }
                        },
                        onUpstreamClosed = { ws -> activeUpstreamWs.remove(ws) },
                    )
                    when (outcome) {
                        is WsConnectOutcome.Bridged -> {
                            sessionStore.markActiveNode(node, currentNetworkSignature())
                            return
                        }
                        is WsConnectOutcome.Unauthorized401 -> {
                            sessionStore.invalidateCookie(node.deviceId)
                            continue
                        }
                        is WsConnectOutcome.Failed -> {
                            lastError = outcome.reason
                            sessionStore.clearActiveNodeIfMatches(node.deviceId)
                            break
                        }
                    }
                } catch (revoked: UpstreamDeviceRevokedException) {
                    revokedReason = revoked.message ?: "device_revoked"
                    sessionStore.clearActiveNodeIfMatches(node.deviceId)
                    break
                } catch (e: Exception) {
                    lastError = TlsDiagnostics.formatUpstreamFailureMessage(node.host, node.webPort, e)
                    sessionStore.clearActiveNodeIfMatches(node.deviceId)
                    break
                }
            }
        }
        if (revokedReason != null) {
            handleRevocation(revokedReason)
            LoopbackHttpIo.writeApiError(output, 401, "UNAUTHORIZED", "device revoked")
            return
        }
        LoopbackHttpIo.writeApiError(output, 502, "BAD_GATEWAY", lastError ?: "unable to connect upstream websocket")
    }

    private fun ensureUpstreamCookie(node: UpstreamNodeEndpoint): String {
        val wsId = vault.getWorkspaceId() ?: throw IllegalStateException("unpaired")
        val deviceId = vault.getDeviceId()
        return sessionStore.ensureUpstreamCookie(
            node = node,
            workspaceId = wsId,
            deviceId = deviceId,
            signChallenge = { id, nonce -> vault.signWebLoginChallenge(id, nonce) },
            clientProvider = { resolveClientForNode(node, wsMode = false) },
        )
    }

    private fun isCellularNetworkActive(): Boolean =
        runCatching { StarhiveApplication.from(context).isCellularNetworkActive() }.getOrDefault(false)

    private fun currentNetworkSignature(): String =
        runCatching { StarhiveApplication.from(context).currentNetworkSignature() }.getOrDefault("")

    private fun orderedCandidateNodes(): List<UpstreamNodeEndpoint> =
        orderCandidateNodes(
            all = vault.listOnlineWebNodes(),
            active = sessionStore.getActiveNode(),
            isCellularNetwork = isCellularNetworkActive(),
            preferredEndpoint = sessionStore.getLastConnectedEndpoint(),
            currentNetworkSignature = currentNetworkSignature(),
        )

    private fun serveStaticAsset(rawPath: String, output: OutputStream) {
        val clean = rawPath.removePrefix("/").ifEmpty { "index.html" }
        if (clean.contains("..") || clean.contains('\\') || clean.startsWith("/")) {
            LoopbackHttpIo.writeApiError(output, 400, "BAD_REQUEST", "invalid path")
            return
        }
        val direct = readActiveBundleOrAsset(clean)
        if (direct != null) {
            LoopbackHttpIo.writeRawResponse(output, 200, LoopbackHttpIo.guessMime(clean), direct)
            return
        }
        if (clean.substringAfterLast('/').contains('.')) {
            LoopbackHttpIo.writeApiError(output, 404, "NOT_FOUND", "asset not found")
            return
        }
        val fallback = readActiveBundleOrAsset("index.html")
        if (fallback == null) {
            LoopbackHttpIo.writeApiError(output, 404, "NOT_FOUND", "index.html not found")
            return
        }
        LoopbackHttpIo.writeRawResponse(output, 200, "text/html; charset=utf-8", fallback)
    }

    private fun readActiveBundleOrAsset(cleanPath: String): ByteArray? {
        val bundled = webBundleManager?.resolveActiveAsset(cleanPath)?.let { file ->
            runCatching { file.readBytes() }.getOrNull()
        }
        if (bundled != null) return bundled
        return runCatching {
            context.assets.open("public/$cleanPath").use { it.readBytes() }
        }.getOrNull()
    }

    private fun hasValidSessionCookie(cookieHeader: String?): Boolean {
        if (cookieHeader.isNullOrBlank()) return false
        for (part in cookieHeader.split(';')) {
            val eq = part.indexOf('=')
            if (eq <= 0) continue
            if (part.substring(0, eq).trim() == DESKTOP_COOKIE_NAME) {
                return CryptoUtils.constantTimeEquals(part.substring(eq + 1).trim(), mobileSecret)
            }
        }
        return false
    }

    private fun formatHost(host: String): String =
        if (host.contains(':') && !host.startsWith('[')) "[$host]" else host
}
