package dev.starhive.app

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.net.URLEncoder
import java.time.Instant
import java.util.Base64
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

data class PairingEndpoint(val host: String, val port: Int, val webPort: Int?)

class PairingNetworkException(message: String, cause: Throwable? = null) : RuntimeException(message, cause)

data class PairingTokenPayload(
    val workspaceId: String,
    val inviteCode: String,
    val serverPin: String,
    val webServerPin: String?,
    val endpoints: List<PairingEndpoint>,
    val expiresAt: String,
)

/**
 * Mirrors `desktopPairingStateSchema` in `packages/protocol/src/workspaceRest.ts`:
 * - idle
 * - pending (requestId, sasCode, workspaceId, expiresAt)
 * - approved (workspaceId, deviceId, role)
 * - failed (message)
 */
sealed class DesktopPairingState {
    data object Idle : DesktopPairingState()
    data class Pending(
        val requestId: String,
        val sasCode: String,
        val workspaceId: String,
        val expiresAt: String,
    ) : DesktopPairingState()

    data class Approved(
        val workspaceId: String,
        val deviceId: String,
        val role: String,
    ) : DesktopPairingState()

    data class Failed(val message: String) : DesktopPairingState()

    fun toProtocolJson(): JSONObject = when (this) {
        is Idle -> JSONObject().put("phase", "idle")
        is Pending -> JSONObject()
            .put("phase", "pending")
            .put("requestId", requestId)
            .put("sasCode", sasCode)
            .put("workspaceId", workspaceId)
            .put("expiresAt", expiresAt)
        is Approved -> JSONObject()
            .put("phase", "approved")
            .put("workspaceId", workspaceId)
            .put("deviceId", deviceId)
            .put("role", role)
        is Failed -> JSONObject()
            .put("phase", "failed")
            .put("message", message.ifBlank { "配对失败" })
    }
}

/**
 * Zero-Hub SPKI-pinned pairing client for Android (`deviceKind = "client"`).
 * Strictly adheres to `@starhive/protocol` `/peer/pair/...`:
 * - `POST /peer/pair/request` with `{ inviteCode, request }`
 * - `GET /peer/pair/status/:requestId` with `Authorization: Bearer <pollToken>`
 */
class PairingClient(
    private val vault: IdentityVault,
    private val onApproved: (workspaceId: String) -> Unit,
) {
    companion object {
        private const val TOKEN_PREFIX = "starhive-pair-v1:"
        private const val MAX_TOKEN_CHARS = 4096
        private val WHITESPACE_REGEX = Regex("\\s+")
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        internal const val LOOPBACK_ONLY_MESSAGE =
            "配对码仅包含本机回环地址，请确认电脑端已连接 Tailnet 后重新生成"

        internal fun isLoopbackHost(host: String): Boolean {
            val normalized = host.trim().lowercase().removePrefix("[").removeSuffix("]")
            return normalized == "localhost" ||
                normalized == "::1" ||
                normalized == "0:0:0:0:0:0:0:1" ||
                normalized == "127.0.0.1" ||
                normalized.startsWith("127.")
        }

        internal fun filterRemoteEndpoints(endpoints: List<PairingEndpoint>): List<PairingEndpoint> =
            endpoints.filterNot { isLoopbackHost(it.host) }

        internal fun formatNetworkFailureMessage(endpoint: PairingEndpoint): String =
            "无法连接到配对节点 ${formatHost(endpoint.host)}:${endpoint.port}，请确认手机已开启 Tailscale 并加入同一 Starhive Tailnet"

        private fun formatHost(host: String): String =
            if (host.contains(':') && !host.startsWith('[')) "[$host]" else host

        internal fun normalizePairingToken(rawToken: String): String {
            val compact = rawToken.replace(WHITESPACE_REGEX, "")
            require(compact.isNotEmpty()) { "配对令牌为空，请重新扫描或粘贴" }
            require(compact.length <= MAX_TOKEN_CHARS) { "配对令牌长度超出上限" }
            require(compact.startsWith(TOKEN_PREFIX, ignoreCase = true)) {
                "配对令牌格式无效（必须以 starhive-pair-v1: 开头）"
            }
            return TOKEN_PREFIX + compact.substring(TOKEN_PREFIX.length)
        }

        internal fun decodeBase64UrlFlexible(encoded: String): ByteArray {
            require(encoded.isNotEmpty()) { "配对令牌内容为空，请重新扫描或复制" }
            val normalized = encoded
                .replace('+', '-')
                .replace('/', '_')
                .trimEnd('=')
            return try {
                Base64.getUrlDecoder().decode(normalized)
            } catch (_: IllegalArgumentException) {
                throw IllegalArgumentException("配对令牌编码损坏，请重新扫描或复制")
            }
        }

        internal fun decodePairingTokenPayload(
            rawToken: String,
            now: Instant = Instant.now(),
        ): PairingTokenPayload {
            val normalized = normalizePairingToken(rawToken)
            val b64 = normalized.removePrefix(TOKEN_PREFIX)
            val jsonText = String(decodeBase64UrlFlexible(b64), Charsets.UTF_8)
            val obj = try {
                JSONObject(jsonText)
            } catch (_: Exception) {
                throw IllegalArgumentException("配对令牌内容格式错误，请重新扫描或复制")
            }
            require(obj.optInt("v", 0) == 1) { "不支持的配对令牌版本" }

            val workspaceId = if (obj.isNull("workspaceId")) "" else obj.optString("workspaceId").trim()
            val inviteCode = if (obj.isNull("inviteCode")) "" else obj.optString("inviteCode").trim()
            val serverPin = if (obj.isNull("serverPin")) "" else obj.optString("serverPin").trim()
            val webServerPin = if (obj.isNull("webServerPin")) {
                null
            } else {
                obj.optString("webServerPin").trim().takeIf { it.isNotBlank() }
            }
            val expiresAt = if (obj.isNull("expiresAt")) "" else obj.optString("expiresAt").trim()

            require(workspaceId.startsWith("ws_")) { "无效的 workspaceId" }
            require(inviteCode.isNotEmpty()) { "配对令牌缺少邀请码 inviteCode" }
            require(CryptoUtils.isValidSpkiPin(serverPin)) { "无效的证书指纹 serverPin（需为 sha256//...）" }
            if (webServerPin != null) {
                require(CryptoUtils.isValidSpkiPin(webServerPin)) { "无效的 webServerPin" }
            }
            val expiryInstant = runCatching { Instant.parse(expiresAt) }.getOrNull()
                ?: throw IllegalArgumentException("无效的过期时间 expiresAt")
            require(expiryInstant.isAfter(now)) { "配对令牌已过期，请在主节点重新生成" }

            val epArr = obj.optJSONArray("endpoints")
                ?: throw IllegalArgumentException("配对令牌缺少可用节点地址")
            val endpoints = ArrayList<PairingEndpoint>()
            for (i in 0 until epArr.length()) {
                val ep = epArr.optJSONObject(i) ?: continue
                val host = if (ep.isNull("host")) "" else ep.optString("host").trim()
                val port = ep.optInt("port", 0)
                val webPort = if (ep.isNull("webPort")) {
                    null
                } else {
                    ep.optInt("webPort", 0).takeIf { it in 1..65535 }
                }
                if (host.isNotEmpty() && port in 1..65535) {
                    endpoints.add(PairingEndpoint(host, port, webPort))
                }
            }
            require(endpoints.isNotEmpty()) { "配对令牌缺少可用节点地址" }
            return PairingTokenPayload(workspaceId, inviteCode, serverPin, webServerPin, endpoints, expiresAt)
        }
    }

    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val pairSeq = AtomicInteger(0)
    private val pollLock = Any()

    @Volatile
    private var state: DesktopPairingState = DesktopPairingState.Idle

    private var pollTask: ScheduledFuture<*>? = null
    private var pollTaskSeq: Int = 0

    fun currentState(): DesktopPairingState = state

    fun decodePairingToken(rawToken: String): PairingTokenPayload =
        decodePairingTokenPayload(rawToken)

    fun startPairing(rawToken: String, label: String): DesktopPairingState {
        val seq = pairSeq.incrementAndGet()
        cancelPollOnly()

        val parsed = decodePairingToken(rawToken)
        val remoteEndpoints = filterRemoteEndpoints(parsed.endpoints)
        if (remoteEndpoints.isEmpty()) {
            synchronized(pollLock) {
                if (pairSeq.get() == seq) {
                    state = DesktopPairingState.Failed(LOOPBACK_ONLY_MESSAGE)
                }
            }
            throw IllegalArgumentException(LOOPBACK_ONLY_MESSAGE)
        }

        val (signedRequest, sasCode) = vault.buildSignedJoinRequest(
            workspaceId = parsed.workspaceId,
            inviteCode = parsed.inviteCode,
            label = label,
        )
        // Exact match with `workspacePairSubmitRequestSchema.strict()`: `{ inviteCode, request }`
        val bodyJson = JSONObject()
            .put("inviteCode", parsed.inviteCode)
            .put("request", signedRequest)

        val client = CryptoUtils.getPinnedOkHttpClient(parsed.serverPin)
        var firstNetworkFailure: Pair<PairingEndpoint, Exception>? = null
        var lastError: Exception? = null
        for (ep in remoteEndpoints) {
            try {
                val url = "https://${formatHost(ep.host)}:${ep.port}/peer/pair/request"
                val req = Request.Builder()
                    .url(url)
                    .post(bodyJson.toString().toRequestBody(JSON_MEDIA))
                    .build()
                client.newCall(req).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    if (!res.isSuccessful) {
                        val errMsg = extractBrokerErrorMessage(text) ?: "配对提交失败 (HTTP ${res.code})"
                        if (res.code in 400..499) {
                            synchronized(pollLock) {
                                if (pairSeq.get() == seq) {
                                    state = DesktopPairingState.Failed(errMsg)
                                }
                            }
                            throw IllegalArgumentException(errMsg)
                        }
                        throw PairingNetworkException(errMsg)
                    }
                    val resJson = JSONObject(text)
                    val requestId = resJson.getString("requestId")
                    val pollToken = resJson.getString("pollToken")
                    val expiresAt = resJson.optString("expiresAt", parsed.expiresAt)
                    val nextState = DesktopPairingState.Pending(
                        requestId = requestId,
                        sasCode = sasCode,
                        workspaceId = parsed.workspaceId,
                        expiresAt = expiresAt,
                    )
                    val shouldSchedule = synchronized(pollLock) {
                        if (pairSeq.get() == seq) {
                            state = nextState
                            true
                        } else {
                            false
                        }
                    }
                    if (shouldSchedule) {
                        val webHints = remoteEndpoints.mapNotNull { candidate ->
                            val wp = candidate.webPort ?: return@mapNotNull null
                            PairingWebHint(
                                host = candidate.host,
                                webPort = wp,
                                webServerPin = parsed.webServerPin ?: parsed.serverPin,
                            )
                        }
                        schedulePolling(seq, ep, parsed.serverPin, requestId, pollToken, parsed.workspaceId, webHints)
                    }
                    return nextState
                }
            } catch (e: IllegalArgumentException) {
                throw e
            } catch (e: Exception) {
                if (firstNetworkFailure == null) {
                    firstNetworkFailure = ep to e
                }
                lastError = e
            }
        }
        val errMsg = firstNetworkFailure?.let { (ep, _) -> formatNetworkFailureMessage(ep) }
            ?: "无法连接到配对节点，请确认手机已开启 Tailscale 并加入同一 Starhive Tailnet"
        synchronized(pollLock) {
            if (pairSeq.get() == seq) {
                state = DesktopPairingState.Failed(errMsg)
            }
        }
        throw PairingNetworkException(errMsg, firstNetworkFailure?.second ?: lastError)
    }

    fun cancelPairing() {
        synchronized(pollLock) {
            pairSeq.incrementAndGet()
            cancelPollOnlyLocked()
            state = DesktopPairingState.Idle
        }
    }

    fun markApprovedFromBundle(workspaceId: String, role: String) {
        synchronized(pollLock) {
            pairSeq.incrementAndGet()
            cancelPollOnlyLocked()
            state = DesktopPairingState.Approved(
                workspaceId = workspaceId,
                deviceId = vault.getDeviceId(),
                role = role,
            )
        }
    }

    fun shutdown() {
        cancelPairing()
        scheduler.shutdownNow()
    }

    private fun cancelPollOnly() {
        synchronized(pollLock) {
            cancelPollOnlyLocked()
        }
    }

    private fun cancelPollOnlyLocked() {
        pollTask?.cancel(true)
        pollTask = null
        pollTaskSeq = 0
    }

    private fun cancelPollForSeqLocked(seq: Int, selfFuture: ScheduledFuture<*>?) {
        if (pollTaskSeq == seq) {
            pollTask?.cancel(false)
            pollTask = null
            pollTaskSeq = 0
        } else {
            selfFuture?.cancel(false)
        }
    }

    private fun schedulePolling(
        seq: Int,
        endpoint: PairingEndpoint,
        serverPin: String,
        requestId: String,
        pollToken: String,
        workspaceId: String,
        webHints: List<PairingWebHint>,
    ) {
        val client = CryptoUtils.getPinnedOkHttpClient(serverPin)
        val encodedId = URLEncoder.encode(requestId, "UTF-8")
        val statusUrl = "https://${formatHost(endpoint.host)}:${endpoint.port}/peer/pair/status/$encodedId"
        val selfFutureRef = AtomicReference<ScheduledFuture<*>?>(null)

        val future = scheduler.scheduleWithFixedDelay({
            if (pairSeq.get() != seq) {
                synchronized(pollLock) {
                    cancelPollForSeqLocked(seq, selfFutureRef.get())
                }
                return@scheduleWithFixedDelay
            }
            try {
                // Exact match with `peerServer.ts`: `Authorization: Bearer <pollToken>`
                val req = Request.Builder()
                    .url(statusUrl)
                    .header("Authorization", "Bearer $pollToken")
                    .get()
                    .build()
                client.newCall(req).execute().use { res ->
                    val text = res.body?.string().orEmpty()
                    if (res.code == 401 || res.code == 403 || res.code == 404 || res.code == 410) {
                        val errMsg = extractBrokerErrorMessage(text) ?: "配对会话已失效 (HTTP ${res.code})"
                        synchronized(pollLock) {
                            if (pairSeq.get() == seq) {
                                state = DesktopPairingState.Failed(errMsg)
                                cancelPollForSeqLocked(seq, selfFutureRef.get())
                            } else {
                                selfFutureRef.get()?.cancel(false)
                            }
                        }
                        return@scheduleWithFixedDelay
                    }
                    if (!res.isSuccessful) return@scheduleWithFixedDelay
                    val json = JSONObject(text)
                    val status = json.optString("status", "pending")
                    if (pairSeq.get() != seq) return@scheduleWithFixedDelay

                    when (status) {
                        "approved" -> {
                            val snapshot = json.optJSONObject("snapshot")
                                ?: throw IllegalStateException("approved response missing snapshot")
                            val rawRole = json.optString("role", "member")
                            val role = if (rawRole == "root") "root" else "member"
                            val notifyApproved = synchronized(pollLock) {
                                if (pairSeq.get() != seq) {
                                    selfFutureRef.get()?.cancel(false)
                                    false
                                } else {
                                    vault.saveSnapshot(snapshot, webHints)
                                    state = DesktopPairingState.Approved(
                                        workspaceId = workspaceId,
                                        deviceId = vault.getDeviceId(),
                                        role = role,
                                    )
                                    cancelPollForSeqLocked(seq, selfFutureRef.get())
                                    true
                                }
                            }
                            if (notifyApproved) {
                                onApproved(workspaceId)
                            }
                        }
                        "rejected" -> {
                            val reason = json.optString("reason").takeIf { it.isNotBlank() } ?: "配对请求已被主节点拒绝"
                            synchronized(pollLock) {
                                if (pairSeq.get() == seq) {
                                    state = DesktopPairingState.Failed(reason)
                                    cancelPollForSeqLocked(seq, selfFutureRef.get())
                                } else {
                                    selfFutureRef.get()?.cancel(false)
                                }
                            }
                        }
                        "expired" -> {
                            synchronized(pollLock) {
                                if (pairSeq.get() == seq) {
                                    state = DesktopPairingState.Failed("配对请求已过期，请重新生成配对码")
                                    cancelPollForSeqLocked(seq, selfFutureRef.get())
                                } else {
                                    selfFutureRef.get()?.cancel(false)
                                }
                            }
                        }
                    }
                }
            } catch (_: Exception) {
                // Transient network jitter while waiting for approval: retry on next tick
            }
        }, 2, 2, TimeUnit.SECONDS)

        selfFutureRef.set(future)
        synchronized(pollLock) {
            if (pairSeq.get() == seq) {
                pollTask?.cancel(true)
                pollTask = future
                pollTaskSeq = seq
            } else {
                future.cancel(false)
            }
        }
    }

    private fun extractBrokerErrorMessage(raw: String): String? {
        return runCatching {
            val obj = JSONObject(raw)
            obj.optJSONObject("error")?.optString("message")?.takeIf { it.isNotBlank() }
                ?: obj.optString("message").takeIf { it.isNotBlank() }
        }.getOrNull()
    }
}
