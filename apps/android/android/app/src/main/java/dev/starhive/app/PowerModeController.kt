package dev.starhive.app

import android.content.Context
import org.json.JSONObject
import java.io.File

/**
 * User-selectable background power policy for Starhive Android (Scheme C):
 * - [SMART]: default; enters L1 when tasks are running or device is charging, downgrades to L0
 *   deep sleep after 5 minutes of idle (no running tasks & unplugged).
 * - [EXTREME]: always enters L0 deep sleep 20s after backgrounding (stops tsnet + FGS).
 * - [REALTIME]: always stays in L1 low-power live listening while background sync is enabled.
 */
enum class PowerMode(val wireValue: String) {
    SMART("smart"),
    EXTREME("extreme"),
    REALTIME("realtime");

    companion object {
        fun fromWire(raw: String?): PowerMode {
            val normalized = raw?.trim()?.lowercase().orEmpty()
            return entries.firstOrNull { it.wireValue == normalized } ?: SMART
        }
    }
}

/**
 * Active runtime power tier of the Android client.
 */
enum class PowerTier(val wireValue: String) {
    L2_FOREGROUND("L2_FOREGROUND"),
    L1_LOW_POWER_LIVE("L1_LOW_POWER_LIVE"),
    L0_DEEP_SLEEP("L0_DEEP_SLEEP"),
}

/**
 * Three-tier intelligent power state machine (`L2_FOREGROUND` / `L1_LOW_POWER_LIVE` / `L0_DEEP_SLEEP`)
 * with persistent [PowerMode] storage and pure JVM testability.
 *
 * State transition rules:
 * 1. Foreground -> immediately [PowerTier.L2_FOREGROUND] and cancels all background timers.
 * 2. Background -> after [BACKGROUND_GRACE_MS] (20s):
 *    - If background sync disabled or mode == [PowerMode.EXTREME] -> [PowerTier.L0_DEEP_SLEEP].
 *    - If mode == [PowerMode.REALTIME] -> [PowerTier.L1_LOW_POWER_LIVE].
 *    - If mode == [PowerMode.SMART]:
 *      - `runningTasksCount > 0 || isCharging` -> [PowerTier.L1_LOW_POWER_LIVE].
 *      - Otherwise -> [PowerTier.L0_DEEP_SLEEP].
 * 3. While in [PowerTier.L1_LOW_POWER_LIVE] under [PowerMode.SMART]:
 *    - When all active tasks complete (`runningTasksCount == 0`) and device is not charging,
 *      schedules [L1_IDLE_DOWNGRADE_MS] (5 min) timer; if still idle & unplugged when it fires,
 *      automatically downgrades to [PowerTier.L0_DEEP_SLEEP].
 */
class PowerModeController(
    private val stateFile: File,
    private val scheduleDelayed: (delayMs: Long, task: Runnable) -> Runnable,
    private val isChargingProvider: () -> Boolean = { false },
    private val isBackgroundSyncEnabledProvider: () -> Boolean = { true },
    private val isLanBypassActiveProvider: () -> Boolean = { false },
    private val hasHealthyWakeupChannelProvider: () -> Boolean = { true },
    private val onEnterL2: (previousTier: PowerTier) -> Unit = {},
    private val onEnterL1: (previousTier: PowerTier) -> Unit = {},
    private val onEnterL0: (previousTier: PowerTier) -> Unit = {},
    private val backgroundGraceMs: Long = BACKGROUND_GRACE_MS,
    private val idleDowngradeMs: Long = L1_IDLE_DOWNGRADE_MS,
) {
    constructor(
        context: Context,
        scheduleDelayed: (delayMs: Long, task: Runnable) -> Runnable,
        isChargingProvider: () -> Boolean,
        isBackgroundSyncEnabledProvider: () -> Boolean,
        isLanBypassActiveProvider: () -> Boolean = { false },
        hasHealthyWakeupChannelProvider: () -> Boolean = { true },
        onEnterL2: (previousTier: PowerTier) -> Unit = {},
        onEnterL1: (previousTier: PowerTier) -> Unit = {},
        onEnterL0: (previousTier: PowerTier) -> Unit = {},
    ) : this(
        stateFile = File(File(context.filesDir, "workspace").apply { mkdirs() }, STATE_FILE_NAME),
        scheduleDelayed = scheduleDelayed,
        isChargingProvider = isChargingProvider,
        isBackgroundSyncEnabledProvider = isBackgroundSyncEnabledProvider,
        isLanBypassActiveProvider = isLanBypassActiveProvider,
        hasHealthyWakeupChannelProvider = hasHealthyWakeupChannelProvider,
        onEnterL2 = onEnterL2,
        onEnterL1 = onEnterL1,
        onEnterL0 = onEnterL0,
    )

    companion object {
        private const val STATE_FILE_NAME = "power-mode.json"
        const val BACKGROUND_GRACE_MS = 20_000L
        const val L1_IDLE_DOWNGRADE_MS = 5 * 60 * 1_000L

        internal fun parseModePatch(argJson: String?): PowerMode? {
            if (argJson.isNullOrBlank()) return null
            return runCatching {
                val obj = JSONObject(argJson)
                val raw = obj.optString("mode", "").trim()
                if (raw.isEmpty()) null else PowerMode.fromWire(raw)
            }.getOrNull()
        }
    }

    private val lock = Any()
    private var loaded = false
    private var mode: PowerMode = PowerMode.SMART
    private var tier: PowerTier = PowerTier.L2_FOREGROUND
    private var foreground: Boolean = true
    private var runningTasksCount: Int = 0
    private var cancelGraceTimer: Runnable? = null
    private var cancelIdleDowngradeTimer: Runnable? = null

    fun getMode(): PowerMode = synchronized(lock) {
        ensureLoadedLocked()
        mode
    }

    fun getTier(): PowerTier = synchronized(lock) { tier }

    fun getRunningTasksCount(): Int = synchronized(lock) { runningTasksCount }

    fun hasPendingGraceTimer(): Boolean = synchronized(lock) { cancelGraceTimer != null }

    fun hasPendingIdleDowngradeTimer(): Boolean = synchronized(lock) { cancelIdleDowngradeTimer != null }

    /**
     * Whether `NotificationSyncService` should be proactively started/kept alive while in
     * `L2_FOREGROUND` (when Android 12+ foreground FGS start exemption is active), so that:
     * 1. `NotificationSyncStateMachine` continuously syncs `runningTasksCount` before backgrounding;
     * 2. Entering `L1_LOW_POWER_LIVE` after the 20s background grace period never requires an
     *    illegal background `startForegroundService()` call.
     */
    fun shouldPrewarmForegroundServiceInL2(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        if (!isBackgroundSyncEnabledProvider()) return false
        mode != PowerMode.EXTREME
    }

    /**
     * Returns whether background FGS (`NotificationSyncService`) should be kept alive right now
     * when the app is in background (used by `NotificationWatchdogWorker` and `BootCompletedReceiver`).
     *
     * Under [PowerMode.SMART], when no external wakeup channel (FCM/Webhook) is healthy, we stay
     * in lightweight `L1_LOW_POWER_LIVE` instead of dropping into 15~60m WorkManager blackouts.
     */
    fun shouldKeepForegroundServiceInBackground(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        if (!isBackgroundSyncEnabledProvider()) return false
        when (mode) {
            PowerMode.EXTREME -> false
            PowerMode.REALTIME -> true
            PowerMode.SMART -> {
                // Explicit L0 degradation (e.g. Android 12+ background FGS start restriction via
                // onForegroundServiceUnavailable()) MUST take precedence over missing FCM so
                // NotificationWatchdogWorker can fall back to L0 burst reconciliation instead of deadlocking.
                if (tier == PowerTier.L0_DEEP_SLEEP) return false
                if (!hasHealthyWakeupChannelProvider()) return true
                runningTasksCount > 0 || isChargingProvider()
            }
        }
    }

    fun setMode(newMode: PowerMode): PowerMode {
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            if (mode != newMode) {
                mode = newMode
                persistLocked()
            }
            if (foreground || cancelGraceTimer != null) {
                null
            } else {
                evaluateBackgroundStateLocked(fromGraceExpiry = false)
            }
        }
        action?.invoke()
        return newMode
    }

    fun onForeground() {
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            foreground = true
            cancelTimersLocked()
            val prev = tier
            if (prev != PowerTier.L2_FOREGROUND) {
                tier = PowerTier.L2_FOREGROUND
                { onEnterL2(prev) }
            } else {
                null
            }
        }
        action?.invoke()
    }

    fun onBackground() {
        synchronized(lock) {
            ensureLoadedLocked()
            foreground = false
            cancelTimersLocked()
            lateinit var cancelHandle: Runnable
            val task = Runnable {
                val action: (() -> Unit)? = synchronized(lock) {
                    if (foreground || cancelGraceTimer !== cancelHandle) {
                        null
                    } else {
                        cancelGraceTimer = null
                        evaluateBackgroundStateLocked(fromGraceExpiry = true)
                    }
                }
                action?.invoke()
            }
            cancelHandle = scheduleDelayed(backgroundGraceMs.coerceAtLeast(0L), task)
            cancelGraceTimer = cancelHandle
        }
    }

    fun onRunningTasksCountChanged(count: Int) {
        val normalized = count.coerceAtLeast(0)
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            runningTasksCount = normalized
            if (foreground || cancelGraceTimer != null) {
                null
            } else if (tier == PowerTier.L1_LOW_POWER_LIVE && mode == PowerMode.SMART) {
                if (normalized > 0 || isChargingProvider() || !hasHealthyWakeupChannelProvider()) {
                    cancelIdleDowngradeLocked()
                } else {
                    scheduleIdleDowngradeIfNeededLocked()
                }
                null
            } else {
                null
            }
        }
        action?.invoke()
    }

    fun onChargingChanged(charging: Boolean) {
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            if (foreground || cancelGraceTimer != null) {
                null
            } else if (tier == PowerTier.L1_LOW_POWER_LIVE && mode == PowerMode.SMART) {
                if (charging || runningTasksCount > 0 || !hasHealthyWakeupChannelProvider()) {
                    cancelIdleDowngradeLocked()
                } else {
                    scheduleIdleDowngradeIfNeededLocked()
                }
                null
            } else {
                null
            }
        }
        action?.invoke()
    }

    fun onWakeupChannelHealthChanged(healthy: Boolean) {
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            if (foreground || cancelGraceTimer != null || mode != PowerMode.SMART) {
                null
            } else if (!healthy) {
                cancelIdleDowngradeLocked()
                if (isBackgroundSyncEnabledProvider()) {
                    transitionToLocked(PowerTier.L1_LOW_POWER_LIVE)
                } else {
                    null
                }
            } else if (tier == PowerTier.L1_LOW_POWER_LIVE && runningTasksCount == 0 && !isChargingProvider()) {
                scheduleIdleDowngradeIfNeededLocked()
                null
            } else {
                null
            }
        }
        action?.invoke()
    }

    /**
     * Gracefully degrades from `L1_LOW_POWER_LIVE` to `L0_DEEP_SLEEP` when the FGS is not
     * running and cannot be legally started from background (Android 12+ restriction).
     */
    fun onForegroundServiceUnavailable() {
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            if (foreground || tier != PowerTier.L1_LOW_POWER_LIVE) {
                null
            } else {
                cancelIdleDowngradeLocked()
                transitionToLocked(PowerTier.L0_DEEP_SLEEP)
            }
        }
        action?.invoke()
    }

    fun onBackgroundSyncSettingChanged(enabled: Boolean) {
        val action: (() -> Unit)? = synchronized(lock) {
            ensureLoadedLocked()
            if (foreground || cancelGraceTimer != null) {
                null
            } else if (!enabled) {
                cancelIdleDowngradeLocked()
                transitionToLocked(PowerTier.L0_DEEP_SLEEP)
            } else {
                evaluateBackgroundStateLocked(fromGraceExpiry = false)
            }
        }
        action?.invoke()
    }

    fun toStatusJson(): JSONObject = synchronized(lock) {
        ensureLoadedLocked()
        JSONObject()
            .put("mode", mode.wireValue)
            .put("tier", tier.wireValue)
            .put("runningTasksCount", runningTasksCount)
            .put("isCharging", runCatching { isChargingProvider() }.getOrDefault(false))
            .put("lanBypassActive", runCatching { isLanBypassActiveProvider() }.getOrDefault(false))
            .put(
                "hasHealthyWakeupChannel",
                runCatching { hasHealthyWakeupChannelProvider() }.getOrDefault(false),
            )
    }

    fun clearAll() = synchronized(lock) {
        cancelTimersLocked()
        mode = PowerMode.SMART
        runningTasksCount = 0
        loaded = true
        runCatching { if (stateFile.exists()) stateFile.delete() }
    }

    private fun evaluateBackgroundStateLocked(fromGraceExpiry: Boolean): (() -> Unit)? {
        if (foreground) return null
        if (!isBackgroundSyncEnabledProvider()) {
            cancelIdleDowngradeLocked()
            return transitionToLocked(PowerTier.L0_DEEP_SLEEP)
        }
        return when (mode) {
            PowerMode.EXTREME -> {
                cancelIdleDowngradeLocked()
                transitionToLocked(PowerTier.L0_DEEP_SLEEP)
            }
            PowerMode.REALTIME -> {
                cancelIdleDowngradeLocked()
                transitionToLocked(PowerTier.L1_LOW_POWER_LIVE)
            }
            PowerMode.SMART -> {
                val keepLive =
                    runningTasksCount > 0 || isChargingProvider() || !hasHealthyWakeupChannelProvider()
                if (keepLive) {
                    cancelIdleDowngradeLocked()
                    transitionToLocked(PowerTier.L1_LOW_POWER_LIVE)
                } else if (tier == PowerTier.L1_LOW_POWER_LIVE && !fromGraceExpiry) {
                    scheduleIdleDowngradeIfNeededLocked()
                    null
                } else {
                    cancelIdleDowngradeLocked()
                    transitionToLocked(PowerTier.L0_DEEP_SLEEP)
                }
            }
        }
    }

    private fun scheduleIdleDowngradeIfNeededLocked() {
        if (cancelIdleDowngradeTimer != null) return
        lateinit var cancelHandle: Runnable
        val task = Runnable {
            val action: (() -> Unit)? = synchronized(lock) {
                if (foreground || cancelIdleDowngradeTimer !== cancelHandle) {
                    null
                } else {
                    cancelIdleDowngradeTimer = null
                    val stillIdle = mode == PowerMode.SMART &&
                        runningTasksCount == 0 &&
                        !isChargingProvider() &&
                        hasHealthyWakeupChannelProvider()
                    if (stillIdle || !isBackgroundSyncEnabledProvider() || mode == PowerMode.EXTREME) {
                        transitionToLocked(PowerTier.L0_DEEP_SLEEP)
                    } else {
                        null
                    }
                }
            }
            action?.invoke()
        }
        cancelHandle = scheduleDelayed(idleDowngradeMs.coerceAtLeast(0L), task)
        cancelIdleDowngradeTimer = cancelHandle
    }

    private fun transitionToLocked(target: PowerTier): (() -> Unit)? {
        val prev = tier
        if (prev == target) return null
        tier = target
        return when (target) {
            PowerTier.L2_FOREGROUND -> { { onEnterL2(prev) } }
            PowerTier.L1_LOW_POWER_LIVE -> { { onEnterL1(prev) } }
            PowerTier.L0_DEEP_SLEEP -> { { onEnterL0(prev) } }
        }
    }

    private fun cancelTimersLocked() {
        cancelGraceTimer?.run()
        cancelGraceTimer = null
        cancelIdleDowngradeLocked()
    }

    private fun cancelIdleDowngradeLocked() {
        cancelIdleDowngradeTimer?.run()
        cancelIdleDowngradeTimer = null
    }

    private fun ensureLoadedLocked() {
        if (loaded) return
        loaded = true
        if (!stateFile.exists()) return
        runCatching {
            val obj = JSONObject(stateFile.readText(Charsets.UTF_8))
            mode = PowerMode.fromWire(obj.optString("mode", PowerMode.SMART.wireValue))
        }
    }

    private fun persistLocked() {
        runCatching {
            stateFile.parentFile?.mkdirs()
            val tmp = File(stateFile.parentFile, ".${stateFile.name}.tmp")
            tmp.writeText(
                JSONObject().put("mode", mode.wireValue).toString(),
                Charsets.UTF_8,
            )
            if (!tmp.renameTo(stateFile)) {
                stateFile.writeText(tmp.readText(Charsets.UTF_8), Charsets.UTF_8)
                tmp.delete()
            }
        }
    }
}
