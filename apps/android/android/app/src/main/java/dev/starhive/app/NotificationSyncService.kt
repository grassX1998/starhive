package dev.starhive.app

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Opt-in `remoteMessaging` Foreground Service maintaining a single lightweight native OkHttp
 * `/ws/ui?features=bot.v1` connection (no WebView) to deliver new high-priority Bot confirmations
 * and pending decisions while the app is backgrounded, and auto-cancel resolved notifications.
 */
class NotificationSyncService : Service() {
    companion object {
        private const val ACTION_START = "dev.starhive.app.action.START_BG_SYNC"
        private const val ACTION_STOP = "dev.starhive.app.action.STOP_BG_SYNC"
        private const val TSNET_WAIT_MS = 8_000L
        private const val BACKOFF_BASE_MS = 2_000L
        private const val BACKOFF_MAX_MS = 60_000L
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        private val serviceRunning = AtomicBoolean(false)

        fun isRunning(): Boolean = serviceRunning.get()

        fun start(context: Context): Boolean = runCatching {
            ContextCompat.startForegroundService(
                context,
                Intent(context, NotificationSyncService::class.java).setAction(ACTION_START),
            )
            true
        }.getOrDefault(false)

        fun stop(context: Context) {
            runCatching {
                context.stopService(Intent(context, NotificationSyncService::class.java).setAction(ACTION_STOP))
            }
        }

        /** Reconciles the running state of [NotificationSyncService] with current settings & pairing. */
        fun syncWithSettings(context: Context): Boolean {
            val app = runCatching { StarhiveApplication.from(context) }.getOrNull() ?: return false
            return if (app.dedupeStore.getSettings().backgroundSyncEnabled && app.vault.isPaired()) {
                start(context)
            } else {
                stop(context)
                false
            }
        }

        internal fun buildWsPathWithFeatures(): String = "/ws/ui?features=bot.v1"

        internal fun computeBackoffMs(attempt: Int): Long {
            val shift = (attempt - 1).coerceIn(0, 6)
            return (BACKOFF_BASE_MS shl shift).coerceAtMost(BACKOFF_MAX_MS)
        }

        /**
         * Mirrors `@starhive/protocol`'s `isHighPriorityTaskConfirmation` (4A policy):
         * - `plan_approval` carrying an explicit `severity` is high-priority only for `high` / `critical`;
         * - All other categories or un-scored `plan_approval` remain high-priority.
         */
        internal fun isHighPriorityConfirmation(category: String, severity: String?): Boolean {
            val cleanCat = category.trim()
            val cleanSev = severity?.trim()?.takeIf { it.isNotEmpty() }
            if (cleanCat == "plan_approval" && cleanSev != null) {
                return cleanSev == "high" || cleanSev == "critical"
            }
            return true
        }

        internal fun buildConfirmationNotificationId(
            botId: String,
            chatId: String,
            reportSeq: Int?,
            createdAt: String,
        ): String = "confirm:$botId:$chatId:${reportSeq?.takeIf { it > 0 }?.toString() ?: createdAt}"

        internal fun buildDecisionNotificationId(botId: String, chatId: String, requestId: String): String =
            "decision:$botId:$chatId:$requestId"

        internal fun parseBoardNotifications(
            botId: String,
            botLabel: String,
            boardObj: JSONObject,
        ): List<LocalNotificationHelper.AttentionPayload> {
            val out = ArrayList<LocalNotificationHelper.AttentionPayload>()
            val seen = HashSet<String>()

            val confirmations = boardObj.optJSONArray("pendingTaskConfirmations")
            if (confirmations != null) {
                for (i in 0 until confirmations.length()) {
                    val item = confirmations.optJSONObject(i) ?: continue
                    if (item.optString("state") != "pending") continue
                    val category = item.optString("category")
                    val severity = if (item.has("severity") && !item.isNull("severity")) {
                        item.optString("severity")
                    } else {
                        null
                    }
                    if (!isHighPriorityConfirmation(category, severity)) continue
                    val taskRef = item.optJSONObject("taskRef") ?: continue
                    val chatId = taskRef.optString("chatId").trim()
                    if (chatId.isEmpty()) continue
                    val taskTitle = taskRef.optString("title").trim()
                    val summary = item.optString("summary").trim()
                    val reportSeq = item.optInt("reportSeq", 0).takeIf { it > 0 }
                    val createdAt = item.optString("createdAt").trim()
                    val confirmationId = item.optString("id").trim()
                    val id = buildConfirmationNotificationId(botId, chatId, reportSeq, createdAt)
                    if (!seen.add(id)) continue

                    val body = formatNotificationBody(taskTitle, summary, "有新的任务汇报待确认")
                    val target = JSONObject().apply {
                        put("kind", "bot")
                        put("botId", botId)
                        if (reportSeq != null) put("reportSeq", reportSeq)
                        if (confirmationId.isNotEmpty()) put("confirmationId", confirmationId)
                        put("chatId", chatId)
                    }
                    out.add(
                        LocalNotificationHelper.AttentionPayload(
                            id = id,
                            title = "待确认 · $botLabel",
                            body = body,
                            channelId = LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID,
                            targetJson = target.toString(),
                        ),
                    )
                }
            }

            val decisions = boardObj.optJSONArray("pendingDecisions")
            if (decisions != null) {
                for (i in 0 until decisions.length()) {
                    val item = decisions.optJSONObject(i) ?: continue
                    val chatId = item.optString("chatId").trim()
                    val requestId = item.optString("requestId").trim()
                    if (chatId.isEmpty() || requestId.isEmpty()) continue
                    val id = buildDecisionNotificationId(botId, chatId, requestId)
                    if (!seen.add(id)) continue

                    val kind = item.optString("kind").trim()
                    val taskTitle = item.optString("taskTitle").trim()
                    val summary = item.optString("summary").trim()
                    val titlePrefix = if (kind == "question") "待确认问题" else "待审批"
                    val body = formatNotificationBody(taskTitle, summary, "有新的决策请求待处理")
                    val target = JSONObject().apply {
                        put("kind", "bot")
                        put("botId", botId)
                        put("chatId", chatId)
                    }
                    out.add(
                        LocalNotificationHelper.AttentionPayload(
                            id = id,
                            title = "$titlePrefix · $botLabel",
                            body = body,
                            channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                            targetJson = target.toString(),
                        ),
                    )
                }
            }
            return out
        }

        private fun formatNotificationBody(taskTitle: String, summary: String, fallback: String): String {
            val combined = when {
                summary.isNotEmpty() && taskTitle.isNotEmpty() && !summary.startsWith(taskTitle) -> "$taskTitle：$summary"
                summary.isNotEmpty() -> summary
                taskTitle.isNotEmpty() -> taskTitle
                else -> fallback
            }
            return if (combined.length <= 160) combined else "${combined.substring(0, 159)}…"
        }
    }

    /**
     * Pure protocol state machine handling `/ws/ui` `bot.listSummaries`, `bot.rpc(get)`,
     * and `bot.event(state_board)` frames with baseline seeding and cross-device auto-cancel.
     */
    internal class SyncStateMachine(
        private val dedupeStore: ConfirmationDedupeStore,
        private val sendFrame: (String) -> Boolean,
        private val onNotify: (LocalNotificationHelper.AttentionPayload) -> Unit,
        private val onCancel: (String) -> Unit,
    ) {
        private val reqSeq = AtomicInteger(0)
        private val pendingRequests = ConcurrentHashMap<String, Pair<String, String>>() // reqId -> (kind, botId)
        private val botLabels = ConcurrentHashMap<String, String>()
        private val offlineBotIds = ConcurrentHashMap.newKeySet<String>()
        private val activeItemsByBot = ConcurrentHashMap<String, List<LocalNotificationHelper.AttentionPayload>>()
        private val pendingBaselineGets = ConcurrentHashMap.newKeySet<String>()

        @Volatile
        var baselineCompleted: Boolean = false
            private set

        fun onSocketOpened() {
            pendingRequests.clear()
            pendingBaselineGets.clear()
            activeItemsByBot.clear()
            baselineCompleted = false
            val reqId = "bg-sum-${reqSeq.incrementAndGet()}"
            pendingRequests[reqId] = "summaries" to ""
            val frame = JSONObject()
                .put("t", "req")
                .put("id", reqId)
                .put("op", "bot.listSummaries")
                .put("body", JSONObject())
            sendFrame(frame.toString())
        }

        fun onTextFrame(rawText: String) {
            val frame = runCatching { JSONObject(rawText) }.getOrNull() ?: return
            when (frame.optString("t")) {
                "res" -> handleResponse(frame)
                "evt" -> handleEvent(frame)
            }
        }

        private fun handleResponse(frame: JSONObject) {
            val reqId = frame.optString("id")
            val meta = pendingRequests.remove(reqId) ?: return
            val ok = frame.optBoolean("ok", false)
            val body = frame.optJSONObject("body")
            when (meta.first) {
                "summaries" -> {
                    if (!ok || body == null) {
                        baselineCompleted = true
                        return
                    }
                    handleSummariesResponse(body)
                }
                "get" -> {
                    val botId = meta.second
                    if (ok && body != null) {
                        val summaryTitle = body.optJSONObject("summary")?.optString("title")?.trim()
                        if (!summaryTitle.isNullOrEmpty()) botLabels[botId] = summaryTitle
                        val board = body.optJSONObject("board")
                        if (board != null) {
                            val label = botLabels[botId] ?: botId
                            activeItemsByBot[botId] = parseBoardNotifications(botId, label, board)
                        }
                    }
                    pendingBaselineGets.remove(botId)
                    if (pendingBaselineGets.isEmpty() && !baselineCompleted) {
                        finalizeBaseline()
                    }
                }
            }
        }

        private fun handleSummariesResponse(body: JSONObject) {
            offlineBotIds.clear()
            val offlineArr = body.optJSONArray("offlineBotIds")
            if (offlineArr != null) {
                for (i in 0 until offlineArr.length()) {
                    val id = offlineArr.optString(i, "").trim()
                    if (id.isNotEmpty()) offlineBotIds.add(id)
                }
            }
            val summaries = body.optJSONObject("summaries") ?: JSONObject()
            val toFetch = ArrayList<String>()
            val keys = summaries.keys()
            while (keys.hasNext()) {
                val botId = keys.next()
                val sum = summaries.optJSONObject(botId) ?: continue
                val title = sum.optString("title").trim()
                if (title.isNotEmpty()) botLabels[botId] = title
                if (botId in offlineBotIds) continue
                val unconfirmed = sum.optInt("unconfirmedTasksCount", 0)
                val decisions = sum.optInt("pendingDecisionsCount", 0)
                if (unconfirmed > 0 || decisions > 0) {
                    toFetch.add(botId)
                } else {
                    activeItemsByBot[botId] = emptyList()
                }
            }
            if (toFetch.isEmpty()) {
                finalizeBaseline()
                return
            }
            pendingBaselineGets.clear()
            pendingBaselineGets.addAll(toFetch)
            for (botId in toFetch) {
                val reqId = "bg-get-${reqSeq.incrementAndGet()}"
                pendingRequests[reqId] = "get" to botId
                val req = JSONObject()
                    .put("t", "req")
                    .put("id", reqId)
                    .put("op", "bot.rpc")
                    .put("body", JSONObject().put("botId", botId).put("action", "get"))
                if (!sendFrame(req.toString())) {
                    pendingRequests.remove(reqId)
                    pendingBaselineGets.remove(botId)
                }
            }
            if (pendingBaselineGets.isEmpty() && !baselineCompleted) {
                finalizeBaseline()
            }
        }

        private fun handleEvent(frame: JSONObject) {
            if (frame.optString("op") != "bot.event") return
            val body = frame.optJSONObject("body") ?: return
            val botId = body.optString("botId").trim()
            if (botId.isEmpty() || botId in offlineBotIds) return
            val ev = body.optJSONObject("event") ?: return
            when (ev.optString("type")) {
                "summary_updated" -> {
                    val title = ev.optJSONObject("summary")?.optString("title")?.trim()
                    if (!title.isNullOrEmpty()) botLabels[botId] = title
                }
                "state_board" -> {
                    val board = ev.optJSONObject("board") ?: return
                    val label = botLabels[botId] ?: botId
                    activeItemsByBot[botId] = parseBoardNotifications(botId, label, board)
                    if (!baselineCompleted) return
                    reconcileAll(isBaseline = false)
                }
            }
        }

        private fun finalizeBaseline() {
            baselineCompleted = true
            reconcileAll(isBaseline = true)
        }

        private fun reconcileAll(isBaseline: Boolean) {
            val allActive = ArrayList<LocalNotificationHelper.AttentionPayload>()
            for ((botId, list) in activeItemsByBot.entries) {
                if (botId in offlineBotIds) continue
                allActive.addAll(list)
            }
            val res = dedupeStore.reconcileActiveSet(allActive, isBaseline = isBaseline) { it.id }
            for (cancelId in res.toCancel) {
                onCancel(cancelId)
            }
            if (!isBaseline) {
                for (payload in res.toNotify) {
                    onNotify(payload)
                }
            }
        }
    }

    private val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "starhive-bg-sync").apply { isDaemon = true }
    }
    private val stopped = AtomicBoolean(false)
    private val reconnectAttempt = AtomicInteger(0)
    private val activeWs = AtomicReference<WebSocket?>(null)
    private val scheduledReconnect = AtomicReference<ScheduledFuture<*>?>(null)
    private val upstreamCookies = ConcurrentHashMap<String, String>()
    private var activeNode: UpstreamNodeEndpoint? = null
    private lateinit var app: StarhiveApplication
    private lateinit var stateMachine: SyncStateMachine
    private val networkListener: () -> Unit = {
        if (!stopped.get() && activeWs.get() == null) {
            reconnectAttempt.set(0)
            scheduleConnect(delayMs = 300L)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        app = StarhiveApplication.from(this)
        stateMachine = SyncStateMachine(
            dedupeStore = app.dedupeStore,
            sendFrame = { text -> activeWs.get()?.send(text) == true },
            onNotify = { payload -> handleBackgroundNotify(payload) },
            onCancel = { cancelId ->
                LocalNotificationHelper.cancelAttentionNotification(applicationContext, cancelId)
            },
        )
        app.addNetworkAvailableListener(networkListener)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP ||
            !app.dedupeStore.getSettings().backgroundSyncEnabled ||
            !app.vault.isPaired()
        ) {
            stopSelf()
            return START_NOT_STICKY
        }

        val notification = LocalNotificationHelper.buildForegroundServiceNotification(
            applicationContext,
            "正在连接集群以接收实时提醒…",
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ServiceCompat.startForeground(
                this,
                LocalNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING,
            )
        } else {
            startForeground(LocalNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID, notification)
        }
        serviceRunning.set(true)
        stopped.set(false)

        if (activeWs.get() == null) {
            app.tsnetController.ensureStartedFromVaultAsync()
            scheduleConnect(delayMs = 0L)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopped.set(true)
        serviceRunning.set(false)
        app.removeNetworkAvailableListener(networkListener)
        scheduledReconnect.getAndSet(null)?.cancel(false)
        activeWs.getAndSet(null)?.close(1000, "service_stopped")
        scheduler.shutdownNow()
        super.onDestroy()
    }

    private fun handleBackgroundNotify(payload: LocalNotificationHelper.AttentionPayload) {
        if (app.isAppInForeground()) return
        if (!app.dedupeStore.isChannelEnabledByUser(payload.channelId)) return
        if (LocalNotificationHelper.postAttentionNotification(applicationContext, payload)) {
            app.dedupeStore.markPosted(payload.id)
        }
    }

    private fun updateForegroundStatus(statusText: String) {
        if (stopped.get() || !serviceRunning.get()) return
        runCatching {
            val n = LocalNotificationHelper.buildForegroundServiceNotification(applicationContext, statusText)
            NotificationManagerCompat.from(applicationContext)
                .notify(LocalNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID, n)
        }
    }

    private fun scheduleConnect(delayMs: Long) {
        if (stopped.get()) return
        scheduledReconnect.getAndSet(null)?.cancel(false)
        val future = runCatching {
            scheduler.schedule({ connectLoopOnce() }, delayMs.coerceAtLeast(0L), TimeUnit.MILLISECONDS)
        }.getOrNull()
        scheduledReconnect.set(future)
    }

    private fun connectLoopOnce() {
        if (stopped.get()) return
        if (!app.vault.isPaired() || !app.dedupeStore.getSettings().backgroundSyncEnabled) {
            stopSelf()
            return
        }
        if (activeWs.get() != null) return

        val candidates = LocalProxyServer.orderCandidateNodes(app.vault.listOnlineWebNodes(), activeNode)
        if (candidates.isEmpty()) {
            scheduleBackoffReconnect("等待集群节点上线…")
            return
        }

        var revokedReason: String? = null
        for (node in candidates) {
            if (stopped.get()) return
            try {
                val cookie = ensureUpstreamCookie(node)
                val client = resolveClientForNode(node, wsMode = true)
                val hostFormatted = formatHost(node.host)
                val origin = "https://$hostFormatted:${node.webPort}"
                val wsUrl = "wss://$hostFormatted:${node.webPort}${buildWsPathWithFeatures()}"
                val req = Request.Builder()
                    .url(wsUrl)
                    .header("Origin", origin)
                    .header("Cookie", "starhive_session=$cookie")
                    .build()

                val opened = AtomicBoolean(false)
                val ws = client.newWebSocket(
                    req,
                    object : WebSocketListener() {
                        override fun onOpen(webSocket: WebSocket, response: Response) {
                            opened.set(true)
                            activeNode = node
                            reconnectAttempt.set(0)
                            updateForegroundStatus("已连接 ${node.label} · 实时监听中")
                            stateMachine.onSocketOpened()
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            stateMachine.onTextFrame(text)
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            activeWs.compareAndSet(webSocket, null)
                            if (LoopbackWsBridge.isRevocationClose(code, reason)) {
                                handleDeviceRevoked()
                                return
                            }
                            if (code == 4001) upstreamCookies.remove(node.deviceId)
                            if (!stopped.get()) scheduleBackoffReconnect("连接已断开，准备重连…")
                        }

                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                            activeWs.compareAndSet(webSocket, null)
                            if (response?.code == 401) upstreamCookies.remove(node.deviceId)
                            if (!stopped.get()) {
                                val label = if (opened.get()) "连接中断，准备重连…" else "节点暂不可达，准备重连…"
                                scheduleBackoffReconnect(label)
                            }
                        }
                    },
                )
                activeWs.set(ws)
                return
            } catch (revoked: DeviceRevokedException) {
                revokedReason = revoked.message ?: "device_revoked"
                if (activeNode?.deviceId == node.deviceId) activeNode = null
            } catch (_: Exception) {
                if (activeNode?.deviceId == node.deviceId) activeNode = null
            }
        }

        if (revokedReason != null) {
            handleDeviceRevoked()
            return
        }
        scheduleBackoffReconnect("集群暂不可达，退避重试中…")
    }

    private fun scheduleBackoffReconnect(statusText: String) {
        if (stopped.get()) return
        val attempt = reconnectAttempt.incrementAndGet()
        val delayMs = computeBackoffMs(attempt)
        updateForegroundStatus(statusText)
        scheduleConnect(delayMs)
    }

    private fun handleDeviceRevoked() {
        upstreamCookies.clear()
        activeNode = null
        runCatching { app.tsnetController.stopAndWipeState() }
        runCatching { app.vault.wipeAllIdentityAndWorkspace() }
        runCatching { app.dedupeStore.clearAll() }
        stopSelf()
    }

    private fun resolveClientForNode(node: UpstreamNodeEndpoint, wsMode: Boolean): OkHttpClient {
        val tlsProxyInfo = app.tsnetController.ensureTlsProxy()
        if (NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)) {
            return CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = node.spkiPin,
                wsMode = wsMode,
                tlsProxyInfo = tlsProxyInfo,
                useTsnetRoute = false,
                fallbackProxyConfig = null,
                connectTimeoutSec = 5L,
            )
        }
        val proxyConfig = app.tsnetController.activeProxyConfig()
            ?: app.tsnetController.awaitReadyIfStarting(TSNET_WAIT_MS)
        return CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = node.spkiPin,
            wsMode = wsMode,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
        )
    }

    private fun ensureUpstreamCookie(node: UpstreamNodeEndpoint): String {
        upstreamCookies[node.deviceId]?.let { return it }
        val wsId = app.vault.getWorkspaceId() ?: throw IllegalStateException("unpaired")
        val deviceId = app.vault.getDeviceId()
        val client = resolveClientForNode(node, wsMode = false)
        val baseUrl = "https://${formatHost(node.host)}:${node.webPort}"

        val chReq = Request.Builder()
            .url("$baseUrl/api/login/device/challenge")
            .header("Origin", baseUrl)
            .post(JSONObject().put("deviceId", deviceId).toString().toRequestBody(JSON_MEDIA))
            .build()
        val (challengeId, nonce) = client.newCall(chReq).execute().use { res ->
            val body = res.body?.string().orEmpty()
            if ((res.code == 401 || res.code == 403) && LocalProxyServer.isRevocationResponse(body)) {
                throw DeviceRevokedException("device_revoked")
            }
            if (!res.isSuccessful) throw IllegalStateException("challenge failed (${res.code})")
            val obj = JSONObject(body)
            require(obj.getString("workspaceId") == wsId) { "upstream workspaceId mismatch" }
            obj.getString("challengeId") to obj.getString("nonce")
        }

        val signature = app.vault.signWebLoginChallenge(wsId, nonce)
        val verifyReq = Request.Builder()
            .url("$baseUrl/api/login/device/verify")
            .header("Origin", baseUrl)
            .post(
                JSONObject()
                    .put("challengeId", challengeId)
                    .put("deviceId", deviceId)
                    .put("signature", signature)
                    .toString()
                    .toRequestBody(JSON_MEDIA),
            )
            .build()
        return client.newCall(verifyReq).execute().use { res ->
            val body = res.body?.string().orEmpty()
            if ((res.code == 401 || res.code == 403) && LocalProxyServer.isRevocationResponse(body)) {
                throw DeviceRevokedException("device_revoked")
            }
            if (!res.isSuccessful) throw IllegalStateException("device verify failed (${res.code})")
            val cookie = LoopbackHttpIo.extractCookieValue(res.headers("Set-Cookie"), "starhive_session")
                ?: throw IllegalStateException("missing starhive_session cookie")
            upstreamCookies[node.deviceId] = cookie
            cookie
        }
    }

    private fun formatHost(host: String): String =
        if (host.contains(':') && !host.startsWith('[')) "[$host]" else host

    private class DeviceRevokedException(msg: String) : Exception(msg)
}
