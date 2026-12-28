package dev.starhive.app

import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.security.MessageDigest
import java.util.Base64
import java.util.zip.GZIPInputStream

/**
 * Ed25519-signed Web OTA hot-update bundle manager for Android (`filesDir/web-bundles/`).
 *
 * Security & Reliability Invariants:
 * 1. Verifies `latest-desktop-bundle.json` raw bytes against `latest-desktop-bundle.json.sig`
 *    using BouncyCastle Ed25519 (via [CryptoUtils.verifyEd25519Raw]) and the build-injected
 *    SPKI public key (`BuildConfig.RELEASE_SIGNING_PUBKEY_PEM`). Fail-closed when unconfigured.
 * 2. Enforces strict SemVer anti-downgrade, `minAndroidShellVersion` compatibility gate
 *    (gracefully degrading to Stage 1 APK update when shell is too old), and GitHub HTTPS host allowlist.
 * 3. Streams `.tgz` to disk while computing constant-time SHA-256 and enforcing size limits.
 * 4. Safely extracts ONLY `web/` static assets (ignoring `host/desktop-host.mjs`), rejecting
 *    path traversal (`..`, absolute paths, backslashes, NUL), symlinks/hardlinks/special nodes,
 *    and file-count / byte-count archive bombs.
 * 5. Manages atomic slot transitions (`active` / `pending` / `previous`), boot health probe
 *    confirmation, automatic rollback & blacklisting of crashing versions, and stale slot cleanup.
 */
class AndroidWebBundleManager(
    private val bundlesRootDir: File,
    private val currentShellVersion: String = BuildConfig.VERSION_NAME,
    private val trustedPublicKeyPem: String = BuildConfig.RELEASE_SIGNING_PUBKEY_PEM,
    private val httpClient: OkHttpClient = AndroidApkUpdater.defaultHttpClient(),
    private val userAgent: String = "starhive-android/$currentShellVersion",
) {
    companion object {
        internal const val MANIFEST_FILE = "latest-desktop-bundle.json"
        internal const val SIG_FILE = "latest-desktop-bundle.json.sig"
        internal const val STATE_FILE = "state.json"
        internal const val SLOTS_DIR = "slots"

        internal const val MAX_MANIFEST_BYTES = 256 * 1024L
        internal const val MAX_BUNDLE_TGZ_BYTES = 100L * 1024 * 1024
        internal const val MAX_SINGLE_FILE_BYTES = 32L * 1024 * 1024
        internal const val MAX_TOTAL_EXTRACTED_BYTES = 128L * 1024 * 1024
        internal const val MAX_TAR_ENTRIES = 5_000
        private const val TAR_BLOCK_BYTES = 512

        private val SEMVER_STRICT = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$")
        private val SHA256_HEX = Regex("^[0-9a-f]{64}$")
        private val SAFE_FILE_NAME = Regex("^[A-Za-z0-9._-]+$")
        private val B64_STANDARD = Regex("^[A-Za-z0-9+/]+={0,2}$")
        private val ED25519_SPKI_PREFIX = byteArrayOf(
            0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
        )

        data class WebBundleManifest(
            val version: String,
            val shellApiVersion: Int,
            val minShellVersion: String,
            val minAndroidShellVersion: String,
            val artifactFile: String,
            val sha256: String,
            val sizeBytes: Long,
        )

        sealed class ManifestVerifyResult {
            data class Valid(val manifest: WebBundleManifest) : ManifestVerifyResult()
            data class Invalid(val error: String) : ManifestVerifyResult()
        }

        sealed class BundleCheckOutcome {
            data class HotUpdateAvailable(
                val manifest: WebBundleManifest,
                val tgzUrl: String,
            ) : BundleCheckOutcome()

            data class AlreadyStaged(val manifest: WebBundleManifest) : BundleCheckOutcome()
            data class RequiresShellUpdate(val manifest: WebBundleManifest) : BundleCheckOutcome()
            data class Blacklisted(val version: String) : BundleCheckOutcome()
            data object UpToDate : BundleCheckOutcome()
            data object NotAvailable : BundleCheckOutcome()
            data class VerificationFailed(val error: String) : BundleCheckOutcome()
        }

        data class BundleSlotState(
            val activeVersion: String? = null,
            val pendingVersion: String? = null,
            val previousVersion: String? = null,
            val unconfirmedVersion: String? = null,
            val blacklistedVersions: Set<String> = emptySet(),
        ) {
            fun toJson(): JSONObject {
                return JSONObject().apply {
                    activeVersion?.let { put("activeVersion", it) }
                    pendingVersion?.let { put("pendingVersion", it) }
                    previousVersion?.let { put("previousVersion", it) }
                    unconfirmedVersion?.let { put("unconfirmedVersion", it) }
                    put("blacklistedVersions", JSONArray(blacklistedVersions.sorted()))
                }
            }

            companion object {
                fun fromJson(obj: JSONObject): BundleSlotState {
                    val blacklist = LinkedHashSet<String>()
                    val arr = obj.optJSONArray("blacklistedVersions")
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val ver = arr.optString(i).trim()
                            if (SEMVER_STRICT.matches(ver)) blacklist.add(ver)
                        }
                    }
                    fun optVer(key: String): String? =
                        obj.optString(key, "").trim().takeIf { SEMVER_STRICT.matches(it) }
                    return BundleSlotState(
                        activeVersion = optVer("activeVersion"),
                        pendingVersion = optVer("pendingVersion"),
                        previousVersion = optVer("previousVersion"),
                        unconfirmedVersion = optVer("unconfirmedVersion"),
                        blacklistedVersions = blacklist,
                    )
                }
            }
        }

        internal fun parseEd25519SpkiPubKeyB64FromPem(pem: String): String? {
            val trimmed = pem.trim()
            if (trimmed.isEmpty()) return null
            val body = trimmed
                .replace("-----BEGIN PUBLIC KEY-----", "")
                .replace("-----END PUBLIC KEY-----", "")
                .replace(Regex("\\s+"), "")
            if (body.isEmpty() || !B64_STANDARD.matches(body)) return null
            val der = runCatching { Base64.getDecoder().decode(body) }.getOrNull() ?: return null
            if (der.size != 44 || !der.copyOfRange(0, 12).contentEquals(ED25519_SPKI_PREFIX)) {
                return null
            }
            return Base64.getEncoder().encodeToString(der)
        }

        internal fun decodeEd25519Signature(sigBase64: String): ByteArray? {
            val trimmed = sigBase64.trim()
            if (trimmed.isEmpty() || trimmed.length % 4 != 0 || !B64_STANDARD.matches(trimmed)) {
                return null
            }
            val decoded = runCatching { Base64.getDecoder().decode(trimmed) }.getOrNull() ?: return null
            if (decoded.size != 64) return null
            if (Base64.getEncoder().encodeToString(decoded) != trimmed) return null
            return decoded
        }

        internal fun compareSemver(a: String, b: String): Int? {
            val cleanA = a.trim().removePrefix("v").substringBefore('-').substringBefore('+')
            val cleanB = b.trim().removePrefix("v").substringBefore('-').substringBefore('+')
            val mA = SEMVER_STRICT.matchEntire(cleanA) ?: return null
            val mB = SEMVER_STRICT.matchEntire(cleanB) ?: return null
            for (i in 1..3) {
                val va = mA.groupValues[i].toInt()
                val vb = mB.groupValues[i].toInt()
                if (va != vb) return va.compareTo(vb)
            }
            return 0
        }

        internal fun meetsMinShellVersion(currentShell: String, minShell: String): Boolean {
            val cmp = compareSemver(currentShell, minShell) ?: return false
            return cmp >= 0
        }

        internal fun verifySignedManifest(
            manifestBytes: ByteArray,
            signatureBase64: String,
            trustedPubKeyPem: String,
        ): ManifestVerifyResult {
            val spkiPubB64 = parseEd25519SpkiPubKeyB64FromPem(trustedPubKeyPem)
                ?: return ManifestVerifyResult.Invalid("未配置有效的热更新 Ed25519 公钥")
            val sigBytes = decodeEd25519Signature(signatureBase64)
                ?: return ManifestVerifyResult.Invalid("热更新清单签名格式无效")
            if (!CryptoUtils.verifyEd25519Raw(manifestBytes, sigBytes, spkiPubB64)) {
                return ManifestVerifyResult.Invalid("热更新清单 Ed25519 验签失败")
            }

            val obj = runCatching { JSONObject(String(manifestBytes, Charsets.UTF_8)) }.getOrNull()
                ?: return ManifestVerifyResult.Invalid("热更新清单 JSON 解析失败")

            if (obj.optInt("schemaVersion", -1) != 1 ||
                obj.optString("name", "") != "starhive-desktop-bundle"
            ) {
                return ManifestVerifyResult.Invalid("热更新清单 schemaVersion 或 name 不匹配")
            }

            val version = obj.optString("version", "").trim()
            if (!SEMVER_STRICT.matches(version)) {
                return ManifestVerifyResult.Invalid("热更新清单 version 非法")
            }
            val shellApiVersion = obj.optInt("shellApiVersion", -1)
            if (shellApiVersion < 1) {
                return ManifestVerifyResult.Invalid("热更新清单 shellApiVersion 非法")
            }
            val minShellVersion = obj.optString("minShellVersion", "").trim()
            if (!SEMVER_STRICT.matches(minShellVersion)) {
                return ManifestVerifyResult.Invalid("热更新清单 minShellVersion 非法")
            }
            val minAndroidShellVersion = if (obj.has("minAndroidShellVersion") && !obj.isNull("minAndroidShellVersion")) {
                val raw = obj.optString("minAndroidShellVersion", "").trim()
                if (!SEMVER_STRICT.matches(raw)) {
                    return ManifestVerifyResult.Invalid("热更新清单 minAndroidShellVersion 非法")
                }
                raw
            } else {
                "0.0.0"
            }

            val artifactFile = obj.optString("artifactFile", "").trim()
            if (!SAFE_FILE_NAME.matches(artifactFile) || !artifactFile.endsWith(".tgz")) {
                return ManifestVerifyResult.Invalid("热更新清单 artifactFile 非法")
            }
            val sha256 = obj.optString("sha256", "").trim().lowercase()
            if (!SHA256_HEX.matches(sha256)) {
                return ManifestVerifyResult.Invalid("热更新清单 sha256 非法")
            }
            val sizeBytes = obj.optLong("sizeBytes", -1L)
            if (sizeBytes <= 0L || sizeBytes > MAX_BUNDLE_TGZ_BYTES) {
                return ManifestVerifyResult.Invalid("热更新清单 sizeBytes 越界")
            }

            return ManifestVerifyResult.Valid(
                WebBundleManifest(
                    version = version,
                    shellApiVersion = shellApiVersion,
                    minShellVersion = minShellVersion,
                    minAndroidShellVersion = minAndroidShellVersion,
                    artifactFile = artifactFile,
                    sha256 = sha256,
                    sizeBytes = sizeBytes,
                ),
            )
        }

        internal fun normalizeWebRelativePath(rawEntryName: String): String? {
            if (rawEntryName.isEmpty() || rawEntryName.contains('\u0000') || rawEntryName.contains('\\')) {
                return null
            }
            if (rawEntryName.any { it.code < 0x20 || it.code == 0x7f }) return null
            var cleaned = rawEntryName
            while (cleaned.startsWith("./")) cleaned = cleaned.removePrefix("./")
            if (cleaned.startsWith("/")) return null
            if (!cleaned.startsWith("web/")) return null
            val rel = cleaned.removePrefix("web/").trimEnd('/')
            if (rel.isEmpty()) return ""
            val parts = rel.split('/')
            for (seg in parts) {
                if (seg.isEmpty() || seg == "." || seg == "..") return null
            }
            return parts.joinToString("/")
        }

        /**
         * Safely extracts ONLY `web/` entries from a `.tgz` OTA bundle into [destDir].
         * Rejects symlinks, hardlinks, special files, path traversal, and decompression bombs.
         */
        internal fun extractWebAssetsFromTarGz(
            tgzFile: File,
            destDir: File,
            maxEntries: Int = MAX_TAR_ENTRIES,
            maxFileBytes: Long = MAX_SINGLE_FILE_BYTES,
            maxTotalBytes: Long = MAX_TOTAL_EXTRACTED_BYTES,
        ): Int {
            destDir.mkdirs()
            val canonicalDest = destDir.canonicalFile
            val canonicalDestPrefix = canonicalDest.path + File.separator

            var extractedFiles = 0
            var totalEntries = 0
            var totalExtractedBytes = 0L

            GZIPInputStream(BufferedInputStream(FileInputStream(tgzFile), 32 * 1024)).use { tarIn ->
                val header = ByteArray(TAR_BLOCK_BYTES)
                var nextPaxPath: String? = null
                var nextPaxSize: Long? = null
                var nextGnuLongName: String? = null

                while (true) {
                    val readHeader = readExactOrEof(tarIn, header)
                    if (!readHeader) break
                    if (isAllZeroBlock(header)) break

                    verifyTarHeaderChecksum(header)

                    val typeFlag = header[156].toInt().toChar()
                    val headerSize = parseTarOctal(header, 124, 12)
                    if (headerSize < 0L) throw SecurityException("invalid tar entry size")

                    val rawName = buildTarEntryName(header)
                    val entryName = nextPaxPath ?: nextGnuLongName ?: rawName
                    val entrySize = nextPaxSize ?: headerSize
                    nextPaxPath = null
                    nextPaxSize = null
                    nextGnuLongName = null

                    if (typeFlag == 'x' || typeFlag == 'g') {
                        if (entrySize > 64 * 1024L) throw SecurityException("oversized PAX header")
                        val paxBytes = readExactBytes(tarIn, entrySize.toInt())
                        skipTarPadding(tarIn, entrySize)
                        if (typeFlag == 'x') {
                            val pax = parsePaxHeaders(paxBytes)
                            nextPaxPath = pax["path"]
                            pax["size"]?.toLongOrNull()?.let { nextPaxSize = it }
                        }
                        continue
                    }

                    if (typeFlag == 'L') {
                        if (entrySize > 16 * 1024L) throw SecurityException("oversized GNU long name")
                        val nameBytes = readExactBytes(tarIn, entrySize.toInt())
                        skipTarPadding(tarIn, entrySize)
                        nextGnuLongName = String(nameBytes, Charsets.UTF_8).trimEnd('\u0000')
                        continue
                    }

                    totalEntries += 1
                    if (totalEntries > maxEntries) {
                        throw SecurityException("bundle exceeds maximum entry limit ($maxEntries)")
                    }

                    // Strictly reject symlinks, hardlinks, devices, FIFOs, and unknown special entries
                    if (typeFlag != '0' && typeFlag != '\u0000' && typeFlag != '5') {
                        throw SecurityException("unsupported or dangerous tar entry type: $typeFlag")
                    }

                    // Validate path safety on ALL entries first (even outside web/) so traversal payloads fail closed
                    if (entryName.startsWith("/") || entryName.contains('\\') || entryName.contains('\u0000')) {
                        throw SecurityException("unsafe tar entry path: $entryName")
                    }
                    val rawSegs = entryName.split('/')
                    if (rawSegs.any { it == ".." }) {
                        throw SecurityException("path traversal detected in tar entry: $entryName")
                    }

                    val relPath = normalizeWebRelativePath(entryName)
                    if (relPath == null) {
                        // Non-web entry (e.g., host/desktop-host.mjs): skip without writing to disk
                        skipExact(tarIn, entrySize)
                        skipTarPadding(tarIn, entrySize)
                        continue
                    }

                    if (typeFlag == '5') {
                        if (relPath.isNotEmpty()) {
                            val dir = File(canonicalDest, relPath)
                            val canon = dir.canonicalPath
                            if (canon != canonicalDest.path && !canon.startsWith(canonicalDestPrefix)) {
                                throw SecurityException("directory escapes target root: $relPath")
                            }
                            dir.mkdirs()
                        }
                        skipExact(tarIn, entrySize)
                        skipTarPadding(tarIn, entrySize)
                        continue
                    }

                    if (relPath.isEmpty()) {
                        throw SecurityException("empty web file entry path")
                    }
                    if (entrySize > maxFileBytes) {
                        throw SecurityException("bundle file exceeds size limit: $relPath")
                    }
                    if (totalExtractedBytes + entrySize > maxTotalBytes) {
                        throw SecurityException("bundle exceeds total extracted byte limit")
                    }

                    val outFile = File(canonicalDest, relPath)
                    val outCanonical = outFile.canonicalPath
                    if (!outCanonical.startsWith(canonicalDestPrefix)) {
                        throw SecurityException("file escapes target root: $relPath")
                    }
                    outFile.parentFile?.mkdirs()

                    val copyBuf = ByteArray(16 * 1024)
                    var remaining = entrySize
                    FileOutputStream(outFile).use { fos ->
                        while (remaining > 0L) {
                            val want = minOf(remaining, copyBuf.size.toLong()).toInt()
                            val n = tarIn.read(copyBuf, 0, want)
                            if (n <= 0) throw SecurityException("unexpected EOF in tar entry: $relPath")
                            fos.write(copyBuf, 0, n)
                            remaining -= n.toLong()
                            totalExtractedBytes += n.toLong()
                            if (totalExtractedBytes > maxTotalBytes) {
                                throw SecurityException("bundle exceeds total extracted byte limit")
                            }
                        }
                    }
                    skipTarPadding(tarIn, entrySize)
                    extractedFiles += 1
                }
            }

            val indexHtml = File(canonicalDest, "index.html")
            if (!indexHtml.exists() || !indexHtml.isFile || indexHtml.length() <= 0L) {
                throw SecurityException("extracted web bundle is missing index.html")
            }
            return extractedFiles
        }

        private fun isAllZeroBlock(block: ByteArray): Boolean {
            for (b in block) if (b != 0.toByte()) return false
            return true
        }

        private fun readExactOrEof(input: InputStream, buf: ByteArray): Boolean {
            var off = 0
            while (off < buf.size) {
                val n = input.read(buf, off, buf.size - off)
                if (n < 0) {
                    if (off == 0) return false
                    throw SecurityException("truncated tar header")
                }
                off += n
            }
            return true
        }

        private fun readExactBytes(input: InputStream, count: Int): ByteArray {
            val out = ByteArray(count)
            var off = 0
            while (off < count) {
                val n = input.read(out, off, count - off)
                if (n <= 0) throw SecurityException("truncated tar payload")
                off += n
            }
            return out
        }

        private fun skipExact(input: InputStream, count: Long) {
            var remaining = count
            val buf = ByteArray(8192)
            while (remaining > 0L) {
                val want = minOf(remaining, buf.size.toLong()).toInt()
                val n = input.read(buf, 0, want)
                if (n <= 0) throw SecurityException("truncated tar entry data")
                remaining -= n.toLong()
            }
        }

        private fun skipTarPadding(input: InputStream, entrySize: Long) {
            val rem = (entrySize % TAR_BLOCK_BYTES).toInt()
            if (rem != 0) {
                skipExact(input, (TAR_BLOCK_BYTES - rem).toLong())
            }
        }

        private fun verifyTarHeaderChecksum(header: ByteArray) {
            val expected = parseTarOctal(header, 148, 8)
            if (expected < 0L) throw SecurityException("invalid tar header checksum")
            var unsignedSum = 0L
            for (i in 0 until TAR_BLOCK_BYTES) {
                val b = if (i in 148..155) 32L else (header[i].toInt() and 0xFF).toLong()
                unsignedSum += b
            }
            if (unsignedSum != expected) {
                throw SecurityException("tar header checksum mismatch")
            }
        }

        private fun parseTarOctal(buf: ByteArray, offset: Int, length: Int): Long {
            var end = offset + length
            var start = offset
            while (start < end && (buf[start] == 0.toByte() || buf[start] == ' '.code.toByte())) {
                start += 1
            }
            while (end > start && (buf[end - 1] == 0.toByte() || buf[end - 1] == ' '.code.toByte())) {
                end -= 1
            }
            if (start >= end) return 0L
            var result = 0L
            for (i in start until end) {
                val c = buf[i].toInt().toChar()
                if (c !in '0'..'7') return -1L
                result = (result shl 3) + (c - '0').toLong()
            }
            return result
        }

        private fun buildTarEntryName(header: ByteArray): String {
            val name = readCString(header, 0, 100)
            val prefix = readCString(header, 345, 155)
            return if (prefix.isNotEmpty()) "$prefix/$name" else name
        }

        private fun readCString(buf: ByteArray, offset: Int, length: Int): String {
            var end = offset
            val limit = offset + length
            while (end < limit && buf[end] != 0.toByte()) end += 1
            return String(buf, offset, end - offset, Charsets.UTF_8)
        }

        private fun parsePaxHeaders(bytes: ByteArray): Map<String, String> {
            val result = LinkedHashMap<String, String>()
            val text = String(bytes, Charsets.UTF_8)
            var idx = 0
            while (idx < text.length) {
                val spaceIdx = text.indexOf(' ', idx)
                if (spaceIdx <= idx) break
                val recLen = text.substring(idx, spaceIdx).toIntOrNull() ?: break
                if (recLen <= 0 || idx + recLen > text.length) break
                val record = text.substring(spaceIdx + 1, idx + recLen).trimEnd('\n')
                val eq = record.indexOf('=')
                if (eq > 0) {
                    result[record.substring(0, eq)] = record.substring(eq + 1)
                }
                idx += recLen
            }
            return result
        }
    }

    private val stateLock = Any()

    @Volatile
    private var state: BundleSlotState = loadStateFromDisk()

    fun isConfigured(): Boolean = parseEd25519SpkiPubKeyB64FromPem(trustedPublicKeyPem) != null

    fun currentState(): BundleSlotState = state

    fun shellVersion(): String = currentShellVersion

    fun activeBundleVersion(): String? = state.activeVersion

    fun pendingBundleVersion(): String? = state.pendingVersion

    fun effectiveVersion(): String = state.activeVersion ?: currentShellVersion

    fun bundleSource(): String = if (state.activeVersion != null) "bundle" else "builtin"

    /**
     * Called once during cold start before [LocalProxyServer] serves any request:
     * 1. If a previous boot activated a bundle that never completed its health probe, rolls back
     *    and blacklists that bad version automatically.
     * 2. Clears stale bundles older than or equal to the installed native shell APK version.
     * 3. Promotes any valid staged `pendingVersion` to `activeVersion` (0-dialog seamless update).
     * 4. Verifies active slot integrity and prunes stale slots.
     */
    fun prepareActiveBundleOnBoot(): BundleSlotState = synchronized(stateLock) {
        var next = loadStateFromDisk()

        // 1. Health probe rollback: previous cold start crashed/exited before confirming healthy
        val unconfirmed = next.unconfirmedVersion
        if (unconfirmed != null) {
            val updatedBlacklist = next.blacklistedVersions + unconfirmed
            val fallback = next.previousVersion?.takeIf { prev ->
                prev != unconfirmed &&
                    prev !in updatedBlacklist &&
                    AndroidApkUpdater.isNewerSemver(prev, currentShellVersion) &&
                    isValidSlot(prev)
            }
            next = next.copy(
                activeVersion = fallback,
                previousVersion = null,
                unconfirmedVersion = null,
                blacklistedVersions = updatedBlacklist,
            )
        }

        // 2. If native APK was upgraded to >= activeVersion, drop obsolete web bundle
        val curActive = next.activeVersion
        if (curActive != null && !AndroidApkUpdater.isNewerSemver(curActive, currentShellVersion)) {
            next = next.copy(activeVersion = null, previousVersion = null, unconfirmedVersion = null)
        }

        // 3. Promote staged pendingVersion on cold start
        val pending = next.pendingVersion
        if (pending != null) {
            val pendingValid = pending !in next.blacklistedVersions &&
                AndroidApkUpdater.isNewerSemver(pending, currentShellVersion) &&
                (next.activeVersion == null || AndroidApkUpdater.isNewerSemver(pending, next.activeVersion!!)) &&
                isValidSlot(pending)
            next = if (pendingValid) {
                next.copy(
                    previousVersion = next.activeVersion,
                    activeVersion = pending,
                    pendingVersion = null,
                    unconfirmedVersion = pending,
                )
            } else {
                next.copy(pendingVersion = null)
            }
        }

        // 4. Verify active slot still exists & contains index.html
        val activeAfter = next.activeVersion
        if (activeAfter != null && (activeAfter in next.blacklistedVersions || !isValidSlot(activeAfter))) {
            val fallback = next.previousVersion?.takeIf { prev ->
                prev != activeAfter &&
                    prev !in next.blacklistedVersions &&
                    AndroidApkUpdater.isNewerSemver(prev, currentShellVersion) &&
                    isValidSlot(prev)
            }
            next = next.copy(
                activeVersion = fallback,
                previousVersion = null,
                unconfirmedVersion = null,
            )
        }

        saveStateAtomically(next)
        state = next
        cleanupUnusedSlotsLocked(next)
        next
    }

    /** Called once WebView finishes loading the loopback page cleanly, confirming the active bundle is healthy. */
    fun markActiveBundleHealthy(): BundleSlotState = synchronized(stateLock) {
        val cur = state
        if (cur.unconfirmedVersion == null) return cur
        val next = cur.copy(unconfirmedVersion = null)
        saveStateAtomically(next)
        state = next
        next
    }

    /**
     * Immediately promotes a staged `pendingVersion` to `activeVersion` so the user can reload
     * the running WebView without waiting for a cold restart.
     */
    fun activatePendingBundleNow(): Boolean = synchronized(stateLock) {
        val cur = state
        val pending = cur.pendingVersion ?: return false
        if (pending in cur.blacklistedVersions ||
            !AndroidApkUpdater.isNewerSemver(pending, currentShellVersion) ||
            !isValidSlot(pending)
        ) {
            val cleaned = cur.copy(pendingVersion = null)
            saveStateAtomically(cleaned)
            state = cleaned
            return false
        }
        val next = cur.copy(
            previousVersion = cur.activeVersion,
            activeVersion = pending,
            pendingVersion = null,
            unconfirmedVersion = pending,
        )
        saveStateAtomically(next)
        state = next
        cleanupUnusedSlotsLocked(next)
        true
    }

    /**
     * Resolves a static asset file from the currently active OTA bundle slot.
     * Returns `null` when no OTA slot is active, the path is unsafe, or the file does not exist
     * (caller automatically falls back to built-in `assets/public/`).
     */
    fun resolveActiveAsset(cleanPath: String): File? {
        val activeVer = state.activeVersion ?: return null
        if (cleanPath.isEmpty() ||
            cleanPath.startsWith("/") ||
            cleanPath.contains("..") ||
            cleanPath.contains('\\') ||
            cleanPath.contains('\u0000') ||
            cleanPath.any { it.code < 0x20 || it.code == 0x7f }
        ) {
            return null
        }
        return runCatching {
            val root = slotDir(activeVer).canonicalFile
            if (!root.isDirectory) return null
            val candidate = File(root, cleanPath).canonicalFile
            val prefix = root.path + File.separator
            if (!candidate.path.startsWith(prefix)) return null
            if (!candidate.exists() || !candidate.isFile || !candidate.canRead()) return null
            candidate
        }.getOrNull()
    }

    /**
     * Evaluates a GitHub release tag for Web OTA hot-update eligibility:
     * fetches `latest-desktop-bundle.json` + `.sig`, verifies Ed25519 signature, checks
     * `minAndroidShellVersion`, blacklist, and anti-downgrade SemVer.
     */
    fun evaluateRelease(tagVersion: String): BundleCheckOutcome {
        val cleanTag = tagVersion.trim().removePrefix("v")
        if (!SEMVER_STRICT.matches(cleanTag) || !isConfigured()) {
            return BundleCheckOutcome.NotAvailable
        }

        val base = "https://github.com/${AndroidApkUpdater.GITHUB_OWNER}/${AndroidApkUpdater.GITHUB_REPO}/releases/download/v$cleanTag"
        val manifestUrl = "$base/$MANIFEST_FILE"
        val sigUrl = "$base/$SIG_FILE"
        if (!AndroidApkUpdater.isAllowedGithubAssetUrl(manifestUrl) ||
            !AndroidApkUpdater.isAllowedGithubAssetUrl(sigUrl)
        ) {
            return BundleCheckOutcome.VerificationFailed("非法的更新清单下载地址")
        }

        val manifestBytes = fetchBoundedBytesOrNull(manifestUrl, MAX_MANIFEST_BYTES)
            ?: return BundleCheckOutcome.NotAvailable
        val sigBytes = fetchBoundedBytesOrNull(sigUrl, 4096L)
            ?: return BundleCheckOutcome.VerificationFailed("缺少热更新清单 Ed25519 签名文件")
        val sigText = String(sigBytes, Charsets.UTF_8)

        val verified = verifySignedManifest(manifestBytes, sigText, trustedPublicKeyPem)
        val manifest = when (verified) {
            is ManifestVerifyResult.Invalid -> return BundleCheckOutcome.VerificationFailed(verified.error)
            is ManifestVerifyResult.Valid -> verified.manifest
        }

        if (manifest.version != cleanTag) {
            return BundleCheckOutcome.VerificationFailed("热更新清单版本与 Release 标签不一致")
        }

        if (!meetsMinShellVersion(currentShellVersion, manifest.minAndroidShellVersion)) {
            return BundleCheckOutcome.RequiresShellUpdate(manifest)
        }

        val cur = state
        if (manifest.version in cur.blacklistedVersions) {
            return BundleCheckOutcome.Blacklisted(manifest.version)
        }

        if (!AndroidApkUpdater.isNewerSemver(manifest.version, effectiveVersion())) {
            return BundleCheckOutcome.UpToDate
        }

        if (cur.pendingVersion == manifest.version && isValidSlot(manifest.version)) {
            return BundleCheckOutcome.AlreadyStaged(manifest)
        }

        val tgzUrl = "$base/${manifest.artifactFile}"
        if (!AndroidApkUpdater.isAllowedGithubAssetUrl(tgzUrl)) {
            return BundleCheckOutcome.VerificationFailed("非法的更新包下载地址")
        }
        return BundleCheckOutcome.HotUpdateAvailable(manifest, tgzUrl)
    }

    /**
     * Streams `.tgz` to disk, verifies constant-time SHA-256 + size, safely extracts `web/`
     * into an isolated staging dir, atomically moves it into `slots/<version>`, and sets `pendingVersion`.
     */
    fun downloadAndStageBundle(
        manifest: WebBundleManifest,
        tgzUrl: String,
        onProgress: ((Int) -> Unit)? = null,
    ): File {
        require(AndroidApkUpdater.isAllowedGithubAssetUrl(tgzUrl)) { "untrusted bundle download URL" }
        require(SEMVER_STRICT.matches(manifest.version)) { "invalid bundle version" }

        bundlesRootDir.mkdirs()
        val slotsRoot = File(bundlesRootDir, SLOTS_DIR).apply { mkdirs() }
        val tmpTgz = File(bundlesRootDir, ".bundle-${manifest.version}-${System.nanoTime()}.tgz.tmp")
        val stagingDir = File(slotsRoot, ".staging-${manifest.version}-${System.nanoTime()}")

        try {
            onProgress?.invoke(0)
            val req = Request.Builder()
                .url(tgzUrl)
                .get()
                .header("User-Agent", userAgent)
                .build()

            httpClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) {
                    throw IllegalStateException("热更新包下载失败（HTTP ${res.code}）")
                }
                val body = res.body ?: throw IllegalStateException("热更新包响应为空")
                val expectedLen = if (body.contentLength() > 0L) body.contentLength() else manifest.sizeBytes
                val digest = MessageDigest.getInstance("SHA-256")
                val buf = ByteArray(32 * 1024)
                var total = 0L
                var lastReported = 0

                FileOutputStream(tmpTgz).use { fos ->
                    body.byteStream().use { ins ->
                        while (true) {
                            val n = ins.read(buf)
                            if (n <= 0) break
                            total += n.toLong()
                            if (total > MAX_BUNDLE_TGZ_BYTES) {
                                throw SecurityException("热更新包超过大小上限")
                            }
                            digest.update(buf, 0, n)
                            fos.write(buf, 0, n)
                            if (expectedLen > 0L) {
                                val pct = ((total * 90L) / expectedLen).toInt().coerceIn(0, 90)
                                if (pct - lastReported >= 3) {
                                    lastReported = pct
                                    onProgress?.invoke(pct)
                                }
                            }
                        }
                    }
                    fos.fd.sync()
                }

                if (total != manifest.sizeBytes) {
                    throw SecurityException("热更新包字节长度与清单不匹配")
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (!CryptoUtils.constantTimeEquals(actualSha, manifest.sha256)) {
                    throw SecurityException("热更新包 SHA-256 校验失败")
                }
            }

            onProgress?.invoke(92)
            extractWebAssetsFromTarGz(tmpTgz, stagingDir)
            onProgress?.invoke(98)

            val targetSlot = slotDir(manifest.version)
            synchronized(stateLock) {
                if (targetSlot.exists()) {
                    targetSlot.deleteRecursively()
                }
                if (!stagingDir.renameTo(targetSlot)) {
                    throw IllegalStateException("无法提交热更新槽位目录")
                }
                val next = state.copy(pendingVersion = manifest.version)
                saveStateAtomically(next)
                state = next
                cleanupUnusedSlotsLocked(next)
            }

            onProgress?.invoke(100)
            return targetSlot
        } catch (e: Exception) {
            stagingDir.deleteRecursively()
            throw e
        } finally {
            tmpTgz.delete()
        }
    }

    private fun fetchBoundedBytesOrNull(url: String, maxBytes: Long): ByteArray? {
        val req = Request.Builder()
            .url(url)
            .get()
            .header("User-Agent", userAgent)
            .build()
        return httpClient.newCall(req).execute().use { res ->
            if (res.code == 404) return null
            if (!res.isSuccessful) {
                throw IllegalStateException("热更新清单获取失败（HTTP ${res.code}）")
            }
            val body = res.body ?: return null
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8192)
            var total = 0L
            body.byteStream().use { ins ->
                while (true) {
                    val n = ins.read(buf)
                    if (n <= 0) break
                    total += n.toLong()
                    if (total > maxBytes) throw SecurityException("热更新清单超过大小上限")
                    out.write(buf, 0, n)
                }
            }
            out.toByteArray()
        }
    }

    private fun slotDir(version: String): File = File(File(bundlesRootDir, SLOTS_DIR), version)

    private fun isValidSlot(version: String): Boolean {
        val index = File(slotDir(version), "index.html")
        return index.exists() && index.isFile && index.length() > 0L
    }

    private fun loadStateFromDisk(): BundleSlotState {
        val file = File(bundlesRootDir, STATE_FILE)
        if (!file.exists() || !file.isFile) return BundleSlotState()
        return runCatching {
            BundleSlotState.fromJson(JSONObject(file.readText(Charsets.UTF_8)))
        }.getOrDefault(BundleSlotState())
    }

    private fun saveStateAtomically(next: BundleSlotState) {
        bundlesRootDir.mkdirs()
        val tmp = File(bundlesRootDir, ".$STATE_FILE.tmp")
        val target = File(bundlesRootDir, STATE_FILE)
        val payload = next.toJson().toString().toByteArray(Charsets.UTF_8)
        FileOutputStream(tmp).use { fos ->
            fos.write(payload)
            fos.fd.sync()
        }
        if (target.exists() && !tmp.renameTo(target)) {
            target.delete()
            if (!tmp.renameTo(target)) {
                tmp.delete()
                throw IllegalStateException("failed to persist web bundle state")
            }
        } else if (!target.exists() && !tmp.renameTo(target)) {
            tmp.delete()
            throw IllegalStateException("failed to persist web bundle state")
        }
    }

    private fun cleanupUnusedSlotsLocked(cur: BundleSlotState) {
        val keep = setOfNotNull(cur.activeVersion, cur.pendingVersion, cur.previousVersion)
        val slotsRoot = File(bundlesRootDir, SLOTS_DIR)
        slotsRoot.listFiles()?.forEach { child ->
            if (child.name !in keep) {
                child.deleteRecursively()
            }
        }
        bundlesRootDir.listFiles()?.forEach { child ->
            if (child.isFile && child.name.endsWith(".tmp")) {
                child.delete()
            }
        }
    }
}
