package dev.starhive.app

import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.MessageDigest

class AndroidApkUpdaterTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun mockClient(handler: (Request) -> Response): OkHttpClient {
        return OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain -> handler(chain.request()) })
            .build()
    }

    private fun response(
        req: Request,
        code: Int,
        body: String = "",
        headers: Map<String, String> = emptyMap(),
    ): Response {
        val builder = Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("HTTP $code")
            .body(body.toResponseBody("text/plain; charset=utf-8".toMediaType()))
        for ((k, v) in headers) {
            builder.header(k, v)
        }
        return builder.build()
    }

    private fun sha256Hex(bytes: ByteArray): String {
        return MessageDigest.getInstance("SHA-256")
            .digest(bytes)
            .joinToString("") { "%02x".format(it) }
    }

    @Test
    fun parseLatestTagFromLocation_validAndInvalidInputs() {
        assertEquals(
            "0.170.0",
            AndroidApkUpdater.parseLatestTagFromLocation(
                "https://github.com/grassX1998/starhive/releases/tag/v0.170.0",
            ),
        )
        assertEquals(
            "1.2.3",
            AndroidApkUpdater.parseLatestTagFromLocation(
                "https://github.com/grassX1998/starhive/releases/tag/1.2.3/",
            ),
        )
        assertEquals(
            "0.171.2",
            AndroidApkUpdater.parseLatestTagFromLocation(
                "/grassX1998/starhive/releases/tag/v0.171.2?ref=latest",
            ),
        )
        assertNull(AndroidApkUpdater.parseLatestTagFromLocation(null))
        assertNull(AndroidApkUpdater.parseLatestTagFromLocation("http://github.com/grassX1998/starhive/releases/tag/v0.170.0"))
        assertNull(AndroidApkUpdater.parseLatestTagFromLocation("https://evil.example/grassX1998/starhive/releases/tag/v0.170.0"))
        assertNull(AndroidApkUpdater.parseLatestTagFromLocation("https://github.com/other/repo/releases/tag/v0.170.0"))
        assertNull(AndroidApkUpdater.parseLatestTagFromLocation("https://github.com/grassX1998/starhive/releases/tag/v0.170.0-beta.1"))
    }

    @Test
    fun isNewerSemver_enforcesStrictUpgradeOnly() {
        assertTrue(AndroidApkUpdater.isNewerSemver("0.170.0", "0.169.9"))
        assertTrue(AndroidApkUpdater.isNewerSemver("v1.0.0", "0.99.99"))
        assertTrue(AndroidApkUpdater.isNewerSemver("0.170.1", "0.170.0-rc.1+build42"))
        assertFalse(AndroidApkUpdater.isNewerSemver("0.170.0", "0.170.0"))
        assertFalse(AndroidApkUpdater.isNewerSemver("0.169.0", "0.170.0"))
        assertFalse(AndroidApkUpdater.isNewerSemver("0.170.1-beta", "0.170.0"))
    }

    @Test
    fun isAllowedGithubAssetUrl_enforcesHttpsAndHostAllowlist() {
        assertTrue(AndroidApkUpdater.isAllowedGithubAssetUrl("https://github.com/grassX1998/starhive/releases/download/v0.170.0/Starhive-0.170.0-android-arm64.apk"))
        assertTrue(AndroidApkUpdater.isAllowedGithubAssetUrl("https://release-assets.githubusercontent.com/some/asset"))
        assertFalse(AndroidApkUpdater.isAllowedGithubAssetUrl("http://github.com/grassX1998/starhive/releases/download/v0.170.0/a.apk"))
        assertFalse(AndroidApkUpdater.isAllowedGithubAssetUrl("https://attacker.com/Starhive-0.170.0-android-arm64.apk"))
    }

    @Test
    fun formatGithubHttpError_diagnosesRateLimitAndForbidden() {
        val nowMs = 1_700_000_000_000L
        val resetSec = (nowMs / 1000L + 15L * 60L).toString()
        val rateLimited = AndroidApkUpdater.formatGithubHttpError(
            statusCode = 403,
            rateLimitRemaining = "0",
            rateLimitResetEpochSec = resetSec,
            responseBody = """{"message":"API rate limit exceeded for 1.2.3.4"}""",
            nowMs = nowMs,
        )
        assertTrue(rateLimited.contains("频次限制"))
        assertTrue(rateLimited.contains("HTTP 403"))
        assertTrue(rateLimited.contains("约 15 分钟后重置"))

        val tooMany = AndroidApkUpdater.formatGithubHttpError(
            statusCode = 429,
            rateLimitRemaining = null,
            rateLimitResetEpochSec = null,
            responseBody = "",
            nowMs = nowMs,
        )
        assertTrue(tooMany.contains("频次限制"))
        assertTrue(tooMany.contains("HTTP 429"))

        val forbidden = AndroidApkUpdater.formatGithubHttpError(
            statusCode = 403,
            rateLimitRemaining = "50",
            rateLimitResetEpochSec = null,
            responseBody = """{"message":"Forbidden"}""",
            nowMs = nowMs,
        )
        assertTrue(forbidden.contains("拒绝访问"))
        assertFalse(forbidden.contains("频次限制"))
    }

    @Test
    fun checkForUpdates_primaryHead302ZeroApiQuotaSuccess() {
        val requests = mutableListOf<String>()
        val expectedSha = sha256Hex("fake-apk-bytes".toByteArray())
        val client = mockClient { req ->
            requests.add("${req.method} ${req.url}")
            assertEquals("starhive-android/0.169.0", req.header("User-Agent"))
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> response(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.170.0"),
                )
                "https://github.com/grassX1998/starhive/releases/download/v0.170.0/Starhive-0.170.0-android-arm64.apk.sha256" ->
                    response(req, 200, "$expectedSha  Starhive-0.170.0-android-arm64.apk\n")
                else -> throw AssertionError("unexpected request: ${req.method} ${req.url}")
            }
        }

        val updater = AndroidApkUpdater(currentVersion = "0.169.0", httpClient = client)
        val result = updater.checkForUpdates()

        assertEquals("available", result.getString("status"))
        assertEquals("0.170.0", result.getString("version"))
        assertEquals(expectedSha, updater.currentPendingUpdate()?.prefetchedSha256)
        assertTrue(requests.none { it.contains("api.github.com") })
        assertEquals(2, requests.size)
        assertTrue(requests[0].startsWith("HEAD "))
    }

    @Test
    fun checkForUpdates_primaryHead405FallsBackToGetNoRedirect() {
        val methods = mutableListOf<String>()
        val expectedSha = sha256Hex("apk".toByteArray())
        val client = mockClient { req ->
            if (req.url.toString() == AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB) {
                methods.add(req.method)
                if (req.method == "HEAD") {
                    response(req, 405)
                } else {
                    response(
                        req,
                        302,
                        headers = mapOf("Location" to "/grassX1998/starhive/releases/tag/v0.171.0"),
                    )
                }
            } else {
                response(req, 200, expectedSha)
            }
        }

        val updater = AndroidApkUpdater(currentVersion = "0.170.0", httpClient = client)
        val result = updater.checkForUpdates()

        assertEquals("available", result.getString("status"))
        assertEquals("0.171.0", result.getString("version"))
        assertEquals(listOf("HEAD", "GET"), methods)
    }

    @Test
    fun checkForUpdates_primarySha404ReturnsIdleSafely() {
        val client = mockClient { req ->
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> response(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.172.0"),
                )
                else -> response(req, 404, "Not Found")
            }
        }

        val updater = AndroidApkUpdater(currentVersion = "0.170.0", httpClient = client)
        val result = updater.checkForUpdates()

        assertEquals("idle", result.getString("status"))
        assertEquals("0.170.0", result.getString("version"))
        assertNull(updater.currentPendingUpdate())
    }

    @Test
    fun checkForUpdates_fallsBackToApiWithEtag304Caching() {
        var apiCalls = 0
        val seenIfNoneMatch = mutableListOf<String?>()
        val apiPayload = """
            {
              "tag_name": "v0.173.0",
              "assets": [
                {
                  "name": "Starhive-0.173.0-android-arm64.apk",
                  "browser_download_url": "https://github.com/grassX1998/starhive/releases/download/v0.173.0/Starhive-0.173.0-android-arm64.apk"
                },
                {
                  "name": "Starhive-0.173.0-android-arm64.apk.sha256",
                  "browser_download_url": "https://github.com/grassX1998/starhive/releases/download/v0.173.0/Starhive-0.173.0-android-arm64.apk.sha256"
                }
              ]
            }
        """.trimIndent()

        val client = mockClient { req ->
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> response(req, 502, "Bad Gateway")
                AndroidApkUpdater.GITHUB_RELEASES_API -> {
                    apiCalls += 1
                    seenIfNoneMatch.add(req.header("If-None-Match"))
                    if (apiCalls == 1) {
                        response(req, 200, apiPayload, headers = mapOf("ETag" to """W/"abc123""""))
                    } else {
                        response(req, 304)
                    }
                }
                else -> throw AssertionError("unexpected url: ${req.url}")
            }
        }

        val updater = AndroidApkUpdater(currentVersion = "0.170.0", httpClient = client)
        val first = updater.checkForUpdates()
        val second = updater.checkForUpdates()

        assertEquals("available", first.getString("status"))
        assertEquals("0.173.0", first.getString("version"))
        assertEquals("available", second.getString("status"))
        assertEquals("0.173.0", second.getString("version"))
        assertEquals(listOf(null, """W/"abc123""""), seenIfNoneMatch)
    }

    @Test
    fun checkForUpdates_api403RateLimitReturnsFriendlyChineseError() {
        val nowMs = 1_700_000_000_000L
        val resetSec = (nowMs / 1000L + 20L * 60L).toString()
        val client = mockClient { req ->
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> response(req, 503)
                AndroidApkUpdater.GITHUB_RELEASES_API -> response(
                    req,
                    403,
                    body = """{"message":"API rate limit exceeded"}""",
                    headers = mapOf(
                        "X-RateLimit-Remaining" to "0",
                        "X-RateLimit-Reset" to resetSec,
                    ),
                )
                else -> throw AssertionError("unexpected url: ${req.url}")
            }
        }

        val updater = AndroidApkUpdater(
            currentVersion = "0.170.0",
            httpClient = client,
            nowMillis = { nowMs },
        )
        val result = updater.checkForUpdates()

        assertEquals("error", result.getString("status"))
        val err = result.getString("error")
        assertTrue(err.contains("频次限制"))
        assertTrue(err.contains("约 20 分钟后重置"))
    }

    @Test
    fun downloadVerifyAndInstall_reusesPrefetchedShaAndVerifiesBytes() {
        val apkBytes = "signed-starhive-apk-payload".toByteArray()
        val expectedSha = sha256Hex(apkBytes)
        var shaRequests = 0
        var apkRequests = 0
        val client = mockClient { req ->
            assertEquals("starhive-android/0.169.0", req.header("User-Agent"))
            when {
                req.url.toString() == AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> response(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.170.0"),
                )
                req.url.toString().endsWith(".sha256") -> {
                    shaRequests += 1
                    response(req, 200, "$expectedSha  Starhive-0.170.0-android-arm64.apk")
                }
                req.url.toString().endsWith(".apk") -> {
                    apkRequests += 1
                    Response.Builder()
                        .request(req)
                        .protocol(Protocol.HTTP_1_1)
                        .code(200)
                        .message("OK")
                        .body(apkBytes.toResponseBody("application/vnd.android.package-archive".toMediaType()))
                        .build()
                }
                else -> throw AssertionError("unexpected url: ${req.url}")
            }
        }

        val updater = AndroidApkUpdater(currentVersion = "0.169.0", httpClient = client)
        assertEquals("available", updater.checkForUpdates().getString("status"))

        val updatesDir = tempFolder.newFolder("updates")
        var installedFile: File? = null
        updater.downloadVerifyAndInstall(
            updatesDir = updatesDir,
            ensureInstallPermission = {},
            launchInstaller = { installedFile = it },
        )

        assertNotNull(installedFile)
        assertTrue(installedFile!!.exists())
        assertEquals("Starhive-0.170.0-android-arm64.apk", installedFile!!.name)
        assertEquals(apkBytes.size.toLong(), installedFile!!.length())
        // SHA-256 was prefetched during checkForUpdates and reused without a second network request
        assertEquals(1, shaRequests)
        assertEquals(1, apkRequests)
    }

    @Test
    fun downloadVerifyAndInstall_rejectsCorruptedApkAndCleansTempFile() {
        val expectedSha = sha256Hex("expected-apk".toByteArray())
        val corruptedBytes = "tampered-apk".toByteArray()
        val client = mockClient { req ->
            when {
                req.url.toString() == AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> response(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.170.0"),
                )
                req.url.toString().endsWith(".sha256") -> response(req, 200, expectedSha)
                else -> Response.Builder()
                    .request(req)
                    .protocol(Protocol.HTTP_1_1)
                    .code(200)
                    .message("OK")
                    .body(corruptedBytes.toResponseBody("application/octet-stream".toMediaType()))
                    .build()
            }
        }

        val updater = AndroidApkUpdater(currentVersion = "0.169.0", httpClient = client)
        assertEquals("available", updater.checkForUpdates().getString("status"))

        val updatesDir = tempFolder.newFolder("updates-bad")
        try {
            updater.downloadVerifyAndInstall(
                updatesDir = updatesDir,
                ensureInstallPermission = {},
                launchInstaller = { fail("installer must not be launched on SHA mismatch") },
            )
            fail("expected SecurityException on SHA mismatch")
        } catch (e: SecurityException) {
            assertTrue(e.message.orEmpty().contains("SHA-256"))
        }
        assertEquals(0, updatesDir.listFiles()?.size ?: 0)
    }
}
