package dev.starhive.app

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Thrown when an upstream node explicitly reports permanent device revocation during Ed25519 login.
 */
class UpstreamDeviceRevokedException(message: String) : Exception(message)

/**
 * Process-wide shared upstream session store (pure JVM-testable, zero Android dependencies).
 *
 * Shared by [LocalProxyServer], [NotificationSyncService], and cold-start prewarming so that:
 * - Upstream `starhive_session` cookies are reused across WebView proxy & background sync service;
 * - Concurrent Ed25519 challenge/verify logins for the same `deviceId` are deduplicated via
 *   per-device singleflight ([inFlightLogins]);
 * - The last healthy [activeNode] is shared in memory and persisted as [LastConnectedEndpoint]
 *   for same-network cold-start optimistic routing.
 */
class UpstreamSessionStore(
    private val readLastEndpoint: () -> LastConnectedEndpoint? = { null },
    private val saveLastEndpoint: (LastConnectedEndpoint) -> Unit = {},
    private val clearLastEndpoint: () -> Unit = {},
) {
    companion object {
        private val JSON_MEDIA = "application/json; charset=utf-8".toMediaType()

        private fun formatHost(host: String): String =
            if (host.contains(':') && !host.startsWith('[')) "[$host]" else host
    }

    private val upstreamCookies = ConcurrentHashMap<String, String>()
    private val inFlightLogins = ConcurrentHashMap<String, CompletableFuture<String>>()
    private val activeNodeRef = AtomicReference<UpstreamNodeEndpoint?>(null)
    private val prewarmInFlight = AtomicBoolean(false)
    private val prewarmExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "starhive-session-prewarm").apply { isDaemon = true }
    }

    fun getActiveNode(): UpstreamNodeEndpoint? = activeNodeRef.get()

    fun getLastConnectedEndpoint(): LastConnectedEndpoint? = runCatching { readLastEndpoint() }.getOrNull()

    fun markActiveNode(node: UpstreamNodeEndpoint, networkSignature: String = "") {
        activeNodeRef.set(node)
        val effectiveLan = NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)
        runCatching {
            saveLastEndpoint(
                LastConnectedEndpoint(
                    deviceId = node.deviceId,
                    host = node.host,
                    webPort = node.webPort,
                    isLan = effectiveLan,
                    networkSignature = networkSignature,
                ),
            )
        }
    }

    fun clearActiveNodeIfMatches(deviceId: String) {
        activeNodeRef.updateAndGet { current ->
            if (current?.deviceId == deviceId) null else current
        }
    }

    fun getCachedCookie(deviceId: String): String? = upstreamCookies[deviceId]

    fun invalidateCookie(deviceId: String) {
        upstreamCookies.remove(deviceId)
    }

    fun clearAll(clearPersistedEndpoint: Boolean = false) {
        upstreamCookies.clear()
        activeNodeRef.set(null)
        if (clearPersistedEndpoint) {
            runCatching { clearLastEndpoint() }
        }
    }

    /**
     * Returns a cached upstream cookie for [deviceId], or executes [loginAction] with per-device
     * singleflight deduplication so concurrent callers share a single Ed25519 challenge/verify flow.
     */
    fun getOrLoginCookie(deviceId: String, loginAction: () -> String): String {
        upstreamCookies[deviceId]?.let { return it }

        val mine = CompletableFuture<String>()
        val existing = inFlightLogins.putIfAbsent(deviceId, mine)
        if (existing != null) {
            return try {
                existing.get()
            } catch (e: ExecutionException) {
                throw (e.cause ?: e)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                throw e
            }
        }

        return try {
            upstreamCookies[deviceId]?.let { cached ->
                mine.complete(cached)
                return cached
            }
            val cookie = loginAction()
            upstreamCookies[deviceId] = cookie
            mine.complete(cookie)
            cookie
        } catch (t: Throwable) {
            mine.completeExceptionally(t)
            throw t
        } finally {
            inFlightLogins.remove(deviceId, mine)
        }
    }

    /**
     * Authenticates against [node] via `/api/login/device/{challenge,verify}` using singleflight
     * deduplication and caches the returned `starhive_session` cookie.
     */
    fun ensureUpstreamCookie(
        node: UpstreamNodeEndpoint,
        workspaceId: String,
        deviceId: String,
        signChallenge: (workspaceId: String, nonce: String) -> String,
        clientProvider: () -> OkHttpClient,
    ): String {
        return getOrLoginCookie(node.deviceId) {
            val client = clientProvider()
            val baseUrl = "https://${formatHost(node.host)}:${node.webPort}"

            val chReq = Request.Builder()
                .url("$baseUrl/api/login/device/challenge")
                .header("Origin", baseUrl)
                .post(JSONObject().put("deviceId", deviceId).toString().toRequestBody(JSON_MEDIA))
                .build()
            val (challengeId, nonce) = client.newCall(chReq).execute().use { res ->
                val body = res.body?.string().orEmpty()
                if ((res.code == 401 || res.code == 403) && LocalProxyServer.isRevocationResponse(body)) {
                    throw UpstreamDeviceRevokedException("device_revoked")
                }
                if (!res.isSuccessful) throw IllegalStateException("challenge failed (${res.code})")
                val obj = JSONObject(body)
                require(obj.getString("workspaceId") == workspaceId) { "upstream workspaceId mismatch" }
                obj.getString("challengeId") to obj.getString("nonce")
            }

            val signature = signChallenge(workspaceId, nonce)
            val verifyBody = JSONObject()
                .put("challengeId", challengeId)
                .put("deviceId", deviceId)
                .put("signature", signature)
                .toString()
            val verifyReq = Request.Builder()
                .url("$baseUrl/api/login/device/verify")
                .header("Origin", baseUrl)
                .post(verifyBody.toRequestBody(JSON_MEDIA))
                .build()
            client.newCall(verifyReq).execute().use { res ->
                val body = res.body?.string().orEmpty()
                if ((res.code == 401 || res.code == 403) && LocalProxyServer.isRevocationResponse(body)) {
                    throw UpstreamDeviceRevokedException("device_revoked")
                }
                if (!res.isSuccessful) throw IllegalStateException("device verify failed (${res.code})")
                LoopbackHttpIo.extractCookieValue(res.headers("Set-Cookie"), "starhive_session")
                    ?: throw IllegalStateException("missing starhive_session cookie from node")
            }
        }
    }

    /**
     * Best-effort background prewarm of the preferred upstream node's TLS connection pool and
     * session cookie after network bring-up, so WebView's first API/WS call hits a warm session.
     */
    fun prewarmPreferredNodeAsync(
        nodesProvider: () -> List<UpstreamNodeEndpoint>,
        isCellularProvider: () -> Boolean,
        networkSignatureProvider: () -> String,
        workspaceIdProvider: () -> String?,
        deviceIdProvider: () -> String,
        signChallenge: (workspaceId: String, nonce: String) -> String,
        clientProvider: (UpstreamNodeEndpoint) -> OkHttpClient,
    ) {
        if (!prewarmInFlight.compareAndSet(false, true)) return
        val submitted = runCatching {
            prewarmExecutor.execute {
                try {
                    val wsId = workspaceIdProvider() ?: return@execute
                    val isCellular = isCellularProvider()
                    val netSig = networkSignatureProvider()
                    val ordered = LocalProxyServer.orderCandidateNodes(
                        all = nodesProvider(),
                        active = getActiveNode(),
                        isCellularNetwork = isCellular,
                        preferredEndpoint = getLastConnectedEndpoint(),
                        currentNetworkSignature = netSig,
                    )
                    val preferred = ordered.firstOrNull() ?: return@execute
                    if (getCachedCookie(preferred.deviceId) != null) return@execute
                    ensureUpstreamCookie(
                        node = preferred,
                        workspaceId = wsId,
                        deviceId = deviceIdProvider(),
                        signChallenge = signChallenge,
                        clientProvider = { clientProvider(preferred) },
                    )
                    markActiveNode(preferred, netSig)
                } catch (_: Throwable) {
                    // Best-effort prewarm; normal proxy requests handle errors and failover.
                } finally {
                    prewarmInFlight.set(false)
                }
            }
            true
        }.getOrDefault(false)
        if (!submitted) {
            prewarmInFlight.set(false)
        }
    }

    fun shutdown() {
        prewarmExecutor.shutdownNow()
    }
}
