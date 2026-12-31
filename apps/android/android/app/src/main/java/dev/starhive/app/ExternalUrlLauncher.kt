package dev.starhive.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import java.net.URI

/**
 * Safe external URL validator & system browser launcher for Starhive Android.
 *
 * Security invariants:
 * - Strictly whitelists `http:` and `https:` schemes with a non-empty host.
 * - Rejects `javascript:`, `file:`, `intent:`, `content:`, `data:`, `blob:`, etc.
 * - Excludes local loopback proxy addresses (`127.0.0.0/8`, `localhost`, `::1`, `0.0.0.0`)
 *   so internal loopback proxy routes never escape to external browsers or probe local ports.
 * - Adds `CATEGORY_BROWSABLE` on the launched `ACTION_VIEW` intent and fails closed on errors.
 */
object ExternalUrlLauncher {
    internal fun isLoopbackHost(host: String): Boolean {
        val normalized = host.lowercase().trim().removePrefix("[").removeSuffix("]")
        if (normalized.isEmpty()) return true
        return normalized == "localhost" ||
            normalized == "localhost." ||
            normalized.endsWith(".localhost") ||
            normalized == "127.0.0.1" ||
            normalized.startsWith("127.") ||
            normalized == "::1" ||
            normalized == "0:0:0:0:0:0:0:1" ||
            normalized == "0.0.0.0"
    }

    /**
     * Pure-JVM URL validator returning a trimmed safe external `http(s)` URL or `null` if rejected.
     */
    fun normalizeExternalUrl(rawUrl: String?, localLoopbackPort: Int? = null): String? {
        if (rawUrl.isNullOrBlank()) return null
        val trimmed = rawUrl.trim()
        if (trimmed.any { it <= '\u001f' || it == '\u007f' }) return null

        val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = parsed.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null

        val host = parsed.host?.trim().orEmpty()
        if (host.isEmpty()) return null
        if (isLoopbackHost(host)) return null
        if (localLoopbackPort != null && parsed.port == localLoopbackPort && isLoopbackHost(host)) {
            return null
        }

        return trimmed
    }

    fun isSafeExternalUrl(rawUrl: String?, localLoopbackPort: Int? = null): Boolean {
        return normalizeExternalUrl(rawUrl, localLoopbackPort) != null
    }

    internal fun openWith(
        rawUrl: String?,
        localLoopbackPort: Int? = null,
        launch: (String) -> Unit,
    ): Boolean {
        val safeUrl = normalizeExternalUrl(rawUrl, localLoopbackPort) ?: return false
        return runCatching {
            launch(safeUrl)
            true
        }.getOrDefault(false)
    }

    fun openExternal(
        context: Context,
        rawUrl: String?,
        localLoopbackPort: Int? = null,
    ): Boolean {
        return openWith(rawUrl, localLoopbackPort) { safeUrl ->
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(safeUrl)).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
                if (context !is Activity) {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            context.startActivity(intent)
        }
    }
}
