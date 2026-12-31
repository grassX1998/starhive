package dev.starhive.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/**
 * Pure JVM unit tests for Phase 2:
 * - Scheme C three-tier power state machine (`L2_FOREGROUND` / `L1_LOW_POWER_LIVE` / `L0_DEEP_SLEEP`);
 * - Persistent `smart` / `extreme` / `realtime` mode switching and 5-minute idle auto-downgrade;
 * - `TsnetController.hibernate()` releasing Go tsnet + tls_proxy while preserving disk state;
 * - LAN-direct bypass (`<1.5s` concurrent probe skipping Go `tsnet`) & cellular on-demand tsnet;
 * - `NotificationWatchdogWorker` L0 Burst Short-Poll (LAN bypass & temp tsnet + hibernate).
 */
class PowerModeAndLanBypassTest {
    private class FakeScheduler {
        data class Entry(val delayMs: Long, val task: Runnable, var cancelled: Boolean = false)

        val entries = ArrayList<Entry>()

        fun schedule(delayMs: Long, task: Runnable): Runnable {
            val entry = Entry(delayMs, task)
            entries.add(entry)
            return Runnable { entry.cancelled = true }
        }

        fun runLatestActive(): Boolean {
            val entry = entries.lastOrNull { !it.cancelled } ?: return false
            entry.cancelled = true
            entry.task.run()
            return true
        }

        fun activeDelays(): List<Long> = entries.filter { !it.cancelled }.map { it.delayMs }
    }

    private class FakeTsnetBridge : TsnetNativeBridge {
        var available = true
        var running = false
        var startCount = 0
        var stopCount = 0
        var ensureTlsProxyCount = 0
        var stopTlsProxyCount = 0

        override fun isAvailable(): Boolean = available

        override fun start(configJson: String) {
            startCount += 1
            running = true
        }

        override fun stop() {
            stopCount += 1
            running = false
        }

        override fun rebind() {}

        override fun notifyNetworkChanged() {}

        override fun statusJson(): String = if (running) {
            """{"running":true,"state":"running","backendState":"Running","proxyHost":"127.0.0.1","proxyPort":41234,"proxyUser":"u","proxyPassword":"p","tailnetIp":"100.64.0.9"}"""
        } else {
            """{"running":false,"state":"stopped"}"""
        }

        override fun setInterfacesJson(interfacesJson: String) {}

        override fun ensureTlsProxyJson(): String {
            ensureTlsProxyCount += 1
            return """{"addr":"127.0.0.1:41235","token":"tok"}"""
        }

        override fun stopTlsProxy() {
            stopTlsProxyCount += 1
        }
    }

    private fun tempFile(name: String): File {
        val dir = Files.createTempDirectory("starhive-power-test").toFile()
        dir.deleteOnExit()
        return File(dir, name)
    }

    @Test
    fun smartModeEntersL0WhenIdleAndDowngradesFromL1AfterFiveMinutesIdle() {
        val scheduler = FakeScheduler()
        var charging = false
        var bgSyncEnabled = true
        val transitions = ArrayList<String>()
        val stateFile = tempFile("power-mode.json")

        val ctl = PowerModeController(
            stateFile = stateFile,
            scheduleDelayed = scheduler::schedule,
            isChargingProvider = { charging },
            isBackgroundSyncEnabledProvider = { bgSyncEnabled },
            onEnterL2 = { prev -> transitions.add("L2<-${prev.wireValue}") },
            onEnterL1 = { prev -> transitions.add("L1<-${prev.wireValue}") },
            onEnterL0 = { prev -> transitions.add("L0<-${prev.wireValue}") },
        )

        assertEquals(PowerMode.SMART, ctl.getMode())
        assertEquals(PowerTier.L2_FOREGROUND, ctl.getTier())

        // 1. Quick background -> foreground cancels 20s grace without leaving L2
        ctl.onBackground()
        assertEquals(listOf(PowerModeController.BACKGROUND_GRACE_MS), scheduler.activeDelays())
        ctl.onForeground()
        assertTrue(scheduler.activeDelays().isEmpty())
        assertEquals(PowerTier.L2_FOREGROUND, ctl.getTier())
        assertTrue(transitions.isEmpty())

        // 2. Idle & unplugged -> 20s grace -> directly enters L0_DEEP_SLEEP
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        assertEquals(listOf("L0<-L2_FOREGROUND"), transitions)
        assertFalse(ctl.shouldKeepForegroundServiceInBackground())

        // 3. Return to foreground -> L2_FOREGROUND
        ctl.onForeground()
        assertEquals(PowerTier.L2_FOREGROUND, ctl.getTier())
        assertEquals("L2<-L0_DEEP_SLEEP", transitions.last())

        // 4. Running task active -> 20s grace -> enters L1_LOW_POWER_LIVE
        ctl.onRunningTasksCountChanged(2)
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())
        assertTrue(ctl.shouldKeepForegroundServiceInBackground())
        assertFalse(ctl.hasPendingIdleDowngradeTimer())

        // 5. All tasks finish while unplugged -> schedules 5-minute idle downgrade timer
        ctl.onRunningTasksCountChanged(0)
        assertTrue(ctl.hasPendingIdleDowngradeTimer())
        assertEquals(listOf(PowerModeController.L1_IDLE_DOWNGRADE_MS), scheduler.activeDelays())

        // 6. New task starts before 5min -> cancels downgrade and stays L1
        ctl.onRunningTasksCountChanged(1)
        assertFalse(ctl.hasPendingIdleDowngradeTimer())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())

        // 7. Tasks finish again -> 5min timer fires -> downgrades to L0_DEEP_SLEEP
        ctl.onRunningTasksCountChanged(0)
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        assertEquals("L0<-L1_LOW_POWER_LIVE", transitions.last())

        // 8. Charging keeps SMART mode in L1, unplugging starts 5min downgrade
        ctl.onForeground()
        charging = true
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())
        assertTrue(ctl.shouldKeepForegroundServiceInBackground())

        charging = false
        ctl.onChargingChanged(false)
        assertTrue(ctl.hasPendingIdleDowngradeTimer())
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
    }

    @Test
    fun extremeAndRealtimeModesOverrideSmartAndPersistAcrossRestarts() {
        val scheduler = FakeScheduler()
        var charging = true
        val stateFile = tempFile("power-mode-persist.json")

        val ctl = PowerModeController(
            stateFile = stateFile,
            scheduleDelayed = scheduler::schedule,
            isChargingProvider = { charging },
            isBackgroundSyncEnabledProvider = { true },
        )

        // EXTREME: enters L0 even with running tasks & charging
        ctl.setMode(PowerMode.EXTREME)
        ctl.onRunningTasksCountChanged(3)
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        assertFalse(ctl.shouldKeepForegroundServiceInBackground())

        // Switching EXTREME -> REALTIME while backgrounded immediately promotes to L1
        ctl.setMode(PowerMode.REALTIME)
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())
        assertTrue(ctl.shouldKeepForegroundServiceInBackground())

        // REALTIME stays L1 even when idle & unplugged
        charging = false
        ctl.onChargingChanged(false)
        ctl.onRunningTasksCountChanged(0)
        assertFalse(ctl.hasPendingIdleDowngradeTimer())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())

        // Switching REALTIME -> EXTREME while backgrounded immediately drops to L0
        ctl.setMode(PowerMode.EXTREME)
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())

        // Persisted mode survives new PowerModeController instance
        val reloaded = PowerModeController(
            stateFile = stateFile,
            scheduleDelayed = scheduler::schedule,
        )
        assertEquals(PowerMode.EXTREME, reloaded.getMode())
        val status = reloaded.toStatusJson()
        assertEquals("extreme", status.getString("mode"))
        assertEquals("L2_FOREGROUND", status.getString("tier"))
    }

    @Test
    fun tsnetHibernatePreservesDiskStateAndLanBypassSkipsStartingTsnet() {
        val stateDir = Files.createTempDirectory("starhive-tsnet-state").toFile()
        stateDir.deleteOnExit()
        val caFile = File(stateDir, "ca.crt").apply { writeText("-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----") }

        val bridge = FakeTsnetBridge()
        var storedConfig: TsnetStoredConfig? = TsnetStoredConfig(
            controlHost = "hs.example.test",
            controlIp = "203.0.113.10",
            controlPort = 8444,
            controlPin = "",
            caSha256 = "",
            hostname = "starhive-pixel",
        )
        val lanReachable = AtomicBoolean(true)

        val ctl = TsnetController(
            stateDir = stateDir,
            readStoredConfig = { storedConfig },
            saveStoredConfig = { storedConfig = it },
            wipeStoredConfig = { storedConfig = null },
            engine = TsnetEngine(bridge),
            lanProber = { host, _, _ -> lanReachable.get() && host == "192.168.1.50" },
        )

        val lanNode = UpstreamNodeEndpoint("n1", "HomeMac", "192.168.1.50", 18080, "sha256//pin", isLan = true)
        val fakeTailnetMarkedLan = UpstreamNodeEndpoint("n2", "TailnetHost", "100.64.0.2", 18080, "sha256//pin", isLan = true)

        // 1. Reachable LAN node skips Go tsnet and only starts lightweight tls_proxy
        val lanOutcome = ctl.ensureStartedPreferringLanBlocking(
            nodes = listOf(fakeTailnetMarkedLan, lanNode),
            isCellularNetwork = false,
        )
        assertEquals(TsnetController.LanBypassOutcome.LAN_BYPASS, lanOutcome)
        assertTrue(ctl.isLanBypassActive())
        assertEquals(0, bridge.startCount)
        assertEquals(1, bridge.ensureTlsProxyCount)

        // 2. Cellular network bypasses LAN probe and starts Go tsnet on demand
        val cellOutcome = ctl.ensureStartedPreferringLanBlocking(
            nodes = listOf(lanNode),
            isCellularNetwork = true,
        )
        assertEquals(TsnetController.LanBypassOutcome.TSNET_STARTED, cellOutcome)
        assertFalse(ctl.isLanBypassActive())
        assertEquals(1, bridge.startCount)
        assertTrue(ctl.isRunning())

        // 3. hibernate() stops tsnet + tlsProxy while keeping ca.crt & storedConfig intact
        ctl.hibernate()
        assertFalse(ctl.isRunning())
        assertFalse(ctl.isLanBypassActive())
        assertEquals(1, bridge.stopCount)
        assertEquals(1, bridge.stopTlsProxyCount)
        assertTrue(caFile.exists())
        assertNotNull(storedConfig)

        // 4. Tailnet IP marked isLan=true is never treated as effective LAN
        lanReachable.set(false)
        assertNull(
            NetworkAddressClassifier.probeReachableLanNode(
                nodes = listOf(fakeTailnetMarkedLan),
                prober = { _, _, _ -> true },
            ),
        )
    }

    @Test
    fun watchdogL0BurstPollSupportsLanBypassAndTemporaryTsnetHibernate() {
        val lanNode = UpstreamNodeEndpoint("n1", "HomeMac", "192.168.1.50", 18080, "sha256//pin", isLan = true)
        val tailnetNode = UpstreamNodeEndpoint("n2", "CloudHost", "100.64.0.10", 18080, "sha256//pin", isLan = false)

        // Case A: LAN reachable -> skips temp tsnet, polls LAN node, hibernates afterwards
        val tempTsnetStarts = AtomicInteger(0)
        val hibernates = AtomicInteger(0)
        val resLan = NotificationWatchdogWorker.runL0BurstPoll(
            nodes = listOf(lanNode, tailnetNode),
            isCellularNetwork = false,
            probeLan = { list -> list.firstOrNull { it.isLan } },
            startTemporaryTsnet = {
                tempTsnetStarts.incrementAndGet()
                true
            },
            performPoll = { pickedLan -> pickedLan?.deviceId == "n1" },
            isStillInBackgroundL0 = { true },
            hibernateTsnet = { hibernates.incrementAndGet() },
        )
        assertTrue(resLan.usedLanBypass)
        assertFalse(resLan.startedTemporaryTsnet)
        assertTrue(resLan.reconciled)
        assertTrue(resLan.hibernatedAfterPoll)
        assertEquals(0, tempTsnetStarts.get())
        assertEquals(1, hibernates.get())

        // Case B: LAN unreachable -> starts temp tsnet (10s), polls, and unconditionally hibernates
        var observedTimeout = 0L
        val resTsnet = NotificationWatchdogWorker.runL0BurstPoll(
            nodes = listOf(tailnetNode),
            isCellularNetwork = true,
            probeLan = { lanNode }, // skipped on cellular
            startTemporaryTsnet = { timeoutMs ->
                observedTimeout = timeoutMs
                tempTsnetStarts.incrementAndGet()
                true
            },
            performPoll = { pickedLan -> pickedLan == null },
            isStillInBackgroundL0 = { true },
            hibernateTsnet = { hibernates.incrementAndGet() },
        )
        assertFalse(resTsnet.usedLanBypass)
        assertTrue(resTsnet.startedTemporaryTsnet)
        assertTrue(resTsnet.reconciled)
        assertTrue(resTsnet.hibernatedAfterPoll)
        assertEquals(NotificationWatchdogWorker.L0_BURST_TSNET_TIMEOUT_MS, observedTimeout)
        assertEquals(1, tempTsnetStarts.get())
        assertEquals(2, hibernates.get())

        // Case C: App returned to foreground during burst -> does NOT hibernate tsnet
        val resFg = NotificationWatchdogWorker.runL0BurstPoll(
            nodes = listOf(tailnetNode),
            isCellularNetwork = false,
            probeLan = { null },
            startTemporaryTsnet = { true },
            performPoll = { true },
            isStillInBackgroundL0 = { false },
            hibernateTsnet = { hibernates.incrementAndGet() },
        )
        assertFalse(resFg.hibernatedAfterPoll)
        assertEquals(2, hibernates.get())
    }

    @Test
    fun notificationSyncStateMachineReportsRunningTasksCountToPowerController() {
        val store = ConfirmationDedupeStore(tempFile("dedupe.json"))
        val observedCounts = ArrayList<Int>()
        val sm = NotificationSyncStateMachine(
            dedupeStore = store,
            sendFrame = { true },
            onNotify = {},
            onCancel = {},
            onRunningTasksCountChanged = { observedCounts.add(it) },
        )
        sm.onSocketOpened()
        sm.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", "bg-sum-1")
                .put("ok", true)
                .put(
                    "body",
                    JSONObject().put(
                        "summaries",
                        JSONObject()
                            .put("bot-a", JSONObject().put("title", "Bot A").put("runningTasksCount", 2))
                            .put("bot-b", JSONObject().put("title", "Bot B").put("runningTasksCount", 1)),
                    ),
                )
                .toString(),
        )
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot-a")
                        .put(
                            "event",
                            JSONObject()
                                .put("type", "summary_updated")
                                .put("summary", JSONObject().put("runningTasksCount", 0)),
                        ),
                )
                .toString(),
        )
        assertEquals(listOf(3, 1), observedCounts)
    }

    @Test
    fun l2PrewarmsFgsAfterL0AndL1AvoidsIllegalBackgroundStart() {
        val scheduler = FakeScheduler()
        var bgSyncEnabled = true
        var fgsRunning = false
        var illegalBackgroundStarts = 0
        var l2FgsStarts = 0
        var l0FgsStops = 0
        val stateFile = tempFile("power-mode-p108.json")

        lateinit var ctl: PowerModeController
        ctl = PowerModeController(
            stateFile = stateFile,
            scheduleDelayed = scheduler::schedule,
            isChargingProvider = { false },
            isBackgroundSyncEnabledProvider = { bgSyncEnabled },
            onEnterL2 = {
                if (ctl.shouldPrewarmForegroundServiceInL2() && !fgsRunning) {
                    fgsRunning = true
                    l2FgsStarts += 1
                }
            },
            onEnterL1 = {
                when (
                    NotificationSyncService.evaluateL1FgsAction(
                        isServiceRunning = fgsRunning,
                        isAppInForeground = false,
                    )
                ) {
                    NotificationSyncService.L1KeepAliveOutcome.ALREADY_RUNNING -> Unit
                    NotificationSyncService.L1KeepAliveOutcome.STARTED_IN_FOREGROUND -> {
                        illegalBackgroundStarts += 1
                    }
                    NotificationSyncService.L1KeepAliveOutcome.BLOCKED_IN_BACKGROUND -> {
                        ctl.onForegroundServiceUnavailable()
                    }
                }
            },
            onEnterL0 = {
                fgsRunning = false
                l0FgsStops += 1
            },
        )

        // 1. Prewarm policy respects mode & backgroundSyncEnabled
        assertTrue(ctl.shouldPrewarmForegroundServiceInL2())
        ctl.setMode(PowerMode.EXTREME)
        assertFalse(ctl.shouldPrewarmForegroundServiceInL2())
        ctl.setMode(PowerMode.SMART)
        bgSyncEnabled = false
        assertFalse(ctl.shouldPrewarmForegroundServiceInL2())
        bgSyncEnabled = true
        assertTrue(ctl.shouldPrewarmForegroundServiceInL2())

        // 2. Idle background enters L0 and stops FGS
        fgsRunning = true
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        assertFalse(fgsRunning)
        assertEquals(1, l0FgsStops)

        // 3. Return to foreground (L2) restarts FGS while foreground exemption is active
        ctl.onForeground()
        assertEquals(PowerTier.L2_FOREGROUND, ctl.getTier())
        assertTrue(fgsRunning)
        assertEquals(1, l2FgsStarts)

        // 4. Active task synced via restarted FGS -> background 20s enters L1 with zero illegal starts
        ctl.onRunningTasksCountChanged(2)
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())
        assertTrue(fgsRunning)
        assertEquals(0, illegalBackgroundStarts)

        // 5. If OS killed FGS in background, entering L1 gracefully degrades to L0 without illegal start
        ctl.onForeground()
        fgsRunning = false
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        assertEquals(0, illegalBackgroundStarts)

        // 6. Pure decision helper covers all three outcomes
        assertEquals(
            NotificationSyncService.L1KeepAliveOutcome.ALREADY_RUNNING,
            NotificationSyncService.evaluateL1FgsAction(isServiceRunning = true, isAppInForeground = false),
        )
        assertEquals(
            NotificationSyncService.L1KeepAliveOutcome.STARTED_IN_FOREGROUND,
            NotificationSyncService.evaluateL1FgsAction(isServiceRunning = false, isAppInForeground = true),
        )
        assertEquals(
            NotificationSyncService.L1KeepAliveOutcome.BLOCKED_IN_BACKGROUND,
            NotificationSyncService.evaluateL1FgsAction(isServiceRunning = false, isAppInForeground = false),
        )
    }

    @Test
    fun smartModeStaysInL1WithoutHealthyCloudPushAndOnlyDropsToL0InExtremeOrWithPush() {
        val scheduler = FakeScheduler()
        var hasCloudPush = false
        val stateFile = tempFile("power-mode-no-push.json")

        val ctl = PowerModeController(
            stateFile = stateFile,
            scheduleDelayed = scheduler::schedule,
            isChargingProvider = { false },
            isBackgroundSyncEnabledProvider = { true },
            hasHealthyWakeupChannelProvider = { hasCloudPush },
        )

        // 1. Without cloud push, SMART mode stays in L1_LOW_POWER_LIVE even when idle & unplugged
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())
        assertTrue(ctl.shouldKeepForegroundServiceInBackground())
        assertFalse(ctl.hasPendingIdleDowngradeTimer())
        assertFalse(ctl.toStatusJson().getBoolean("hasHealthyWakeupChannel"))

        // 2. Completing tasks still keeps L1 (no 5m downgrade timer scheduled)
        ctl.onRunningTasksCountChanged(1)
        ctl.onRunningTasksCountChanged(0)
        assertFalse(ctl.hasPendingIdleDowngradeTimer())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())

        // 3. Explicit EXTREME mode overrides and drops immediately to L0
        ctl.setMode(PowerMode.EXTREME)
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        assertFalse(ctl.shouldKeepForegroundServiceInBackground())

        // 4. Switching back to SMART without cloud push restores L1
        ctl.setMode(PowerMode.SMART)
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())

        // 5. Once cloud push becomes healthy, SMART mode schedules 5m idle downgrade to L0
        hasCloudPush = true
        ctl.onWakeupChannelHealthChanged(true)
        assertTrue(ctl.hasPendingIdleDowngradeTimer())
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
    }

    @Test
    fun watchdogBreaksAndroid12BackgroundFgsDeadlockAndFallsBackToL0BurstReconcile() {
        val scheduler = FakeScheduler()
        val stateFile = tempFile("power-mode-deadlock.json")

        val ctl = PowerModeController(
            stateFile = stateFile,
            scheduleDelayed = scheduler::schedule,
            isChargingProvider = { false },
            isBackgroundSyncEnabledProvider = { true },
            hasHealthyWakeupChannelProvider = { false }, // No FCM configured
        )

        // 1. Enter background -> L1_LOW_POWER_LIVE -> FGS unavailable degrades to L0
        ctl.onBackground()
        assertTrue(scheduler.runLatestActive())
        assertEquals(PowerTier.L1_LOW_POWER_LIVE, ctl.getTier())
        assertTrue(ctl.shouldKeepForegroundServiceInBackground())

        ctl.onForegroundServiceUnavailable()
        assertEquals(PowerTier.L0_DEEP_SLEEP, ctl.getTier())
        // Critical regression guard: L0 degradation MUST override !hasHealthyWakeupChannel
        assertFalse(ctl.shouldKeepForegroundServiceInBackground())

        // 2. Even if shouldKeepFgs was true (e.g. REALTIME or race), Watchdog degrades & runs L0 burst immediately when startFgs fails
        val burstRuns = AtomicInteger(0)
        val fgsFailedCallbacks = AtomicInteger(0)
        val outcome = NotificationWatchdogWorker.executeWatchdogDecision(
            shouldKeepFgs = true,
            isServiceRunning = false,
            ensureNetworkReady = {},
            startFgs = { false }, // Simulates ForegroundServiceStartNotAllowedException
            onFgsStartFailed = { fgsFailedCallbacks.incrementAndGet() },
            runL0BurstReconcile = {
                burstRuns.incrementAndGet()
                true
            },
        )
        assertEquals(
            NotificationWatchdogWorker.Companion.WatchdogExecutionOutcome.DEGRADED_FGS_START_FAILED_BURST_OK,
            outcome,
        )
        assertEquals(1, fgsFailedCallbacks.get())
        assertEquals(1, burstRuns.get())

        // 3. When FGS start succeeds, no burst reconcile is needed
        val okOutcome = NotificationWatchdogWorker.executeWatchdogDecision(
            shouldKeepFgs = true,
            isServiceRunning = false,
            ensureNetworkReady = {},
            startFgs = { true },
            onFgsStartFailed = { fgsFailedCallbacks.incrementAndGet() },
            runL0BurstReconcile = {
                burstRuns.incrementAndGet()
                true
            },
        )
        assertEquals(
            NotificationWatchdogWorker.Companion.WatchdogExecutionOutcome.STARTED_FGS,
            okOutcome,
        )
        assertEquals(1, fgsFailedCallbacks.get())
        assertEquals(1, burstRuns.get())
    }

    @Test
    fun cellularSkipsLanCandidatesPersistedEndpointPrioritizesSameNetworkAndLanTimeoutIs500ms() {
        assertEquals(500L, NetworkAddressClassifier.LAN_PROBE_TIMEOUT_MS)

        val pin = "sha256//${"P".repeat(43)}="
        val lan1 = UpstreamNodeEndpoint("n1", "HomeMac", "192.168.1.50", 18080, pin, isLan = true)
        val lan2 = UpstreamNodeEndpoint("n2", "DeskLinux", "192.168.1.60", 18080, pin, isLan = true)
        val tail1 = UpstreamNodeEndpoint("n1", "HomeMac", "100.64.0.10", 18080, pin, isLan = false)
        val tail2 = UpstreamNodeEndpoint("n2", "DeskLinux", "100.64.0.20", 18080, pin, isLan = false)
        val all = listOf(lan1, lan2, tail1, tail2)

        // 1. Cellular network skips LAN nodes when Tailnet nodes are present
        val cellularOrder = LocalProxyServer.orderCandidateNodes(
            all = all,
            active = lan1,
            isCellularNetwork = true,
            preferredEndpoint = LastConnectedEndpoint("n2", "100.64.0.20", 18080, isLan = false, networkSignature = "cellular"),
            currentNetworkSignature = "cellular",
        )
        assertEquals(listOf(tail2, tail1), cellularOrder)

        // 2. Cellular fallback preserves LAN list if NO Tailnet nodes exist
        val lanOnlyCellular = LocalProxyServer.orderCandidateNodes(
            all = listOf(lan1, lan2),
            active = null,
            isCellularNetwork = true,
        )
        assertEquals(listOf(lan1, lan2), lanOnlyCellular)

        // 3. Same-network persisted endpoint is promoted to top on cold start (active == null)
        val persistedWifi = LastConnectedEndpoint("n2", "192.168.1.60", 18080, isLan = true, networkSignature = "wifi:192.168.1.1")
        val sameWifiOrder = LocalProxyServer.orderCandidateNodes(
            all = all,
            active = null,
            isCellularNetwork = false,
            preferredEndpoint = persistedWifi,
            currentNetworkSignature = "wifi:192.168.1.1",
        )
        assertEquals(listOf(lan2, lan1, tail1, tail2), sameWifiOrder)

        // 4. Different Wi-Fi signature ignores stale persisted endpoint
        val diffWifiOrder = LocalProxyServer.orderCandidateNodes(
            all = all,
            active = null,
            isCellularNetwork = false,
            preferredEndpoint = persistedWifi,
            currentNetworkSignature = "wifi:10.0.0.1",
        )
        assertEquals(listOf(lan1, lan2, tail1, tail2), diffWifiOrder)

        // 5. LastConnectedEndpoint serialization round-trip & validation
        val serialized = IdentityVault.serializeLastConnectedEndpoint(persistedWifi)
        val parsed = IdentityVault.parseLastConnectedEndpoint(serialized)
        assertEquals(persistedWifi, parsed)
        assertNull(IdentityVault.parseLastConnectedEndpoint("""{"deviceId":"","host":"192.168.1.1","webPort":8080}"""))
        assertNull(IdentityVault.parseLastConnectedEndpoint("""{"deviceId":"n1","host":"192.168.1.1","webPort":0}"""))
    }
}
