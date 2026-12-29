package dev.starhive.app

import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.security.MessageDigest
import java.util.zip.GZIPOutputStream

class AndroidWebBundleManagerTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun toPublicKeyPem(spkiB64: String): String {
        return "-----BEGIN PUBLIC KEY-----\n$spkiB64\n-----END PUBLIC KEY-----\n"
    }

    private fun sha256Hex(bytes: ByteArray): String {
        return MessageDigest.getInstance("SHA-256")
            .digest(bytes)
            .joinToString("") { "%02x".format(it) }
    }

    private data class TarEntrySpec(
        val name: String,
        val content: ByteArray = ByteArray(0),
        val typeFlag: Byte = '0'.code.toByte(),
    )

    private fun buildTarGzBytes(entries: List<TarEntrySpec>): ByteArray {
        val out = ByteArrayOutputStream()
        GZIPOutputStream(out).use { gzip ->
            for (entry in entries) {
                val header = ByteArray(512)
                val nameBytes = entry.name.toByteArray(Charsets.UTF_8)
                require(nameBytes.size <= 100) { "test entry name too long: ${entry.name}" }
                System.arraycopy(nameBytes, 0, header, 0, nameBytes.size)
                writeOctal(header, 100, 8, if (entry.typeFlag == '5'.code.toByte()) 0x1EDL else 0x1A4L)
                writeOctal(header, 108, 8, 0L)
                writeOctal(header, 116, 8, 0L)
                val size = if (entry.typeFlag == '0'.code.toByte()) entry.content.size.toLong() else 0L
                writeOctal(header, 124, 12, size)
                writeOctal(header, 136, 12, 1_700_000_000L)
                for (i in 148..155) header[i] = ' '.code.toByte()
                header[156] = entry.typeFlag
                System.arraycopy("ustar\u0000".toByteArray(Charsets.US_ASCII), 0, header, 257, 6)
                System.arraycopy("00".toByteArray(Charsets.US_ASCII), 0, header, 263, 2)

                var sum = 0L
                for (b in header) sum += (b.toInt() and 0xFF).toLong()
                writeOctal(header, 148, 8, sum)

                gzip.write(header)
                if (size > 0L) {
                    gzip.write(entry.content)
                    val rem = (size % 512L).toInt()
                    if (rem != 0) gzip.write(ByteArray(512 - rem))
                }
            }
            gzip.write(ByteArray(1024))
        }
        return out.toByteArray()
    }

    private fun writeOctal(buf: ByteArray, offset: Int, length: Int, value: Long) {
        val oct = java.lang.Long.toOctalString(value)
        val padded = oct.padStart(length - 1, '0')
        val bytes = padded.toByteArray(Charsets.US_ASCII)
        System.arraycopy(bytes, 0, buf, offset, bytes.size)
        buf[offset + length - 1] = 0
    }

    private fun buildSignedManifest(
        version: String,
        tgzBytes: ByteArray,
        privKeyB64: String,
        minAndroidShellVersion: String = "0.170.0",
        overrideSha256: String? = null,
    ): Pair<ByteArray, String> {
        val manifestJson = JSONObject()
            .put("schemaVersion", 1)
            .put("name", "starhive-desktop-bundle")
            .put("version", version)
            .put("shellApiVersion", 1)
            .put("minShellVersion", "0.40.1")
            .put("minAndroidShellVersion", minAndroidShellVersion)
            .put("artifactFile", "starhive-desktop-bundle-$version-any.tgz")
            .put("sha256", overrideSha256 ?: sha256Hex(tgzBytes))
            .put("sizeBytes", tgzBytes.size.toLong())
            .toString() + "\n"
        val manifestBytes = manifestJson.toByteArray(Charsets.UTF_8)
        val sig = CryptoUtils.signEd25519Base64(manifestBytes, privKeyB64)
        return manifestBytes to sig
    }

    private fun mockClient(handler: (Request) -> Response): OkHttpClient {
        return OkHttpClient.Builder()
            .addInterceptor(Interceptor { chain -> handler(chain.request()) })
            .build()
    }

    private fun bytesResponse(
        req: Request,
        code: Int,
        bytes: ByteArray = ByteArray(0),
        headers: Map<String, String> = emptyMap(),
    ): Response {
        val builder = Response.Builder()
            .request(req)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("HTTP $code")
            .body(bytes.toResponseBody("application/octet-stream".toMediaType()))
        for ((k, v) in headers) builder.header(k, v)
        return builder.build()
    }

    @Test
    fun verifySignedManifest_acceptsValidSignatureAndRejectsForgedOrUnconfiguredKey() {
        val kp = CryptoUtils.generateEd25519KeyPair()
        val otherKp = CryptoUtils.generateEd25519KeyPair()
        val pubPem = toPublicKeyPem(kp.pubKey)
        val tgz = buildTarGzBytes(listOf(TarEntrySpec("web/index.html", "<html>v1</html>".toByteArray())))
        val (manifestBytes, sig) = buildSignedManifest("0.171.0", tgz, kp.privKey)

        val valid = AndroidWebBundleManager.verifySignedManifest(manifestBytes, sig, pubPem)
        assertTrue(valid is AndroidWebBundleManager.Companion.ManifestVerifyResult.Valid)
        val parsed = (valid as AndroidWebBundleManager.Companion.ManifestVerifyResult.Valid).manifest
        assertEquals("0.171.0", parsed.version)
        assertEquals("0.170.0", parsed.minAndroidShellVersion)

        // Wrong public key must fail closed
        val wrongKey = AndroidWebBundleManager.verifySignedManifest(manifestBytes, sig, toPublicKeyPem(otherKp.pubKey))
        assertTrue(wrongKey is AndroidWebBundleManager.Companion.ManifestVerifyResult.Invalid)

        // Tampered manifest bytes must fail closed
        val tampered = String(manifestBytes, Charsets.UTF_8).replace("0.171.0", "0.172.0").toByteArray()
        val tamperedRes = AndroidWebBundleManager.verifySignedManifest(tampered, sig, pubPem)
        assertTrue(tamperedRes is AndroidWebBundleManager.Companion.ManifestVerifyResult.Invalid)

        // Empty/unconfigured public key must fail closed
        val emptyKey = AndroidWebBundleManager.verifySignedManifest(manifestBytes, sig, "")
        assertTrue(emptyKey is AndroidWebBundleManager.Companion.ManifestVerifyResult.Invalid)
    }

    @Test
    fun extractWebAssetsFromTarGz_extractsOnlyWebAndRejectsTraversalSymlinksAndOversize() {
        val validTgz = File(tempFolder.root, "valid.tgz")
        validTgz.writeBytes(
            buildTarGzBytes(
                listOf(
                    TarEntrySpec("web/index.html", "<!doctype html><title>OTA</title>".toByteArray()),
                    TarEntrySpec("web/assets/app.js", "console.log('ota')".toByteArray()),
                    TarEntrySpec("host/desktop-host.mjs", "export const desktopOnly = true".toByteArray()),
                ),
            ),
        )
        val outDir = File(tempFolder.root, "extracted-ok")
        val count = AndroidWebBundleManager.extractWebAssetsFromTarGz(validTgz, outDir)
        assertEquals(2, count)
        assertTrue(File(outDir, "index.html").exists())
        assertTrue(File(outDir, "assets/app.js").exists())
        assertFalse(File(outDir, "host/desktop-host.mjs").exists())
        assertFalse(File(outDir, "desktop-host.mjs").exists())

        // Path traversal (..) rejected
        val traversalTgz = File(tempFolder.root, "traversal.tgz")
        traversalTgz.writeBytes(
            buildTarGzBytes(
                listOf(
                    TarEntrySpec("web/index.html", "ok".toByteArray()),
                    TarEntrySpec("web/../evil.txt", "pwned".toByteArray()),
                ),
            ),
        )
        try {
            AndroidWebBundleManager.extractWebAssetsFromTarGz(traversalTgz, File(tempFolder.root, "out-trav"))
            fail("expected SecurityException for path traversal")
        } catch (e: SecurityException) {
            assertTrue(e.message.orEmpty().contains("traversal", ignoreCase = true))
        }

        // Symlink rejected
        val symlinkTgz = File(tempFolder.root, "symlink.tgz")
        symlinkTgz.writeBytes(
            buildTarGzBytes(
                listOf(
                    TarEntrySpec("web/index.html", "ok".toByteArray()),
                    TarEntrySpec("web/link", ByteArray(0), typeFlag = '2'.code.toByte()),
                ),
            ),
        )
        try {
            AndroidWebBundleManager.extractWebAssetsFromTarGz(symlinkTgz, File(tempFolder.root, "out-sym"))
            fail("expected SecurityException for symlink")
        } catch (e: SecurityException) {
            assertTrue(e.message.orEmpty().contains("dangerous tar entry", ignoreCase = true))
        }

        // Oversized total bytes rejected
        val bigTgz = File(tempFolder.root, "big.tgz")
        bigTgz.writeBytes(
            buildTarGzBytes(
                listOf(
                    TarEntrySpec("web/index.html", ByteArray(512) { 'A'.code.toByte() }),
                ),
            ),
        )
        try {
            AndroidWebBundleManager.extractWebAssetsFromTarGz(
                bigTgz,
                File(tempFolder.root, "out-big"),
                maxTotalBytes = 100L,
            )
            fail("expected SecurityException for oversized extraction")
        } catch (e: SecurityException) {
            assertTrue(e.message.orEmpty().contains("limit", ignoreCase = true))
        }
    }

    @Test
    fun downloadAndStageBundle_rejectsSha256MismatchAndActivatesAtomicallyOnNextBoot() {
        val kp = CryptoUtils.generateEd25519KeyPair()
        val pubPem = toPublicKeyPem(kp.pubKey)
        val tgzBytes = buildTarGzBytes(
            listOf(
                TarEntrySpec("web/index.html", "<html>v0.171.0</html>".toByteArray()),
                TarEntrySpec("web/assets/main.js", "window.__v='0.171.0'".toByteArray()),
            ),
        )
        val tamperedTgz = tgzBytes.copyOf().apply { this[this.size - 1] = (this[this.size - 1].toInt() xor 0xFF).toByte() }
        val (manifestBytes, sig) = buildSignedManifest("0.171.0", tgzBytes, kp.privKey)
        val base = "https://github.com/grassX1998/starhive/releases/download/v0.171.0"

        // 1. Tampered tgz fails SHA-256 verification
        val badClient = mockClient { req ->
            when (req.url.toString()) {
                "$base/latest-desktop-bundle.json" -> bytesResponse(req, 200, manifestBytes)
                "$base/latest-desktop-bundle.json.sig" -> bytesResponse(req, 200, sig.toByteArray())
                "$base/starhive-desktop-bundle-0.171.0-any.tgz" -> bytesResponse(req, 200, tamperedTgz)
                else -> bytesResponse(req, 404)
            }
        }
        val rootDir = File(tempFolder.root, "web-bundles")
        val badMgr = AndroidWebBundleManager(
            bundlesRootDir = rootDir,
            currentShellVersion = "0.170.0",
            trustedPublicKeyPem = pubPem,
            httpClient = badClient,
        )
        val avail = badMgr.evaluateRelease("0.171.0") as AndroidWebBundleManager.Companion.BundleCheckOutcome.HotUpdateAvailable
        try {
            badMgr.downloadAndStageBundle(avail.manifest, avail.tgzUrl)
            fail("expected SHA-256 verification failure")
        } catch (e: SecurityException) {
            assertTrue(e.message.orEmpty().contains("SHA-256"))
        }
        assertNull(badMgr.pendingBundleVersion())

        // 2. Valid tgz stages pending slot and promotes automatically on cold boot
        val okClient = mockClient { req ->
            when (req.url.toString()) {
                "$base/latest-desktop-bundle.json" -> bytesResponse(req, 200, manifestBytes)
                "$base/latest-desktop-bundle.json.sig" -> bytesResponse(req, 200, sig.toByteArray())
                "$base/starhive-desktop-bundle-0.171.0-any.tgz" -> bytesResponse(req, 200, tgzBytes)
                else -> bytesResponse(req, 404)
            }
        }
        val mgr = AndroidWebBundleManager(
            bundlesRootDir = rootDir,
            currentShellVersion = "0.170.0",
            trustedPublicKeyPem = pubPem,
            httpClient = okClient,
        )
        val slot = mgr.downloadAndStageBundle(avail.manifest, avail.tgzUrl)
        assertTrue(File(slot, "index.html").exists())
        assertEquals("0.171.0", mgr.pendingBundleVersion())
        assertNull(mgr.activeBundleVersion())
        assertEquals("builtin", mgr.bundleSource())

        // Cold boot promotes pending -> active (0-dialog seamless update)
        val bootedMgr = AndroidWebBundleManager(
            bundlesRootDir = rootDir,
            currentShellVersion = "0.170.0",
            trustedPublicKeyPem = pubPem,
            httpClient = okClient,
        )
        val bootState = bootedMgr.prepareActiveBundleOnBoot()
        assertEquals("0.171.0", bootState.activeVersion)
        assertEquals("0.171.0", bootState.unconfirmedVersion)
        assertEquals("0.171.0", bootedMgr.effectiveVersion())
        assertEquals("bundle", bootedMgr.bundleSource())
        assertNotNull(bootedMgr.resolveActiveAsset("index.html"))
        assertNotNull(bootedMgr.resolveActiveAsset("assets/main.js"))
        assertNull(bootedMgr.resolveActiveAsset("../state.json"))

        // Confirm health probe -> clears unconfirmedVersion
        val healthyState = bootedMgr.markActiveBundleHealthy()
        assertNull(healthyState.unconfirmedVersion)
        assertEquals("0.171.0", healthyState.activeVersion)
    }

    @Test
    fun bootHealthProbeFailure_rollsBackAndBlacklistsBadBundle() {
        val kp = CryptoUtils.generateEd25519KeyPair()
        val pubPem = toPublicKeyPem(kp.pubKey)
        val rootDir = File(tempFolder.root, "web-bundles-rollback")

        fun stageVersion(ver: String): AndroidWebBundleManager {
            val tgz = buildTarGzBytes(listOf(TarEntrySpec("web/index.html", "<html>$ver</html>".toByteArray())))
            val (mBytes, sig) = buildSignedManifest(ver, tgz, kp.privKey)
            val base = "https://github.com/grassX1998/starhive/releases/download/v$ver"
            val client = mockClient { req ->
                when (req.url.toString()) {
                    "$base/latest-desktop-bundle.json" -> bytesResponse(req, 200, mBytes)
                    "$base/latest-desktop-bundle.json.sig" -> bytesResponse(req, 200, sig.toByteArray())
                    "$base/starhive-desktop-bundle-$ver-any.tgz" -> bytesResponse(req, 200, tgz)
                    else -> bytesResponse(req, 404)
                }
            }
            val mgr = AndroidWebBundleManager(rootDir, "0.170.0", pubPem, client)
            val outcome = mgr.evaluateRelease(ver) as AndroidWebBundleManager.Companion.BundleCheckOutcome.HotUpdateAvailable
            mgr.downloadAndStageBundle(outcome.manifest, outcome.tgzUrl)
            return mgr
        }

        // Activate v0.171.0 and mark healthy
        val m1 = stageVersion("0.171.0")
        m1.prepareActiveBundleOnBoot()
        m1.markActiveBundleHealthy()
        assertEquals("0.171.0", m1.activeBundleVersion())

        // Stage v0.172.0, boot it, but simulate crash BEFORE markActiveBundleHealthy()
        val m2 = stageVersion("0.172.0")
        m2.prepareActiveBundleOnBoot()
        assertEquals("0.172.0", m2.activeBundleVersion())
        assertEquals("0.172.0", m2.currentState().unconfirmedVersion)

        // Next cold boot detects unconfirmed v0.172.0 -> blacklists v0.172.0 & rolls back to v0.171.0
        val recovered = AndroidWebBundleManager(rootDir, "0.170.0", pubPem)
        val state = recovered.prepareActiveBundleOnBoot()
        assertEquals("0.171.0", state.activeVersion)
        assertTrue("0.172.0" in state.blacklistedVersions)
        assertNull(state.unconfirmedVersion)
    }

    @Test
    fun updaterOrchestration_prefersHotOtaAndFallsBackToApkWhenMinAndroidShellVersionExceedsCurrent() {
        val kp = CryptoUtils.generateEd25519KeyPair()
        val pubPem = toPublicKeyPem(kp.pubKey)
        val hotTgz = buildTarGzBytes(listOf(TarEntrySpec("web/index.html", "<html>hot-0.171.0</html>".toByteArray())))
        val (hotManifest, hotSig) = buildSignedManifest("0.171.0", hotTgz, kp.privKey, minAndroidShellVersion = "0.170.0")
        val (shellManifest, shellSig) = buildSignedManifest("0.175.0", hotTgz, kp.privKey, minAndroidShellVersion = "0.174.0")
        val apkBytes = "fake-apk-0.175.0".toByteArray()
        val apkSha = sha256Hex(apkBytes)

        // Scenario A: minAndroidShellVersion (0.170.0) <= currentShell (0.170.0) -> mode = "hot"
        val hotClient = mockClient { req ->
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> bytesResponse(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.171.0"),
                )
                "https://github.com/grassX1998/starhive/releases/download/v0.171.0/latest-desktop-bundle.json" ->
                    bytesResponse(req, 200, hotManifest)
                "https://github.com/grassX1998/starhive/releases/download/v0.171.0/latest-desktop-bundle.json.sig" ->
                    bytesResponse(req, 200, hotSig.toByteArray())
                "https://github.com/grassX1998/starhive/releases/download/v0.171.0/starhive-desktop-bundle-0.171.0-any.tgz" ->
                    bytesResponse(req, 200, hotTgz)
                else -> bytesResponse(req, 404)
            }
        }
        val bundlesDir = File(tempFolder.root, "orch-hot")
        val hotMgr = AndroidWebBundleManager(bundlesDir, "0.170.0", pubPem, hotClient)
        val hotUpdater = AndroidApkUpdater(
            currentVersion = "0.170.0",
            httpClient = hotClient,
            prefsStore = InMemoryApkUpdatePrefsStore(initialPolicy = AutoUpdatePolicy.WIFI_ONLY.wireValue),
            isUnmeteredNetwork = { true },
            updatesDirProvider = { File(tempFolder.root, "updates-hot") },
            webBundleManager = hotMgr,
        )
        val hotRes = hotUpdater.checkForUpdates(force = true, autoDownload = true)
        assertEquals("downloaded", hotRes.getString("status"))
        assertEquals("hot", hotRes.getString("mode"))
        assertEquals("0.171.0", hotRes.getString("version"))
        assertTrue(hotUpdater.isHotUpdateActive())

        var reloaded = false
        assertTrue(hotUpdater.applyPendingHotUpdate { reloaded = true })
        assertTrue(reloaded)
        assertEquals("0.171.0", hotMgr.effectiveVersion())
        assertEquals("bundle", hotMgr.bundleSource())

        // Scenario B: minAndroidShellVersion (0.174.0) > currentShell (0.170.0) -> degrades to mode = "shell" APK
        val shellClient = mockClient { req ->
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> bytesResponse(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.175.0"),
                )
                "https://github.com/grassX1998/starhive/releases/download/v0.175.0/latest-desktop-bundle.json" ->
                    bytesResponse(req, 200, shellManifest)
                "https://github.com/grassX1998/starhive/releases/download/v0.175.0/latest-desktop-bundle.json.sig" ->
                    bytesResponse(req, 200, shellSig.toByteArray())
                "https://github.com/grassX1998/starhive/releases/download/v0.175.0/Starhive-0.175.0-android-arm64.apk.sha256" ->
                    bytesResponse(req, 200, "$apkSha  Starhive-0.175.0-android-arm64.apk\n".toByteArray())
                "https://github.com/grassX1998/starhive/releases/download/v0.175.0/Starhive-0.175.0-android-arm64.apk" ->
                    bytesResponse(req, 200, apkBytes)
                else -> bytesResponse(req, 404)
            }
        }
        val shellMgr = AndroidWebBundleManager(File(tempFolder.root, "orch-shell"), "0.170.0", pubPem, shellClient)
        val shellUpdater = AndroidApkUpdater(
            currentVersion = "0.170.0",
            httpClient = shellClient,
            prefsStore = InMemoryApkUpdatePrefsStore(initialPolicy = AutoUpdatePolicy.WIFI_ONLY.wireValue),
            isUnmeteredNetwork = { true },
            updatesDirProvider = { File(tempFolder.root, "updates-shell") },
            webBundleManager = shellMgr,
        )
        val shellRes = shellUpdater.checkForUpdates(force = true, autoDownload = true)
        assertEquals("downloaded", shellRes.getString("status"))
        assertEquals("shell", shellRes.getString("mode"))
        assertEquals("0.175.0", shellRes.getString("version"))
        assertFalse(shellUpdater.isHotUpdateActive())
    }

    @Test
    fun updaterOrchestration_triggersApkUpgradeWhenSameVersionHotOtaViolatesMinAndroidShellVersion() {
        val kp = CryptoUtils.generateEd25519KeyPair()
        val pubPem = toPublicKeyPem(kp.pubKey)
        val hotTgz = buildTarGzBytes(listOf(TarEntrySpec("web/index.html", "<html>hot-0.187.0</html>".toByteArray())))
        val (compatibleManifest, compatibleSig) =
            buildSignedManifest("0.187.0", hotTgz, kp.privKey, minAndroidShellVersion = "0.170.0")
        val (gatedManifest, gatedSig) =
            buildSignedManifest("0.187.0", hotTgz, kp.privKey, minAndroidShellVersion = "0.187.0")
        val apkBytes = "fake-apk-0.187.0".toByteArray()
        val apkSha = sha256Hex(apkBytes)

        var activeManifest = compatibleManifest
        var activeSig = compatibleSig
        val client = mockClient { req ->
            when (req.url.toString()) {
                AndroidApkUpdater.GITHUB_RELEASES_LATEST_WEB -> bytesResponse(
                    req,
                    302,
                    headers = mapOf("Location" to "https://github.com/grassX1998/starhive/releases/tag/v0.187.0"),
                )
                "https://github.com/grassX1998/starhive/releases/download/v0.187.0/latest-desktop-bundle.json" ->
                    bytesResponse(req, 200, activeManifest)
                "https://github.com/grassX1998/starhive/releases/download/v0.187.0/latest-desktop-bundle.json.sig" ->
                    bytesResponse(req, 200, activeSig.toByteArray())
                "https://github.com/grassX1998/starhive/releases/download/v0.187.0/starhive-desktop-bundle-0.187.0-any.tgz" ->
                    bytesResponse(req, 200, hotTgz)
                "https://github.com/grassX1998/starhive/releases/download/v0.187.0/Starhive-0.187.0-android-arm64.apk.sha256" ->
                    bytesResponse(req, 200, "$apkSha  Starhive-0.187.0-android-arm64.apk\n".toByteArray())
                "https://github.com/grassX1998/starhive/releases/download/v0.187.0/Starhive-0.187.0-android-arm64.apk" ->
                    bytesResponse(req, 200, apkBytes)
                else -> bytesResponse(req, 404)
            }
        }

        // Old shell 0.180.0 hot-updates to Web 0.187.0 first
        val mgr = AndroidWebBundleManager(File(tempFolder.root, "orch-same-ver"), "0.180.0", pubPem, client)
        val updater = AndroidApkUpdater(
            currentVersion = "0.180.0",
            httpClient = client,
            prefsStore = InMemoryApkUpdatePrefsStore(initialPolicy = AutoUpdatePolicy.WIFI_ONLY.wireValue),
            isUnmeteredNetwork = { true },
            updatesDirProvider = { File(tempFolder.root, "updates-same-ver") },
            webBundleManager = mgr,
        )
        assertEquals("downloaded", updater.checkForUpdates(force = true, autoDownload = true).getString("status"))
        assertTrue(updater.applyPendingHotUpdate {})
        assertEquals("0.187.0", mgr.effectiveVersion())

        // Compatible minAndroidShellVersion (0.170.0 <= 0.180.0) stays idle without forcing APK
        val idleRes = updater.checkForUpdates(force = true, autoDownload = false)
        assertEquals("idle", idleRes.getString("status"))
        assertEquals("hot", idleRes.getString("mode"))

        // When release requires newer shell (0.187.0 > 0.180.0), same-version Web OTA must NOT lock out APK upgrade
        activeManifest = gatedManifest
        activeSig = gatedSig
        val shellRes = updater.checkForUpdates(force = true, autoDownload = false)
        assertEquals("available", shellRes.getString("status"))
        assertEquals("shell", shellRes.getString("mode"))
        assertEquals("0.187.0", shellRes.getString("version"))
    }
}
