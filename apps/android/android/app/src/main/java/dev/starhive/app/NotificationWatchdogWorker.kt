package dev.starhive.app

import android.content.Context
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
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
        const val UNIQUE_FCM_COMPENSATION_WORK_NAME = "starhive_fcm_wakeup_compensation"
        const val KEY_FORCE_BURST = "force_burst_reconcile"
        const val REPEAT_INTERVAL_MINUTES = 15L
        const val REPEAT_INTERVAL_FCM_HEALTHY_MINUTES = 60L
        const val L0_BURST_TSNET_TIMEOUT_MS = 10_000L
        private const val L0_BURST_WS_SYNC_TIMEOUT_MS = 8_000L
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()
        @Volatile
        private var lastScheduledIntervalMinutes: Long = 0L

        internal enum class WatchdogExecutionOutcome {
            SKIPPED_FGS_ALREADY_RUNNING,
            STARTED_FGS,
            DEGRADED_FGS_START_FAILED_BURST_OK,
            DEGRADED_FGS_START_FAILED_BURST_FAILED,
            L0_BURST_OK,
            L0_BURST_FAILED,
        }

        /**
         * Pure JVM-testable decision coordinator for [NotificationWatchdogWorker.doWork]:
         * if reviving [NotificationSyncService] in background fails (e.g. Android 12+
         * `ForegroundServiceStartNotAllowedException`), immediately degrades power tier and
         * falls back to one-shot L0 burst reconciliation instead of skipping reconciliation.
         */
        internal fun executeWatchdogDecision(
            shouldKeepFgs: Boolean,
            isServiceRunning: Boolean,
            ensureNetworkReady: () -> Unit,
            startFgs: () -> Boolean,
            onFgsStartFailed: () -> Unit,
            runL0BurstReconcile: () -> Boolean,
        ): WatchdogExecutionOutcome {
            if (isServiceRunning) {
                return WatchdogExecutionOutcome.SKIPPED_FGS_ALREADY_RUNNING
            }
            if (shouldKeepFgs) {
                runCatching { ensureNetworkReady() }
                val started = runCatching { startFgs() }.getOrDefault(false)
                if (started) {
                    return WatchdogExecutionOutcome.STARTED_FGS
                }
                runCatching { onFgsStartFailed() }
                val reconciled = runCatching { runL0BurstReconcile() }.getOrDefault(false)
                return if (reconciled) {
                    WatchdogExecutionOutcome.DEGRADED_FGS_START_FAILED_BURST_OK
                } else {
                    WatchdogExecutionOutcome.DEGRADED_FGS_START_FAILED_BURST_FAILED
                }
            }
            val reconciled = runCatching { runL0BurstReconcile() }.getOrDefault(false)
            return if (reconciled) {
                WatchdogExecutionOutcome.L0_BURST_OK
            } else {
                WatchdogExecutionOutcome.L0_BURST_FAILED
            }
        }

        /**
         * Enqueues a deduplicated one-shot WorkManager compensation job when an inline FCM
         * wakeup burst fails (e.g. transient network drop or Doze socket reset).
         */
        fun enqueueImmediateBurstReconcile(context: Context) {
            runCatching {
                val constraints = Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
                val input = Data.Builder()
                    .putBoolean(KEY_FORCE_BURST, true)
                    .build()
                val request = OneTimeWorkRequestBuilder<NotificationWatchdogWorker>()
                    .setConstraints(constraints)
                    .setInputData(input)
                    .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                    .build()
                WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                    UNIQUE_FCM_COMPENSATION_WORK_NAME,
                    ExistingWorkPolicy.REPLACE,
                    request,
                )
            }
        }

        /**
         * Returns the WorkManager periodic interval in minutes:
         * - 60 minutes when FCM zero-plaintext wakeup is healthy (safety fallback only);
         * - 15 minutes when GMS/FCM is unavailable or not configured.
         */
        internal fun resolveRepeatIntervalMinutes(fcmHealthy: Boolean): Long {
            return if (fcmHealthy) REPEAT_INTERVAL_FCM_HEALTHY_MINUTES else REPEAT_INTERVAL_MINUTES
        }

        fun schedule(context: Context, fcmHealthy: Boolean = false) {
            runCatching {
                val intervalMinutes = resolveRepeatIntervalMinutes(fcmHealthy)
                val policy = if (lastScheduledIntervalMinutes != 0L && lastScheduledIntervalMinutes != intervalMinutes) {
                    ExistingPeriodicWorkPolicy.UPDATE
                } else {
                    ExistingPeriodicWorkPolicy.KEEP
                }
                val constraints = Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
                val request = PeriodicWorkRequestBuilder<NotificationWatchdogWorker>(
                    intervalMinutes,
                    TimeUnit.MINUTES,
                )
                    .setConstraints(constraints)
                    .build()
                WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                    UNIQUE_WORK_NAME,
                    policy,
                    request,
                )
                lastScheduledIntervalMinutes = intervalMinutes
            }
        }

        fun cancel(context: Context) {
            lastScheduledIntervalMinutes = 0L
            runCatching {
                WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_WORK_NAME)
            }
        }

        fun syncWithSettings(context: Context): Boolean {
            val app = runCatching { StarhiveApplication.from(context) }.getOrNull() ?: return false
            val enabled = app.vault.isPaired() && app.dedupeStore.getSettings().backgroundSyncEnabled
            if (enabled) {
                val fcmHealthy = runCatching { app.fcmPushRegistrar.isHealthyRegistered() }.getOrDefault(false)
                schedule(context, fcmHealthy = fcmHealthy)
            } else {
                cancel(context)
            }
            return enabled
        }

        /**
         * Executes an immediate one-shot L0 burst reconciliation (LAN bypass or temporary 10s `tsnet`
         * -> reconcile `bot.listSummaries` + `/api/workspace/status` -> post notifications -> immediate
         * `tsnet.hibernate()`). Shared by [NotificationWatchdogWorker] and [StarhiveFcmService].
         */
        fun runL0BurstReconcileNow(context: Context): Boolean {
            val app = runCatching { StarhiveApplication.from(context) }.getOrNull() ?: return false
            if (!app.vault.isPaired() || !app.dedupeStore.getSettings().backgroundSyncEnabled) {
                return false
            }
            if (app.isAppInForeground()) {
                return false
            }
            val isCellular = app.isCellularNetworkActive()
            val nodes = LocalProxyServer.orderCandidateNodes(
                all = app.vault.listOnlineWebNodes(),
                active = app.sessionStore.getActiveNode(),
                isCellularNetwork = isCellular,
                preferredEndpoint = app.sessionStore.getLastConnectedEndpoint(),
                currentNetworkSignature = app.currentNetworkSignature(),
            )
            val result = runL0BurstPoll(
                nodes = nodes,
                isCellularNetwork = isCellular,
                probeLan = { candidates -> NetworkAddressClassifier.probeReachableLanNode(candidates) },
                startTemporaryTsnet = { timeoutMs ->
                    app.tsnetController.ensureStartedOnDemandForTailnet(timeoutMs) != null
                },
                performPoll = { lanNode ->
                    val ordered = if (lanNode != null) listOf(lanNode) else nodes
                    pollBurstSummariesAndStatus(context.applicationContext, app, ordered)
                },
                isStillInBackgroundL0 = {
                    !app.isAppInForeground() &&
                        !app.powerModeController.shouldKeepForegroundServiceInBackground()
                },
                hibernateTsnet = { app.tsnetController.hibernate() },
            )
            return result.reconciled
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

        if (inputData.getBoolean(KEY_FORCE_BURST, false)) {
            val ok = runL0BurstReconcileNow(applicationContext)
            NotificationDiagnostics.recordFcmWake(
                outcome = if (ok) "compensation_ok" else "compensation_failed",
            )
            return Result.success()
        }

        val shouldKeepFgs = app.powerModeController.shouldKeepForegroundServiceInBackground()
        executeWatchdogDecision(
            shouldKeepFgs = shouldKeepFgs,
            isServiceRunning = NotificationSyncService.isRunning(),
            ensureNetworkReady = { app.ensureNetworkReadyPreferringLan() },
            startFgs = { NotificationSyncService.start(applicationContext) },
            onFgsStartFailed = { app.powerModeController.onForegroundServiceUnavailable() },
            runL0BurstReconcile = { runL0BurstReconcileNow(applicationContext) },
        )
        return Result.success()
    }
}

private fun pollBurstSummariesAndStatus(
    appContext: Context,
    app: StarhiveApplication,
    candidates: List<UpstreamNodeEndpoint>,
): Boolean {
    val wsId = app.vault.getWorkspaceId() ?: return false
    val deviceId = app.vault.getDeviceId()
    for (node in candidates) {
        val ok = runCatching { reconcileNodeBurst(appContext, app, node, wsId, deviceId) }.getOrDefault(false)
        if (ok) return true
    }
    return false
}

private fun reconcileNodeBurst(
    appContext: Context,
    app: StarhiveApplication,
    node: UpstreamNodeEndpoint,
    wsId: String,
    deviceId: String,
): Boolean {
    val httpClient = resolveBurstClient(app, node, wsMode = false)
    val hostFormatted = if (node.host.contains(':') && !node.host.startsWith('[')) "[${node.host}]" else node.host
    val baseUrl = "https://$hostFormatted:${node.webPort}"

    val cookie = authenticateBurstCookie(app, httpClient, baseUrl, wsId, deviceId) ?: return false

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
    val wsClient = resolveBurstClient(app, node, wsMode = true)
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
                postNotification = { p -> LocalNotificationHelper.postAttentionNotification(appContext, p) },
            )
        },
        onCancel = { cancelId ->
            LocalNotificationHelper.cancelAttentionNotification(appContext, cancelId)
        },
        subscribeDevicesOnOpen = true,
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
                if (stateMachine.fullReconcileCompleted) {
                    NotificationDiagnostics.markSynced()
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
        doneLatch.await(8_000L, TimeUnit.MILLISECONDS)
        if (!reconciled.get() && stateMachine.baselineCompleted) {
            NotificationDiagnostics.markSynced()
            reconciled.set(true)
        }
    } finally {
        runCatching { ws.close(1000, "l0_burst_done") }
    }

    // Fallback: if WS did not complete but statusJson succeeded, still reconcile join requests
    if (!reconciled.get() && statusJson != null) {
        val payloads = NotificationAttentionParser.parseJoinRequestNotifications(statusJson)
        NotificationWatchdogWorker.reconcilePolledPayloads(
            polledItems = payloads,
            dedupeStore = app.dedupeStore,
            isAppInForeground = app.isAppInForeground(),
            postNotification = { p -> LocalNotificationHelper.postAttentionNotification(appContext, p) },
            cancelNotification = { id -> LocalNotificationHelper.cancelAttentionNotification(appContext, id) },
        )
        return true
    }
    return reconciled.get()
}

private val BURST_JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

private fun authenticateBurstCookie(
    app: StarhiveApplication,
    client: OkHttpClient,
    baseUrl: String,
    wsId: String,
    deviceId: String,
): String? {
    val chReq = Request.Builder()
        .url("$baseUrl/api/login/device/challenge")
        .header("Origin", baseUrl)
        .post(JSONObject().put("deviceId", deviceId).toString().toRequestBody(BURST_JSON_MEDIA))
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
                .toRequestBody(BURST_JSON_MEDIA),
        )
        .build()
    return client.newCall(verifyReq).execute().use { res ->
        if (!res.isSuccessful) return null
        LoopbackHttpIo.extractCookieValue(res.headers("Set-Cookie"), "starhive_session")
    }
}

private fun resolveBurstClient(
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
        ?: app.tsnetController.awaitReadyIfStarting(NotificationWatchdogWorker.L0_BURST_TSNET_TIMEOUT_MS)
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
