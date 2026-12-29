package dev.starhive.app

import android.os.Build
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Compact private Tailnet bootstrap payload decoded from `starhive-pair-v2` (`tn`).
 */
data class PairingTailnetBootstrap(
    val host: String,
    val ip: String,
    val port: Int,
    val pin: String,
    val caSha256: String,
    val preAuthKey: String,
)

/**
 * High-level lifecycle manager for the embedded userspace Go `tsnet` engine on Android:
 * - Fetches `/bootstrap/ca.crt` over an SPKI-pinned OkHttpClient (zero `InsecureSkipVerify`),
 *   verifies `SHA-256 == tn.ca` in constant time, and atomically persists `ca.crt` into app-private storage;
 * - Encrypts and persists control-plane metadata in `IdentityVault` for silent cold-start reconnect;
 * - Exposes loopback HTTP CONNECT proxy credentials (`TsnetProxyConfig`) to `CryptoUtils` / `OkHttpClient`;
 * - Handles network roaming (`rebind` / `notifyNetworkChanged`) with debouncing and revocation cleanup.
 */
class TsnetController(
    private val stateDir: File,
    private val readStoredConfig: () -> TsnetStoredConfig?,
    private val saveStoredConfig: (TsnetStoredConfig) -> Unit,
    private val wipeStoredConfig: () -> Unit,
    private val engine: TsnetEngine = TsnetEngine(),
    private val caFetcher: ((url: String, hostHeader: String, spkiPin: String) -> ByteArray)? = null,
    @Volatile private var networkInterfacesProvider: (() -> String?)? = null,
    private val readSelfLabel: () -> String? = { null },
    private val lanProber: (host: String, port: Int, timeoutMs: Int) -> Boolean =
        NetworkAddressClassifier::defaultTcpProbe,
) {
    constructor(
        vault: IdentityVault,
        appContext: Any? = null,
        engine: TsnetEngine = TsnetEngine(ReflectionTsnetNativeBridge(appContext = appContext)),
        networkInterfacesProvider: (() -> String?)? = null,
    ) : this(
        stateDir = vault.tsnetStateDir(),
        readStoredConfig = vault::readTsnetConfig,
        saveStoredConfig = vault::saveTsnetConfig,
        wipeStoredConfig = vault::wipeTsnetState,
        engine = engine,
        networkInterfacesProvider = networkInterfacesProvider,
        readSelfLabel = vault::getSelfLabel,
    )

    companion object {
        private const val MAX_CA_CERT_BYTES = 256 * 1024
        private const val POLL_INTERVAL_MS = 250L
        private const val STARTING_WAIT_POLL_MS = 150L
        private const val AWAIT_READY_BUFFER_MS = 1_500L
        private const val REBIND_DEBOUNCE_MS = 800L
        private const val CA_FILE_NAME = "ca.crt"

        private fun formatSanitizedReason(t: Throwable): String =
            ReflectionTsnetNativeBridge.formatSanitizedFailure(t)

        internal fun sanitizeHostname(raw: String?): String {
            val cleaned = (raw ?: "starhive-android")
                .lowercase()
                .replace(Regex("[^a-z0-9-]+"), "-")
                .trim('-')
                .take(48)
            return if (cleaned.isEmpty()) "starhive-android" else cleaned
        }

        private fun formatHost(host: String): String =
            if (host.contains(':') && !host.startsWith('[')) "[$host]" else host

        internal fun buildInterfacesJsonFromLinkProperties(
            ifName: String?,
            mtu: Int,
            linkAddresses: List<String>,
            defaultGateway: String?,
        ): String {
            val cleanName = ifName?.trim().orEmpty()
            val cleanAddrs = linkAddresses.map { it.trim() }.filter { it.isNotEmpty() }
            if (cleanName.isEmpty() || cleanAddrs.isEmpty()) {
                return "[]"
            }
            val arr = JSONArray()
            arr.put(
                JSONObject()
                    .put("name", "lo")
                    .put("index", 1)
                    .put("mtu", 65536)
                    .put("up", true)
                    .put("addrs", JSONArray().put("127.0.0.1/8").put("::1/128")),
            )
            val addrArr = JSONArray()
            cleanAddrs.forEach { addrArr.put(it) }
            val activeObj = JSONObject()
                .put("name", cleanName)
                .put("index", 2)
                .put("mtu", if (mtu > 0) mtu else 1500)
                .put("up", true)
                .put("addrs", addrArr)
                .put("defaultRoute", true)
            val cleanGw = defaultGateway?.trim().orEmpty()
            if (cleanGw.isNotEmpty()) {
                activeObj.put("gateway", cleanGw)
            }
            arr.put(activeObj)
            return arr.toString()
        }

        internal fun defaultFetchCaCert(url: String, hostHeader: String, spkiPin: String): ByteArray =
            defaultFetchCaCert(url, hostHeader, spkiPin, null)

        internal fun defaultFetchCaCert(
            url: String,
            hostHeader: String,
            spkiPin: String,
            tlsProxyInfo: GoTlsProxyInfo?,
        ): ByteArray {
            val client = CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = spkiPin,
                wsMode = false,
                tlsProxyInfo = tlsProxyInfo,
                useTsnetRoute = false,
                fallbackProxyConfig = null,
                connectTimeoutSec = 10L,
            )
            val req = Request.Builder()
                .url(url)
                .header("Host", hostHeader)
                .get()
                .build()
            client.newCall(req).execute().use { res ->
                if (!res.isSuccessful) {
                    throw IllegalStateException("拉取私有 CA 证书失败 (HTTP ${res.code})")
                }
                val stream = res.body?.byteStream()
                    ?: throw IllegalStateException("私有 CA 证书响应为空")
                val buf = ByteArray(8192)
                val out = java.io.ByteArrayOutputStream()
                while (true) {
                    val n = stream.read(buf)
                    if (n <= 0) break
                    if (out.size() + n > MAX_CA_CERT_BYTES) {
                        throw SecurityException("私有 CA 证书体积超出安全上限")
                    }
                    out.write(buf, 0, n)
                }
                return out.toByteArray()
            }
        }
    }

    private val lock = Any()
    private val bgExecutor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "starhive-tsnet-ctl").apply { isDaemon = true }
    }
    private val lastRebindAtMs = AtomicLong(0L)
    private val cachedTlsProxy = AtomicReference<GoTlsProxyInfo?>(null)
    private val vaultStartInFlight = AtomicBoolean(false)
    private val lanBypassActive = AtomicBoolean(false)

    enum class LanBypassOutcome {
        LAN_BYPASS,
        TSNET_STARTED,
        UNAVAILABLE,
    }

    fun isLanBypassActive(): Boolean = lanBypassActive.get()

    fun isNativeAvailable(): Boolean = runCatching { engine.isNativeAvailable() }.getOrDefault(false)

    fun loadFailureReason(): String? = runCatching { engine.loadFailureReason() }.getOrNull()

    fun ensureTlsProxy(): GoTlsProxyInfo? {
        cachedTlsProxy.get()?.takeIf { it.isValid }?.let { return it }
        if (!isNativeAvailable()) return null
        val info = runCatching { engine.ensureTlsProxy() }.getOrNull() ?: return null
        if (!info.isValid) return null
        cachedTlsProxy.set(info)
        return info
    }

    fun caCertFile(): File = File(stateDir, CA_FILE_NAME)

    fun status(): TsnetStatus = runCatching { engine.status() }.getOrElse { TsnetStatus.stopped() }

    fun isRunning(): Boolean = isNativeAvailable() && status().running

    /** Evicts idle HTTP/TLS connections from the shared OkHttp pool on memory trim / backgrounding. */
    fun closeIdleConnections() {
        runCatching { CryptoUtils.evictIdleConnections() }
    }

    fun activeProxyConfig(): TsnetProxyConfig? {
        if (!engine.isNativeAvailable()) return null
        val st = status()
        if (!st.hasLoopbackProxy) return null
        return TsnetProxyConfig(
            host = st.proxyHost,
            port = st.proxyPort,
            username = st.proxyUser,
            password = st.proxyPassword,
        )
    }

    /**
     * Waits briefly for embedded `tsnet` to finish cold-start bring-up when a Tailnet request
     * arrives before the background `ensureStartedFromVaultAsync()` completes. Returns immediately
     * if already ready, if native tsnet is unavailable, or if no startup is in progress.
     */
    fun awaitReadyIfStarting(
        timeoutMs: Long = 8_000L,
        pollIntervalMs: Long = STARTING_WAIT_POLL_MS,
    ): TsnetProxyConfig? {
        if (!isNativeAvailable()) return null
        activeProxyConfig()?.let { return it }

        val initial = status()
        val isStartingNow = vaultStartInFlight.get() ||
            initial.state == "starting" ||
            initial.backendState == "Starting" ||
            (initial.running && !initial.hasLoopbackProxy)
        if (!isStartingNow) return null

        val deadline = System.nanoTime() + timeoutMs.coerceAtLeast(50L) * 1_000_000L
        val sleepMs = pollIntervalMs.coerceIn(10L, 500L)
        while (System.nanoTime() < deadline) {
            activeProxyConfig()?.let { return it }
            val st = status()
            if (st.state == "error") return null
            if (!vaultStartInFlight.get() &&
                !st.running &&
                st.state != "starting" &&
                st.backendState != "Starting"
            ) {
                return null
            }
            try {
                Thread.sleep(sleepMs)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                return activeProxyConfig()
            }
        }
        return activeProxyConfig()
    }

    /**
     * Ensures the private CA cert is present in app-private storage and strictly matches `caSha256`.
     * Downloads `/bootstrap/ca.crt` over SPKI-pinned TLS (`controlPin`) when absent or mismatched.
     */
    fun fetchAndPersistVerifiedCa(
        controlHost: String,
        controlIp: String,
        controlPort: Int,
        controlPin: String,
        caSha256: String,
    ): File = synchronized(lock) {
        require(controlHost.isNotBlank()) { "controlHost is required" }
        require(controlPort in 1..65535) { "controlPort out of range" }
        require(CryptoUtils.isValidSpkiPin(controlPin)) { "invalid controlPin format" }
        require(caSha256.isNotBlank()) { "caSha256 is required" }

        if (!stateDir.exists()) stateDir.mkdirs()
        val target = caCertFile()

        // Reuse existing verified CA file if already cached and intact.
        if (target.exists()) {
            val existing = runCatching { target.readBytes() }.getOrNull()
            if (existing != null && CryptoUtils.verifyCaCertSha256(existing, caSha256)) {
                return target
            }
        }

        val dialHost = controlIp.ifBlank { controlHost }
        val url = "https://${formatHost(dialHost)}:$controlPort/bootstrap/ca.crt"
        val pemBytes = try {
            val customFetcher = caFetcher
            if (customFetcher != null) {
                customFetcher(url, controlHost, controlPin)
            } else {
                defaultFetchCaCert(url, controlHost, controlPin, ensureTlsProxy())
            }
        } catch (e: SecurityException) {
            throw e
        } catch (e: Exception) {
            val existing = e.message?.trim().orEmpty()
            if (existing.startsWith("拉取私有 CA") || existing.startsWith("私有 CA")) {
                throw e
            }
            throw IllegalStateException(
                "拉取私有 CA 证书失败（${formatHost(dialHost)}:$controlPort，请检查网络连接或系统 VPN 是否放行控制面端口）：${formatSanitizedReason(e)}",
                e,
            )
        }
        if (!CryptoUtils.verifyCaCertSha256(pemBytes, caSha256)) {
            throw SecurityException("私有 CA 证书 SHA-256 指纹校验失败，已拒绝信任")
        }
        atomicWriteFile(target, pemBytes)
        return target
    }

    /**
     * Bootstraps the embedded `tsnet` engine from `starhive-pair-v2` `tn` payload, persists
     * encrypted control-plane metadata, and waits until the loopback proxy and Tailnet IP are ready.
     */
    fun startWithBootstrap(
        tn: PairingTailnetBootstrap,
        hostname: String = defaultHostname(),
        timeoutMs: Long = 25_000L,
    ): TsnetProxyConfig {
        check(engine.isNativeAvailable()) { "当前安装包未内置安全网络引擎，请开启外部 Tailscale 或更新客户端" }

        val caFile = fetchAndPersistVerifiedCa(
            controlHost = tn.host,
            controlIp = tn.ip,
            controlPort = tn.port,
            controlPin = tn.pin,
            caSha256 = tn.caSha256,
        )
        val resolvedHostname = sanitizeHostname(hostname)
        saveStoredConfig(
            TsnetStoredConfig(
                controlHost = tn.host,
                controlIp = tn.ip,
                controlPort = tn.port,
                controlPin = tn.pin,
                caSha256 = tn.caSha256,
                hostname = resolvedHostname,
            ),
        )

        val goStartupTimeoutMs = timeoutMs.coerceIn(5_000L, 60_000L).toInt()
        synchronized(lock) {
            CryptoUtils.clearClientCache()
            syncNetworkInterfacesNow()
            try {
                engine.start(
                    TsnetStartConfig(
                        stateDir = stateDir.absolutePath,
                        controlHost = tn.host,
                        controlIp = tn.ip,
                        controlPort = tn.port,
                        controlPin = tn.pin,
                        caSha256 = tn.caSha256,
                        caCertPath = caFile.absolutePath,
                        authKey = tn.preAuthKey,
                        hostname = resolvedHostname,
                        ephemeral = false,
                        startupTimeoutMs = goStartupTimeoutMs,
                    ),
                )
            } catch (t: Throwable) {
                if (t is OutOfMemoryError) throw t
                throw IllegalStateException("启动内嵌安全网络失败：${formatSanitizedReason(t)}", t)
            }
        }

        return awaitReady(goStartupTimeoutMs.toLong() + AWAIT_READY_BUFFER_MS)
    }

    /**
     * Silently starts embedded `tsnet` in the background on paired cold start when encrypted
     * control-plane metadata was previously persisted.
     */
    fun ensureStartedFromVaultAsync(hostname: String? = null) {
        if (!isNativeAvailable()) return
        vaultStartInFlight.set(true)
        val submitted = runCatching {
            bgExecutor.execute {
                try {
                    runCatching {
                        ensureStartedFromVaultBlocking(hostname)
                    }
                } finally {
                    vaultStartInFlight.set(false)
                }
            }
            true
        }.getOrDefault(false)
        if (!submitted) {
            vaultStartInFlight.set(false)
        }
    }

    internal fun ensureStartedFromVaultBlocking(hostname: String? = null): Boolean {
        if (!engine.isNativeAvailable()) return false
        val current = status()
        if (current.running && current.hasLoopbackProxy) return true
        val stored = readStoredConfig() ?: return false

        val explicitHost = hostname?.trim()?.takeIf { it.isNotEmpty() }
        val storedHost = stored.hostname.trim().takeIf { it.isNotEmpty() }
        val snapshotLabel = if (explicitHost == null && storedHost == null) {
            runCatching { readSelfLabel() }.getOrNull()?.trim()?.takeIf { it.isNotEmpty() }
        } else {
            null
        }
        val effectiveHostname = sanitizeHostname(
            explicitHost ?: storedHost ?: snapshotLabel ?: defaultHostname(),
        )
        if (storedHost == null && (explicitHost != null || snapshotLabel != null)) {
            runCatching { saveStoredConfig(stored.copy(hostname = effectiveHostname)) }
        }

        val caPath = if (stored.controlPin.isNotBlank() && stored.caSha256.isNotBlank()) {
            fetchAndPersistVerifiedCa(
                controlHost = stored.controlHost,
                controlIp = stored.controlIp,
                controlPort = stored.controlPort,
                controlPin = stored.controlPin,
                caSha256 = stored.caSha256,
            ).absolutePath
        } else {
            caCertFile().takeIf { it.exists() }?.absolutePath.orEmpty()
        }

        synchronized(lock) {
            syncNetworkInterfacesNow()
            engine.start(
                TsnetStartConfig(
                    stateDir = stateDir.absolutePath,
                    controlHost = stored.controlHost,
                    controlIp = stored.controlIp,
                    controlPort = stored.controlPort,
                    controlPin = stored.controlPin,
                    caSha256 = stored.caSha256,
                    caCertPath = caPath,
                    authKey = "",
                    hostname = effectiveHostname,
                    ephemeral = false,
                ),
            )
        }
        return true
    }

    /** Registers an optional callback to pull the current Android ConnectivityManager interface snapshot. */
    fun setNetworkInterfacesProvider(provider: (() -> String?)?) {
        networkInterfacesProvider = provider
    }

    /** Pushes the latest Android ConnectivityManager interface & default-route snapshot to Go netmon. */
    fun updateNetworkInterfaces(interfacesJson: String) {
        if (!isNativeAvailable()) return
        runCatching { engine.setInterfacesJson(interfacesJson) }
    }

    private fun syncNetworkInterfacesNow() {
        val snapshot = runCatching { networkInterfacesProvider?.invoke() }.getOrNull() ?: return
        runCatching { engine.setInterfacesJson(snapshot) }
    }

    /**
     * Triggers immediate Tailscale socket rebind when returning to foreground.
     * Always invokes [onComplete] after rebind finishes (or immediately if skipped/unavailable).
     */
    fun rebind(onComplete: (() -> Unit)? = null) {
        if (!isNativeAvailable() || !tryConsumeRebindWindow()) {
            runCatching { onComplete?.invoke() }
            return
        }
        val submitted = runCatching {
            bgExecutor.execute {
                try {
                    runCatching {
                        syncNetworkInterfacesNow()
                        if (engine.status().running) {
                            engine.rebind()
                        }
                    }
                } finally {
                    runCatching { onComplete?.invoke() }
                }
            }
            true
        }.getOrDefault(false)
        if (!submitted) {
            runCatching { onComplete?.invoke() }
        }
    }

    /** Triggered by Android `ConnectivityManager.NetworkCallback` on Wi-Fi / 5G transitions. */
    fun notifyNetworkChanged(interfacesJson: String? = null) {
        if (!isNativeAvailable()) return
        if (interfacesJson != null) {
            updateNetworkInterfaces(interfacesJson)
        }
        if (!tryConsumeRebindWindow()) return
        runCatching {
            bgExecutor.execute {
                runCatching {
                    if (interfacesJson == null) {
                        syncNetworkInterfacesNow()
                    }
                    if (engine.status().running) {
                        engine.notifyNetworkChanged()
                    }
                }
            }
        }
    }

    /**
     * Cold-start / wake entry point implementing LAN-direct bypass:
     * - When not on cellular, concurrently probes cached LAN nodes (<1.5s);
     * - If a LAN node is reachable, only ensures the lightweight `tls_proxy` and SKIPS starting
     *   embedded Go `tsnet` (saving ~80MB RAM and all DERP/Headscale traffic);
     * - Otherwise brings up `tsnet` on demand from persisted vault metadata.
     */
    fun ensureStartedPreferringLanAsync(
        nodesProvider: () -> List<UpstreamNodeEndpoint>,
        isCellularNetwork: Boolean = false,
        hostname: String? = null,
        lanProbeTimeoutMs: Long = NetworkAddressClassifier.LAN_PROBE_TIMEOUT_MS,
        onReady: ((LanBypassOutcome) -> Unit)? = null,
    ) {
        if (!isNativeAvailable()) return
        runCatching {
            bgExecutor.execute {
                val outcome = runCatching {
                    ensureStartedPreferringLanBlocking(
                        nodes = runCatching { nodesProvider() }.getOrDefault(emptyList()),
                        isCellularNetwork = isCellularNetwork,
                        hostname = hostname,
                        lanProbeTimeoutMs = lanProbeTimeoutMs,
                    )
                }.getOrDefault(LanBypassOutcome.UNAVAILABLE)
                if (outcome != LanBypassOutcome.UNAVAILABLE) {
                    runCatching { onReady?.invoke(outcome) }
                }
            }
        }
    }

    internal fun ensureStartedPreferringLanBlocking(
        nodes: List<UpstreamNodeEndpoint>,
        isCellularNetwork: Boolean = false,
        hostname: String? = null,
        lanProbeTimeoutMs: Long = NetworkAddressClassifier.LAN_PROBE_TIMEOUT_MS,
    ): LanBypassOutcome {
        if (!isNativeAvailable()) return LanBypassOutcome.UNAVAILABLE
        if (!isCellularNetwork) {
            val reachableLan = NetworkAddressClassifier.probeReachableLanNode(
                nodes = nodes,
                timeoutMs = lanProbeTimeoutMs,
                prober = lanProber,
            )
            if (reachableLan != null) {
                lanBypassActive.set(true)
                ensureTlsProxy()
                return LanBypassOutcome.LAN_BYPASS
            }
        }
        lanBypassActive.set(false)
        vaultStartInFlight.set(true)
        return try {
            if (ensureStartedFromVaultBlocking(hostname)) {
                LanBypassOutcome.TSNET_STARTED
            } else {
                LanBypassOutcome.UNAVAILABLE
            }
        } finally {
            vaultStartInFlight.set(false)
        }
    }

    /**
     * Brings up `tsnet` on demand when a Tailnet endpoint is actually needed (e.g., LAN became
     * unreachable or device roamed onto cellular while previously in LAN-bypass mode).
     */
    fun ensureStartedOnDemandForTailnet(timeoutMs: Long = 8_000L): TsnetProxyConfig? {
        if (!isNativeAvailable()) return null
        activeProxyConfig()?.let { return it }
        lanBypassActive.set(false)
        if (!vaultStartInFlight.get()) {
            ensureStartedFromVaultAsync()
        }
        return awaitReadyIfStarting(timeoutMs)
    }

    /**
     * L0 deep-sleep hibernation: stops `tsnet.Server` + `tls_proxy` to release Go goroutines and
     * memory while preserving persisted disk state (`stateDir` + vault metadata) for fast resume.
     */
    fun hibernate() = synchronized(lock) {
        lanBypassActive.set(false)
        cachedTlsProxy.set(null)
        runCatching { engine.stop() }
        runCatching { engine.stopTlsProxy() }
        runCatching { CryptoUtils.clearClientCache() }
    }

    /** Stops the embedded `tsnet` engine and wipes all tsnet state, CA cache, and encrypted metadata. */
    fun stopAndWipeState() = synchronized(lock) {
        lanBypassActive.set(false)
        cachedTlsProxy.set(null)
        runCatching { engine.stop() }
        runCatching { engine.stopTlsProxy() }
        CryptoUtils.clearClientCache()
        runCatching { wipeStoredConfig() }
        if (stateDir.exists()) {
            runCatching { stateDir.deleteRecursively() }
        }
    }

    /** Cleanly stops the embedded engine on Activity destruction while keeping persisted state for cold start. */
    fun shutdown() {
        synchronized(lock) {
            cachedTlsProxy.set(null)
            runCatching { engine.stop() }
            runCatching { engine.stopTlsProxy() }
        }
        bgExecutor.shutdownNow()
    }

    internal fun awaitReady(timeoutMs: Long): TsnetProxyConfig {
        val deadline = System.nanoTime() + timeoutMs.coerceAtLeast(1_000L) * 1_000_000L
        var lastStatus = TsnetStatus.stopped()
        while (System.nanoTime() < deadline) {
            lastStatus = status()
            if (lastStatus.state == "error") {
                val detail = lastStatus.diagnosticSummary().ifBlank { "未知错误" }
                throw IllegalStateException("内嵌安全网络接入失败：$detail")
            }
            if (lastStatus.hasLoopbackProxy &&
                (lastStatus.state == "running" ||
                    lastStatus.backendState == "Running" ||
                    lastStatus.tailnetIp.isNotBlank())
            ) {
                return TsnetProxyConfig(
                    host = lastStatus.proxyHost,
                    port = lastStatus.proxyPort,
                    username = lastStatus.proxyUser,
                    password = lastStatus.proxyPassword,
                )
            }
            try {
                Thread.sleep(POLL_INTERVAL_MS)
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                throw IllegalStateException("内嵌安全网络接入已取消")
            }
        }
        val detail = lastStatus.diagnosticSummary().takeIf { it.isNotBlank() }
        throw IllegalStateException(
            if (detail != null) "内嵌安全网络接入超时（请检查网络连接或系统 VPN 是否放行控制面端口）：$detail"
            else "内嵌安全网络上线超时，请检查网络连接或系统 VPN 是否放行控制面端口后重试",
        )
    }

    private fun tryConsumeRebindWindow(): Boolean {
        val now = System.currentTimeMillis()
        val prev = lastRebindAtMs.get()
        if (now - prev < REBIND_DEBOUNCE_MS) return false
        return lastRebindAtMs.compareAndSet(prev, now)
    }

    private fun defaultHostname(): String {
        val model = runCatching { Build.MODEL }.getOrNull()
        return sanitizeHostname(if (model.isNullOrBlank()) "starhive-android" else "starhive-$model")
    }

    private fun atomicWriteFile(target: File, data: ByteArray) {
        val parent = target.parentFile
        if (parent != null && !parent.exists()) parent.mkdirs()
        val tmp = File(parent ?: stateDir, ".${target.name}.${System.nanoTime()}.tmp")
        try {
            FileOutputStream(tmp).use { fos ->
                fos.write(data)
                fos.fd.sync()
            }
            if (target.exists() && !tmp.renameTo(target)) {
                target.delete()
                if (!tmp.renameTo(target)) {
                    throw IllegalStateException("无法原子写入 ${target.name}")
                }
            } else if (!target.exists() && !tmp.renameTo(target)) {
                throw IllegalStateException("无法原子写入 ${target.name}")
            }
        } catch (e: Exception) {
            tmp.delete()
            throw e
        }
    }
}
