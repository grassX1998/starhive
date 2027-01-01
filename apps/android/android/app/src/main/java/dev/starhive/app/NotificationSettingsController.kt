package dev.starhive.app

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import org.json.JSONObject

/**
 * Coordinates Android notification preferences, runtime permission checks, battery optimization
 * shortcuts, notification channel settings intents, and [NotificationSyncService] lifecycle.
 */
object NotificationSettingsController {
    internal data class SettingsPatch(
        val backgroundSyncEnabled: Boolean? = null,
        val confirmationsEnabled: Boolean? = null,
        val decisionsEnabled: Boolean? = null,
        val repliesEnabled: Boolean? = null,
    )

    internal fun parseSettingsPatch(argJson: String?): SettingsPatch {
        if (argJson.isNullOrBlank()) return SettingsPatch()
        return runCatching {
            val obj = JSONObject(argJson)
            SettingsPatch(
                backgroundSyncEnabled = if (obj.has("backgroundSyncEnabled") && !obj.isNull("backgroundSyncEnabled")) {
                    obj.optBoolean("backgroundSyncEnabled")
                } else {
                    null
                },
                confirmationsEnabled = if (obj.has("confirmationsEnabled") && !obj.isNull("confirmationsEnabled")) {
                    obj.optBoolean("confirmationsEnabled")
                } else {
                    null
                },
                decisionsEnabled = if (obj.has("decisionsEnabled") && !obj.isNull("decisionsEnabled")) {
                    obj.optBoolean("decisionsEnabled")
                } else {
                    null
                },
                repliesEnabled = if (obj.has("repliesEnabled") && !obj.isNull("repliesEnabled")) {
                    obj.optBoolean("repliesEnabled")
                } else {
                    null
                },
            )
        }.getOrDefault(SettingsPatch())
    }

    internal fun parseChannelArg(argJson: String?): String? {
        if (argJson.isNullOrBlank()) return null
        return runCatching {
            val raw = JSONObject(argJson).optString("channel").trim()
            if (raw.isEmpty()) {
                null
            } else {
                LocalNotificationHelper.effectivePostChannelId(LocalNotificationHelper.resolveChannelId(raw))
            }
        }.getOrNull()
    }

    fun snapshotJson(context: Context, dedupeStore: ConfirmationDedupeStore): JSONObject {
        val settings = dedupeStore.getSettings()
        return enrichDiagnostics(
            context = context,
            dedupeStore = dedupeStore,
            base = settings.toJson(
                permissionGranted = LocalNotificationHelper.canPostNotifications(context),
                batteryOptimizationIgnored = LocalNotificationHelper.isIgnoringBatteryOptimizations(context),
                serviceRunning = NotificationSyncService.isRunning(),
            ),
        )
    }

    private fun enrichDiagnostics(
        context: Context,
        dedupeStore: ConfirmationDedupeStore,
        base: JSONObject,
    ): JSONObject {
        val app = runCatching { StarhiveApplication.from(context.applicationContext) }.getOrNull()
        val fcmHealthy = runCatching { app?.fcmPushRegistrar?.isHealthyRegistered() == true }.getOrDefault(false)
        val fcmSnap = runCatching { app?.fcmPushRegistrar?.snapshotDiagnostics() }.getOrNull()
        val diag = LocalNotificationHelper.getUrgentChannelDiagnostics(context)
        base.put("notificationsEnabled", diag.notificationsEnabled)
        base.put("urgentChannelId", diag.channelId)
        base.put("urgentChannelImportance", diag.importance)
        base.put("urgentChannelCanHeadsUp", diag.canHeadsUp)
        base.put("urgentChannelMuted", diag.muted)
        base.put("urgentChannelVibrationEnabled", diag.vibrationEnabled)
        base.put("urgentChannelSoundEnabled", diag.soundEnabled)
        base.put("deviceRingerMode", diag.deviceRingerMode)
        base.put("dndActive", diag.dndActive)
        base.put("oemRomFamily", diag.oemRomFamily)
        return NotificationDiagnostics.appendToJson(
            target = base,
            fallbackLastSyncAtMs = dedupeStore.lastReconciledAtMs(),
            wakeupChannelMode = if (fcmHealthy) "fcm" else "local_live",
            fcmStatusFallback = fcmSnap?.status,
            fcmLastErrorFallback = fcmSnap?.lastError,
            fcmLastRegisteredAtMsFallback = fcmSnap?.lastRegisteredAtMs ?: 0L,
        )
    }

    /**
     * Automatically enables background notification sync once on the first notification permission
     * grant and immediately reconciles both [NotificationSyncService] and [NotificationWatchdogWorker].
     */
    fun onNotificationPermissionGranted(
        context: Context,
        dedupeStore: ConfirmationDedupeStore,
        isPaired: Boolean,
    ): Boolean {
        val autoEnabled = dedupeStore.autoEnableBackgroundSyncIfFirstGrant()
        if (isPaired && (autoEnabled || dedupeStore.getSettings().backgroundSyncEnabled)) {
            NotificationSyncService.syncWithSettings(context.applicationContext)
        }
        return autoEnabled
    }

    fun applyPatch(
        context: Context,
        dedupeStore: ConfirmationDedupeStore,
        argJson: String?,
    ): JSONObject {
        val patch = parseSettingsPatch(argJson)
        val updated = dedupeStore.updateSettings(
            backgroundSyncEnabled = patch.backgroundSyncEnabled,
            confirmationsEnabled = patch.confirmationsEnabled,
            decisionsEnabled = patch.decisionsEnabled,
            repliesEnabled = patch.repliesEnabled,
        )
        val serviceStarted = if (patch.backgroundSyncEnabled != null) {
            runCatching {
                StarhiveApplication.from(context.applicationContext)
                    .powerModeController
                    .onBackgroundSyncSettingChanged(patch.backgroundSyncEnabled)
            }
            NotificationSyncService.syncWithSettings(context.applicationContext)
        } else {
            NotificationSyncService.isRunning()
        }
        return enrichDiagnostics(
            context = context,
            dedupeStore = dedupeStore,
            base = updated.toJson(
                permissionGranted = LocalNotificationHelper.canPostNotifications(context),
                batteryOptimizationIgnored = LocalNotificationHelper.isIgnoringBatteryOptimizations(context),
                serviceRunning = serviceStarted || NotificationSyncService.isRunning(),
            ),
        )
    }

    fun openBatteryOptimizationSettings(activity: Activity): Boolean {
        val primary = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)
        val opened = runCatching {
            activity.startActivity(primary)
            true
        }.getOrDefault(false)
        if (opened) return true
        return runCatching {
            val fallback = Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${activity.packageName}"),
            )
            activity.startActivity(fallback)
            true
        }.getOrDefault(false)
    }

    fun openNotificationChannelSettings(activity: Activity, argJson: String?): Boolean {
        val channelId = parseChannelArg(argJson)
        LocalNotificationHelper.ensureChannels(activity)
        val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && channelId != null) {
            Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
                putExtra(Settings.EXTRA_CHANNEL_ID, channelId)
            }
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)
            }
        } else {
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:${activity.packageName}"),
            )
        }
        return runCatching {
            activity.startActivity(intent)
            true
        }.getOrDefault(false)
    }
}
