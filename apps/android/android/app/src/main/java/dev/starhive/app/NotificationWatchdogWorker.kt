package dev.starhive.app

import android.content.Context
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Periodic WorkManager watchdog (15-minute minimum interval) providing:
 * 1. L1/Realtime OEM kill-recovery for [NotificationSyncService];
 * 2. L0 Deep-Sleep Burst Short-Poll: probes LAN first (<1.5s) to skip Go `tsnet`, or temporarily
 *    starts `tsnet` (10s timeout) to reconcile `bot.listSummaries` & `/api/workspace/status` and
 *    immediately calls `tsnetController.hibernate()` afterwards to return to zero-CPU deep sleep.
 */
class NotificationWatchdogWorker(
    appContext: Context,
    params: WorkerParameters,
) : Worker(appContext, params) {
    internal data class L0BurstPollResult(
        val usedLanBypass: Boolean,
        val startedTemporaryTsnet: Boolean,
        val hibernatedAfterPoll: Boolean,
        val reconciled: Boolean,
    )

    companion object {
        const val UNIQUE_WORK_NAME = "starhive_notification_watchdog"
        const val REPEAT_INTERVAL_MINUTES = 15L
        const val L0_BURST_TSNET_TIMEOUT_MS = 10_000L
        private const val L0_BURST_WS_SYNC_TIMEOUT_MS = 8_000L
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        fun schedule(context: Context) {
            runCatching {
                val constraints = Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
                val request = PeriodicWorkRequestBuilder<NotificationWatchdogWorker>(
                    REPEAT_INTERVAL_MINUTES,
                    TimeUnit.MINUTES,
                )
                    .setConstraints(constraints)
                    .build()
                WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                    UNIQUE_WORK_NAME,
                    ExistingPeriodicWorkPolicy.KEEP,
                    request,
                )
            }
        }

        fun cancel(context: Context) {
            runCatching {
                WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_WORK_NAME)
            }
        }

        fun syncWithSettings(context: Context): Boolean {
            val app = runCatching { StarhiveApplication.from(context) }.getOrNull() ?: return false
            val enabled = app.vault.isPaired() && app.dedupeStore.getSettings().backgroundSyncEnabled
            if (enabled) {
                schedule(context)
            } else {
                cancel(context)
            }
            return enabled
        }

        /**
         * Pure JVM-testable L0 Burst Short-Poll coordinator:
         * - Checks if a LAN node is reachable first; if so, runs [performPoll] directly without
         *   starting `tsnet`;
         * - Otherwise starts temporary `tsnet` via [startTemporaryTsnet] (10s timeout), runs
         *   [performPoll], and unconditionally invokes [hibernateTsnet] in `finally` unless the
         *   app returned to foreground in the meantime.
         */
        internal fun runL0BurstPoll(
            nodes: List<UpstreamNodeEndpoint>,
            isCellularNetwork: Boolean,
            probeLan: (List<UpstreamNodeEndpoint>) -> UpstreamNodeEndpoint?,
            startTemporaryTsnet: (timeoutMs: Long) -> Boolean,
            performPoll: (lanNode: UpstreamNodeEndpoint?) -> Boolean,
            isStillInBackgroundL0: () -> Boolean,
            hibernateTsnet: () -> Unit,
            tsnetTimeoutMs: Long = L0_BURST_TSNET_TIMEOUT_MS,
        ): L0BurstPollResult {
            val reachableLan = if (!isCellularNetwork) runCatching { probeLan(nodes) }.getOrNull() else null
            if (reachableLan != null) {
                val ok = runCatching { performPoll(reachableLan) }.getOrDefault(false)
                var hibernated = false
                if (isStillInBackgroundL0()) {
                    runCatching { hibernateTsnet() }
                    hibernated = true
                }
                return L0BurstPollResult(
                    usedLanBypass = true,
                    startedTemporaryTsnet = false,
                    hibernatedAfterPoll = hibernated,
                    reconciled = ok,
                )
            }

            val tsnetReady = runCatching { startTemporaryTsnet(tsnetTimeoutMs) }.getOrDefault(false)
            var reconciled = false
            var hibernated = false
            try {
                if (tsnetReady) {
                    reconciled = runCatching { performPoll(null) }.getOrDefault(false)
                }
            } finally {
                if (isStillInBackgroundL0()) {
                    runCatching { hibernateTsnet() }
                    hibernated = true
                }
            }
            return L0BurstPollResult(
                usedLanBypass = false,
                startedTemporaryTsnet = tsnetReady,
                hibernatedAfterPoll = hibernated,
                reconciled = reconciled,
            )
        }

        /**
         * Pure JVM-testable reconciliation helper used by the watchdog's short-polling fallback.
         */
        internal fun reconcilePolledPayloads(
            polledItems: List<LocalNotificationHelper.AttentionPayload>,
            dedupeStore: ConfirmationDedupeStore,
            isAppInForeground: Boolean,
            postNotification: (LocalNotificationHelper.AttentionPayload) -> Boolean,
            cancelNotification: (String) -> Unit,
        ): Int {
            val isFirstBaseline = !dedupeStore.isBaselineInitialized()
            val res = dedupeStore.reconcileActiveSet(polledItems, isBaseline = isFirstBaseline) { it.id }
            if (isFirstBaseline) {
                dedupeStore.markBaselineInitialized()
                return 0
            }
            for (cancelId in res.toCancel) {
                cancelNotification(cancelId)
            }
            var delivered = 0
            for (payload in res.toNotify) {
                if (NotificationSyncService.deliverBackgroundNotification(
                        payload = payload,
                        isAppInForeground = isAppInForeground,
                        dedupeStore = dedupeStore,
                        postNotification = postNotification,
                    )
                ) {
                    delivered += 1
                }
            }
            return delivered
        }
    }

    override fun doWork(): Result {
        val app = runCatching { StarhiveApplication.from(applicationContext) }.getOrNull()
            ?: return Result.success()
        if (!app.vault.isPaired() || !app.dedupeStore.getSettings().backgroundSyncEnabled) {
            cancel(applicationContext)
            return Result.success()
        }
        if (app.isAppInForeground()) {
            return Result.success()
        }

        val shouldKeepFgs = app.powerModeController.shouldKeepForegroundServiceInBackground()
        if (shouldKeepFgs) {
            // L1 / Realtime mode: revive Foreground Service if OEM killed it while backgrounded
            if (!NotificationSyncService.isRunning()) {
                runCatching { app.ensureNetworkReadyPreferringLan() }
                runCatching { NotificationSyncService.start(applicationContext) }
            }
            return Result.success()
        }

        // L0 Deep-Sleep mode: perform one-shot Burst Short-Poll (LAN bypass or 10s temp tsnet)
        // and immediately hibernate tsnet without starting Foreground Service.
        if (!NotificationSyncService.isRunning()) {
            val nodes = LocalProxyServer.orderCandidateNodes(app.vault.listOnlineWebNodes(), null)
            runL0BurstPoll(
                nodes = nodes,
                isCellularNetwork = app.isCellularNetworkActive(),
                probeLan = { candidates -> NetworkAddressClassifier.probeReachableLanNode(candidates) },
                startTemporaryTsnet = { timeoutMs ->
                    app.tsnetController.ensureStartedOnDemandForTailnet(timeoutMs) != null
                },
                performPoll = { lanNode ->
                    val ordered = if (lanNode != null) listOf(lanNode) else nodes
                    pollBurstSummariesAndStatus(app, ordered)
                },
                isStillInBackgroundL0 = {
                    !app.isAppInForeground() &&
                        !app.powerModeController.shouldKeepForegroundServiceInBackground()
                },
                hibernateTsnet = { app.tsnetController.hibernate() },
            )
        }
        return Result.success()
    }

    private fun pollBurstSummariesAndStatus(
        app: StarhiveApplication,
        candidates: List<UpstreamNodeEndpoint>,
    ): Boolean {
        val wsId = app.vault.getWorkspaceId() ?: return false
        val deviceId = app.vault.getDeviceId()
        for (node in candidates) {
            val ok = runCatching { reconcileNodeBurst(app, node, wsId, deviceId) }.getOrDefault(false)
            if (ok) return true
        }
        return false
    }

    private fun reconcileNodeBurst(
        app: StarhiveApplication,
        node: UpstreamNodeEndpoint,
        wsId: String,
        deviceId: String,
    ): Boolean {
        val httpClient = resolveClient(app, node, wsMode = false)
        val hostFormatted = if (node.host.contains(':') && !node.host.startsWith('[')) "[${node.host}]" else node.host
        val baseUrl = "https://$hostFormatted:${node.webPort}"

        val cookie = authenticateForCookie(app, httpClient, baseUrl, wsId, deviceId) ?: return false

        // 1. Fetch /api/workspace/status for pending join requests
        val statusReq = Request.Builder()
            .url("$baseUrl/api/workspace/status")
            .header("Origin", baseUrl)
            .header("Cookie", "starhive_session=$cookie")
            .get()
            .build()
        val statusJson = httpClient.newCall(statusReq).execute().use { res ->
            if (!res.isSuccessful) null
            else res.body?.string()?.takeIf { it.isNotBlank() }?.let { JSONObject(it) }
        }

        // 2. Short-lived WS burst to run bot.listSummaries + bot.rpc(get) reconciliation
        val wsClient = resolveClient(app, node, wsMode = true)
        val wsRef = AtomicReference<WebSocket?>(null)
        val doneLatch = CountDownLatch(1)
        val reconciled = AtomicBoolean(false)
        val stateMachine = NotificationSyncStateMachine(
            dedupeStore = app.dedupeStore,
            sendFrame = { text -> wsRef.get()?.send(text) == true },
            onNotify = { payload ->
                NotificationSyncService.deliverBackgroundNotification(
                    payload = payload,
                    isAppInForeground = app.isAppInForeground(),
                    dedupeStore = app.dedupeStore,
                    postNotification = { p -> LocalNotificationHelper.postAttentionNotification(applicationContext, p) },
                )
            },
            onCancel = { cancelId ->
                LocalNotificationHelper.cancelAttentionNotification(applicationContext, cancelId)
            },
            subscribeDevicesOnOpen = false,
            onRunningTasksCountChanged = { count ->
                app.powerModeController.onRunningTasksCountChanged(count)
            },
        )
        if (statusJson != null) {
            stateMachine.onWorkspaceStatus(statusJson)
        }

        val wsReq = Request.Builder()
            .url("wss://$hostFormatted:${node.webPort}${NotificationSyncService.buildWsPathWithFeatures()}")
            .header("Origin", baseUrl)
            .header("Cookie", "starhive_session=$cookie")
            .build()
        val ws = wsClient.newWebSocket(
            wsReq,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    wsRef.set(webSocket)
                    stateMachine.onSocketOpened()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    stateMachine.onTextFrame(text)
                    if (stateMachine.baselineCompleted) {
                        reconciled.set(true)
                        doneLatch.countDown()
                    }
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    doneLatch.countDown()
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    doneLatch.countDown()
                }
            },
        )
        wsRef.set(ws)
        try {
            doneLatch.await(L0_BURST_WS_SYNC_TIMEOUT_MS, TimeUnit.MILLISECONDS)
        } finally {
            runCatching { ws.close(1000, "l0_burst_done") }
        }

        // Fallback: if WS did not complete but statusJson succeeded, still reconcile join requests
        if (!reconciled.get() && statusJson != null) {
            val payloads = NotificationAttentionParser.parseJoinRequestNotifications(statusJson)
            reconcilePolledPayloads(
                polledItems = payloads,
                dedupeStore = app.dedupeStore,
                isAppInForeground = app.isAppInForeground(),
                postNotification = { p -> LocalNotificationHelper.postAttentionNotification(applicationContext, p) },
                cancelNotification = { id -> LocalNotificationHelper.cancelAttentionNotification(applicationContext, id) },
            )
            return true
        }
        return reconciled.get()
    }

    private fun authenticateForCookie(
        app: StarhiveApplication,
        client: OkHttpClient,
        baseUrl: String,
        wsId: String,
        deviceId: String,
    ): String? {
        val chReq = Request.Builder()
            .url("$baseUrl/api/login/device/challenge")
            .header("Origin", baseUrl)
            .post(JSONObject().put("deviceId", deviceId).toString().toRequestBody(JSON_MEDIA))
            .build()
        val (challengeId, nonce) = client.newCall(chReq).execute().use { res ->
            if (!res.isSuccessful) return null
            val obj = JSONObject(res.body?.string().orEmpty())
            if (obj.optString("workspaceId") != wsId) return null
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
            if (!res.isSuccessful) return null
            LoopbackHttpIo.extractCookieValue(res.headers("Set-Cookie"), "starhive_session")
        }
    }

    private fun resolveClient(
        app: StarhiveApplication,
        node: UpstreamNodeEndpoint,
        wsMode: Boolean,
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
                wsPingIntervalSec = CryptoUtils.WS_PING_INTERVAL_BG_SEC,
            )
        }
        val proxyConfig = app.tsnetController.activeProxyConfig()
            ?: app.tsnetController.awaitReadyIfStarting(L0_BURST_TSNET_TIMEOUT_MS)
        return CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = node.spkiPin,
            wsMode = wsMode,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
            wsPingIntervalSec = CryptoUtils.WS_PING_INTERVAL_BG_SEC,
        )
    }
}
