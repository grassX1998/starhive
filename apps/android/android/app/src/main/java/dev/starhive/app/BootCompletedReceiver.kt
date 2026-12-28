package dev.starhive.app

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Restores [NotificationSyncService] and [NotificationWatchdogWorker] automatically after device
 * reboot (`BOOT_COMPLETED`) or app upgrade (`MY_PACKAGE_REPLACED`) when the client is paired and
 * background notification sync is enabled.
 */
class BootCompletedReceiver : BroadcastReceiver() {
    companion object {
        internal fun shouldRestoreForAction(action: String?): Boolean =
            action == Intent.ACTION_BOOT_COMPLETED || action == Intent.ACTION_MY_PACKAGE_REPLACED
    }

    override fun onReceive(context: Context, intent: Intent?) {
        if (!shouldRestoreForAction(intent?.action)) return
        val appContext = context.applicationContext
        val app = runCatching { StarhiveApplication.from(appContext) }.getOrNull() ?: return
        if (!app.vault.isPaired() || !app.dedupeStore.getSettings().backgroundSyncEnabled) {
            return
        }
        runCatching { app.ensureNetworkReadyPreferringLan() }
        // Schedule WorkManager watchdog first so even if OEM restricts FGS at boot or device is in
        // L0 deep-sleep policy, periodic short-polling recovery stays active.
        runCatching { NotificationWatchdogWorker.syncWithSettings(appContext) }
        if (app.powerModeController.shouldKeepForegroundServiceInBackground()) {
            runCatching { NotificationSyncService.start(appContext) }
        }
    }
}
