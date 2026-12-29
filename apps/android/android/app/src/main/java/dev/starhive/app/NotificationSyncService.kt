package dev.starhive.app

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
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
 * `remoteMessaging` Foreground Service maintaining a single lightweight native OkHttp
 * `/ws/ui?features=bot.v1,chat.v2&mode=bg` connection (no WebView) driven by [NotificationSyncStateMachine]
 * (`bot.listSummaries`, `state_board`, `device.status`, `chats.changed`, and `/api/workspace/status`)
 * to deliver high-priority notifications while backgrounded and auto-cancel resolved items.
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

        /** Reconciles both [NotificationSyncService] and [NotificationWatchdogWorker] with settings & pairing. */
        fun syncWithSettings(context: Context): Boolean {
            val app = runCatching { StarhiveApplication.from(context) }.getOrNull() ?: return false
            val enabled = app.dedupeStore.getSettings().backgroundSyncEnabled &&
                app.vault.isPaired() &&
                app.powerModeController.shouldPrewarmForegroundServiceInL2()
            NotificationWatchdogWorker.syncWithSettings(context)
            return if (enabled) {
                start(context)
            } else {
                stop(context)
                false
            }
        }

        /**
         * Decides how `onEnterL1` should handle `NotificationSyncService` without violating
         * Android 12+ background `startForegroundService()` restrictions.
         */
        internal fun evaluateL1FgsAction(
            isServiceRunning: Boolean,
            isAppInForeground: Boolean,
        ): L1KeepAliveOutcome {
            if (isServiceRunning) return L1KeepAliveOutcome.ALREADY_RUNNING
            if (isAppInForeground) return L1KeepAliveOutcome.STARTED_IN_FOREGROUND
            return L1KeepAliveOutcome.BLOCKED_IN_BACKGROUND
        }

        internal fun buildWsPathWithFeatures(): String = "/ws/ui?features=bot.v1,chat.v2&mode=bg"

        internal fun evaluateConnectPrecondition(
            isStopped: Boolean,
            isPaired: Boolean,
            backgroundSyncEnabled: Boolean,
            hasActiveSocket: Boolean,
            hasValidatedNetwork: Boolean,
        ): ConnectPrecondition {
            if (isStopped) return ConnectPrecondition.SKIP_ALREADY_CONNECTED
            if (!isPaired || !backgroundSyncEnabled) return ConnectPrecondition.STOP_SERVICE
            if (hasActiveSocket) return ConnectPrecondition.SKIP_ALREADY_CONNECTED
            if (!hasValidatedNetwork) return ConnectPrecondition.SUSPEND_OFFLINE
            return ConnectPrecondition.PROCEED
        }

        internal fun hasValidatedNetwork(context: Context): Boolean {
            val cm = context.getSystemService(ConnectivityManager::class.java) ?: return false
            val active = cm.activeNetwork ?: return false
            val caps = runCatching { cm.getNetworkCapabilities(active) }.getOrNull() ?: return false
            return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
        }

        internal fun shouldForceReconnectOnNetworkChange(
            isStopped: Boolean,
            hasActiveSocket: Boolean,
            isSubstantiveChange: Boolean,
        ): Boolean = !isStopped && hasActiveSocket && isSubstantiveChange

        internal fun computeBackoffMs(attempt: Int): Long {
            val shift = (attempt - 1).coerceIn(0, 6)
            return (BACKOFF_BASE_MS shl shift).coerceAtMost(BACKOFF_MAX_MS)
        }

        internal fun isHighPriorityConfirmation(category: String, severity: String?): Boolean =
            NotificationAttentionParser.isHighPriorityConfirmation(category, severity)

        internal fun buildConfirmationNotificationId(
            botId: String,
            chatId: String,
            reportSeq: Int?,
            createdAt: String,
        ): String = NotificationAttentionParser.buildConfirmationNotificationId(botId, chatId, reportSeq, createdAt)

        internal fun buildDecisionNotificationId(botId: String, chatId: String, requestId: String): String =
            NotificationAttentionParser.buildDecisionNotificationId(botId, chatId, requestId)

        internal fun parseBoardNotifications(
            botId: String,
            botLabel: String,
            boardObj: JSONObject,
        ): List<LocalNotificationHelper.AttentionPayload> =
            NotificationAttentionParser.parseBoardNotifications(botId, botLabel, boardObj)

        /**
         * Arbitrates background notification delivery without premature `seenKeys` mutation:
         * - Drops silently when app is in foreground or channel disabled WITHOUT writing `seenKeys`
         *   so foreground WebView `notifyAttention` is never blocked by a dedupe race deadlock.
         * - Records `seenKeys` + `activePostedIds` via [ConfirmationDedupeStore.markPosted] ONLY
         *   after [postNotification] succeeds.
         */
        internal fun deliverBackgroundNotification(
            payload: LocalNotificationHelper.AttentionPayload,
            isAppInForeground: Boolean,
            dedupeStore: ConfirmationDedupeStore,
            postNotification: (LocalNotificationHelper.AttentionPayload) -> Boolean,
        ): Boolean {
            if (isAppInForeground) return false
            if (!dedupeStore.isChannelEnabledByUser(payload.channelId)) return false
            if (dedupeStore.hasSeen(payload.id)) return false
            val posted = postNotification(payload)
            if (posted) {
                dedupeStore.markPosted(payload.id)
            }
            return posted
        }
    }

    internal enum class L1KeepAliveOutcome {
        ALREADY_RUNNING,
        STARTED_IN_FOREGROUND,
        BLOCKED_IN_BACKGROUND,
    }

    internal enum class ConnectPrecondition {
        PROCEED,
        STOP_SERVICE,
        SKIP_ALREADY_CONNECTED,
        SUSPEND_OFFLINE,
    }

    internal class SyncStateMachine(
        dedupeStore: ConfirmationDedupeStore,
        sendFrame: (String) -> Boolean,
        onNotify: (LocalNotificationHelper.AttentionPayload) -> Unit,
        onCancel: (String) -> Unit,
        subscribeDevicesOnOpen: Boolean = false,
        onRunningTasksCountChanged: (Int) -> Unit = {},
    ) : NotificationSyncStateMachine(
        dedupeStore = dedupeStore,
        sendFrame = sendFrame,
        onNotify = onNotify,
        onCancel = onCancel,
        subscribeDevicesOnOpen = subscribeDevicesOnOpen,
        onRunningTasksCountChanged = onRunningTasksCountChanged,
    )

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
    private val substantiveNetworkChangeListener: () -> Unit = {
        val currentWs = activeWs.get()
        if (shouldForceReconnectOnNetworkChange(stopped.get(), currentWs != null, isSubstantiveChange = true)) {
            if (activeWs.compareAndSet(currentWs, null)) {
                runCatching { currentWs?.cancel() }
            }
            NotificationDiagnostics.markDisconnected("network_changed")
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
            subscribeDevicesOnOpen = true,
            onRunningTasksCountChanged = { count ->
                app.powerModeController.onRunningTasksCountChanged(count)
            },
        )
        app.addNetworkAvailableListener(networkListener)
        app.addNetworkSubstantiveChangeListener(substantiveNetworkChangeListener)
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
            app.ensureNetworkReadyPreferringLan()
            scheduleConnect(delayMs = 0L)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        stopped.set(true)
        serviceRunning.set(false)
        NotificationDiagnostics.markDisconnected()
        app.removeNetworkAvailableListener(networkListener)
        app.removeNetworkSubstantiveChangeListener(substantiveNetworkChangeListener)
        scheduledReconnect.getAndSet(null)?.cancel(false)
        activeWs.getAndSet(null)?.close(1000, "service_stopped")
        scheduler.shutdownNow()
        super.onDestroy()
    }

    private fun handleBackgroundNotify(payload: LocalNotificationHelper.AttentionPayload) {
        deliverBackgroundNotification(
            payload = payload,
            isAppInForeground = app.isAppInForeground(),
            dedupeStore = app.dedupeStore,
            postNotification = { p -> LocalNotificationHelper.postAttentionNotification(applicationContext, p) },
        )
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

    private fun fetchWorkspaceStatusAsync(node: UpstreamNodeEndpoint) {
        if (stopped.get()) return
        runCatching {
            scheduler.execute {
                if (stopped.get()) return@execute
                runCatching {
                    val cookie = ensureUpstreamCookie(node)
                    val client = resolveClientForNode(node, wsMode = false)
                    val baseUrl = "https://${formatHost(node.host)}:${node.webPort}"
                    val req = Request.Builder()
                        .url("$baseUrl/api/workspace/status")
                        .header("Origin", baseUrl)
                        .header("Cookie", "starhive_session=$cookie")
                        .get()
                        .build()
                    client.newCall(req).execute().use { res ->
                        if (res.isSuccessful) {
                            val body = res.body?.string().orEmpty()
                            if (body.isNotBlank()) {
                                stateMachine.onWorkspaceStatus(JSONObject(body))
                            }
                        }
                    }
                }
            }
        }
    }

    private fun suspendUntilNetworkAvailable() {
        scheduledReconnect.getAndSet(null)?.cancel(false)
        NotificationDiagnostics.markOffline()
        updateForegroundStatus("无可用网络，等待网络恢复…")
    }

    private fun connectLoopOnce() {
        when (
            evaluateConnectPrecondition(
                isStopped = stopped.get(),
                isPaired = app.vault.isPaired(),
                backgroundSyncEnabled = app.dedupeStore.getSettings().backgroundSyncEnabled,
                hasActiveSocket = activeWs.get() != null,
                hasValidatedNetwork = hasValidatedNetwork(applicationContext),
            )
        ) {
            ConnectPrecondition.STOP_SERVICE -> {
                stopSelf()
                return
            }
            ConnectPrecondition.SKIP_ALREADY_CONNECTED -> return
            ConnectPrecondition.SUSPEND_OFFLINE -> {
                suspendUntilNetworkAvailable()
                return
            }
            ConnectPrecondition.PROCEED -> Unit
        }

        val candidates = LocalProxyServer.orderCandidateNodes(app.vault.listOnlineWebNodes(), activeNode)
        if (candidates.isEmpty()) {
            NotificationDiagnostics.markDisconnected("no_online_nodes")
            scheduleBackoffReconnect("等待集群节点上线…")
            return
        }

        val pingIntervalSec = CryptoUtils.resolveBgWsPingIntervalSec(app.isCellularNetworkActive())
        NotificationDiagnostics.markConnecting(pingIntervalSec)

        var revokedReason: String? = null
        var lastError: String? = null
        for (node in candidates) {
            if (stopped.get()) return
            try {
                val cookie = ensureUpstreamCookie(node)
                val client = resolveClientForNode(node, wsMode = true, pingIntervalSec = pingIntervalSec)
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
                            NotificationDiagnostics.markConnected(node.label, pingIntervalSec)
                            updateForegroundStatus("已连接 ${node.label} · 实时监听中")
                            stateMachine.onSocketOpened()
                            fetchWorkspaceStatusAsync(node)
                        }

                        override fun onMessage(webSocket: WebSocket, text: String) {
                            NotificationDiagnostics.markSynced()
                            stateMachine.onTextFrame(text)
                        }

                        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                            activeWs.compareAndSet(webSocket, null)
                            if (LoopbackWsBridge.isRevocationClose(code, reason)) {
                                handleDeviceRevoked()
                                return
                            }
                            if (code == 4001) upstreamCookies.remove(node.deviceId)
                            NotificationDiagnostics.markDisconnected("ws_closed_$code")
                            if (!stopped.get()) scheduleBackoffReconnect("连接已断开，准备重连…")
                        }

                        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                            activeWs.compareAndSet(webSocket, null)
                            if (response?.code == 401) upstreamCookies.remove(node.deviceId)
                            val errDesc = if (response != null) {
                                "http_${response.code}: ${NotificationDiagnostics.summarizeException(t)}"
                            } else {
                                NotificationDiagnostics.summarizeException(t)
                            }
                            NotificationDiagnostics.markDisconnected(errDesc)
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
            } catch (e: Exception) {
                lastError = NotificationDiagnostics.summarizeException(e)
                if (activeNode?.deviceId == node.deviceId) activeNode = null
            }
        }

        if (revokedReason != null) {
            handleDeviceRevoked()
            return
        }
        NotificationDiagnostics.markDisconnected(lastError ?: "cluster_unreachable")
        scheduleBackoffReconnect("集群暂不可达，退避重试中…")
    }

    private fun scheduleBackoffReconnect(statusText: String) {
        if (stopped.get()) return
        if (!hasValidatedNetwork(applicationContext)) {
            suspendUntilNetworkAvailable()
            return
        }
        val attempt = reconnectAttempt.incrementAndGet()
        val delayMs = computeBackoffMs(attempt)
        updateForegroundStatus(statusText)
        scheduleConnect(delayMs)
    }

    private fun handleDeviceRevoked() {
        runCatching { app.fcmPushRegistrar.unregisterOnLogoutOrRevocation(app) }
        upstreamCookies.clear()
        activeNode = null
        NotificationWatchdogWorker.cancel(applicationContext)
        runCatching { app.tsnetController.stopAndWipeState() }
        runCatching { app.vault.wipeAllIdentityAndWorkspace() }
        runCatching { app.dedupeStore.clearAll() }
        runCatching { app.powerModeController.clearAll() }
        stopSelf()
    }

    private fun resolveClientForNode(
        node: UpstreamNodeEndpoint,
        wsMode: Boolean,
        pingIntervalSec: Long = CryptoUtils.resolveBgWsPingIntervalSec(app.isCellularNetworkActive()),
    ): OkHttpClient {
        val tlsProxyInfo = app.tsnetController.ensureTlsProxy()
        if (NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)) {
            return CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = node.spkiPin,
                wsMode = wsMode,
                tlsProxyInfo = tlsProxyInfo,
                useTsnetRoute = false,
                fallbackProxyConfig = null,
                connectTimeoutSec = 5L,
                wsPingIntervalSec = pingIntervalSec,
            )
        }
        val proxyConfig = app.tsnetController.activeProxyConfig()
            ?: app.tsnetController.ensureStartedOnDemandForTailnet(TSNET_WAIT_MS)
        return CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = node.spkiPin,
            wsMode = wsMode,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
            wsPingIntervalSec = pingIntervalSec,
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
