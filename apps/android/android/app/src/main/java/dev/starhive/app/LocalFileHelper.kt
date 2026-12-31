package dev.starhive.app

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.util.Base64
import java.util.Locale

/**
 * Native Android local file open & save helper for PDF and binary attachments.
 *
 * Security invariants:
 * - Strictly invoked from main-frame `http://127.0.0.1:<port>` WebMessageListener via `StarhiveBridgePlugin`.
 * - Enforces filename sanitization (no path traversal, control chars, or hidden dot prefixes),
 *   strict MIME validation, and a hard 16 MiB payload limit before decoding.
 * - Downgrades APK MIME (`application/vnd.android.package-archive`) to `application/octet-stream`
 *   when opening via `ACTION_VIEW` so untrusted attachments can never bypass `AndroidApkUpdater`.
 * - Cleans expired (> 24h) files under `cacheDir/shared_files/` before writing new temp files.
 */
object LocalFileHelper {
    const val SHARED_FILES_DIR_NAME = "shared_files"
    const val MAX_FILE_BYTES = 16 * 1024 * 1024
    const val CACHE_MAX_AGE_MS = 24L * 60L * 60L * 1_000L
    private const val MAX_FILENAME_LENGTH = 180
    private const val DEFAULT_MIME = "application/octet-stream"
    private const val APK_MIME = "application/vnd.android.package-archive"
    private const val MAX_BASE64_CHARS = ((MAX_FILE_BYTES + 2) / 3) * 4 + 4_096

    private val SAFE_MIME_REGEX = Regex(
        "^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$",
    )
    private val UNSAFE_FILENAME_CHARS = Regex("[:*?\"<>|]")
    private val CONTROL_CHARS = Regex("[\\u0000-\\u001f\\u007f]")

    data class DecodedLocalFile(
        val bytes: ByteArray,
        val filename: String,
        val mimeType: String,
    )

    fun sanitizeFilename(raw: String?): String {
        val candidate = raw?.trim().orEmpty()
        if (candidate.isEmpty()) return "download"
        val base = candidate.substringAfterLast('/').substringAfterLast('\\')
        val cleaned = base
            .replace(CONTROL_CHARS, "")
            .replace(UNSAFE_FILENAME_CHARS, "_")
            .trimStart('.')
            .trim()
        if (cleaned.isEmpty()) return "download"
        if (cleaned.length <= MAX_FILENAME_LENGTH) return cleaned
        val dotIdx = cleaned.lastIndexOf('.')
        if (dotIdx in 1 until cleaned.length - 1) {
            val ext = cleaned.substring(dotIdx)
            if (ext.length <= 16) {
                val stemMax = MAX_FILENAME_LENGTH - ext.length
                if (stemMax > 0) return cleaned.substring(0, stemMax) + ext
            }
        }
        return cleaned.substring(0, MAX_FILENAME_LENGTH)
    }

    fun normalizeMimeType(raw: String?, blockApkInstallMime: Boolean = false): String {
        val base = raw?.substringBefore(';')?.trim()?.lowercase(Locale.US).orEmpty()
        if (!SAFE_MIME_REGEX.matches(base)) return DEFAULT_MIME
        if (blockApkInstallMime && base == APK_MIME) return DEFAULT_MIME
        return base
    }

    fun decodePayload(argJson: String?, blockApkInstallMime: Boolean = false): DecodedLocalFile {
        if (argJson.isNullOrBlank()) {
            throw IllegalArgumentException("文件参数不能为空")
        }
        val obj = runCatching { JSONObject(argJson) }.getOrNull()
            ?: throw IllegalArgumentException("文件参数 JSON 无效")
        val rawBase64 = obj.optString("base64", "")
        if (rawBase64.isBlank()) {
            throw IllegalArgumentException("文件内容为空")
        }
        if (rawBase64.length > MAX_BASE64_CHARS) {
            throw IllegalArgumentException("文件超过 16 MB 大小限制")
        }
        val compact = rawBase64.replace(Regex("\\s+"), "")
        if (compact.isEmpty() || compact.length > MAX_BASE64_CHARS) {
            throw IllegalArgumentException("文件超过 16 MB 大小限制")
        }
        val bytes = try {
            Base64.getDecoder().decode(compact)
        } catch (_: IllegalArgumentException) {
            throw IllegalArgumentException("文件 Base64 编码无效")
        }
        if (bytes.size > MAX_FILE_BYTES) {
            throw IllegalArgumentException("文件超过 16 MB 大小限制")
        }
        val filename = sanitizeFilename(obj.optString("filename", ""))
        val mimeType = normalizeMimeType(obj.optString("mimeType", ""), blockApkInstallMime)
        return DecodedLocalFile(bytes = bytes, filename = filename, mimeType = mimeType)
    }

    fun cleanupExpiredCacheFiles(
        dir: File,
        nowMs: Long = System.currentTimeMillis(),
        maxAgeMs: Long = CACHE_MAX_AGE_MS,
    ): Int {
        if (!dir.exists() || !dir.isDirectory) return 0
        val children = dir.listFiles() ?: return 0
        var removed = 0
        for (child in children) {
            if (child.isFile && nowMs - child.lastModified() > maxAgeMs) {
                if (child.delete()) removed += 1
            }
        }
        return removed
    }

    fun writeSharedCacheFile(
        cacheDir: File,
        filename: String,
        bytes: ByteArray,
        nowMs: Long = System.currentTimeMillis(),
    ): File {
        val dir = File(cacheDir, SHARED_FILES_DIR_NAME)
        if (!dir.exists() && !dir.mkdirs()) {
            throw IllegalStateException("无法创建临时文件目录")
        }
        cleanupExpiredCacheFiles(dir, nowMs)
        val safeName = sanitizeFilename(filename)
        val target = File(dir, "${nowMs}_$safeName")
        val canonicalDir = dir.canonicalFile
        val canonicalTarget = target.canonicalFile
        if (canonicalTarget.parentFile != canonicalDir) {
            throw IllegalArgumentException("非法目标文件路径")
        }
        canonicalTarget.writeBytes(bytes)
        return canonicalTarget
    }

    fun prepareOpenFile(activity: Activity, decoded: DecodedLocalFile): File {
        return writeSharedCacheFile(activity.cacheDir, decoded.filename, decoded.bytes)
    }

    fun launchViewIntent(activity: Activity, file: File, decoded: DecodedLocalFile): JSONObject {
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", file)
        val viewMime = normalizeMimeType(decoded.mimeType, blockApkInstallMime = true)
        val viewIntent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, viewMime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val handlers = runCatching {
            activity.packageManager.queryIntentActivities(viewIntent, PackageManager.MATCH_DEFAULT_ONLY)
        }.getOrDefault(emptyList())
        if (handlers.isEmpty()) {
            return JSONObject()
                .put("opened", false)
                .put("filename", decoded.filename)
                .put("reason", "no_handler")
        }
        val chooser = Intent.createChooser(viewIntent, decoded.filename).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        return try {
            activity.startActivity(chooser)
            JSONObject()
                .put("opened", true)
                .put("filename", decoded.filename)
        } catch (_: ActivityNotFoundException) {
            JSONObject()
                .put("opened", false)
                .put("filename", decoded.filename)
                .put("reason", "no_handler")
        }
    }

    fun saveToDownloadsOrShare(
        activity: Activity,
        decoded: DecodedLocalFile,
        onShareIntentReady: (Intent) -> Unit,
    ): JSONObject {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val resolver = activity.applicationContext.contentResolver
            val relativePath = "${Environment.DIRECTORY_DOWNLOADS}/Starhive"
            val values = ContentValues().apply {
                put(MediaStore.MediaColumns.DISPLAY_NAME, decoded.filename)
                put(MediaStore.MediaColumns.MIME_TYPE, decoded.mimeType)
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
            val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IllegalStateException("无法在系统下载目录创建文件")
            try {
                resolver.openOutputStream(uri)?.use { out ->
                    out.write(decoded.bytes)
                } ?: throw IllegalStateException("无法写入系统下载目录")
                val doneValues = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, doneValues, null, null)
            } catch (e: Throwable) {
                runCatching { resolver.delete(uri, null, null) }
                throw e
            }
            return JSONObject()
                .put("saved", true)
                .put("filename", decoded.filename)
                .put("location", "Downloads/Starhive")
        }

        val tempFile = writeSharedCacheFile(activity.cacheDir, decoded.filename, decoded.bytes)
        val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", tempFile)
        val sendIntent = Intent(Intent.ACTION_SEND).apply {
            type = decoded.mimeType
            putExtra(Intent.EXTRA_STREAM, uri)
            putExtra(Intent.EXTRA_SUBJECT, decoded.filename)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val chooser = Intent.createChooser(sendIntent, decoded.filename).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        onShareIntentReady(chooser)
        return JSONObject()
            .put("saved", true)
            .put("filename", decoded.filename)
            .put("viaShareSheet", true)
    }
}
