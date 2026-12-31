package dev.starhive.app

/**
 * Pure JVM-testable lifecycle coordinator for background WebView freezing, aligned
 * upstream foreground WebSocket disconnection, and memory trimming.
 *
 * - On `onBackground()` (`MainActivity.onStop`): immediately notifies the frontend via
 *   `window.__starhiveAndroidOnBackground()`, then schedules a 5s grace timer:
 *   - On 5s expiry: freezes WebView (`webView.onPause()` + `webView.pauseTimers()`) AND
 *     gracefully closes foreground `/ws/ui` WebSockets (`onDisconnectWebSockets()`) in lockstep,
 *     eliminating the 5s~90s frozen-WebView blackout where Broker still considered the `mode=fg`
 *     socket active and suppressed FCM wakeups.
 * - On `onForeground()` (`MainActivity.onStart`): cancels any pending timers, restores
 *   `webView.resumeTimers()` + `webView.onResume()` if frozen, and notifies the frontend.
 * - On `onTrimMemory(level)`:
 *   - `level >= LEVEL_RUNNING_LOW` (10): notifies the frontend to release inactive resources and
 *     closes idle connections.
 *   - Critical memory pressure while in background (`level >= LEVEL_RUNNING_CRITICAL` excluding
 *     routine `LEVEL_UI_HIDDEN`): disconnects upstream WebSockets immediately ahead of the freeze timer.
 */
internal class WebViewBackgroundFreezeController(
    private val freezeDelayMs: Long = DEFAULT_FREEZE_DELAY_MS,
    private val wsDisconnectDelayMs: Long = DEFAULT_FREEZE_DELAY_MS,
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
        internal const val DEFAULT_WS_DISCONNECT_DELAY_MS = 90_000L

        // Mirrors android.content.ComponentCallbacks2 constants so unit tests run on pure JVM.
        internal const val LEVEL_RUNNING_MODERATE = 5
        internal const val LEVEL_RUNNING_LOW = 10
        internal const val LEVEL_RUNNING_CRITICAL = 15
        internal const val LEVEL_UI_HIDDEN = 20
        internal const val LEVEL_BACKGROUND = 40

        internal fun shouldReleaseResourcesOnTrim(level: Int): Boolean {
            return level >= LEVEL_RUNNING_LOW
        }

        internal fun shouldDisconnectWebSocketsOnTrim(level: Int): Boolean {
            return level >= LEVEL_RUNNING_CRITICAL && level != LEVEL_UI_HIDDEN
        }
    }

    private var inBackground = false
    private var frozen = false
    private var wsDisconnected = false
    private var destroyed = false
    private var cancelPendingFreeze: Runnable? = null
    private var cancelPendingWsDisconnect: Runnable? = null

    val isFrozen: Boolean
        get() = frozen

    val hasPendingFreeze: Boolean
        get() = cancelPendingFreeze != null

    val isWebSocketsDisconnected: Boolean
        get() = wsDisconnected

    val hasPendingWsDisconnect: Boolean
        get() = cancelPendingWsDisconnect != null

    fun consumeWebSocketsDisconnected(): Boolean {
        val disconnected = wsDisconnected
        wsDisconnected = false
        return disconnected
    }

    fun onBackground() {
        if (destroyed) return
        val enteringBackground = !inBackground
        inBackground = true
        if (enteringBackground) {
            wsDisconnected = false
        }
        onNotifyBackground()
        if (!frozen && cancelPendingFreeze == null) {
            val freezeTask = Runnable {
                cancelPendingFreeze = null
                if (destroyed || !inBackground || frozen) return@Runnable
                frozen = true
                onFreezeWebView()
                // Close foreground `/ws/ui` synchronously when freezing WebView so Broker
                // never mistakes a frozen WebView socket for an active foreground UI.
                if (!wsDisconnected) {
                    cancelPendingWsDisconnect?.run()
                    cancelPendingWsDisconnect = null
                    wsDisconnected = true
                    onDisconnectWebSockets()
                }
            }
            cancelPendingFreeze = scheduleDelayed(freezeDelayMs.coerceAtLeast(0L), freezeTask)
        }
        val disconnectDelay = wsDisconnectDelayMs.coerceAtLeast(0L)
        if (!wsDisconnected && cancelPendingWsDisconnect == null && disconnectDelay < freezeDelayMs.coerceAtLeast(0L)) {
            val disconnectTask = Runnable {
                cancelPendingWsDisconnect = null
                if (destroyed || !inBackground || wsDisconnected) return@Runnable
                wsDisconnected = true
                onDisconnectWebSockets()
            }
            cancelPendingWsDisconnect = scheduleDelayed(disconnectDelay, disconnectTask)
        }
    }

    fun onForeground() {
        if (destroyed) return
        inBackground = false
        cancelPendingFreeze?.run()
        cancelPendingFreeze = null
        cancelPendingWsDisconnect?.run()
        cancelPendingWsDisconnect = null
        if (frozen) {
            frozen = false
            onUnfreezeWebView()
        }
        onNotifyForeground()
    }

    fun onTrimMemory(level: Int) {
        if (destroyed) return
        if (inBackground && !wsDisconnected && shouldDisconnectWebSocketsOnTrim(level)) {
            cancelPendingWsDisconnect?.run()
            cancelPendingWsDisconnect = null
            wsDisconnected = true
            onDisconnectWebSockets()
        }
        if (!shouldReleaseResourcesOnTrim(level)) return
        onNotifyTrimMemory(level)
        onCloseIdleConnections()
    }

    fun onDestroy() {
        destroyed = true
        inBackground = false
        cancelPendingFreeze?.run()
        cancelPendingFreeze = null
        cancelPendingWsDisconnect?.run()
        cancelPendingWsDisconnect = null
    }
}
