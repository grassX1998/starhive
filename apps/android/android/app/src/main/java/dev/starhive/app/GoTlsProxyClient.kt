package dev.starhive.app

import okhttp3.Interceptor
import okhttp3.Response
import org.json.JSONObject
import java.io.IOException

/**
 * Loopback endpoint & 256-bit bearer token for the Go `crypto/tls` terminating proxy
 * (`EnsureTlsProxyJson()` in `apps/android/tsnet-go/tls_proxy.go`).
 */
data class GoTlsProxyInfo(
    val host: String,
    val port: Int,
    val token: String,
) {
    val isValid: Boolean
        get() = host == "127.0.0.1" && port in 1..65535 && token.isNotBlank()

    fun cacheKey(): String =
        "$host:$port:${CryptoUtils.sha256Hex(token).take(16)}"

    companion object {
        fun fromJson(raw: String?): GoTlsProxyInfo? {
            val trimmed = raw?.trim().orEmpty()
            if (trimmed.isEmpty()) return null
            return runCatching {
                val obj = JSONObject(trimmed)
                val info = GoTlsProxyInfo(
                    host = obj.optString("host", "").trim(),
                    port = obj.optInt("port", 0),
                    token = obj.optString("token", "").trim(),
                )
                if (info.isValid) info else null
            }.getOrNull()
        }
    }
}

/**
 * Structured error returned by the Go loopback TLS terminating proxy (`HTTP 502` with
 * `X-Starhive-Proxy-Error-Code` / `X-Starhive-Proxy-Error-Detail`).
 *
 * Extends [IOException] so OkHttp HTTP calls and WebSocket handshakes surface it cleanly
 * through standard `execute()` / `WebSocketListener.onFailure()` paths.
 */
class GoTlsProxyException(
    val code: String,
    val detail: String,
    val target: String,
    val route: String,
) : IOException(if (detail.isNotBlank()) "$code: $detail" else code)

/**
 * OkHttp application interceptor that rewrites outbound HTTPS / WSS requests to the local
 * Go `crypto/tls` loopback proxy (`http://127.0.0.1:<port>`) with per-session token auth,
 * target host:port, strict SPKI pin, and route (`direct` or `tsnet`).
 *
 * This completely bypasses Android Conscrypt's lack of Ed25519 TLS 1.3 signature_algorithms
 * while preserving Go-side strict SPKI pinning, HTTP connection pooling, and WebSocket
 * `101 Switching Protocols` / `401 Unauthorized` pass-through.
 */
class GoTlsProxyInterceptor(
    private val proxyInfo: GoTlsProxyInfo,
    private val expectedSpkiPin: String,
    private val route: String,
    private val timeoutMs: Long,
    private val serverNameOverride: String? = null,
) : Interceptor {

    companion object {
        const val HEADER_TOKEN = "X-Starhive-Proxy-Token"
        const val HEADER_TARGET = "X-Starhive-Target"
        const val HEADER_SPKI_PIN = "X-Starhive-Spki-Pin"
        const val HEADER_ROUTE = "X-Starhive-Route"
        const val HEADER_TIMEOUT_MS = "X-Starhive-Timeout-Ms"
        const val HEADER_SERVER_NAME = "X-Starhive-Server-Name"

        const val ERROR_CODE_HEADER = "X-Starhive-Proxy-Error-Code"
        const val ERROR_DETAIL_HEADER = "X-Starhive-Proxy-Error-Detail"

        const val ROUTE_DIRECT = "direct"
        const val ROUTE_TSNET = "tsnet"

        const val CODE_SPKI_PIN_MISMATCH = "SPKI_PIN_MISMATCH"
        const val CODE_CERT_EXPIRED = "CERT_EXPIRED"
        const val CODE_TLS_HANDSHAKE_FAILED = "TLS_HANDSHAKE_FAILED"
        const val CODE_TSNET_NOT_RUNNING = "TSNET_NOT_RUNNING"
        const val CODE_DIAL_TIMEOUT = "DIAL_TIMEOUT"
        const val CODE_DIAL_REFUSED = "DIAL_REFUSED"
        const val CODE_DIAL_FAILED = "DIAL_FAILED"

        internal fun formatTargetHostPort(host: String, port: Int): String {
            val formattedHost = if (host.contains(':') && !host.startsWith('[')) "[$host]" else host
            return "$formattedHost:$port"
        }

        internal fun extractServerName(hostHeader: String?, targetHost: String): String? {
            val raw = hostHeader?.trim().orEmpty()
            if (raw.isEmpty()) return null
            val stripped = if (raw.startsWith('[')) {
                raw.substringAfter('[').substringBefore(']')
            } else {
                raw.substringBefore(':')
            }.trim()
            if (stripped.isEmpty() || stripped.equals(targetHost, ignoreCase = true)) return null
            return stripped
        }
    }

    init {
        require(proxyInfo.isValid) { "invalid GoTlsProxyInfo" }
        require(CryptoUtils.isValidSpkiPin(expectedSpkiPin)) { "invalid SPKI pin format" }
        require(route == ROUTE_DIRECT || route == ROUTE_TSNET) { "unsupported route: $route" }
    }

    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        val origUrl = original.url
        val target = formatTargetHostPort(origUrl.host, origUrl.port)
        val clampedTimeoutMs = timeoutMs.coerceIn(1_000L, 30_000L)

        val rewrittenUrl = origUrl.newBuilder()
            .scheme("http")
            .host(proxyInfo.host)
            .port(proxyInfo.port)
            .build()

        val serverName = serverNameOverride?.trim()?.takeIf { it.isNotEmpty() }
            ?: extractServerName(original.header("Host"), origUrl.host)

        val reqBuilder = original.newBuilder()
            .url(rewrittenUrl)
            .removeHeader("Host")
            .header(HEADER_TOKEN, proxyInfo.token)
            .header(HEADER_TARGET, target)
            .header(HEADER_SPKI_PIN, expectedSpkiPin)
            .header(HEADER_ROUTE, route)
            .header(HEADER_TIMEOUT_MS, clampedTimeoutMs.toString())

        if (serverName != null) {
            reqBuilder.header(HEADER_SERVER_NAME, serverName)
        }

        val response = chain.proceed(reqBuilder.build())
        if (response.code == 502) {
            val errCode = response.header(ERROR_CODE_HEADER)?.trim().orEmpty()
            if (errCode.isNotEmpty()) {
                val errDetail = response.header(ERROR_DETAIL_HEADER)?.trim().orEmpty()
                    .ifBlank { runCatching { response.body?.string()?.trim().orEmpty().take(240) }.getOrDefault("") }
                response.close()
                throw GoTlsProxyException(
                    code = errCode,
                    detail = errDetail,
                    target = target,
                    route = route,
                )
            }
        }
        return response
    }
}
