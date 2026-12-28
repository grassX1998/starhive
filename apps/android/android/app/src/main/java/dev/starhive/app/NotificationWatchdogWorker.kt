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
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Periodic WorkManager watchdog (15-minute minimum interval) providing OEM kill-recovery and
 * lightweight HTTPS short-polling fallback when [NotificationSyncService] is killed or restricted
 * by Doze / battery savers.
 */
class NotificationWatchdogWorker(
    appContext: Context,
    params: WorkerParameters,
) : Worker(appContext, params) {
    companion object {
        const val UNIQUE_WORK_NAME = "starhive_notification_watchdog"
        const val REPEAT_INTERVAL_MINUTES = 15L
        private const val TSNET_WAIT_MS = 6_000L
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

        // 1. Revive Foreground Service if OEM killed it while backgrounded
        if (!NotificationSyncService.isRunning()) {
            runCatching { app.tsnetController.ensureStartedFromVaultAsync() }
            runCatching { NotificationSyncService.start(applicationContext) }
        }

        // 2. Short-polling fallback for workspace join requests when FGS is not yet connected
        if (!NotificationSyncService.isRunning() && !app.isAppInForeground()) {
            runCatching { pollWorkspaceStatusOnce(app) }
        }
        return Result.success()
    }

    private fun pollWorkspaceStatusOnce(app: StarhiveApplication) {
        val wsId = app.vault.getWorkspaceId() ?: return
        val deviceId = app.vault.getDeviceId()
        val candidates = LocalProxyServer.orderCandidateNodes(app.vault.listOnlineWebNodes(), null)
        for (node in candidates) {
            val statusJson = runCatching { fetchWorkspaceStatus(app, node, wsId, deviceId) }.getOrNull()
            if (statusJson != null) {
                val payloads = NotificationAttentionParser.parseJoinRequestNotifications(statusJson)
                reconcilePolledPayloads(
                    polledItems = payloads,
                    dedupeStore = app.dedupeStore,
                    isAppInForeground = app.isAppInForeground(),
                    postNotification = { p -> LocalNotificationHelper.postAttentionNotification(applicationContext, p) },
                    cancelNotification = { id -> LocalNotificationHelper.cancelAttentionNotification(applicationContext, id) },
                )
                return
            }
        }
    }

    private fun fetchWorkspaceStatus(
        app: StarhiveApplication,
        node: UpstreamNodeEndpoint,
        wsId: String,
        deviceId: String,
    ): JSONObject? {
        val client = resolveClient(app, node)
        val hostFormatted = if (node.host.contains(':') && !node.host.startsWith('[')) "[${node.host}]" else node.host
        val baseUrl = "https://$hostFormatted:${node.webPort}"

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
        val cookie = client.newCall(verifyReq).execute().use { res ->
            if (!res.isSuccessful) return null
            LoopbackHttpIo.extractCookieValue(res.headers("Set-Cookie"), "starhive_session")
        } ?: return null

        val statusReq = Request.Builder()
            .url("$baseUrl/api/workspace/status")
            .header("Origin", baseUrl)
            .header("Cookie", "starhive_session=$cookie")
            .get()
            .build()
        return client.newCall(statusReq).execute().use { res ->
            if (!res.isSuccessful) return null
            val body = res.body?.string().orEmpty()
            if (body.isBlank()) null else JSONObject(body)
        }
    }

    private fun resolveClient(app: StarhiveApplication, node: UpstreamNodeEndpoint): OkHttpClient {
        val tlsProxyInfo = app.tsnetController.ensureTlsProxy()
        if (NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)) {
            return CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = node.spkiPin,
                wsMode = false,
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
            wsMode = false,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
        )
    }
}
