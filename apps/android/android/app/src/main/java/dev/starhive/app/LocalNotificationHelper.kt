package dev.starhive.app

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject

/**
 * Local notification helper for Starhive Android (zero cloud push).
 * Manages the dual attention channels (`confirmations` & `decisions`) plus the silent
 * `starhive_bg_sync` Foreground Service status channel, validates payload targets, and degrades
 * silently if the user denies `POST_NOTIFICATIONS` on Android 13+.
 */
object LocalNotificationHelper {
    const val CHANNEL_CONFIRMATIONS_ID = "starhive_confirmations"
    const val CHANNEL_CONFIRMATIONS_NAME = "待确认事项"
    const val CHANNEL_DECISIONS_ID = "starhive_decisions"
    const val CHANNEL_DECISIONS_NAME = "待审批与异常"
    const val CHANNEL_REPLIES_ID = "starhive_replies"
    const val CHANNEL_REPLIES_NAME = "Bot 回复与汇报"
    const val CHANNEL_URGENT_ID = "starhive_urgent_v2"
    const val CHANNEL_URGENT_NAME = "高优待办提醒"
    const val CHANNEL_BG_SYNC_ID = "starhive_bg_sync"
    const val CHANNEL_BG_SYNC_NAME = "后台连接状态"
    const val FOREGROUND_SERVICE_NOTIFICATION_ID = 10_001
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
        "replies" -> CHANNEL_REPLIES_ID
        "urgent" -> CHANNEL_URGENT_ID
        "bg_sync" -> CHANNEL_BG_SYNC_ID
        else -> CHANNEL_DECISIONS_ID
    }

    /**
     * Maps logical user-facing attention channels onto the `IMPORTANCE_HIGH` urgent channel
     * (`starhive_urgent_v2`) so Heads-up banners and vibration work reliably even on devices
     * where legacy `IMPORTANCE_DEFAULT` channels were previously locked by Android OS.
     */
    internal fun effectivePostChannelId(logicalChannelId: String): String =
        if (logicalChannelId == CHANNEL_BG_SYNC_ID) CHANNEL_BG_SYNC_ID else CHANNEL_URGENT_ID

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
        val positive = if (hash == Int.MIN_VALUE) 1 else kotlin.math.abs(hash).coerceAtLeast(1)
        return if (positive == FOREGROUND_SERVICE_NOTIFICATION_ID) positive + 1 else positive
    }

    fun isIgnoringBatteryOptimizations(context: Context): Boolean {
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return false
        return runCatching { pm.isIgnoringBatteryOptimizations(context.packageName) }.getOrDefault(false)
    }

    fun buildForegroundServiceNotification(context: Context, statusText: String): Notification {
        ensureChannels(context)
        val openIntent = Intent(context, MainActivity::class.java).apply {
            addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        val pendingIntent = PendingIntent.getActivity(
            context,
            FOREGROUND_SERVICE_NOTIFICATION_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(context, CHANNEL_BG_SYNC_ID)
            .setSmallIcon(R.drawable.ic_stat_starhive)
            .setContentTitle("Starhive 后台保活")
            .setContentText(statusText)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setOngoing(true)
            .setSilent(true)
            .setOnlyAlertOnce(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(pendingIntent)
            .build()
    }

    fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.POST_NOTIFICATIONS,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun areNotificationsEnabled(context: Context): Boolean =
        runCatching { NotificationManagerCompat.from(context).areNotificationsEnabled() }
            .getOrDefault(true)

    fun getUrgentChannelImportance(context: Context): Int {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return NotificationManager.IMPORTANCE_HIGH
        ensureChannels(context)
        val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            ?: return NotificationManager.IMPORTANCE_HIGH
        return runCatching {
            manager.getNotificationChannel(CHANNEL_URGENT_ID)?.importance
                ?: NotificationManager.IMPORTANCE_HIGH
        }.getOrDefault(NotificationManager.IMPORTANCE_HIGH)
    }

    fun isUrgentChannelMuted(context: Context): Boolean {
        if (!areNotificationsEnabled(context)) return true
        return getUrgentChannelImportance(context) < NotificationManager.IMPORTANCE_DEFAULT
    }

    fun sendTestNotification(context: Context): Pair<Boolean, String?> {
        if (!canPostNotifications(context)) return false to "permission_denied"
        if (!areNotificationsEnabled(context)) return false to "notifications_disabled"
        val muted = isUrgentChannelMuted(context)
        val payload = AttentionPayload(
            id = "test:${System.currentTimeMillis()}",
            title = "Starhive 测试通知",
            body = "通知链路正常，手机可及时接收待办决策与 Bot 回复提醒",
            channelId = CHANNEL_URGENT_ID,
            targetJson = null,
        )
        val posted = postAttentionNotification(context, payload)
        if (!posted) return false to "post_failed"
        return true to if (muted) "channel_muted" else null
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
        val urgentChannel = NotificationChannel(
            CHANNEL_URGENT_ID,
            CHANNEL_URGENT_NAME,
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "Starhive 高优待确认、待审批、Mission 阻塞与新设备入域申请横幅提醒"
            enableVibration(true)
            setShowBadge(true)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        val bgSyncChannel = NotificationChannel(
            CHANNEL_BG_SYNC_ID,
            CHANNEL_BG_SYNC_NAME,
            NotificationManager.IMPORTANCE_MIN,
        ).apply {
            description = "Starhive 后台轻量监听服务静默常驻通知"
            setShowBadge(false)
            enableLights(false)
            enableVibration(false)
            setSound(null, null)
        }
        manager.createNotificationChannel(confirmationsChannel)
        manager.createNotificationChannel(decisionsChannel)
        manager.createNotificationChannel(urgentChannel)
        manager.createNotificationChannel(bgSyncChannel)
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
            val postChannelId = effectivePostChannelId(payload.channelId)
            val isUrgent = postChannelId == CHANNEL_URGENT_ID
            val builder = NotificationCompat.Builder(context, postChannelId)
                .setSmallIcon(R.drawable.ic_stat_starhive)
                .setContentTitle(payload.title)
                .setContentText(payload.body)
                .setStyle(NotificationCompat.BigTextStyle().bigText(payload.body))
                .setPriority(
                    if (isUrgent) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT,
                )
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)
            if (isUrgent) {
                builder.setDefaults(NotificationCompat.DEFAULT_ALL)
            }
            NotificationManagerCompat.from(context).notify(notifId, builder.build())
            true
        }.getOrDefault(false)
    }
}
