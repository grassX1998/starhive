package dev.starhive.app

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Lightweight local-only notification helper for Starhive Android (no cloud push or background service).
 * Creates the attention NotificationChannel, validates payload targets, and degrades silently if
 * the user denies `POST_NOTIFICATIONS` on Android 13+.
 */
object LocalNotificationHelper {
    const val CHANNEL_ID = "starhive_attention"
    const val CHANNEL_NAME = "Starhive 待办提醒"
    const val EXTRA_NOTIFICATION_TARGET_JSON = "dev.starhive.app.EXTRA_NOTIFICATION_TARGET_JSON"

    private val ALLOWED_TARGET_KINDS = setOf("chat", "host", "bot", "workspace-settings")

    internal data class AttentionPayload(
        val id: String,
        val title: String,
        val body: String,
        val targetJson: String?,
    )

    internal fun parsePayload(argJson: String?): AttentionPayload? {
        if (argJson.isNullOrBlank()) return null
        return runCatching {
            val obj = JSONObject(argJson)
            val title = obj.optString("title").trim()
            if (title.isEmpty()) return null
            val id = obj.optString("id").trim().ifEmpty { title }
            val body = obj.optString("body").trim()
            val rawTarget = obj.optJSONObject("target")
            val targetJson = sanitizeTarget(rawTarget)?.toString()
            AttentionPayload(id = id, title = title, body = body, targetJson = targetJson)
        }.getOrNull()
    }

    internal fun sanitizeTarget(rawTarget: JSONObject?): JSONObject? {
        if (rawTarget == null) return null
        val kind = rawTarget.optString("kind").trim()
        if (kind !in ALLOWED_TARGET_KINDS) return null
        return JSONObject().apply {
            put("kind", kind)
            when (kind) {
                "bot" -> {
                    val botId = rawTarget.optString("botId").trim()
                    if (botId.isEmpty()) return null
                    put("botId", botId)
                }
                "chat" -> {
                    val chatId = rawTarget.optString("chatId").trim()
                    if (chatId.isEmpty()) return null
                    put("chatId", chatId)
                    val projectKey = rawTarget.optString("projectKey").trim()
                    if (projectKey.isNotEmpty()) put("projectKey", projectKey)
                }
                "host" -> {
                    val deviceId = rawTarget.optString("deviceId").trim()
                    if (deviceId.isEmpty()) return null
                    put("deviceId", deviceId)
                    val projectKey = rawTarget.optString("projectKey").trim()
                    if (projectKey.isNotEmpty()) put("projectKey", projectKey)
                }
            }
        }
    }

    internal fun notificationIdFor(id: String): Int {
        val hash = id.hashCode()
        return if (hash == Int.MIN_VALUE) 1 else kotlin.math.abs(hash).coerceAtLeast(1)
    }

    fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            CHANNEL_NAME,
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Starhive 待审批、待确认与任务异常本地提醒"
        }
        manager.createNotificationChannel(channel)
    }

    internal fun postAttentionNotification(context: Context, payload: AttentionPayload): Boolean {
        if (!canPostNotifications(context)) return false
        return runCatching {
            ensureChannel(context)
            val tapIntent = Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                if (payload.targetJson != null) {
                    putExtra(EXTRA_NOTIFICATION_TARGET_JSON, payload.targetJson)
                }
            }
            val notifId = notificationIdFor(payload.id)
            val pendingIntent = PendingIntent.getActivity(
                context,
                notifId,
                tapIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notification = NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(payload.title)
                .setContentText(payload.body)
                .setPriority(NotificationCompat.PRIORITY_DEFAULT)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
                .build()
            NotificationManagerCompat.from(context).notify(notifId, notification)
            true
        }.getOrDefault(false)
    }
}
