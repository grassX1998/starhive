package dev.starhive.app

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.ceil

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
 * 3. Security invariants: Strict SemVer anti-downgrade, HTTPS + GitHub host allowlist on every
 *    redirect hop, streaming APK download with size cap, and constant-time SHA-256 verification.
 */
class AndroidApkUpdater(
    private val currentVersion: String = BuildConfig.VERSION_NAME,
    private val userAgent: String = "starhive-android/$currentVersion",
    private val httpClient: OkHttpClient = defaultHttpClient(),
    private val nowMillis: () -> Long = { System.currentTimeMillis() },
) {
    companion object {
        internal const val GITHUB_OWNER = "grassX1998"
        internal const val GITHUB_REPO = "starhive"
        internal const val GITHUB_RELEASES_LATEST_WEB =
            "https://github.com/$GITHUB_OWNER/$GITHUB_REPO/releases/latest"
        internal const val GITHUB_RELEASES_API =
            "https://api.github.com/repos/$GITHUB_OWNER/$GITHUB_REPO/releases/latest"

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
        internal const val MAX_APK_BYTES = 250L * 1024 * 1024

        internal data class PendingUpdate(
            val version: String,
            val apkUrl: String,
            val shaUrl: String,
            val prefetchedSha256: String? = null,
        )

        internal data class ReleaseAssetUrls(
            val version: String,
            val apkUrl: String,
            val shaUrl: String,
        )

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
            val fileName = "Starhive-$cleanVer-android-arm64.apk"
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
    private val cachedApiRelease = AtomicReference<CachedApiRelease?>(null)
    private val installInProgress = AtomicBoolean(false)

    internal fun currentPendingUpdate(): PendingUpdate? = pendingUpdate.get()

    fun checkForUpdates(): JSONObject {
        val primaryResult = runCatching { checkViaWebRedirect() }
        if (primaryResult.isSuccess) {
            val payload = primaryResult.getOrNull()
            if (payload != null) return payload
        }
        return checkViaGithubApi(primaryFailure = primaryResult.exceptionOrNull())
    }

    /**
     * Primary zero-quota check via `github.com/<owner>/<repo>/releases/latest` 302 Location.
     * Returns `null` when the redirect response is unexpected so the caller can fall back to the API.
     */
    private fun checkViaWebRedirect(): JSONObject? {
        val tag = fetchLatestTagViaRedirect() ?: return null
        if (!isNewerSemver(tag, currentVersion)) {
            pendingUpdate.set(null)
            return JSONObject().put("status", "idle").put("version", currentVersion)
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
                JSONObject().put("status", "available").put("version", urls.version)
            }
            ShaPrefetchResult.NotFound -> {
                // Release exists but Android APK asset has not been published for this tag
                pendingUpdate.set(null)
                JSONObject().put("status", "idle").put("version", currentVersion)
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

    private fun checkViaGithubApi(primaryFailure: Throwable?): JSONObject {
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
                    return evaluateApiRelease(cached.version, cached.apkUrl, cached.shaUrl)
                }
                if (!res.isSuccessful) {
                    val errMsg = formatGithubHttpError(
                        statusCode = res.code,
                        rateLimitRemaining = res.header("X-RateLimit-Remaining"),
                        rateLimitResetEpochSec = res.header("X-RateLimit-Reset"),
                        responseBody = res.body?.string(),
                        nowMs = nowMillis(),
                    )
                    return JSONObject().put("status", "error").put("error", errMsg)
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
                evaluateApiRelease(tag, apkUrl, shaUrl)
            }
        } catch (e: Exception) {
            val detail = e.message ?: primaryFailure?.message ?: "update check failed"
            JSONObject().put("status", "error").put("error", detail)
        }
    }

    private fun evaluateApiRelease(
        tag: String?,
        apkUrl: String?,
        shaUrl: String?,
    ): JSONObject {
        if (tag != null &&
            SEMVER_STRICT.matches(tag) &&
            isNewerSemver(tag, currentVersion) &&
            apkUrl != null &&
            shaUrl != null &&
            isAllowedGithubAssetUrl(apkUrl) &&
            isAllowedGithubAssetUrl(shaUrl)
        ) {
            pendingUpdate.set(PendingUpdate(version = tag, apkUrl = apkUrl, shaUrl = shaUrl))
            return JSONObject().put("status", "available").put("version", tag)
        }
        pendingUpdate.set(null)
        return JSONObject().put("status", "idle").put("version", currentVersion)
    }

    fun downloadVerifyAndInstall(
        updatesDir: File,
        ensureInstallPermission: () -> Unit,
        launchInstaller: (File) -> Unit,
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

            val expectedSha = pending.prefetchedSha256?.takeIf { SHA256_HEX.matches(it) }
                ?: fetchSha256OrThrow(shaUrl)

            updatesDir.mkdirs()
            val tmpApk = File(updatesDir, ".Starhive-$ver-android-arm64.apk.tmp")
            val finalApk = File(updatesDir, "Starhive-$ver-android-arm64.apk")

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
                val bodyStream = res.body?.byteStream() ?: throw IllegalStateException("empty APK body")
                val digest = MessageDigest.getInstance("SHA-256")
                val buf = ByteArray(32 * 1024)
                var total = 0L
                try {
                    FileOutputStream(tmpApk).use { fos ->
                        while (true) {
                            val n = bodyStream.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > MAX_APK_BYTES) throw SecurityException("APK exceeds maximum size limit")
                            digest.update(buf, 0, n)
                            fos.write(buf, 0, n)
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

            launchInstaller(finalApk)
        } finally {
            installInProgress.set(false)
        }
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
