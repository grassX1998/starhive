package dev.starhive.app

import android.content.Context
import com.google.android.gms.common.ConnectionResult
import com.google.android.gms.common.GoogleApiAvailability
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Manages GMS/FCM availability probing, FCM Registration Token reporting (`POST /api/devices/self/push-token`),
 * atomic token cleanup on logout/revocation (`DELETE /api/devices/self/push-token` + `deleteToken()`),
 * and WorkManager period relaxation (15m -> 60m when FCM registration is healthy).
 *
 * Strictly zero-crash when GMS is absent (e.g., China OEM / HarmonyOS / AOSP) or when
 * `google-services.json` was not bundled at build time. Raw FCM tokens are never logged.
 */
class FcmPushRegistrar(
    private val context: Context?,
    private val isGmsAvailableProvider: () -> Boolean = { probeGmsAvailable(context) },
    private val isFirebaseConfiguredProvider: () -> Boolean = { probeFirebaseConfigured(context) },
    private val fetchTokenAsync: ((String?) -> Unit) -> Unit = { cb -> fetchFirebaseToken(cb) },
    private val deleteFirebaseToken: () -> Unit = { deleteFirebaseTokenBestEffort() },
) {
    companion object {
        private const val PREFS_NAME = "starhive_fcm_push"
        private const val KEY_HEALTHY = "fcm_registered_healthy"
        private const val KEY_TOKEN_HASH = "fcm_last_token_hash"
        private const val KEY_WORKSPACE_ID = "fcm_registered_workspace_id"
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        /**
         * Computes the 16-char lowercase hex SHA-256 prefix of `workspaceId`, matching Broker's
         * `computeWorkspaceWakeHash(workspaceId)` so wake pointers never expose raw workspace IDs.
         */
        fun computeWorkspaceWakeHash(workspaceId: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(workspaceId.toByteArray(Charsets.UTF_8))
            val sb = StringBuilder(16)
            for (i in 0 until 8) {
                sb.append(String.format("%02x", digest[i].toInt() and 0xff))
            }
            return sb.toString()
        }

        internal fun sha256Hex(value: String): String {
            val digest = MessageDigest.getInstance("SHA-256")
                .digest(value.toByteArray(Charsets.UTF_8))
            val sb = StringBuilder(digest.size * 2)
            for (b in digest) {
                sb.append(String.format("%02x", b.toInt() and 0xff))
            }
            return sb.toString()
        }

        internal fun probeGmsAvailable(context: Context?): Boolean {
            if (context == null) return false
            return runCatching {
                GoogleApiAvailability.getInstance()
                    .isGooglePlayServicesAvailable(context.applicationContext) == ConnectionResult.SUCCESS
            }.getOrDefault(false)
        }

        internal fun probeFirebaseConfigured(context: Context?): Boolean {
            if (context == null) return false
            return runCatching {
                val appCtx = context.applicationContext
                if (FirebaseApp.getApps(appCtx).isNotEmpty()) {
                    true
                } else {
                    FirebaseApp.initializeApp(appCtx) != null
                }
            }.getOrDefault(false)
        }

        private fun fetchFirebaseToken(onResult: (String?) -> Unit) {
            runCatching {
                FirebaseMessaging.getInstance().token
                    .addOnCompleteListener { task ->
                        val token = if (task.isSuccessful) task.result?.trim()?.takeIf { it.isNotEmpty() } else null
                        onResult(token)
                    }
            }.onFailure {
                onResult(null)
            }
        }

        private fun deleteFirebaseTokenBestEffort() {
            runCatching { FirebaseMessaging.getInstance().deleteToken() }
        }
    }

    enum class RegistrationOutcome {
        REGISTERED,
        DEGRADED_NO_GMS,
        DEGRADED_NOT_CONFIGURED,
        UNPAIRED,
        FAILED_UPLOAD,
    }

    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "starhive-fcm-reg").apply { isDaemon = true }
    }
    private val healthyMem = AtomicBoolean(false)
    @Volatile
    private var lastTokenHashMem: String? = null
    @Volatile
    private var registeredWorkspaceMem: String? = null

    init {
        val prefs = context?.applicationContext?.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        if (prefs != null) {
            healthyMem.set(prefs.getBoolean(KEY_HEALTHY, false))
            lastTokenHashMem = prefs.getString(KEY_TOKEN_HASH, null)
            registeredWorkspaceMem = prefs.getString(KEY_WORKSPACE_ID, null)
        }
    }

    fun isHealthyRegistered(): Boolean = healthyMem.get()

    fun isPushChannelAvailable(): Boolean {
        return runCatching { isGmsAvailableProvider() && isFirebaseConfiguredProvider() }
            .getOrDefault(false)
    }

    /**
     * Pure JVM-testable registration state machine: probes GMS & Firebase availability, gracefully
     * degrades to WorkManager polling without crashing when absent, or uploads the FCM token.
     */
    internal fun evaluateAndSync(
        isPaired: Boolean,
        workspaceId: String?,
        uploadToken: (token: String) -> Boolean,
        onHealthChanged: (healthy: Boolean) -> Unit = {},
        onComplete: (RegistrationOutcome) -> Unit = {},
    ) {
        if (!isPaired || workspaceId.isNullOrBlank()) {
            persistState(healthy = false, tokenHash = null, workspaceId = null)
            onHealthChanged(false)
            onComplete(RegistrationOutcome.UNPAIRED)
            return
        }
        val gmsOk = runCatching { isGmsAvailableProvider() }.getOrDefault(false)
        if (!gmsOk) {
            persistState(healthy = false, tokenHash = null, workspaceId = null)
            onHealthChanged(false)
            onComplete(RegistrationOutcome.DEGRADED_NO_GMS)
            return
        }
        val firebaseOk = runCatching { isFirebaseConfiguredProvider() }.getOrDefault(false)
        if (!firebaseOk) {
            persistState(healthy = false, tokenHash = null, workspaceId = null)
            onHealthChanged(false)
            onComplete(RegistrationOutcome.DEGRADED_NOT_CONFIGURED)
            return
        }
        fetchTokenAsync { token ->
            if (token.isNullOrBlank()) {
                persistState(healthy = false, tokenHash = null, workspaceId = null)
                onHealthChanged(false)
                onComplete(RegistrationOutcome.FAILED_UPLOAD)
                return@fetchTokenAsync
            }
            val tokenHash = sha256Hex(token)
            if (healthyMem.get() &&
                lastTokenHashMem == tokenHash &&
                registeredWorkspaceMem == workspaceId
            ) {
                onHealthChanged(true)
                onComplete(RegistrationOutcome.REGISTERED)
                return@fetchTokenAsync
            }
            val uploaded = runCatching { uploadToken(token) }.getOrDefault(false)
            if (uploaded) {
                persistState(healthy = true, tokenHash = tokenHash, workspaceId = workspaceId)
                onHealthChanged(true)
                onComplete(RegistrationOutcome.REGISTERED)
            } else {
                persistState(healthy = false, tokenHash = null, workspaceId = null)
                onHealthChanged(false)
                onComplete(RegistrationOutcome.FAILED_UPLOAD)
            }
        }
    }

    /**
     * Pure JVM-testable atomic cleanup on logout or device revocation:
     * attempts `DELETE /api/devices/self/push-token`, calls `FirebaseMessaging.deleteToken()`,
     * and clears local persisted healthy state regardless of network errors.
     */
    internal fun performAtomicUnregister(
        deleteRemoteToken: () -> Boolean,
        onHealthChanged: (healthy: Boolean) -> Unit = {},
    ) {
        runCatching { deleteRemoteToken() }
        runCatching { deleteFirebaseToken() }
        persistState(healthy = false, tokenHash = null, workspaceId = null)
        onHealthChanged(false)
    }

    fun syncRegistrationAsync(app: StarhiveApplication) {
        runCatching {
            executor.execute {
                evaluateAndSync(
                    isPaired = app.vault.isPaired(),
                    workspaceId = app.vault.getWorkspaceId(),
                    uploadToken = { token -> uploadTokenToCluster(app, token) },
                    onHealthChanged = { healthy ->
                        app.powerModeController.onWakeupChannelHealthChanged(healthy)
                        context?.let { NotificationWatchdogWorker.syncWithSettings(it) }
                    },
                )
            }
        }
    }

    fun onNewTokenReceived(app: StarhiveApplication, token: String) {
        val clean = token.trim()
        if (clean.isEmpty() || !app.vault.isPaired()) return
        val wsId = app.vault.getWorkspaceId() ?: return
        runCatching {
            executor.execute {
                val uploaded = runCatching { uploadTokenToCluster(app, clean) }.getOrDefault(false)
                if (uploaded) {
                    persistState(healthy = true, tokenHash = sha256Hex(clean), workspaceId = wsId)
                } else {
                    persistState(healthy = false, tokenHash = null, workspaceId = null)
                }
                context?.let { NotificationWatchdogWorker.syncWithSettings(it) }
            }
        }
    }

    fun unregisterOnLogoutOrRevocation(app: StarhiveApplication) {
        val wasPaired = app.vault.isPaired()
        val wsId = app.vault.getWorkspaceId()
        val deviceId = if (wasPaired) runCatching { app.vault.getDeviceId() }.getOrNull() else null
        val nodes = if (wasPaired) {
            LocalProxyServer.orderCandidateNodes(
                all = app.vault.listOnlineWebNodes(),
                active = app.sessionStore.getActiveNode(),
                isCellularNetwork = app.isCellularNetworkActive(),
                preferredEndpoint = app.sessionStore.getLastConnectedEndpoint(),
                currentNetworkSignature = app.currentNetworkSignature(),
            )
        } else {
            emptyList()
        }
        // Clear local state immediately so WorkManager resets to 15m without waiting on network
        persistState(healthy = false, tokenHash = null, workspaceId = null)
        context?.let { NotificationWatchdogWorker.syncWithSettings(it) }
        runCatching {
            executor.execute {
                performAtomicUnregister(
                    deleteRemoteToken = {
                        if (wsId != null && deviceId != null && nodes.isNotEmpty()) {
                            deleteTokenFromCluster(app, nodes, wsId, deviceId)
                        } else {
                            false
                        }
                    },
                )
            }
        }
    }

    private fun persistState(healthy: Boolean, tokenHash: String?, workspaceId: String?) {
        healthyMem.set(healthy)
        lastTokenHashMem = tokenHash
        registeredWorkspaceMem = workspaceId
        val prefs = context?.applicationContext?.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            ?: return
        prefs.edit().apply {
            putBoolean(KEY_HEALTHY, healthy)
            if (tokenHash != null) putString(KEY_TOKEN_HASH, tokenHash) else remove(KEY_TOKEN_HASH)
            if (workspaceId != null) putString(KEY_WORKSPACE_ID, workspaceId) else remove(KEY_WORKSPACE_ID)
            apply()
        }
    }

    private fun uploadTokenToCluster(app: StarhiveApplication, token: String): Boolean {
        val wsId = app.vault.getWorkspaceId() ?: return false
        val deviceId = app.vault.getDeviceId()
        val nodes = LocalProxyServer.orderCandidateNodes(
            all = app.vault.listOnlineWebNodes(),
            active = app.sessionStore.getActiveNode(),
            isCellularNetwork = app.isCellularNetworkActive(),
            preferredEndpoint = app.sessionStore.getLastConnectedEndpoint(),
            currentNetworkSignature = app.currentNetworkSignature(),
        )
        for (node in nodes) {
            val ok = runCatching {
                val client = resolveHttpClient(app, node)
                val baseUrl = formatNodeBaseUrl(node)
                val cookie = authenticateForCookie(app, client, baseUrl, wsId, deviceId) ?: return@runCatching false
                val reqBody = JSONObject()
                    .put("kind", "fcm")
                    .put("token", token)
                    .toString()
                    .toRequestBody(JSON_MEDIA)
                val req = Request.Builder()
                    .url("$baseUrl/api/devices/self/push-token")
                    .header("Origin", baseUrl)
                    .header("Cookie", "starhive_session=$cookie")
                    .post(reqBody)
                    .build()
                client.newCall(req).execute().use { res -> res.isSuccessful }
            }.getOrDefault(false)
            if (ok) return true
        }
        return false
    }

    private fun deleteTokenFromCluster(
        app: StarhiveApplication,
        nodes: List<UpstreamNodeEndpoint>,
        wsId: String,
        deviceId: String,
    ): Boolean {
        for (node in nodes) {
            val ok = runCatching {
                val client = resolveHttpClient(app, node)
                val baseUrl = formatNodeBaseUrl(node)
                val cookie = authenticateForCookie(app, client, baseUrl, wsId, deviceId) ?: return@runCatching false
                val req = Request.Builder()
                    .url("$baseUrl/api/devices/self/push-token")
                    .header("Origin", baseUrl)
                    .header("Cookie", "starhive_session=$cookie")
                    .delete()
                    .build()
                client.newCall(req).execute().use { res -> res.isSuccessful }
            }.getOrDefault(false)
            if (ok) return true
        }
        return false
    }

    private fun formatNodeBaseUrl(node: UpstreamNodeEndpoint): String {
        val host = if (node.host.contains(':') && !node.host.startsWith('[')) "[${node.host}]" else node.host
        return "https://$host:${node.webPort}"
    }

    private fun resolveHttpClient(app: StarhiveApplication, node: UpstreamNodeEndpoint): OkHttpClient {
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
            ?: app.tsnetController.awaitReadyIfStarting(8_000L)
        return CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = node.spkiPin,
            wsMode = false,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
        )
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
}
