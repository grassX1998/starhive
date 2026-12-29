package dev.starhive.app

import android.os.SystemClock
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import java.util.concurrent.atomic.AtomicLong

/**
 * Zero-plaintext FCM wakeup receiver:
 * - Receives `priority: "high"` data-only wake pointers `{ t: "wake", ws: sha256(wsId)[:16], seq, ts }`;
 * - Verifies `ws` hash against the currently paired workspace;
 * - Applies a 10-second debounce window to coalesce burst events into a single L0 burst reconciliation;
 * - Reuses [NotificationWatchdogWorker.runL0BurstReconcileNow] (LAN direct bypass or temporary `tsnet`
 *   short-poll -> post high-priority notification -> immediate `tsnet.hibernate()` back to L0).
 */
class StarhiveFcmService : FirebaseMessagingService() {
    companion object {
        const val WAKEUP_DEBOUNCE_MS = 10_000L
        private val lastAcceptedWakeElapsedMs = AtomicLong(0L)

        internal enum class WakeupDecision {
            PROCEED,
            IGNORED_INVALID_PAYLOAD,
            IGNORED_WORKSPACE_MISMATCH,
            IGNORED_UNPAIRED_OR_DISABLED,
            IGNORED_FOREGROUND,
            DROPPED_DEBOUNCE,
        }

        /**
         * Pure JVM-testable validator + 10-second debounce coordinator for incoming FCM data messages.
         */
        internal fun evaluateWakeupMessage(
            data: Map<String, String>,
            currentWorkspaceId: String?,
            isPaired: Boolean,
            backgroundSyncEnabled: Boolean,
            isAppInForeground: Boolean,
            nowElapsedMs: Long,
            lastAcceptedRef: AtomicLong = lastAcceptedWakeElapsedMs,
            debounceMs: Long = WAKEUP_DEBOUNCE_MS,
        ): WakeupDecision {
            if (!isPaired || !backgroundSyncEnabled || currentWorkspaceId.isNullOrBlank()) {
                return WakeupDecision.IGNORED_UNPAIRED_OR_DISABLED
            }
            if (isAppInForeground) {
                return WakeupDecision.IGNORED_FOREGROUND
            }
            val type = data["t"]?.trim()
            val wsHash = data["ws"]?.trim()?.lowercase()
            if (type != "wake" || wsHash.isNullOrEmpty() || wsHash.length != 16) {
                return WakeupDecision.IGNORED_INVALID_PAYLOAD
            }
            val expectedHash = FcmPushRegistrar.computeWorkspaceWakeHash(currentWorkspaceId)
            if (wsHash != expectedHash) {
                return WakeupDecision.IGNORED_WORKSPACE_MISMATCH
            }
            while (true) {
                val prev = lastAcceptedRef.get()
                if (prev > 0L && nowElapsedMs - prev < debounceMs) {
                    return WakeupDecision.DROPPED_DEBOUNCE
                }
                if (lastAcceptedRef.compareAndSet(prev, nowElapsedMs)) {
                    return WakeupDecision.PROCEED
                }
            }
        }
    }

    override fun onNewToken(token: String) {
        val app = runCatching { StarhiveApplication.from(applicationContext) }.getOrNull() ?: return
        app.fcmPushRegistrar.onNewTokenReceived(app, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val app = runCatching { StarhiveApplication.from(applicationContext) }.getOrNull() ?: return
        val decision = evaluateWakeupMessage(
            data = message.data,
            currentWorkspaceId = app.vault.getWorkspaceId(),
            isPaired = app.vault.isPaired(),
            backgroundSyncEnabled = app.dedupeStore.getSettings().backgroundSyncEnabled,
            isAppInForeground = app.isAppInForeground(),
            nowElapsedMs = SystemClock.elapsedRealtime(),
        )
        if (decision != WakeupDecision.PROCEED) return

        // Execute one-shot L0 burst reconciliation (LAN bypass or temp tsnet -> notify -> immediate hibernate)
        runCatching {
            NotificationWatchdogWorker.runL0BurstReconcileNow(applicationContext)
        }
    }
}
