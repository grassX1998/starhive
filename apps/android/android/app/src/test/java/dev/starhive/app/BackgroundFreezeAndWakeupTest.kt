package dev.starhive.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Pure JVM unit tests for Phase 1 background WebView freeze, wakeup storm elimination,
 * 45s/180s WS ping split, offline reconnect suspension, and elastic bounded thread pools.
 */
class BackgroundFreezeAndWakeupTest {
    @Test
    fun webViewFreezeDecouplesFiveSecondFreezeAndNinetySecondWsDisconnect() {
        var bgNotifyCount = 0
        var fgNotifyCount = 0
        val events = ArrayList<String>()
        var disconnectCount = 0
        var freezeCount = 0
        var unfreezeCount = 0
        val trimLevels = ArrayList<Int>()
        var closeIdleCount = 0
        data class Scheduled(val delayMs: Long, val task: Runnable, var cancelled: Boolean = false)
        val scheduled = ArrayList<Scheduled>()
        var cancelledCount = 0

        val controller = WebViewBackgroundFreezeController(
            scheduleDelayed = { delayMs, task ->
                val item = Scheduled(delayMs, task)
                scheduled.add(item)
                Runnable {
                    if (!item.cancelled) {
                        item.cancelled = true
                        cancelledCount += 1
                    }
                }
            },
            onNotifyBackground = {
                bgNotifyCount += 1
                events.add("bg")
            },
            onNotifyForeground = {
                fgNotifyCount += 1
                events.add("fg")
            },
            onDisconnectWebSockets = {
                disconnectCount += 1
                events.add("ws-disconnect")
            },
            onFreezeWebView = {
                freezeCount += 1
                events.add("freeze")
            },
            onUnfreezeWebView = {
                unfreezeCount += 1
                events.add("unfreeze")
            },
            onNotifyTrimMemory = { level -> trimLevels.add(level) },
            onCloseIdleConnections = { closeIdleCount += 1 },
        )

        fun runActiveWithDelay(delayMs: Long) {
            val item = scheduled.last { !it.cancelled && it.delayMs == delayMs }
            item.cancelled = true
            item.task.run()
        }

        // 1. Quick background -> foreground (< 5s): cancels both 5s freeze & 90s WS timers
        controller.onBackground()
        assertEquals(1, bgNotifyCount)
        assertEquals(listOf(5_000L, 90_000L), scheduled.filter { !it.cancelled }.map { it.delayMs })
        assertTrue(controller.hasPendingFreeze)
        assertTrue(controller.hasPendingWsDisconnect)
        assertFalse(controller.isFrozen)
        assertFalse(controller.isWebSocketsDisconnected)
        assertEquals(0, disconnectCount)
        assertEquals(0, freezeCount)

        controller.onForeground()
        assertEquals(2, cancelledCount)
        assertEquals(1, fgNotifyCount)
        assertFalse(controller.hasPendingFreeze)
        assertFalse(controller.hasPendingWsDisconnect)
        assertFalse(controller.isFrozen)
        assertFalse(controller.consumeWebSocketsDisconnected())
        assertEquals(0, disconnectCount)
        assertEquals(0, freezeCount)
        assertEquals(0, unfreezeCount)

        // 2. Stay in background past 5s but < 90s: freezes WebView ONLY, keeps WS alive!
        controller.onBackground()
        assertEquals(2, bgNotifyCount)
        runActiveWithDelay(5_000L)
        assertTrue(controller.isFrozen)
        assertFalse(controller.hasPendingFreeze)
        assertTrue(controller.hasPendingWsDisconnect)
        assertFalse(controller.isWebSocketsDisconnected)
        assertEquals(1, freezeCount)
        assertEquals(0, disconnectCount)

        // Routine UI_HIDDEN & RUNNING_LOW trim do NOT tear down WS prematurely
        controller.onTrimMemory(WebViewBackgroundFreezeController.LEVEL_RUNNING_MODERATE)
        assertTrue(trimLevels.isEmpty())
        assertEquals(0, closeIdleCount)

        controller.onTrimMemory(WebViewBackgroundFreezeController.LEVEL_RUNNING_LOW)
        controller.onTrimMemory(WebViewBackgroundFreezeController.LEVEL_UI_HIDDEN)
        assertEquals(listOf(10, 20), trimLevels)
        assertEquals(2, closeIdleCount)
        assertEquals(0, disconnectCount)
        assertTrue(controller.hasPendingWsDisconnect)

        // Returning before 90s unfreezes WebView and cancels 90s WS timer without disconnecting WS
        controller.onForeground()
        assertFalse(controller.isFrozen)
        assertFalse(controller.hasPendingWsDisconnect)
        assertFalse(controller.consumeWebSocketsDisconnected())
        assertEquals(1, unfreezeCount)
        assertEquals(0, disconnectCount)
        assertEquals(listOf("bg", "fg", "bg", "freeze", "unfreeze", "fg"), events)

        // 3. Stay in background past 90s: disconnects WS after 90s and records flag for onResume
        controller.onBackground()
        runActiveWithDelay(5_000L)
        runActiveWithDelay(90_000L)
        assertTrue(controller.isFrozen)
        assertTrue(controller.isWebSocketsDisconnected)
        assertFalse(controller.hasPendingWsDisconnect)
        assertEquals(1, disconnectCount)

        controller.onForeground()
        assertTrue(controller.consumeWebSocketsDisconnected())
        assertFalse(controller.consumeWebSocketsDisconnected())

        // 4. RUNNING_CRITICAL in background disconnects WS ahead of 90s timer
        controller.onBackground()
        assertTrue(controller.hasPendingWsDisconnect)
        controller.onTrimMemory(WebViewBackgroundFreezeController.LEVEL_RUNNING_CRITICAL)
        assertTrue(controller.isWebSocketsDisconnected)
        assertFalse(controller.hasPendingWsDisconnect)
        assertEquals(2, disconnectCount)
        // Subsequent critical trim is idempotent
        controller.onTrimMemory(WebViewBackgroundFreezeController.LEVEL_BACKGROUND)
        assertEquals(2, disconnectCount)

        // 5. onDestroy cancels any pending freeze & WS disconnect timers
        controller.onForeground()
        controller.onBackground()
        val pendingTasks = scheduled.filter { !it.cancelled }.map { it.task }
        controller.onDestroy()
        assertFalse(controller.hasPendingFreeze)
        assertFalse(controller.hasPendingWsDisconnect)
        pendingTasks.forEach { it.run() }
        assertEquals(2, disconnectCount)
        assertEquals(2, freezeCount)
    }

    @Test
    fun mainActivityResumeOnlyRebindsOnNetworkChangeOrNinetySecondWsDisconnect() {
        assertEquals(90_000L, MainActivity.HARD_RESUME_BACKGROUND_THRESHOLD_MS)
        // No network change + WS still warm -> never hard-rebind even past 90s
        assertFalse(
            MainActivity.shouldHardResetOnResume(
                pausedAtElapsedMs = 10_000L,
                nowElapsedMs = 120_000L,
                networkChangedWhilePaused = false,
                webSocketsDisconnected = false,
            ),
        )
        // WS disconnected early (< 90s) without network change -> no rebind needed
        assertFalse(
            MainActivity.shouldHardResetOnResume(
                pausedAtElapsedMs = 10_000L,
                nowElapsedMs = 99_999L,
                networkChangedWhilePaused = false,
                webSocketsDisconnected = true,
            ),
        )
        // >= 90s AND WS disconnected -> rebind
        assertTrue(
            MainActivity.shouldHardResetOnResume(
                pausedAtElapsedMs = 10_000L,
                nowElapsedMs = 100_000L,
                networkChangedWhilePaused = false,
                webSocketsDisconnected = true,
            ),
        )
        // Substantive network change while paused -> always rebind regardless of duration
        assertTrue(
            MainActivity.shouldHardResetOnResume(
                pausedAtElapsedMs = 10_000L,
                nowElapsedMs = 10_500L,
                networkChangedWhilePaused = true,
                webSocketsDisconnected = false,
            ),
        )
        assertTrue(
            MainActivity.shouldHardResetOnResume(
                pausedAtElapsedMs = null,
                nowElapsedMs = 10_500L,
                networkChangedWhilePaused = true,
                webSocketsDisconnected = false,
            ),
        )
    }

    @Test
    fun networkChangeFilterEliminatesCapabilitiesJitterAndBackgroundStoppedWakeups() {
        val filter = NetworkChangeFilter()
        val wifi = setOf(NetworkChangeFilter.TRANSPORT_WIFI)
        val wifiAndVpn = setOf(NetworkChangeFilter.TRANSPORT_WIFI, NetworkChangeFilter.TRANSPORT_VPN)
        val cellular = setOf(NetworkChangeFilter.TRANSPORT_CELLULAR)

        // Initial Wi-Fi network available while foreground
        val d1 = filter.onAvailable(
            networkId = "net-100",
            transports = wifi,
            linkSignature = """[{"name":"wlan0","addrs":["192.168.1.10/24"]}]""",
            validated = false,
            isAppInForeground = true,
            isTsnetRunning = true,
        )
        assertTrue(d1.shouldNotifyTsnet)
        assertTrue(d1.recordNetworkChange)
        assertTrue(d1.wakeOfflineListeners)

        // RSSI / bandwidth jitter on same network & transport: zero tsnet wakeup!
        // First validated transition wakes offline listeners once without rebinding tsnet.
        val d2 = filter.onCapabilitiesChanged(
            networkId = "net-100",
            transports = wifi,
            validated = true,
            isAppInForeground = true,
            isTsnetRunning = true,
        )
        assertFalse(d2.shouldNotifyTsnet)
        assertFalse(d2.recordNetworkChange)
        assertTrue(d2.wakeOfflineListeners)

        // Repeated jitter while already validated: completely suppressed
        val d3 = filter.onCapabilitiesChanged(
            networkId = "net-100",
            transports = wifi,
            validated = true,
            isAppInForeground = true,
            isTsnetRunning = true,
        )
        assertFalse(d3.shouldNotifyTsnet)
        assertFalse(d3.recordNetworkChange)
        assertFalse(d3.wakeOfflineListeners)

        // Same LinkProperties repeated: suppressed
        val d4 = filter.onLinkPropertiesChanged(
            networkId = "net-100",
            linkSignature = """[{"name":"wlan0","addrs":["192.168.1.10/24"]}]""",
            isAppInForeground = true,
            isTsnetRunning = true,
        )
        assertFalse(d4.shouldNotifyTsnet)

        // Real IP/gateway change on same network: triggers tsnet notify
        val d5 = filter.onLinkPropertiesChanged(
            networkId = "net-100",
            linkSignature = """[{"name":"wlan0","addrs":["192.168.1.99/24"]}]""",
            isAppInForeground = true,
            isTsnetRunning = true,
        )
        assertTrue(d5.shouldNotifyTsnet)
        assertTrue(d5.recordNetworkChange)

        // Real transport change (VPN toggled on): triggers tsnet notify
        val d6 = filter.onCapabilitiesChanged(
            networkId = "net-100",
            transports = wifiAndVpn,
            validated = true,
            isAppInForeground = false,
            isTsnetRunning = true,
        )
        assertTrue(d6.shouldNotifyTsnet)
        assertTrue(d6.recordNetworkChange)

        // Real network switch (Wi-Fi -> Cellular) while backgrounded & tsnet STOPPED: zero tsnet wakeup
        val d7 = filter.onCapabilitiesChanged(
            networkId = "net-200",
            transports = cellular,
            validated = true,
            isAppInForeground = false,
            isTsnetRunning = false,
        )
        assertFalse(d7.shouldNotifyTsnet)
        assertTrue(d7.recordNetworkChange)

        val d8 = filter.onAvailable(
            networkId = "net-201",
            transports = cellular,
            linkSignature = null,
            validated = true,
            isAppInForeground = false,
            isTsnetRunning = false,
        )
        assertFalse(d8.shouldNotifyTsnet)
        assertTrue(d8.wakeOfflineListeners)

        val d9 = filter.onLost(
            networkId = "net-201",
            isAppInForeground = false,
            isTsnetRunning = false,
        )
        assertFalse(d9.shouldNotifyTsnet)
    }

    @Test
    fun cryptoUtilsSplitsForeground45sAndAdaptiveBackgroundWsPingIntervals() {
        assertEquals(45L, CryptoUtils.WS_PING_INTERVAL_FG_SEC)
        assertEquals(50L, CryptoUtils.WS_PING_INTERVAL_BG_CELLULAR_SEC)
        assertEquals(90L, CryptoUtils.WS_PING_INTERVAL_BG_WIFI_SEC)
        assertEquals(90L, CryptoUtils.WS_PING_INTERVAL_BG_SEC)
        assertEquals(50L, CryptoUtils.resolveBgWsPingIntervalSec(isCellular = true))
        assertEquals(90L, CryptoUtils.resolveBgWsPingIntervalSec(isCellular = false))

        val pin = "sha256//${"A".repeat(43)}="
        val fgClient = CryptoUtils.getPinnedOkHttpClient(expectedSpkiPin = pin, wsMode = true)
        val fgClientCached = CryptoUtils.getPinnedOkHttpClient(
            expectedSpkiPin = pin,
            wsMode = true,
            wsPingIntervalSec = CryptoUtils.WS_PING_INTERVAL_FG_SEC,
        )
        val bgWifiClient = CryptoUtils.getPinnedOkHttpClient(
            expectedSpkiPin = pin,
            wsMode = true,
            wsPingIntervalSec = CryptoUtils.WS_PING_INTERVAL_BG_WIFI_SEC,
        )
        val bgCellularClient = CryptoUtils.getPinnedOkHttpClient(
            expectedSpkiPin = pin,
            wsMode = true,
            wsPingIntervalSec = CryptoUtils.WS_PING_INTERVAL_BG_CELLULAR_SEC,
        )
        val httpClient = CryptoUtils.getPinnedOkHttpClient(expectedSpkiPin = pin, wsMode = false)

        assertSame(fgClient, fgClientCached)
        assertNotSame(fgClient, bgWifiClient)
        assertNotSame(bgWifiClient, bgCellularClient)
        assertEquals(45_000, fgClient.pingIntervalMillis)
        assertEquals(90_000, bgWifiClient.pingIntervalMillis)
        assertEquals(50_000, bgCellularClient.pingIntervalMillis)
        assertEquals(0, httpClient.pingIntervalMillis)

        // Lockscreen / screen-off foreground detection & substantive network change reconnect
        assertTrue(StarhiveApplication.evaluateForegroundState(1, isScreenInteractive = true, isKeyguardLocked = false))
        assertFalse(StarhiveApplication.evaluateForegroundState(1, isScreenInteractive = false, isKeyguardLocked = false))
        assertFalse(StarhiveApplication.evaluateForegroundState(1, isScreenInteractive = true, isKeyguardLocked = true))
        assertFalse(StarhiveApplication.evaluateForegroundState(0, isScreenInteractive = true, isKeyguardLocked = false))

        assertTrue(
            NotificationSyncService.shouldForceReconnectOnNetworkChange(
                isStopped = false,
                hasActiveSocket = true,
                isSubstantiveChange = true,
            ),
        )
        assertFalse(
            NotificationSyncService.shouldForceReconnectOnNetworkChange(
                isStopped = false,
                hasActiveSocket = false,
                isSubstantiveChange = true,
            ),
        )
        assertFalse(
            NotificationSyncService.shouldForceReconnectOnNetworkChange(
                isStopped = true,
                hasActiveSocket = true,
                isSubstantiveChange = true,
            ),
        )
    }

    @Test
    fun notificationSyncServiceSuspendsOfflineAndUsesBgModePath() {
        assertEquals(
            "/ws/ui?features=chat.v2,chat.v3,tasks.v1,hostAgent.v1,bot.v1&mode=bg",
            NotificationSyncService.buildWsPathWithFeatures(),
        )

        assertEquals(
            NotificationSyncService.ConnectPrecondition.SUSPEND_OFFLINE,
            NotificationSyncService.evaluateConnectPrecondition(
                isStopped = false,
                isPaired = true,
                backgroundSyncEnabled = true,
                hasActiveSocket = false,
                hasValidatedNetwork = false,
            ),
        )
        assertEquals(
            NotificationSyncService.ConnectPrecondition.PROCEED,
            NotificationSyncService.evaluateConnectPrecondition(
                isStopped = false,
                isPaired = true,
                backgroundSyncEnabled = true,
                hasActiveSocket = false,
                hasValidatedNetwork = true,
            ),
        )
        assertEquals(
            NotificationSyncService.ConnectPrecondition.STOP_SERVICE,
            NotificationSyncService.evaluateConnectPrecondition(
                isStopped = false,
                isPaired = false,
                backgroundSyncEnabled = true,
                hasActiveSocket = false,
                hasValidatedNetwork = false,
            ),
        )
        assertEquals(
            NotificationSyncService.ConnectPrecondition.SKIP_ALREADY_CONNECTED,
            NotificationSyncService.evaluateConnectPrecondition(
                isStopped = false,
                isPaired = true,
                backgroundSyncEnabled = true,
                hasActiveSocket = true,
                hasValidatedNetwork = true,
            ),
        )
    }

    @Test
    fun localProxyServerUsesElasticBoundedThreadPoolWithCoreTimeout() {
        val pool = LocalProxyServer.createElasticBoundedPool(16, "test-elastic")
        try {
            assertEquals(16, pool.corePoolSize)
            assertEquals(16, pool.maximumPoolSize)
            assertEquals(30L, pool.getKeepAliveTime(TimeUnit.SECONDS))
            assertTrue(pool.allowsCoreThreadTimeOut())
            assertEquals(0, pool.poolSize)

            val latch = CountDownLatch(1)
            var workerName = ""
            pool.execute {
                workerName = Thread.currentThread().name
                latch.countDown()
            }
            assertTrue(latch.await(2, TimeUnit.SECONDS))
            assertTrue(workerName.startsWith("test-elastic-"))
        } finally {
            pool.shutdownNow()
        }
    }
}
