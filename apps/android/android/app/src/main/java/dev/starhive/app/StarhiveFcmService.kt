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
            return evaluateWakeupMessageWithPrevious(
                data = data,
                currentWorkspaceId = currentWorkspaceId,
                isPaired = isPaired,
                backgroundSyncEnabled = backgroundSyncEnabled,
                isAppInForeground = isAppInForeground,
                nowElapsedMs = nowElapsedMs,
                lastAcceptedRef = lastAcceptedRef,
                debounceMs = debounceMs,
            ).first
        }

        internal fun evaluateWakeupMessageWithPrevious(
            data: Map<String, String>,
            currentWorkspaceId: String?,
            isPaired: Boolean,
            backgroundSyncEnabled: Boolean,
            isAppInForeground: Boolean,
            nowElapsedMs: Long,
            lastAcceptedRef: AtomicLong = lastAcceptedWakeElapsedMs,
            debounceMs: Long = WAKEUP_DEBOUNCE_MS,
        ): Pair<WakeupDecision, Long> {
            if (!isPaired || !backgroundSyncEnabled || currentWorkspaceId.isNullOrBlank()) {
                return WakeupDecision.IGNORED_UNPAIRED_OR_DISABLED to lastAcceptedRef.get()
            }
            if (isAppInForeground) {
                return WakeupDecision.IGNORED_FOREGROUND to lastAcceptedRef.get()
            }
            val type = data["t"]?.trim()
            val wsHash = data["ws"]?.trim()?.lowercase()
            if (type != "wake" || wsHash.isNullOrEmpty() || wsHash.length != 16) {
                return WakeupDecision.IGNORED_INVALID_PAYLOAD to lastAcceptedRef.get()
            }
            val expectedHash = FcmPushRegistrar.computeWorkspaceWakeHash(currentWorkspaceId)
            if (wsHash != expectedHash) {
                return WakeupDecision.IGNORED_WORKSPACE_MISMATCH to lastAcceptedRef.get()
            }
            while (true) {
                val prev = lastAcceptedRef.get()
                if (prev > 0L && nowElapsedMs - prev < debounceMs) {
                    return WakeupDecision.DROPPED_DEBOUNCE to prev
                }
                if (lastAcceptedRef.compareAndSet(prev, nowElapsedMs)) {
                    return WakeupDecision.PROCEED to prev
                }
            }
        }

        /**
         * Pure JVM-testable wakeup execution coordinator:
         * - Runs [runBurstReconcile];
         * - If it returns `false` or throws, rolls back [lastAcceptedRef] to [prevAcceptedElapsedMs]
         *   (so the next wakeup is never swallowed by debounce) and calls [enqueueCompensation] to
         *   schedule a WorkManager expedited one-shot retry.
         */
        internal fun executeWakeupWithCompensation(
            nowElapsedMs: Long,
            prevAcceptedElapsedMs: Long,
            lastAcceptedRef: AtomicLong = lastAcceptedWakeElapsedMs,
            runBurstReconcile: () -> Boolean,
            enqueueCompensation: () -> Unit,
            onOutcome: (String) -> Unit = {},
        ): Boolean {
            val ok = runCatching { runBurstReconcile() }.getOrDefault(false)
            if (ok) {
                onOutcome("reconciled")
                return true
            }
            lastAcceptedRef.compareAndSet(nowElapsedMs, prevAcceptedElapsedMs)
            runCatching { enqueueCompensation() }
            onOutcome("failed_queued_compensation")
            return false
        }
    }

    override fun onNewToken(token: String) {
        val app = runCatching { StarhiveApplication.from(applicationContext) }.getOrNull() ?: return
        app.fcmPushRegistrar.onNewTokenReceived(app, token)
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val app = runCatching { StarhiveApplication.from(applicationContext) }.getOrNull() ?: return
        val nowElapsedMs = SystemClock.elapsedRealtime()
        val (decision, prevElapsedMs) = evaluateWakeupMessageWithPrevious(
            data = message.data,
            currentWorkspaceId = app.vault.getWorkspaceId(),
            isPaired = app.vault.isPaired(),
            backgroundSyncEnabled = app.dedupeStore.getSettings().backgroundSyncEnabled,
            isAppInForeground = app.isAppInForeground(),
            nowElapsedMs = nowElapsedMs,
        )
        if (decision != WakeupDecision.PROCEED) {
            if (decision == WakeupDecision.IGNORED_FOREGROUND || decision == WakeupDecision.DROPPED_DEBOUNCE) {
                NotificationDiagnostics.recordFcmWake(decision.name.lowercase())
            }
            return
        }

        executeWakeupWithCompensation(
            nowElapsedMs = nowElapsedMs,
            prevAcceptedElapsedMs = prevElapsedMs,
            runBurstReconcile = { NotificationWatchdogWorker.runL0BurstReconcileNow(applicationContext) },
            enqueueCompensation = { NotificationWatchdogWorker.enqueueImmediateBurstReconcile(applicationContext) },
            onOutcome = { outcome -> NotificationDiagnostics.recordFcmWake(outcome) },
        )
    }
}
