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
    const val CHANNEL_CONFIRMATIONS_ID = "starhive_confirmations"
    const val CHANNEL_CONFIRMATIONS_NAME = "待确认事项"
    const val CHANNEL_DECISIONS_ID = "starhive_decisions"
    const val CHANNEL_DECISIONS_NAME = "待审批与异常"
    const val EXTRA_NOTIFICATION_TARGET_JSON = "dev.starhive.app.EXTRA_NOTIFICATION_TARGET_JSON"

    private val ALLOWED_TARGET_KINDS = setOf("chat", "bot", "workspace-settings")

    internal data class AttentionPayload(
        val id: String,
        val title: String,
        val body: String,
        val channelId: String = CHANNEL_DECISIONS_ID,
        val targetJson: String?,
    )

    internal fun resolveChannelId(rawChannel: String?): String = when (rawChannel?.trim()) {
        "confirmations" -> CHANNEL_CONFIRMATIONS_ID
        "decisions" -> CHANNEL_DECISIONS_ID
        else -> CHANNEL_DECISIONS_ID
    }

    internal fun parsePayload(argJson: String?): AttentionPayload? {
        if (argJson.isNullOrBlank()) return null
        return runCatching {
            val obj = JSONObject(argJson)
            val title = obj.optString("title").trim()
            if (title.isEmpty()) return null
            val id = obj.optString("id").trim().ifEmpty { title }
            val body = obj.optString("body").trim()
            val channelId = resolveChannelId(obj.optString("channel"))
            val rawTarget = obj.optJSONObject("target")
            val targetJson = sanitizeTarget(rawTarget)?.toString()
            AttentionPayload(
                id = id,
                title = title,
                body = body,
                channelId = channelId,
                targetJson = targetJson,
            )
        }.getOrNull()
    }

    internal fun parseCancelId(argJson: String?): String? {
        if (argJson.isNullOrBlank()) return null
        return runCatching {
            val id = JSONObject(argJson).optString("id").trim()
            id.ifEmpty { null }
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
                    val rawSeq = rawTarget.opt("reportSeq")
                    if (rawSeq is Number) {
                        val seqDouble = rawSeq.toDouble()
                        val seqInt = rawSeq.toInt()
                        if (seqInt > 0 && seqDouble == seqInt.toDouble()) {
                            put("reportSeq", seqInt)
                        }
                    }
                    val confirmationId = rawTarget.optString("confirmationId").trim()
                    if (confirmationId.isNotEmpty() && confirmationId.length <= 128) {
                        put("confirmationId", confirmationId)
                    }
                    val chatId = rawTarget.optString("chatId").trim()
                    if (chatId.isNotEmpty() && chatId.length <= 64) {
                        put("chatId", chatId)
                    }
                }
                "chat" -> {
                    val chatId = rawTarget.optString("chatId").trim()
                    if (chatId.isEmpty()) return null
                    put("chatId", chatId)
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

    fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return
        val confirmationsChannel = NotificationChannel(
            CHANNEL_CONFIRMATIONS_ID,
            CHANNEL_CONFIRMATIONS_NAME,
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Starhive Bot 待确认任务汇报本地提醒"
        }
        val decisionsChannel = NotificationChannel(
            CHANNEL_DECISIONS_ID,
            CHANNEL_DECISIONS_NAME,
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "Starhive 待审批、Mission 决策与任务异常本地提醒"
        }
        manager.createNotificationChannel(confirmationsChannel)
        manager.createNotificationChannel(decisionsChannel)
    }

    fun cancelAttentionNotification(context: Context, id: String): Boolean {
        val trimmed = id.trim()
        if (trimmed.isEmpty()) return false
        return runCatching {
            NotificationManagerCompat.from(context).cancel(notificationIdFor(trimmed))
            true
        }.getOrDefault(false)
    }

    internal fun postAttentionNotification(context: Context, payload: AttentionPayload): Boolean {
        if (!canPostNotifications(context)) return false
        return runCatching {
            ensureChannels(context)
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
            val notification = NotificationCompat.Builder(context, payload.channelId)
                .setSmallIcon(R.drawable.ic_stat_starhive)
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
