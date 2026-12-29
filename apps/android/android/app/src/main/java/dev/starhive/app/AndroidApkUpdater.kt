package dev.starhive.app

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.ceil

enum class AutoUpdatePolicy(val wireValue: String) {
    WIFI_ONLY("wifi_only"),
    ALWAYS("always"),
    MANUAL("manual"),
    ;

    companion object {
        fun fromWireValue(raw: String?): AutoUpdatePolicy {
            return when (raw?.trim()?.lowercase()) {
                "always" -> ALWAYS
                "manual" -> MANUAL
                else -> WIFI_ONLY
            }
        }
    }
}

interface ApkUpdatePrefsStore {
    fun getLastCheckAtMs(): Long
    fun setLastCheckAtMs(value: Long)
    fun getAutoUpdatePolicy(): String?
    fun setAutoUpdatePolicy(value: String)
    fun getDismissedVersion(): String?
    fun setDismissedVersion(version: String?)
}

class InMemoryApkUpdatePrefsStore(
    initialLastCheckAtMs: Long = 0L,
    initialPolicy: String? = AutoUpdatePolicy.WIFI_ONLY.wireValue,
    initialDismissedVersion: String? = null,
) : ApkUpdatePrefsStore {
    @Volatile
    private var lastCheckAtMs: Long = initialLastCheckAtMs

    @Volatile
    private var policy: String? = initialPolicy

    @Volatile
    private var dismissedVersion: String? = initialDismissedVersion

    override fun getLastCheckAtMs(): Long = lastCheckAtMs

    override fun setLastCheckAtMs(value: Long) {
        lastCheckAtMs = value
    }

    override fun getAutoUpdatePolicy(): String? = policy

    override fun setAutoUpdatePolicy(value: String) {
        policy = value
    }

    override fun getDismissedVersion(): String? = dismissedVersion

    override fun setDismissedVersion(version: String?) {
        dismissedVersion = version
    }
}

class SharedPrefsApkUpdatePrefsStore(context: Context) : ApkUpdatePrefsStore {
    companion object {
        private const val PREFS_NAME = "starhive_apk_updater"
        private const val KEY_LAST_CHECK_AT_MS = "last_check_at_ms"
        private const val KEY_AUTO_UPDATE_POLICY = "auto_update_policy"
        private const val KEY_DISMISSED_VERSION = "dismissed_version"
    }

    private val prefs = context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    override fun getLastCheckAtMs(): Long = prefs.getLong(KEY_LAST_CHECK_AT_MS, 0L)

    override fun setLastCheckAtMs(value: Long) {
        prefs.edit().putLong(KEY_LAST_CHECK_AT_MS, value).apply()
    }

    override fun getAutoUpdatePolicy(): String? = prefs.getString(KEY_AUTO_UPDATE_POLICY, null)

    override fun setAutoUpdatePolicy(value: String) {
        prefs.edit().putString(KEY_AUTO_UPDATE_POLICY, value).apply()
    }

    override fun getDismissedVersion(): String? = prefs.getString(KEY_DISMISSED_VERSION, null)

    override fun setDismissedVersion(version: String?) {
        val editor = prefs.edit()
        if (version.isNullOrBlank()) editor.remove(KEY_DISMISSED_VERSION)
        else editor.putString(KEY_DISMISSED_VERSION, version)
        editor.apply()
    }
}

/**
 * Zero-API-quota in-app APK updater pinned to `grassX1998/starhive`.
 *
 * Strategy:
 * 1. Primary path: `HEAD https://github.com/grassX1998/starhive/releases/latest` with redirects
 *    disabled (falling back to `GET` on HTTP 405), parsing the latest release tag from the 302
 *    `Location` header without consuming `api.github.com`'s 60 req/hr unauthenticated IP quota.
 *    When a strictly newer SemVer is detected, constructs the signed ARM64 APK and `.sha256` URLs
 *    and performs a lightweight `.sha256` prefetch to confirm asset availability.
 * 2. Fallback path: Only if the primary redirect check fails, falls back to `api.github.com`
 *    with `If-None-Match` (ETag) caching so 304 responses reuse the cached release without
 *    consuming quota.
 * 3. Background pre-download & lifecycle: Persistent cooldown throttling, unmetered Wi-Fi policy
 *    gating (`wifi_only` / `always` / `manual`), SHA-256 verified cache reuse, stale APK/`.tmp`
 *    cleanup, streaming download progress callbacks, and version dismissal persistence.
 * 4. Security invariants: Strict SemVer anti-downgrade, HTTPS + GitHub host allowlist on every
 *    redirect hop, streaming APK download with size cap, and constant-time SHA-256 verification.
 */
class AndroidApkUpdater(
    private val currentVersion: String = BuildConfig.VERSION_NAME,
    private val userAgent: String = "starhive-android/$currentVersion",
    private val httpClient: OkHttpClient = defaultHttpClient(),
    private val nowMillis: () -> Long = { System.currentTimeMillis() },
    private val prefsStore: ApkUpdatePrefsStore = InMemoryApkUpdatePrefsStore(),
    private val isUnmeteredNetwork: () -> Boolean = { true },
    private val updatesDirProvider: (() -> File)? = null,
    private val webBundleManager: AndroidWebBundleManager? = null,
    private val onStateChanged: ((JSONObject) -> Unit)? = null,
) {
    companion object {
        internal const val GITHUB_OWNER = "grassX1998"
        internal const val GITHUB_REPO = "starhive"
        internal const val GITHUB_RELEASES_LATEST_WEB =
            "https://github.com/$GITHUB_OWNER/$GITHUB_REPO/releases/latest"
        internal const val GITHUB_RELEASES_API =
            "https://api.github.com/repos/$GITHUB_OWNER/$GITHUB_REPO/releases/latest"

        internal const val DEFAULT_CHECK_COOLDOWN_MS = 2L * 60 * 60 * 1000 // 2 hours
        internal const val MAX_APK_BYTES = 250L * 1024 * 1024

        private val SEMVER_STRICT = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$")
        private val SHA256_HEX = Regex("^[0-9a-f]{64}$")
        private val REDIRECT_CODES = setOf(301, 302, 303, 307, 308)
        private val RELEASE_TAG_PATH_REGEX =
            Regex("^/$GITHUB_OWNER/$GITHUB_REPO/releases/tag/v?(\\d+\\.\\d+\\.\\d+)/?$")

        internal val ALLOWED_GITHUB_HOSTS = setOf(
            "api.github.com",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com",
        )

        internal data class PendingUpdate(
            val version: String,
            val apkUrl: String,
            val shaUrl: String,
            val prefetchedSha256: String? = null,
        )

        internal data class PendingHotUpdate(
            val manifest: AndroidWebBundleManager.Companion.WebBundleManifest,
            val tgzUrl: String,
        )

        internal data class ReleaseAssetUrls(
            val version: String,
            val apkUrl: String,
            val shaUrl: String,
        )

        internal data class UpdateStateSnapshot(
            val status: String = "idle",
            val mode: String = "shell",
            val version: String? = null,
            val progress: Int? = null,
            val error: String? = null,
            val policy: AutoUpdatePolicy = AutoUpdatePolicy.WIFI_ONLY,
            val dismissedVersion: String? = null,
        ) {
            fun toJson(): JSONObject {
                return JSONObject().apply {
                    put("status", status)
                    put("mode", mode)
                    put("policy", policy.wireValue)
                    version?.takeIf { it.isNotBlank() }?.let { put("version", it) }
                    progress?.let { put("progress", it.coerceIn(0, 100)) }
                    error?.takeIf { it.isNotBlank() }?.let { put("error", it) }
                    dismissedVersion?.takeIf { it.isNotBlank() }?.let { put("dismissedVersion", it) }
                }
            }
        }

        private data class CachedApiRelease(
            val etag: String,
            val version: String?,
            val apkUrl: String?,
            val shaUrl: String?,
        )

        fun defaultHttpClient(): OkHttpClient {
            return OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(30, TimeUnit.SECONDS)
                // Verify every redirect hop stays on HTTPS + whitelisted GitHub release domains
                .addNetworkInterceptor { chain ->
                    val req = chain.request()
                    val url = req.url
                    if (url.scheme != "https" || url.host.lowercase() !in ALLOWED_GITHUB_HOSTS) {
                        throw SecurityException("blocked redirect to untrusted host: ${url.host}")
                    }
                    chain.proceed(req)
                }
                .build()
        }

        fun isUnmeteredNetwork(context: Context): Boolean {
            return runCatching {
                val cm = context.applicationContext.getSystemService(ConnectivityManager::class.java)
                    ?: return@runCatching false
                val active = cm.activeNetwork ?: return@runCatching false
                val caps = cm.getNetworkCapabilities(active) ?: return@runCatching false
                caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
                    caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
            }.getOrDefault(false)
        }

        internal fun apkFileNameForVersion(version: String): String {
            val cleanVer = version.trim().removePrefix("v")
            require(SEMVER_STRICT.matches(cleanVer)) { "invalid release version format: $version" }
            return "Starhive-$cleanVer-android-arm64.apk"
        }

        internal fun isAllowedGithubAssetUrl(rawUrl: String): Boolean {
            val parsed = rawUrl.toHttpUrlOrNull() ?: return false
            return parsed.scheme == "https" && parsed.host.lowercase() in ALLOWED_GITHUB_HOSTS
        }

        internal fun isNewerSemver(candidate: String, current: String): Boolean {
            val cMatch = SEMVER_STRICT.matchEntire(candidate.trim().removePrefix("v")) ?: return false
            val curClean = current.trim().removePrefix("v").substringBefore('-').substringBefore('+')
            val curMatch = SEMVER_STRICT.matchEntire(curClean) ?: return false
            for (i in 1..3) {
                val cv = cMatch.groupValues[i].toInt()
                val curV = curMatch.groupValues[i].toInt()
                if (cv != curV) return cv > curV
            }
            return false
        }

        internal fun parseLatestTagFromLocation(location: String?): String? {
            val raw = location?.trim()?.takeIf { it.isNotEmpty() } ?: return null
            val path = if (raw.startsWith("/")) {
                raw.substringBefore('?').substringBefore('#')
            } else {
                val parsed = raw.toHttpUrlOrNull() ?: return null
                if (parsed.scheme != "https" || parsed.host.lowercase() != "github.com") {
                    return null
                }
                parsed.encodedPath
            }
            val match = RELEASE_TAG_PATH_REGEX.matchEntire(path) ?: return null
            return match.groupValues[1]
        }

        internal fun buildReleaseAssetUrls(version: String): ReleaseAssetUrls {
            val cleanVer = version.trim().removePrefix("v")
            require(SEMVER_STRICT.matches(cleanVer)) { "invalid release version format: $version" }
            val base = "https://github.com/$GITHUB_OWNER/$GITHUB_REPO/releases/download/v$cleanVer"
            val fileName = apkFileNameForVersion(cleanVer)
            return ReleaseAssetUrls(
                version = cleanVer,
                apkUrl = "$base/$fileName",
                shaUrl = "$base/$fileName.sha256",
            )
        }

        internal fun parseSha256Content(rawBody: String?): String? {
            return rawBody.orEmpty()
                .trim()
                .split(Regex("\\s+"))
                .firstOrNull()
                ?.lowercase()
                ?.takeIf { SHA256_HEX.matches(it) }
        }

        internal fun computeFileSha256(file: File): String {
            val digest = MessageDigest.getInstance("SHA-256")
            val buf = ByteArray(32 * 1024)
            FileInputStream(file).use { fis ->
                while (true) {
                    val n = fis.read(buf)
                    if (n <= 0) break
                    digest.update(buf, 0, n)
                }
            }
            return digest.digest().joinToString("") { "%02x".format(it) }
        }

        internal fun verifyCachedApk(updatesDir: File, version: String, expectedSha256: String): File? {
            val cleanVer = version.trim().removePrefix("v")
            if (!SEMVER_STRICT.matches(cleanVer) || !SHA256_HEX.matches(expectedSha256)) return null
            val candidate = File(updatesDir, apkFileNameForVersion(cleanVer))
            if (!candidate.exists() || !candidate.isFile) return null
            val len = candidate.length()
            if (len <= 0L || len > MAX_APK_BYTES) {
                candidate.delete()
                return null
            }
            val actualSha = runCatching { computeFileSha256(candidate) }.getOrNull()
            if (actualSha != null && CryptoUtils.constantTimeEquals(actualSha, expectedSha256)) {
                return candidate
            }
            candidate.delete()
            return null
        }

        internal fun cleanupUpdatesDir(updatesDir: File, keepApkName: String? = null): Int {
            if (!updatesDir.exists() || !updatesDir.isDirectory) return 0
            val files = updatesDir.listFiles() ?: return 0
            var removed = 0
            for (file in files) {
                if (!file.isFile) continue
                val name = file.name
                val isTemp = name.endsWith(".tmp")
                val isStaleApk = name.startsWith("Starhive-") &&
                    name.endsWith("-android-arm64.apk") &&
                    name != keepApkName
                if (isTemp || isStaleApk) {
                    if (file.delete()) removed += 1
                }
            }
            return removed
        }

        internal fun formatGithubHttpError(
            statusCode: Int,
            rateLimitRemaining: String?,
            rateLimitResetEpochSec: String?,
            responseBody: String?,
            nowMs: Long = System.currentTimeMillis(),
        ): String {
            val apiMessage = runCatching {
                val body = responseBody?.trim().orEmpty()
                if (body.startsWith("{")) JSONObject(body).optString("message") else ""
            }.getOrDefault("")
            val isRateLimited = statusCode == 429 || (
                statusCode == 403 && (
                    rateLimitRemaining?.trim() == "0" ||
                        apiMessage.contains("rate limit", ignoreCase = true)
                    )
                )
            if (isRateLimited) {
                val resetSec = rateLimitResetEpochSec?.trim()?.toLongOrNull()
                val resetHint = if (resetSec != null && resetSec > 0L) {
                    val remainingMs = resetSec * 1000L - nowMs
                    if (remainingMs <= 0L) {
                        "，配额即将重置"
                    } else {
                        val minutes = ceil(remainingMs / 60_000.0).toLong().coerceAtLeast(1L)
                        "，约 $minutes 分钟后重置"
                    }
                } else {
                    ""
                }
                return "GitHub 访问触发频次限制（HTTP $statusCode$resetHint），请稍后重试或前往 Releases 页面手动下载"
            }
            if (statusCode == 403) {
                return "GitHub 拒绝访问（HTTP 403），请检查当前网络或代理出口后重试"
            }
            return "GitHub 更新检查失败（HTTP $statusCode）"
        }
    }

    private val noRedirectClient: OkHttpClient = httpClient.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        .build()

    private val pendingUpdate = AtomicReference<PendingUpdate?>(null)
    private val pendingHotUpdate = AtomicReference<PendingHotUpdate?>(null)
    private val cachedApiRelease = AtomicReference<CachedApiRelease?>(null)
    private val checkInProgress = AtomicBoolean(false)
    private val downloadInProgress = AtomicBoolean(false)
    private val installInProgress = AtomicBoolean(false)
    private val stateRef = AtomicReference(buildInitialState())

    private fun effectiveCurrentVersion(): String =
        webBundleManager?.effectiveVersion() ?: currentVersion

    private fun buildInitialState(): UpdateStateSnapshot {
        val policy = AutoUpdatePolicy.fromWireValue(prefsStore.getAutoUpdatePolicy())
        val dismissed = prefsStore.getDismissedVersion()?.takeIf { it.isNotBlank() }
        val stagedHot = webBundleManager?.pendingBundleVersion()
        if (stagedHot != null && isNewerSemver(stagedHot, effectiveCurrentVersion())) {
            return UpdateStateSnapshot(
                status = "downloaded",
                mode = "hot",
                version = stagedHot,
                progress = 100,
                policy = policy,
                dismissedVersion = dismissed,
            )
        }
        return UpdateStateSnapshot(
            status = "idle",
            mode = "shell",
            version = effectiveCurrentVersion(),
            policy = policy,
            dismissedVersion = dismissed,
        )
    }

    internal fun currentPendingUpdate(): PendingUpdate? = pendingUpdate.get()

    internal fun isHotUpdateActive(): Boolean {
        val cur = stateRef.get()
        if (cur.mode != "hot") return false
        return pendingHotUpdate.get() != null || webBundleManager?.pendingBundleVersion() != null
    }

    fun getAutoUpdatePolicy(): AutoUpdatePolicy {
        return AutoUpdatePolicy.fromWireValue(prefsStore.getAutoUpdatePolicy())
    }

    fun getDismissedVersion(): String? {
        return prefsStore.getDismissedVersion()?.takeIf { it.isNotBlank() }
    }

    fun getUpdateState(): JSONObject {
        val cur = stateRef.get()
        val synced = cur.copy(
            policy = getAutoUpdatePolicy(),
            dismissedVersion = getDismissedVersion(),
        )
        stateRef.set(synced)
        return synced.toJson()
    }

    fun setAutoUpdatePolicy(rawPolicy: String): JSONObject {
        val nextPolicy = AutoUpdatePolicy.fromWireValue(rawPolicy)
        prefsStore.setAutoUpdatePolicy(nextPolicy.wireValue)
        return updateState { it.copy(policy = nextPolicy) }
    }

    fun dismissUpdateVersion(version: String?): JSONObject {
        val clean = version?.trim()?.removePrefix("v")?.takeIf { SEMVER_STRICT.matches(it) }
        prefsStore.setDismissedVersion(clean)
        return updateState { it.copy(dismissedVersion = clean) }
    }

    fun shouldRunAutoCheck(
        nowMs: Long = nowMillis(),
        cooldownMs: Long = DEFAULT_CHECK_COOLDOWN_MS,
    ): Boolean {
        val last = prefsStore.getLastCheckAtMs()
        if (last <= 0L) return true
        if (nowMs < last) return true
        return (nowMs - last) >= cooldownMs
    }

    fun shouldAutoDownload(
        policy: AutoUpdatePolicy = getAutoUpdatePolicy(),
        unmetered: Boolean = isUnmeteredNetwork(),
    ): Boolean {
        return when (policy) {
            AutoUpdatePolicy.ALWAYS -> true
            AutoUpdatePolicy.WIFI_ONLY -> unmetered
            AutoUpdatePolicy.MANUAL -> false
        }
    }

    fun checkForUpdates(): JSONObject {
        return checkForUpdates(
            force = true,
            autoDownload = false,
            updatesDir = updatesDirProvider?.invoke(),
        )
    }

    fun checkForUpdates(
        force: Boolean,
        autoDownload: Boolean,
        updatesDir: File? = updatesDirProvider?.invoke(),
        cooldownMs: Long = DEFAULT_CHECK_COOLDOWN_MS,
    ): JSONObject {
        val currentState = stateRef.get()
        if (!force) {
            if (currentState.status == "downloading" ||
                currentState.status == "installing" ||
                currentState.status == "checking"
            ) {
                return getUpdateState()
            }
            if (!shouldRunAutoCheck(nowMillis(), cooldownMs)) {
                // Cooldown active; if a pending update is already available and policy now permits auto-download,
                // opportunistically pre-download without hitting GitHub check endpoints again.
                if (autoDownload && currentState.status == "available" && shouldAutoDownload()) {
                    return runCatching {
                        if (currentState.mode == "hot" && pendingHotUpdate.get() != null) {
                            downloadPendingHotBundle()
                        } else if (updatesDir != null) {
                            downloadPendingApk(updatesDir)
                        }
                        getUpdateState()
                    }.getOrElse { getUpdateState() }
                }
                return getUpdateState()
            }
        }

        if (!checkInProgress.compareAndSet(false, true)) {
            return getUpdateState()
        }
        try {
            updateState {
                it.copy(
                    status = "checking",
                    progress = null,
                    error = null,
                )
            }
            val primaryResult = runCatching { checkViaWebRedirect(autoDownload) }
            val rawPayload = if (primaryResult.isSuccess && primaryResult.getOrNull() != null) {
                primaryResult.getOrNull()!!
            } else {
                checkViaGithubApi(primaryFailure = primaryResult.exceptionOrNull(), autoDownload = autoDownload)
            }

            val status = rawPayload.optString("status", "idle")
            val mode = rawPayload.optString("mode", "shell")
            if (status == "error") {
                val err = rawPayload.optString("error", "update check failed")
                return updateState {
                    it.copy(
                        status = "error",
                        mode = mode,
                        progress = null,
                        error = err,
                    )
                }
            }

            prefsStore.setLastCheckAtMs(nowMillis())

            // Web OTA hot-update path already resolved (downloaded / available / idle)
            if (mode == "hot") {
                val ver = rawPayload.optString("version", effectiveCurrentVersion())
                val prog = if (status == "downloaded") 100 else null
                return updateState {
                    it.copy(
                        status = status,
                        mode = "hot",
                        version = ver,
                        progress = prog,
                        error = null,
                    )
                }
            }

            if (status != "available") {
                if (updatesDir != null) {
                    cleanupUpdatesDir(updatesDir, keepApkName = null)
                }
                return updateState {
                    it.copy(
                        status = "idle",
                        mode = "shell",
                        version = effectiveCurrentVersion(),
                        progress = null,
                        error = null,
                    )
                }
            }

            val pending = pendingUpdate.get()
            if (pending == null) {
                return updateState {
                    it.copy(
                        status = "idle",
                        mode = "shell",
                        version = effectiveCurrentVersion(),
                        progress = null,
                        error = null,
                    )
                }
            }

            // Check if verified APK already exists in cacheDir/updates/
            if (updatesDir != null) {
                val expectedSha = pending.prefetchedSha256?.takeIf { SHA256_HEX.matches(it) }
                    ?: runCatching { fetchSha256OrThrow(pending.shaUrl) }.getOrNull()?.also { sha ->
                        pendingUpdate.set(pending.copy(prefetchedSha256 = sha))
                    }
                if (expectedSha != null) {
                    val cachedFile = verifyCachedApk(updatesDir, pending.version, expectedSha)
                    if (cachedFile != null) {
                        cleanupUpdatesDir(updatesDir, keepApkName = cachedFile.name)
                        return updateState {
                            it.copy(
                                status = "downloaded",
                                mode = "shell",
                                version = pending.version,
                                progress = 100,
                                error = null,
                            )
                        }
                    }
                }
            }

            val availableState = updateState {
                it.copy(
                    status = "available",
                    mode = "shell",
                    version = pending.version,
                    progress = null,
                    error = null,
                )
            }

            if (autoDownload && updatesDir != null && shouldAutoDownload()) {
                return runCatching {
                    downloadPendingApk(updatesDir)
                    getUpdateState()
                }.getOrElse { e ->
                    updateState {
                        it.copy(
                            status = "error",
                            mode = "shell",
                            version = pending.version,
                            progress = null,
                            error = e.message ?: "APK 下载失败",
                        )
                    }
                }
            }

            return availableState
        } finally {
            checkInProgress.set(false)
        }
    }

    fun triggerAutoDownloadIfEligible(updatesDir: File? = updatesDirProvider?.invoke()): JSONObject {
        val cur = stateRef.get()
        if (cur.status != "available" || !shouldAutoDownload()) return getUpdateState()
        if (cur.mode == "hot" && pendingHotUpdate.get() != null) {
            return runCatching {
                downloadPendingHotBundle()
                getUpdateState()
            }.getOrElse { e ->
                updateState {
                    it.copy(
                        status = "error",
                        mode = "hot",
                        progress = null,
                        error = e.message ?: "Web 热更新下载失败",
                    )
                }
            }
        }
        if (updatesDir == null || pendingUpdate.get() == null) return getUpdateState()
        return runCatching {
            downloadPendingApk(updatesDir)
            getUpdateState()
        }.getOrElse { e ->
            updateState {
                it.copy(
                    status = "error",
                    mode = "shell",
                    progress = null,
                    error = e.message ?: "APK 下载失败",
                )
            }
        }
    }

    fun downloadPendingHotBundle(onProgress: ((Int) -> Unit)? = null): File {
        val manager = webBundleManager ?: throw IllegalStateException("web bundle manager not configured")
        if (!downloadInProgress.compareAndSet(false, true)) {
            throw IllegalStateException("update download already in progress")
        }
        try {
            val pending = pendingHotUpdate.get() ?: throw IllegalStateException("no pending Web OTA bundle")
            val ver = pending.manifest.version
            updateState {
                it.copy(
                    status = "downloading",
                    mode = "hot",
                    version = ver,
                    progress = 0,
                    error = null,
                )
            }
            val slotDir = manager.downloadAndStageBundle(pending.manifest, pending.tgzUrl) { pct ->
                onProgress?.invoke(pct)
                if (pct in 1..99) {
                    updateState {
                        it.copy(
                            status = "downloading",
                            mode = "hot",
                            version = ver,
                            progress = pct,
                            error = null,
                        )
                    }
                }
            }
            pendingHotUpdate.set(null)
            onProgress?.invoke(100)
            updateState {
                it.copy(
                    status = "downloaded",
                    mode = "hot",
                    version = ver,
                    progress = 100,
                    error = null,
                )
            }
            return slotDir
        } catch (e: Exception) {
            updateState {
                it.copy(
                    status = "error",
                    mode = "hot",
                    progress = null,
                    error = e.message ?: "Web 热更新下载失败",
                )
            }
            throw e
        } finally {
            downloadInProgress.set(false)
        }
    }

    fun applyPendingHotUpdate(onActivated: () -> Unit): Boolean {
        val manager = webBundleManager ?: return false
        if (pendingHotUpdate.get() != null) {
            downloadPendingHotBundle()
        }
        val activated = manager.activatePendingBundleNow()
        if (!activated) return false
        updateState {
            it.copy(
                status = "idle",
                mode = "hot",
                version = manager.effectiveVersion(),
                progress = null,
                error = null,
            )
        }
        onActivated()
        return true
    }

    fun downloadPendingApk(
        updatesDir: File,
        onProgress: ((Int) -> Unit)? = null,
    ): File {
        if (!downloadInProgress.compareAndSet(false, true)) {
            throw IllegalStateException("APK download already in progress")
        }
        try {
            val pending = pendingUpdate.get() ?: throw IllegalStateException("no pending APK update")
            val apkUrl = pending.apkUrl
            val shaUrl = pending.shaUrl
            val ver = pending.version.takeIf { SEMVER_STRICT.matches(it) }
                ?: throw IllegalStateException("invalid release version format")
            require(isAllowedGithubAssetUrl(apkUrl) && isAllowedGithubAssetUrl(shaUrl)) {
                "untrusted APK download URL"
            }

            val expectedSha = pending.prefetchedSha256?.takeIf { SHA256_HEX.matches(it) }
                ?: fetchSha256OrThrow(shaUrl).also { fetched ->
                    pendingUpdate.set(pending.copy(prefetchedSha256 = fetched))
                }

            updatesDir.mkdirs()
            val cachedApk = verifyCachedApk(updatesDir, ver, expectedSha)
            if (cachedApk != null) {
                cleanupUpdatesDir(updatesDir, keepApkName = cachedApk.name)
                onProgress?.invoke(100)
                updateState {
                    it.copy(
                        status = "downloaded",
                        version = ver,
                        progress = 100,
                        error = null,
                    )
                }
                return cachedApk
            }

            val finalName = apkFileNameForVersion(ver)
            val tmpApk = File(updatesDir, ".$finalName.tmp")
            val finalApk = File(updatesDir, finalName)
            if (tmpApk.exists()) tmpApk.delete()

            updateState {
                it.copy(
                    status = "downloading",
                    version = ver,
                    progress = 0,
                    error = null,
                )
            }
            onProgress?.invoke(0)

            val apkReq = Request.Builder()
                .url(apkUrl)
                .get()
                .header("User-Agent", userAgent)
                .build()
            // Stream APK directly to disk while hashing (prevents OOM on large APKs)
            httpClient.newCall(apkReq).execute().use { res ->
                if (!res.isSuccessful) {
                    throw IllegalStateException("failed to download APK (HTTP ${res.code})")
                }
                val body = res.body ?: throw IllegalStateException("empty APK body")
                val contentLength = body.contentLength()
                val bodyStream = body.byteStream()
                val digest = MessageDigest.getInstance("SHA-256")
                val buf = ByteArray(32 * 1024)
                var total = 0L
                var lastReportedProgress = 0
                try {
                    FileOutputStream(tmpApk).use { fos ->
                        while (true) {
                            val n = bodyStream.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > MAX_APK_BYTES) throw SecurityException("APK exceeds maximum size limit")
                            digest.update(buf, 0, n)
                            fos.write(buf, 0, n)
                            if (contentLength > 0L) {
                                val pct = ((total * 100L) / contentLength).toInt().coerceIn(0, 99)
                                if (pct - lastReportedProgress >= 2) {
                                    lastReportedProgress = pct
                                    onProgress?.invoke(pct)
                                    updateState {
                                        it.copy(
                                            status = "downloading",
                                            version = ver,
                                            progress = pct,
                                            error = null,
                                        )
                                    }
                                }
                            }
                        }
                        fos.fd.sync()
                    }
                } catch (e: Exception) {
                    tmpApk.delete()
                    throw e
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (!CryptoUtils.constantTimeEquals(actualSha, expectedSha)) {
                    tmpApk.delete()
                    throw SecurityException("APK SHA-256 verification failed")
                }
                if (finalApk.exists()) finalApk.delete()
                if (!tmpApk.renameTo(finalApk)) {
                    tmpApk.delete()
                    throw IllegalStateException("failed to finalize downloaded APK")
                }
            }

            cleanupUpdatesDir(updatesDir, keepApkName = finalApk.name)
            onProgress?.invoke(100)
            updateState {
                it.copy(
                    status = "downloaded",
                    version = ver,
                    progress = 100,
                    error = null,
                )
            }
            return finalApk
        } catch (e: Exception) {
            updateState {
                it.copy(
                    status = "error",
                    progress = null,
                    error = e.message ?: "APK 下载失败",
                )
            }
            throw e
        } finally {
            downloadInProgress.set(false)
        }
    }

    fun markInstalling(version: String? = pendingUpdate.get()?.version): JSONObject {
        return updateState {
            it.copy(
                status = "installing",
                version = version ?: it.version,
                progress = 100,
                error = null,
            )
        }
    }

    fun markInstallSucceeded(): JSONObject {
        val ver = pendingUpdate.get()?.version ?: stateRef.get().version ?: currentVersion
        pendingUpdate.set(null)
        return updateState {
            it.copy(
                status = "idle",
                version = ver,
                progress = null,
                error = null,
            )
        }
    }

    fun markInstallAborted(updatesDir: File? = updatesDirProvider?.invoke()): JSONObject {
        val pending = pendingUpdate.get()
        val hasCached = if (pending != null && updatesDir != null) {
            val file = File(updatesDir, apkFileNameForVersion(pending.version))
            file.exists() && file.isFile && file.length() > 0L
        } else {
            false
        }
        return updateState {
            it.copy(
                status = if (hasCached) "downloaded" else if (pending != null) "available" else "idle",
                version = pending?.version ?: currentVersion,
                progress = if (hasCached) 100 else null,
                error = null,
            )
        }
    }

    fun markInstallError(message: String): JSONObject {
        return updateState {
            it.copy(
                status = "error",
                progress = null,
                error = message.ifBlank { "APK 安装失败" },
            )
        }
    }

    /**
     * Evaluates Web OTA hot-update eligibility for [tag] before falling back to Stage 1 APK update.
     * Returns a terminal JSON payload when handled as `mode = "hot"` (or verification error),
     * or `null` to gracefully degrade to Stage 1 `mode = "shell"` APK update.
     *
     * When [requireExplicitShellGate] is `true` (remote [tag] is already equal to or older than
     * [effectiveCurrentVersion] due to a previously applied Web OTA bundle, while still newer than
     * [currentVersion]), only explicit shell-gate failures ([RequiresShellUpdate] / [Blacklisted])
     * degrade to Stage 1 APK upgrade; transient [NotAvailable] stays `idle` to avoid false prompts.
     */
    private fun tryEvaluateWebOtaForTag(
        tag: String,
        autoDownload: Boolean,
        requireExplicitShellGate: Boolean = false,
    ): JSONObject? {
        val manager = webBundleManager ?: return null
        if (!manager.isConfigured()) return null
        return when (val outcome = manager.evaluateRelease(tag)) {
            is AndroidWebBundleManager.Companion.BundleCheckOutcome.AlreadyStaged -> {
                pendingUpdate.set(null)
                pendingHotUpdate.set(null)
                JSONObject()
                    .put("status", "downloaded")
                    .put("mode", "hot")
                    .put("version", outcome.manifest.version)
            }
            is AndroidWebBundleManager.Companion.BundleCheckOutcome.HotUpdateAvailable -> {
                pendingUpdate.set(null)
                pendingHotUpdate.set(PendingHotUpdate(outcome.manifest, outcome.tgzUrl))
                if (autoDownload && shouldAutoDownload()) {
                    return runCatching {
                        downloadPendingHotBundle()
                        JSONObject()
                            .put("status", "downloaded")
                            .put("mode", "hot")
                            .put("version", outcome.manifest.version)
                    }.getOrElse { e ->
                        JSONObject()
                            .put("status", "error")
                            .put("mode", "hot")
                            .put("error", e.message ?: "Web 热更新下载失败")
                    }
                }
                JSONObject()
                    .put("status", "available")
                    .put("mode", "hot")
                    .put("version", outcome.manifest.version)
            }
            AndroidWebBundleManager.Companion.BundleCheckOutcome.UpToDate -> {
                pendingUpdate.set(null)
                pendingHotUpdate.set(null)
                JSONObject()
                    .put("status", "idle")
                    .put("mode", "hot")
                    .put("version", effectiveCurrentVersion())
            }
            is AndroidWebBundleManager.Companion.BundleCheckOutcome.VerificationFailed -> {
                pendingUpdate.set(null)
                pendingHotUpdate.set(null)
                JSONObject()
                    .put("status", "error")
                    .put("mode", "hot")
                    .put("error", outcome.error)
            }
            is AndroidWebBundleManager.Companion.BundleCheckOutcome.RequiresShellUpdate,
            is AndroidWebBundleManager.Companion.BundleCheckOutcome.Blacklisted,
            -> {
                pendingHotUpdate.set(null)
                null
            }
            AndroidWebBundleManager.Companion.BundleCheckOutcome.NotAvailable -> {
                pendingHotUpdate.set(null)
                if (requireExplicitShellGate) {
                    pendingUpdate.set(null)
                    JSONObject()
                        .put("status", "idle")
                        .put("mode", "hot")
                        .put("version", effectiveCurrentVersion())
                } else {
                    null
                }
            }
        }
    }

    /**
     * Primary zero-quota check via `github.com/<owner>/<repo>/releases/latest` 302 Location.
     * Returns `null` when the redirect response is unexpected so the caller can fall back to the API.
     */
    private fun checkViaWebRedirect(autoDownload: Boolean): JSONObject? {
        val tag = fetchLatestTagViaRedirect() ?: return null
        val newerThanEffective = isNewerSemver(tag, effectiveCurrentVersion())
        val newerThanShell = isNewerSemver(tag, currentVersion)
        if (!newerThanEffective && !newerThanShell) {
            pendingUpdate.set(null)
            pendingHotUpdate.set(null)
            return JSONObject().put("status", "idle").put("mode", "shell").put("version", effectiveCurrentVersion())
        }
        tryEvaluateWebOtaForTag(
            tag = tag,
            autoDownload = autoDownload,
            requireExplicitShellGate = !newerThanEffective,
        )?.let { return it }

        if (!newerThanShell) {
            pendingUpdate.set(null)
            return JSONObject().put("status", "idle").put("mode", "shell").put("version", effectiveCurrentVersion())
        }
        val urls = buildReleaseAssetUrls(tag)
        require(isAllowedGithubAssetUrl(urls.apkUrl) && isAllowedGithubAssetUrl(urls.shaUrl)) {
            "untrusted APK download URL"
        }
        return when (val prefetch = prefetchSha256(urls.shaUrl)) {
            is ShaPrefetchResult.Ready -> {
                pendingUpdate.set(
                    PendingUpdate(
                        version = urls.version,
                        apkUrl = urls.apkUrl,
                        shaUrl = urls.shaUrl,
                        prefetchedSha256 = prefetch.sha256,
                    ),
                )
                JSONObject().put("status", "available").put("mode", "shell").put("version", urls.version)
            }
            ShaPrefetchResult.NotFound -> {
                // Release exists but Android APK asset has not been published for this tag
                pendingUpdate.set(null)
                JSONObject().put("status", "idle").put("mode", "shell").put("version", effectiveCurrentVersion())
            }
            is ShaPrefetchResult.Failed -> {
                // Trigger API fallback (or surface error if fallback also fails)
                throw IllegalStateException(prefetch.reason)
            }
        }
    }

    private fun fetchLatestTagViaRedirect(): String? {
        val headReq = Request.Builder()
            .url(GITHUB_RELEASES_LATEST_WEB)
            .head()
            .header("User-Agent", userAgent)
            .build()
        noRedirectClient.newCall(headReq).execute().use { res ->
            if (res.code in REDIRECT_CODES) {
                return parseLatestTagFromLocation(res.header("Location"))
            }
            if (res.code != 405) {
                return null
            }
        }
        // Some proxies reject HEAD with 405; retry once with GET (redirects still disabled)
        val getReq = Request.Builder()
            .url(GITHUB_RELEASES_LATEST_WEB)
            .get()
            .header("User-Agent", userAgent)
            .build()
        noRedirectClient.newCall(getReq).execute().use { res ->
            if (res.code in REDIRECT_CODES) {
                return parseLatestTagFromLocation(res.header("Location"))
            }
            return null
        }
    }

    private sealed class ShaPrefetchResult {
        data class Ready(val sha256: String) : ShaPrefetchResult()
        data object NotFound : ShaPrefetchResult()
        data class Failed(val reason: String) : ShaPrefetchResult()
    }

    private fun prefetchSha256(shaUrl: String): ShaPrefetchResult {
        val req = Request.Builder()
            .url(shaUrl)
            .get()
            .header("User-Agent", userAgent)
            .build()
        return httpClient.newCall(req).execute().use { res ->
            when {
                res.code == 404 -> ShaPrefetchResult.NotFound
                !res.isSuccessful -> ShaPrefetchResult.Failed("APK 校验文件获取失败（HTTP ${res.code}）")
                else -> {
                    val parsed = parseSha256Content(res.body?.string())
                    if (parsed != null) ShaPrefetchResult.Ready(parsed)
                    else ShaPrefetchResult.Failed("APK 校验文件格式异常")
                }
            }
        }
    }

    private fun checkViaGithubApi(primaryFailure: Throwable?, autoDownload: Boolean): JSONObject {
        return try {
            val cached = cachedApiRelease.get()
            val reqBuilder = Request.Builder()
                .url(GITHUB_RELEASES_API)
                .get()
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", userAgent)
            if (cached != null && cached.etag.isNotBlank()) {
                reqBuilder.header("If-None-Match", cached.etag)
            }
            httpClient.newCall(reqBuilder.build()).execute().use { res ->
                if (res.code == 304 && cached != null) {
                    return evaluateApiRelease(cached.version, cached.apkUrl, cached.shaUrl, autoDownload)
                }
                if (!res.isSuccessful) {
                    val errMsg = formatGithubHttpError(
                        statusCode = res.code,
                        rateLimitRemaining = res.header("X-RateLimit-Remaining"),
                        rateLimitResetEpochSec = res.header("X-RateLimit-Reset"),
                        responseBody = res.body?.string(),
                        nowMs = nowMillis(),
                    )
                    return JSONObject().put("status", "error").put("mode", "shell").put("error", errMsg)
                }
                val release = JSONObject(res.body?.string().orEmpty())
                val tag = release.optString("tag_name").trim().removePrefix("v")
                val assets = release.optJSONArray("assets")
                var apkUrl: String? = null
                var shaUrl: String? = null
                if (assets != null) {
                    for (i in 0 until assets.length()) {
                        val a = assets.getJSONObject(i)
                        val name = a.optString("name")
                        val dl = a.optString("browser_download_url")
                        if (name.endsWith("-android-arm64.apk") && isAllowedGithubAssetUrl(dl)) apkUrl = dl
                        if (name.endsWith("-android-arm64.apk.sha256") && isAllowedGithubAssetUrl(dl)) shaUrl = dl
                    }
                }
                val etag = res.header("ETag")?.trim().orEmpty()
                if (etag.isNotEmpty()) {
                    cachedApiRelease.set(
                        CachedApiRelease(
                            etag = etag,
                            version = tag.takeIf { it.isNotEmpty() },
                            apkUrl = apkUrl,
                            shaUrl = shaUrl,
                        ),
                    )
                }
                evaluateApiRelease(tag, apkUrl, shaUrl, autoDownload)
            }
        } catch (e: Exception) {
            val detail = e.message ?: primaryFailure?.message ?: "update check failed"
            JSONObject().put("status", "error").put("mode", "shell").put("error", detail)
        }
    }

    private fun evaluateApiRelease(
        tag: String?,
        apkUrl: String?,
        shaUrl: String?,
        autoDownload: Boolean,
    ): JSONObject {
        if (tag != null && SEMVER_STRICT.matches(tag)) {
            val newerThanEffective = isNewerSemver(tag, effectiveCurrentVersion())
            val newerThanShell = isNewerSemver(tag, currentVersion)
            if (newerThanEffective || newerThanShell) {
                tryEvaluateWebOtaForTag(
                    tag = tag,
                    autoDownload = autoDownload,
                    requireExplicitShellGate = !newerThanEffective,
                )?.let { return it }
            }
            if (newerThanShell &&
                apkUrl != null &&
                shaUrl != null &&
                isAllowedGithubAssetUrl(apkUrl) &&
                isAllowedGithubAssetUrl(shaUrl)
            ) {
                pendingUpdate.set(PendingUpdate(version = tag, apkUrl = apkUrl, shaUrl = shaUrl))
                return JSONObject().put("status", "available").put("mode", "shell").put("version", tag)
            }
        }
        pendingUpdate.set(null)
        return JSONObject().put("status", "idle").put("mode", "shell").put("version", effectiveCurrentVersion())
    }

    fun downloadVerifyAndInstall(
        updatesDir: File,
        ensureInstallPermission: () -> Unit,
        launchInstaller: (File) -> Unit,
        onProgress: ((Int) -> Unit)? = null,
    ) {
        if (!installInProgress.compareAndSet(false, true)) {
            throw IllegalStateException("APK update already in progress")
        }
        try {
            val pending = pendingUpdate.get() ?: throw IllegalStateException("no pending APK update")
            val apkUrl = pending.apkUrl
            val shaUrl = pending.shaUrl
            val ver = pending.version.takeIf { SEMVER_STRICT.matches(it) }
                ?: throw IllegalStateException("invalid release version format")
            require(isAllowedGithubAssetUrl(apkUrl) && isAllowedGithubAssetUrl(shaUrl)) {
                "untrusted APK download URL"
            }

            ensureInstallPermission()

            val finalApk = downloadPendingApk(updatesDir, onProgress)
            markInstalling(ver)
            launchInstaller(finalApk)
        } finally {
            installInProgress.set(false)
        }
    }

    private fun updateState(transform: (UpdateStateSnapshot) -> UpdateStateSnapshot): JSONObject {
        val next = stateRef.updateAndGet { prev ->
            transform(
                prev.copy(
                    policy = getAutoUpdatePolicy(),
                    dismissedVersion = getDismissedVersion(),
                ),
            )
        }
        val json = next.toJson()
        onStateChanged?.invoke(json)
        return json
    }

    private fun fetchSha256OrThrow(shaUrl: String): String {
        val req = Request.Builder()
            .url(shaUrl)
            .get()
            .header("User-Agent", userAgent)
            .build()
        return httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) {
                throw IllegalStateException("failed to fetch APK sha256 (HTTP ${res.code})")
            }
            parseSha256Content(res.body?.string())
                ?: throw IllegalStateException("invalid APK sha256 file format")
        }
    }
}
