package dev.starhive.app

/**
 * Pure JVM-testable lifecycle coordinator for background WebView freezing and memory trimming.
 *
 * - On `onBackground()` (`MainActivity.onStop`): immediately notifies the frontend via
 *   `window.__starhiveAndroidOnBackground()`, then schedules a 5s grace-period freeze to avoid
 *   thrashing during quick app switches (camera, QR scanner, permission dialogs).
 * - When the 5s timer fires while still in background: disconnects WebView `/ws/ui` upstream
 *   sockets and invokes `webView.onPause()` + `webView.pauseTimers()`.
 * - On `onForeground()` (`MainActivity.onStart`): cancels any pending freeze task and, if
 *   previously frozen, restores `webView.resumeTimers()` + `webView.onResume()`.
 * - On `onTrimMemory(level)`: when `level` is `TRIM_MEMORY_UI_HIDDEN` (20) or `RUNNING_LOW` (10)
 *   and above, notifies the frontend to release inactive resources and closes idle connections.
 */
internal class WebViewBackgroundFreezeController(
    private val freezeDelayMs: Long = DEFAULT_FREEZE_DELAY_MS,
    private val scheduleDelayed: (delayMs: Long, task: Runnable) -> Runnable,
    private val onNotifyBackground: () -> Unit,
    private val onNotifyForeground: () -> Unit = {},
    private val onDisconnectWebSockets: () -> Unit,
    private val onFreezeWebView: () -> Unit,
    private val onUnfreezeWebView: () -> Unit,
    private val onNotifyTrimMemory: (level: Int) -> Unit,
    private val onCloseIdleConnections: () -> Unit,
) {
    companion object {
        internal const val DEFAULT_FREEZE_DELAY_MS = 5_000L

        // Mirrors android.content.ComponentCallbacks2 constants so unit tests run on pure JVM.
        internal const val LEVEL_RUNNING_MODERATE = 5
        internal const val LEVEL_RUNNING_LOW = 10
        internal const val LEVEL_RUNNING_CRITICAL = 15
        internal const val LEVEL_UI_HIDDEN = 20

        internal fun shouldReleaseResourcesOnTrim(level: Int): Boolean {
            return level >= LEVEL_RUNNING_LOW
        }
    }

    private var inBackground = false
    private var frozen = false
    private var destroyed = false
    private var cancelPendingFreeze: Runnable? = null

    val isFrozen: Boolean
        get() = frozen

    val hasPendingFreeze: Boolean
        get() = cancelPendingFreeze != null

    fun onBackground() {
        if (destroyed) return
        inBackground = true
        onNotifyBackground()
        if (frozen || cancelPendingFreeze != null) return
        val freezeTask = Runnable {
            cancelPendingFreeze = null
            if (destroyed || !inBackground || frozen) return@Runnable
            frozen = true
            onDisconnectWebSockets()
            onFreezeWebView()
        }
        cancelPendingFreeze = scheduleDelayed(freezeDelayMs.coerceAtLeast(0L), freezeTask)
    }

    fun onForeground() {
        if (destroyed) return
        inBackground = false
        cancelPendingFreeze?.run()
        cancelPendingFreeze = null
        if (frozen) {
            frozen = false
            onUnfreezeWebView()
        }
        onNotifyForeground()
    }

    fun onTrimMemory(level: Int) {
        if (destroyed) return
        if (!shouldReleaseResourcesOnTrim(level)) return
        onNotifyTrimMemory(level)
        onCloseIdleConnections()
    }

    fun onDestroy() {
        destroyed = true
        inBackground = false
        cancelPendingFreeze?.run()
        cancelPendingFreeze = null
    }
}
