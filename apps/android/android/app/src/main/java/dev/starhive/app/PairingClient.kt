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
    val version: Int,
    val workspaceId: String,
    val inviteCode: String,
    val serverPin: String,
    val webServerPin: String?,
    val endpoints: List<PairingEndpoint>,
    val lanEndpoints: List<PairingEndpoint> = emptyList(),
    val tailnetBootstrap: PairingTailnetBootstrap? = null,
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
    private val tsnetController: TsnetController? = null,
    private val onApproved: (workspaceId: String) -> Unit,
) {
    companion object {
        private const val TOKEN_V1_PREFIX = "starhive-pair-v1:"
        private const val TOKEN_V2_PREFIX = "starhive-pair-v2:"
        private const val MAX_TOKEN_CHARS = 4096
        private val WHITESPACE_REGEX = Regex("\\s+")
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        internal const val LOOPBACK_ONLY_MESSAGE =
            "配对码仅包含本机回环地址，请确认电脑端已连接网络后重新生成"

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

        internal fun formatNetworkFailureMessage(
            endpoint: PairingEndpoint,
            hasEmbeddedTsnet: Boolean = false,
            cause: Throwable? = null,
        ): String = TlsDiagnostics.formatPairingFailureMessage(endpoint, cause, hasEmbeddedTsnet)

        private fun formatHost(host: String): String =
            if (host.contains(':') && !host.startsWith('[')) "[$host]" else host

        private fun containsCjk(text: String): Boolean =
            text.any { it in '\u4e00'..'\u9fff' }

        internal fun normalizePairingToken(rawToken: String): String {
            val compact = rawToken.replace(WHITESPACE_REGEX, "")
            require(compact.isNotEmpty()) { "配对令牌为空，请重新扫描或粘贴" }
            require(compact.length <= MAX_TOKEN_CHARS) { "配对令牌长度超出上限" }
            return when {
                compact.startsWith(TOKEN_V2_PREFIX, ignoreCase = true) ->
                    TOKEN_V2_PREFIX + compact.substring(TOKEN_V2_PREFIX.length)
                compact.startsWith(TOKEN_V1_PREFIX, ignoreCase = true) ->
                    TOKEN_V1_PREFIX + compact.substring(TOKEN_V1_PREFIX.length)
                else -> throw IllegalArgumentException(
                    "配对令牌格式无效（必须以 starhive-pair-v2: 或 starhive-pair-v1: 开头）",
                )
            }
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

        private fun parseEndpointsArray(arr: org.json.JSONArray?): List<PairingEndpoint> {
            if (arr == null) return emptyList()
            val out = ArrayList<PairingEndpoint>()
            for (i in 0 until arr.length()) {
                val ep = arr.optJSONObject(i) ?: continue
                val host = if (ep.isNull("host")) "" else ep.optString("host").trim()
                val port = ep.optInt("port", 0)
                val webPort = if (ep.isNull("webPort")) {
                    null
                } else {
                    ep.optInt("webPort", 0).takeIf { it in 1..65535 }
                }
                if (host.isNotEmpty() && port in 1..65535) {
                    out.add(PairingEndpoint(host, port, webPort))
                }
            }
            return out
        }

        /**
         * Parses both `starhive-pair-v2:<base64url>` and legacy `starhive-pair-v1:<base64url>`,
         * tolerating whitespace, mixed-case prefix, standard base64 padding, and explicit JSON nulls.
         */
        internal fun decodePairingTokenPayload(
            rawToken: String,
            now: Instant = Instant.now(),
        ): PairingTokenPayload {
            val normalized = normalizePairingToken(rawToken)
            val (expectedVersion, b64) = if (normalized.startsWith(TOKEN_V2_PREFIX)) {
                2 to normalized.removePrefix(TOKEN_V2_PREFIX)
            } else {
                1 to normalized.removePrefix(TOKEN_V1_PREFIX)
            }
            val jsonText = String(decodeBase64UrlFlexible(b64), Charsets.UTF_8)
            val obj = try {
                JSONObject(jsonText)
            } catch (_: Exception) {
                throw IllegalArgumentException("配对令牌内容格式错误，请重新扫描或复制")
            }
            val version = obj.optInt("v", 0)
            require(version == expectedVersion) { "不支持的配对令牌版本" }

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

            val endpoints = parseEndpointsArray(obj.optJSONArray("endpoints"))
            val lanEndpoints = if (version == 2) parseEndpointsArray(obj.optJSONArray("lanEndpoints")) else emptyList()
            require(endpoints.isNotEmpty() || lanEndpoints.isNotEmpty()) { "配对令牌缺少可用节点地址" }

            val tnObj = if (version == 2 && !obj.isNull("tn")) obj.optJSONObject("tn") else null
            val tailnetBootstrap = if (tnObj != null) {
                val h = if (tnObj.isNull("h")) "" else tnObj.optString("h").trim()
                val ip = if (tnObj.isNull("ip")) "" else tnObj.optString("ip").trim()
                val p = tnObj.optInt("p", 0)
                val pin = if (tnObj.isNull("pin")) "" else tnObj.optString("pin").trim()
                val ca = if (tnObj.isNull("ca")) "" else tnObj.optString("ca").trim()
                val k = if (tnObj.isNull("k")) "" else tnObj.optString("k").trim()
                require(h.isNotEmpty() && ip.isNotEmpty() && p in 1..65535) { "配对令牌控制面地址无效" }
                require(CryptoUtils.isValidSpkiPin(pin)) { "配对令牌控制面证书指纹无效" }
                require(CryptoUtils.isValidCaSha256(ca)) { "配对令牌 CA 指纹格式无效" }
                require(k.isNotEmpty()) { "配对令牌缺少入网凭证" }
                PairingTailnetBootstrap(
                    host = h,
                    ip = ip,
                    port = p,
                    pin = pin,
                    caSha256 = ca,
                    preAuthKey = k,
                )
            } else {
                null
            }

            return PairingTokenPayload(
                version = version,
                workspaceId = workspaceId,
                inviteCode = inviteCode,
                serverPin = serverPin,
                webServerPin = webServerPin,
                endpoints = endpoints,
                lanEndpoints = lanEndpoints,
                tailnetBootstrap = tailnetBootstrap,
                expiresAt = expiresAt,
            )
        }

        fun decodePairingToken(rawToken: String, now: Instant = Instant.now()): PairingTokenPayload =
            decodePairingTokenPayload(rawToken, now)
    }

    private val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "starhive-pair-poll").apply { isDaemon = true }
    }
    // Dedicated background executor for post-LAN tsnet warmup (up to 25s) so it never blocks
    // the single-thread pairing approval status polling scheduler.
    private val tsnetWarmupExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "starhive-pair-tsnet-warmup").apply { isDaemon = true }
    }
    private val pairSeq = AtomicInteger(0)
    private val pollLock = Any()

    @Volatile
    private var state: DesktopPairingState = DesktopPairingState.Idle

    @Volatile
    private var progressMessage: String? = null

    private var pollTask: ScheduledFuture<*>? = null
    private var pollTaskSeq: Int = 0

    fun currentState(): DesktopPairingState = state

    fun currentProgressMessage(): String? = progressMessage

    fun decodePairingToken(rawToken: String): PairingTokenPayload =
        decodePairingTokenPayload(rawToken)

    fun startPairing(rawToken: String, label: String): DesktopPairingState {
        val seq = pairSeq.incrementAndGet()
        cancelPollOnly()
        progressMessage = "正在解析配对信息…"

        try {
            val parsed = decodePairingToken(rawToken)
            val (misclassifiedTailnet, remoteLanEndpoints) = filterRemoteEndpoints(parsed.lanEndpoints)
                .partition { NetworkAddressClassifier.isTailnetIp(it.host) }
            val seenTailnet = HashSet<String>()
            val remoteTailnetEndpoints = (filterRemoteEndpoints(parsed.endpoints) + misclassifiedTailnet)
                .filter { seenTailnet.add("${it.host}:${it.port}") }
            if (remoteLanEndpoints.isEmpty() && remoteTailnetEndpoints.isEmpty()) {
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

            val webHints = buildWebHints(remoteLanEndpoints, remoteTailnetEndpoints, parsed)
            var lanFailure: Pair<PairingEndpoint, Exception>? = null
            var tailnetFailure: Pair<PairingEndpoint, Exception>? = null
            var lastError: Exception? = null

            // Phase 1: LAN direct first (low-latency, zero relay when on same Wi-Fi/subnet)
            if (remoteLanEndpoints.isNotEmpty()) {
                progressMessage = "正在尝试局域网直连…"
                val lanClient = CryptoUtils.getGoTlsProxiedOkHttpClient(
                    expectedSpkiPin = parsed.serverPin,
                    wsMode = false,
                    tlsProxyInfo = tsnetController?.ensureTlsProxy(),
                    useTsnetRoute = false,
                    fallbackProxyConfig = null,
                    connectTimeoutSec = 3L,
                )
                for (ep in remoteLanEndpoints) {
                    try {
                        val pending = submitToEndpoint(
                            seq = seq,
                            ep = ep,
                            client = lanClient,
                            bodyJson = bodyJson,
                            sasCode = sasCode,
                            parsed = parsed,
                            webHints = webHints,
                            proxyConfig = null,
                        )
                        // If pair-v2 carried private Tailnet bootstrap credentials, warm up embedded tsnet
                        // on a dedicated background thread so it never blocks approval status polling.
                        val tn = parsed.tailnetBootstrap
                        val controller = tsnetController
                        if (tn != null && controller != null && controller.isNativeAvailable()) {
                            runCatching {
                                tsnetWarmupExecutor.execute {
                                    runCatching {
                                        controller.startWithBootstrap(tn, label.ifBlank { "starhive-android" })
                                    }
                                }
                            }
                        }
                        return pending
                    } catch (e: IllegalArgumentException) {
                        throw e
                    } catch (e: Exception) {
                        if (lanFailure == null) lanFailure = ep to e
                        lastError = e
                    }
                }
            }

            // Phase 2: Embedded tsnet auto-bootstrap + Tailnet endpoints (with external Tailnet fallback)
            if (remoteTailnetEndpoints.isNotEmpty()) {
                var embeddedProxy: TsnetProxyConfig? = null
                var tsnetError: Throwable? = null
                var nativeUnavailableReason: String? = null
                val tn = parsed.tailnetBootstrap
                val controller = tsnetController
                if (tn != null && controller != null) {
                    if (controller.isNativeAvailable()) {
                        progressMessage = "正在接入集群网络…"
                        try {
                            embeddedProxy = controller.startWithBootstrap(
                                tn = tn,
                                hostname = label.ifBlank { "starhive-android" },
                            )
                        } catch (t: Throwable) {
                            if (t is OutOfMemoryError) throw t
                            tsnetError = t
                        }
                    } else {
                        nativeUnavailableReason = controller.loadFailureReason()
                    }
                } else {
                    embeddedProxy = controller?.activeProxyConfig()
                }

                progressMessage = "正在提交配对请求…"
                val tailnetClient = CryptoUtils.getGoTlsProxiedOkHttpClient(
                    expectedSpkiPin = parsed.serverPin,
                    wsMode = false,
                    tlsProxyInfo = tsnetController?.ensureTlsProxy(),
                    useTsnetRoute = embeddedProxy != null,
                    fallbackProxyConfig = embeddedProxy,
                    connectTimeoutSec = 20L,
                )
                for (ep in remoteTailnetEndpoints) {
                    try {
                        return submitToEndpoint(
                            seq = seq,
                            ep = ep,
                            client = tailnetClient,
                            bodyJson = bodyJson,
                            sasCode = sasCode,
                            parsed = parsed,
                            webHints = webHints,
                            proxyConfig = embeddedProxy,
                        )
                    } catch (e: IllegalArgumentException) {
                        throw e
                    } catch (e: Exception) {
                        if (tailnetFailure == null) tailnetFailure = ep to e
                        lastError = e
                    }
                }
                if (tsnetError != null) {
                    val rawTsnetMsg = tsnetError.message?.trim().orEmpty()
                    val errMsg = when {
                        rawTsnetMsg.isEmpty() -> "内嵌安全网络接入失败，请检查网络连接后重试"
                        containsCjk(rawTsnetMsg) -> rawTsnetMsg
                        else -> "内嵌安全网络接入失败：${ReflectionTsnetNativeBridge.formatSanitizedFailure(tsnetError)}"
                    }
                    synchronized(pollLock) {
                        if (pairSeq.get() == seq) {
                            state = DesktopPairingState.Failed(errMsg)
                        }
                    }
                    throw PairingNetworkException(errMsg, tsnetError)
                }
                if (tn != null && controller != null && !controller.isNativeAvailable()) {
                    val reasonSuffix = nativeUnavailableReason?.takeIf { it.isNotBlank() }?.let { "（$it）" }.orEmpty()
                    val targetEp = tailnetFailure?.first ?: remoteTailnetEndpoints.first()
                    val errMsg = "内嵌安全网络引擎不可用$reasonSuffix，且无法直连配对节点 ${formatHost(targetEp.host)}:${targetEp.port}，请确认已开启外部 Tailscale 或更新客户端"
                    synchronized(pollLock) {
                        if (pairSeq.get() == seq) {
                            state = DesktopPairingState.Failed(errMsg)
                        }
                    }
                    throw PairingNetworkException(errMsg, tailnetFailure?.second ?: lanFailure?.second ?: lastError)
                }
            }

            val hasEmbedded = parsed.tailnetBootstrap != null && tsnetController?.isNativeAvailable() == true
            val primaryFailure = tailnetFailure ?: lanFailure
            val errMsg = primaryFailure?.let { (ep, cause) ->
                val detail = cause.message?.trim().orEmpty()
                if (cause is PairingNetworkException && detail.isNotEmpty() && containsCjk(detail)) {
                    detail
                } else {
                    TlsDiagnostics.formatPairingFailureMessage(ep, cause, hasEmbedded)
                }
            } ?: "无法连接到配对节点，请确认与电脑在同一局域网或网络连接正常"
            synchronized(pollLock) {
                if (pairSeq.get() == seq) {
                    state = DesktopPairingState.Failed(errMsg)
                }
            }
            throw PairingNetworkException(errMsg, primaryFailure?.second ?: lastError)
        } finally {
            progressMessage = null
        }
    }

    private fun buildWebHints(
        lanEndpoints: List<PairingEndpoint>,
        tailnetEndpoints: List<PairingEndpoint>,
        parsed: PairingTokenPayload,
    ): List<PairingWebHint> {
        val pin = parsed.webServerPin ?: parsed.serverPin
        val out = ArrayList<PairingWebHint>()
        for (ep in lanEndpoints) {
            val wp = ep.webPort ?: continue
            val isLan = !NetworkAddressClassifier.isTailnetIp(ep.host)
            out.add(PairingWebHint(host = ep.host, webPort = wp, webServerPin = pin, isLan = isLan))
        }
        for (ep in tailnetEndpoints) {
            val wp = ep.webPort ?: continue
            out.add(PairingWebHint(host = ep.host, webPort = wp, webServerPin = pin, isLan = false))
        }
        return out
    }

    private fun submitToEndpoint(
        seq: Int,
        ep: PairingEndpoint,
        client: okhttp3.OkHttpClient,
        bodyJson: JSONObject,
        sasCode: String,
        parsed: PairingTokenPayload,
        webHints: List<PairingWebHint>,
        proxyConfig: TsnetProxyConfig?,
    ): DesktopPairingState {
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
                schedulePolling(
                    seq = seq,
                    endpoint = ep,
                    serverPin = parsed.serverPin,
                    requestId = requestId,
                    pollToken = pollToken,
                    workspaceId = parsed.workspaceId,
                    webHints = webHints,
                    proxyConfig = proxyConfig,
                )
            }
            return nextState
        }
    }

    fun cancelPairing() {
        synchronized(pollLock) {
            pairSeq.incrementAndGet()
            cancelPollOnlyLocked()
            progressMessage = null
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
        tsnetWarmupExecutor.shutdownNow()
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
        proxyConfig: TsnetProxyConfig?,
    ) {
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
                val activeProxy = if (proxyConfig != null) {
                    tsnetController?.activeProxyConfig() ?: proxyConfig
                } else {
                    null
                }
                val client = CryptoUtils.getGoTlsProxiedOkHttpClient(
                    expectedSpkiPin = serverPin,
                    wsMode = false,
                    tlsProxyInfo = tsnetController?.ensureTlsProxy(),
                    useTsnetRoute = activeProxy != null,
                    fallbackProxyConfig = activeProxy,
                )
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
