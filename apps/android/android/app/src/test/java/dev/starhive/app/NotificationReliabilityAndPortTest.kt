package dev.starhive.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket

/**
 * Pure JVM unit tests for Stage 1 Android reliability & stable loopback port guarantees:
 * - AC-1: Reconnect catch-up delivery (`baselineInitialized`) & dynamic `offlineBotIds` refresh
 * - AC-2: Foreground/background dedupe race fix, `IMPORTANCE_HIGH` urgent channel, extended parsers
 * - AC-3: First-grant default background sync auto-enable, `BootCompletedReceiver`, `NotificationWatchdogWorker`
 * - AC-4: Fixed preferred loopback port `47821` with deterministic fallback `47822..47830` & persistence
 */
class NotificationReliabilityAndPortTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun reconnectCatchesUpNewItemsCreatedWhileDisconnectedWithoutRePoppingSeen() {
        val stateFile = File(tempFolder.root, "reconnect-state.json")
        val store1 = ConfirmationDedupeStore(stateFile)
        val sent1 = ArrayList<JSONObject>()
        val notified1 = ArrayList<LocalNotificationHelper.AttentionPayload>()

        val sm1 = NotificationSyncService.SyncStateMachine(
            dedupeStore = store1,
            sendFrame = { raw -> sent1.add(JSONObject(raw)); true },
            onNotify = { p -> notified1.add(p); store1.markPosted(p.id) },
            onCancel = {},
        )

        // First-ever pairing baseline: seeds old item silently and persists baselineInitialized=true
        sm1.onSocketOpened()
        val sum1 = sent1[0].getString("id")
        sm1.onTextFrame(
            JSONObject().put("t", "res").put("id", sum1).put("ok", true).put(
                "body",
                JSONObject().put(
                    "summaries",
                    JSONObject().put(
                        "bot-a",
                        JSONObject().put("title", "助手A").put("unconfirmedTasksCount", 1).put("pendingDecisionsCount", 0),
                    ),
                ).put("offlineBotIds", JSONArray()),
            ).toString(),
        )
        val get1 = sent1[1].getString("id")
        val oldItem = JSONObject()
            .put("id", "c-old").put("state", "pending").put("category", "pr_merge")
            .put("reportSeq", 1).put("summary", "旧待办").put("createdAt", "2026-12-28T00:00:00Z")
            .put("taskRef", JSONObject().put("chatId", "chat-1").put("title", "旧任务"))
        sm1.onTextFrame(
            JSONObject().put("t", "res").put("id", get1).put("ok", true).put(
                "body",
                JSONObject().put("board", JSONObject().put("pendingTaskConfirmations", JSONArray().put(oldItem))),
            ).toString(),
        )
        assertTrue(sm1.baselineCompleted)
        assertTrue(notified1.isEmpty())
        assertTrue(store1.isBaselineInitialized())

        // Simulate disconnect + process restart; a new confirmation arrived while offline
        val store2 = ConfirmationDedupeStore(stateFile)
        assertTrue(store2.isBaselineInitialized())
        val sent2 = ArrayList<JSONObject>()
        val notified2 = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val sm2 = NotificationSyncService.SyncStateMachine(
            dedupeStore = store2,
            sendFrame = { raw -> sent2.add(JSONObject(raw)); true },
            onNotify = { p -> notified2.add(p); store2.markPosted(p.id) },
            onCancel = {},
        )
        sm2.onSocketOpened()
        val sum2 = sent2[0].getString("id")
        sm2.onTextFrame(
            JSONObject().put("t", "res").put("id", sum2).put("ok", true).put(
                "body",
                JSONObject().put(
                    "summaries",
                    JSONObject().put(
                        "bot-a",
                        JSONObject().put("title", "助手A").put("unconfirmedTasksCount", 2).put("pendingDecisionsCount", 0),
                    ),
                ).put("offlineBotIds", JSONArray()),
            ).toString(),
        )
        val get2 = sent2[1].getString("id")
        val offlineNewItem = JSONObject()
            .put("id", "c-new").put("state", "pending").put("category", "decision_needed")
            .put("reportSeq", 2).put("summary", "断线期间新增待办").put("createdAt", "2026-12-28T01:00:00Z")
            .put("taskRef", JSONObject().put("chatId", "chat-2").put("title", "新任务"))
        sm2.onTextFrame(
            JSONObject().put("t", "res").put("id", get2).put("ok", true).put(
                "body",
                JSONObject().put(
                    "board",
                    JSONObject().put("pendingTaskConfirmations", JSONArray().put(oldItem).put(offlineNewItem)),
                ),
            ).toString(),
        )
        assertEquals(1, notified2.size)
        assertEquals("confirm:bot-a:chat-2:2", notified2[0].id)

        // clearAll resets baselineInitialized so next pairing performs silent baseline again
        store2.clearAll()
        assertFalse(store2.isBaselineInitialized())
    }

    @Test
    fun offlineBotIdsRefreshDynamicallyOnDeviceOnlineAndLiveBotEvents() {
        val stateFile = File(tempFolder.root, "offline-refresh.json")
        val store = ConfirmationDedupeStore(stateFile)
        store.markBaselineInitialized()
        val sent = ArrayList<JSONObject>()
        val notified = ArrayList<LocalNotificationHelper.AttentionPayload>()

        val sm = NotificationSyncService.SyncStateMachine(
            dedupeStore = store,
            sendFrame = { raw -> sent.add(JSONObject(raw)); true },
            onNotify = { p -> notified.add(p); store.markPosted(p.id) },
            onCancel = {},
            subscribeDevicesOnOpen = true,
        )
        sm.onSocketOpened()
        assertEquals("bot.listSummaries", sent[0].getString("op"))
        assertEquals("devices.subscribe", sent[1].getString("op"))

        // Initial summaries marks bot-recover as offline
        sm.onTextFrame(
            JSONObject().put("t", "res").put("id", sent[0].getString("id")).put("ok", true).put(
                "body",
                JSONObject()
                    .put("summaries", JSONObject().put("bot-recover", JSONObject().put("title", "恢复助手")))
                    .put("offlineBotIds", JSONArray().put("bot-recover")),
            ).toString(),
        )
        assertTrue("bot-recover" in sm.snapshotOfflineBotIds())

        // 1. device.status online event triggers fresh bot.listSummaries + chat.list
        val beforeCount = sent.size
        sm.onTextFrame(
            JSONObject().put("t", "evt").put("op", "device.status").put(
                "body",
                JSONObject().put("device", JSONObject().put("deviceId", "dev-host-1").put("status", "online")),
            ).toString(),
        )
        val newOps = sent.subList(beforeCount, sent.size).map { it.getString("op") }
        assertTrue(newOps.contains("bot.listSummaries"))
        assertTrue(newOps.contains("chat.list"))

        // 2. Direct live bot.event(state_board) for previously offline bot clears offline marker and notifies
        val board = JSONObject().put(
            "pendingTaskConfirmations",
            JSONArray().put(
                JSONObject()
                    .put("id", "c-rec").put("state", "pending").put("category", "decision_needed")
                    .put("reportSeq", 5).put("summary", "节点恢复后新待办").put("createdAt", "2026-12-28T02:00:00Z")
                    .put("taskRef", JSONObject().put("chatId", "chat-rec").put("title", "恢复任务")),
            ),
        )
        sm.onTextFrame(
            JSONObject().put("t", "evt").put("op", "bot.event").put(
                "body",
                JSONObject().put("botId", "bot-recover")
                    .put("event", JSONObject().put("type", "state_board").put("board", board)),
            ).toString(),
        )
        assertFalse("bot-recover" in sm.snapshotOfflineBotIds())
        assertEquals(1, notified.size)
        assertEquals("confirm:bot-recover:chat-rec:5", notified[0].id)
    }

    @Test
    fun foregroundBackgroundDedupeRaceDoesNotSwallowNotification() {
        val stateFile = File(tempFolder.root, "race-state.json")
        val store = ConfirmationDedupeStore(stateFile)
        store.markBaselineInitialized()
        val payload = LocalNotificationHelper.AttentionPayload(
            id = "confirm:bot-1:chat-race:99",
            title = "待确认 · 助手",
            body = "竞态测试",
            channelId = LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID,
            targetJson = null,
        )

        // Background service reconciles item while app is in foreground -> must NOT write seenKeys
        val rec = store.reconcileActiveSet(listOf(payload), isBaseline = false) { it.id }
        assertEquals(1, rec.toNotify.size)
        var bgPostCalls = 0
        val bgDelivered = NotificationSyncService.deliverBackgroundNotification(
            payload = rec.toNotify[0],
            isAppInForeground = true,
            dedupeStore = store,
            postNotification = { bgPostCalls += 1; true },
        )
        assertFalse(bgDelivered)
        assertEquals(0, bgPostCalls)
        assertFalse("seenKeys must stay untouched when dropped in foreground", store.hasSeen(payload.id))

        // Foreground WebView bridge arrives milliseconds later -> sees unseen key and posts cleanly
        assertFalse(store.hasSeen(payload.id))
        store.markPosted(payload.id)
        assertTrue(store.hasSeen(payload.id))
        assertTrue(payload.id in store.snapshotActivePostedIds())

        // High-priority urgent channel mapping
        assertEquals(
            LocalNotificationHelper.CHANNEL_URGENT_ID,
            LocalNotificationHelper.effectivePostChannelId(LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID),
        )
        assertEquals(
            LocalNotificationHelper.CHANNEL_URGENT_ID,
            LocalNotificationHelper.effectivePostChannelId(LocalNotificationHelper.CHANNEL_DECISIONS_ID),
        )
        assertEquals(
            LocalNotificationHelper.CHANNEL_BG_SYNC_ID,
            LocalNotificationHelper.effectivePostChannelId(LocalNotificationHelper.CHANNEL_BG_SYNC_ID),
        )
    }

    @Test
    fun urgentV3ChannelMigrationDiagnosticsAndHyperOsHelpers() {
        assertEquals("starhive_urgent_v3", LocalNotificationHelper.CHANNEL_URGENT_ID)
        assertTrue(LocalNotificationHelper.LEGACY_CHANNEL_IDS.contains("starhive_urgent_v2"))
        assertTrue(LocalNotificationHelper.LEGACY_CHANNEL_IDS.contains(LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID))
        assertTrue(LocalNotificationHelper.LEGACY_CHANNEL_IDS.contains(LocalNotificationHelper.CHANNEL_DECISIONS_ID))
        assertTrue(LocalNotificationHelper.LEGACY_CHANNEL_IDS.contains(LocalNotificationHelper.CHANNEL_REPLIES_ID))
        assertTrue(LocalNotificationHelper.URGENT_VIBRATION_PATTERN.size >= 4)

        // IMPORTANCE_DEFAULT (3) is NOT heads-up capable even though not muted
        assertFalse(LocalNotificationHelper.isUrgentImportanceMuted(true, 3))
        assertFalse(LocalNotificationHelper.isUrgentImportanceHeadsUpCapable(true, 3))
        assertTrue(LocalNotificationHelper.isUrgentImportanceHeadsUpCapable(true, 4))
        assertTrue(LocalNotificationHelper.isUrgentImportanceMuted(true, 2))
        assertTrue(LocalNotificationHelper.isUrgentImportanceMuted(false, 4))

        // Test notification reason classification
        assertEquals("channel_muted", LocalNotificationHelper.evaluateTestNotificationReason(true, 2, true))
        assertEquals("heads_up_disabled", LocalNotificationHelper.evaluateTestNotificationReason(true, 3, true))
        assertEquals("vibration_disabled", LocalNotificationHelper.evaluateTestNotificationReason(true, 4, false))
        assertEquals("sound_disabled", LocalNotificationHelper.evaluateTestNotificationReason(true, 4, true, false, "normal"))
        assertEquals("ringer_silent", LocalNotificationHelper.evaluateTestNotificationReason(true, 4, true, true, "silent"))
        assertNull(LocalNotificationHelper.evaluateTestNotificationReason(true, 4, true, true, "normal"))
        assertNull(LocalNotificationHelper.evaluateTestNotificationReason(true, 4, true, true, "vibrate"))

        // OEM ROM family classification
        assertEquals("hyperos", LocalNotificationHelper.classifyOemRomFamily("Xiaomi", "Xiaomi"))
        assertEquals("hyperos", LocalNotificationHelper.classifyOemRomFamily("Xiaomi", "Redmi"))
        assertEquals("coloros", LocalNotificationHelper.classifyOemRomFamily("OPPO", "OnePlus"))
        assertEquals("originos", LocalNotificationHelper.classifyOemRomFamily("vivo", "iQOO"))
        assertEquals("harmonyos", LocalNotificationHelper.classifyOemRomFamily("HUAWEI", "HUAWEI"))
        assertEquals("other", LocalNotificationHelper.classifyOemRomFamily("Google", "google"))

        // Channel settings arg converges logical channels onto starhive_urgent_v3; empty opens app-level settings
        assertEquals(
            LocalNotificationHelper.CHANNEL_URGENT_ID,
            NotificationSettingsController.parseChannelArg("""{"channel":"urgent"}"""),
        )
        assertEquals(
            LocalNotificationHelper.CHANNEL_URGENT_ID,
            NotificationSettingsController.parseChannelArg("""{"channel":"confirmations"}"""),
        )
        assertEquals(
            LocalNotificationHelper.CHANNEL_BG_SYNC_ID,
            NotificationSettingsController.parseChannelArg("""{"channel":"bg_sync"}"""),
        )
        assertNull(NotificationSettingsController.parseChannelArg("{}"))
        assertNull(NotificationSettingsController.parseChannelArg(null))
    }

    @Test
    fun extendedParsersCoverNonBotChatApprovalsMissionCiAndJoinRequests() {
        val chats = JSONArray()
            .put(
                JSONObject()
                    .put("chatId", "c-wait").put("title", "后端改造").put("projectKey", "starhive")
                    .put("pendingApprovals", 2)
                    .put("worktree", JSONObject().put("branch", "feat/x")),
            )
            .put(
                JSONObject()
                    .put("chatId", "c-mission").put("title", "发版编排").put("projectKey", "starhive")
                    .put("pendingApprovals", 0)
                    .put("missionProgress", JSONObject().put("phase", "waiting_decision").put("failedStages", 0)),
            )
            .put(
                JSONObject()
                    .put("chatId", "c-ci").put("title", "修复单测").put("projectKey", "starhive")
                    .put("pendingApprovals", 0)
                    .put("delivery", JSONObject().put("ciStatus", "failed").put("autoFixingCi", false)),
            )
            .put(
                JSONObject()
                    .put("chatId", "c-closed").put("title", "已关闭").put("closed", true)
                    .put("pendingApprovals", 1),
            )
        val chatPayloads = NotificationAttentionParser.parseChatListNotifications("dev-1", chats)
        assertEquals(3, chatPayloads.size)
        assertEquals("chat:waiting:dev-1:c-wait", chatPayloads[0].id)
        assertTrue(chatPayloads[0].title.contains("待审批"))
        assertEquals("chat:mission:dev-1:c-mission:waiting_decision:0", chatPayloads[1].id)
        assertEquals("chat:ci_failed:dev-1:c-ci", chatPayloads[2].id)

        val wsStatus = JSONObject().put(
            "joinRequests",
            JSONArray().put(
                JSONObject().put(
                    "data",
                    JSONObject()
                        .put("requestId", "jr-1")
                        .put("hostname", "Pixel-9")
                        .put("sasCode", "654321")
                        .put("os", "android")
                        .put("arch", "arm64"),
                ),
            ),
        )
        val joinPayloads = NotificationAttentionParser.parseJoinRequestNotifications(wsStatus)
        assertEquals(1, joinPayloads.size)
        assertEquals("join:jr-1", joinPayloads[0].id)
        assertTrue(joinPayloads[0].title.contains("Pixel-9"))
        assertTrue(joinPayloads[0].body.contains("654321"))
        assertEquals("workspace-settings", JSONObject(joinPayloads[0].targetJson!!).getString("kind"))
    }

    @Test
    fun firstPermissionGrantAutoEnablesBackgroundSyncAndRespectsUserOptOut() {
        val stateFile = File(tempFolder.root, "auto-enable.json")
        val store = ConfirmationDedupeStore(stateFile)
        assertFalse(store.getSettings().backgroundSyncEnabled)
        assertFalse(store.hasAutoEnabledBackgroundSync())

        // First permission grant enables backgroundSyncEnabled=true
        assertTrue(store.autoEnableBackgroundSyncIfFirstGrant())
        assertTrue(store.getSettings().backgroundSyncEnabled)
        assertTrue(store.hasAutoEnabledBackgroundSync())

        // User explicitly turns it off -> subsequent grant checks must NOT re-enable it
        store.updateSettings(backgroundSyncEnabled = false)
        val reloaded = ConfirmationDedupeStore(stateFile)
        assertFalse(reloaded.getSettings().backgroundSyncEnabled)
        assertFalse(reloaded.autoEnableBackgroundSyncIfFirstGrant())
        assertFalse(reloaded.getSettings().backgroundSyncEnabled)

        // BootCompletedReceiver action filter & Watchdog polling reconciliation
        assertTrue(BootCompletedReceiver.shouldRestoreForAction("android.intent.action.BOOT_COMPLETED"))
        assertTrue(BootCompletedReceiver.shouldRestoreForAction("android.intent.action.MY_PACKAGE_REPLACED"))
        assertFalse(BootCompletedReceiver.shouldRestoreForAction("android.intent.action.AIRPLANE_MODE"))

        reloaded.markBaselineInitialized()
        val polled = listOf(
            LocalNotificationHelper.AttentionPayload(
                id = "join:jr-watchdog",
                title = "新设备入域申请 · MacBook",
                body = "SAS 112233",
                channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                targetJson = """{"kind":"workspace-settings"}""",
            ),
        )
        val postedIds = ArrayList<String>()
        val delivered = NotificationWatchdogWorker.reconcilePolledPayloads(
            polledItems = polled,
            dedupeStore = reloaded,
            isAppInForeground = false,
            postNotification = { p -> postedIds.add(p.id); true },
            cancelNotification = {},
        )
        assertEquals(1, delivered)
        assertEquals(listOf("join:jr-watchdog"), postedIds)
    }

    @Test
    fun loopbackPortBinderPrefersFixedPort47821AndFallsBackDeterministically() {
        val portFile = File(tempFolder.root, "loopback-port.txt")
        val candidatesDefault = LoopbackPortBinder.buildCandidatePorts(null)
        assertEquals(47821, candidatesDefault.first())
        assertEquals(0, candidatesDefault.last())
        assertTrue(candidatesDefault.containsAll((47822..47830).toList()))

        // When 47821 is occupied, falls back to 47822..47830 and persists it
        val occupied47821 = ServerSocket(47821, 5, InetAddress.getByName("127.0.0.1"))
        try {
            val bound1 = LoopbackPortBinder.bindLoopbackSocket(portFile)
            try {
                val expectedFallback = bound1.localPort
                assertTrue(expectedFallback in 47822..47830)
                assertEquals(expectedFallback, LoopbackPortBinder.readPersistedPort(portFile))
            } finally {
                bound1.close()
            }

            // Re-binding while 47821 is still occupied prioritizes the persisted fallback port
            val persisted = LoopbackPortBinder.readPersistedPort(portFile)
            val bound2 = LoopbackPortBinder.bindLoopbackSocket(portFile)
            try {
                assertEquals(persisted, bound2.localPort)
            } finally {
                bound2.close()
            }
        } finally {
            occupied47821.close()
        }

        // Once 47821 is free again, prefers 47821 and persists it
        val boundPreferred = LoopbackPortBinder.bindLoopbackSocket(portFile)
        try {
            assertEquals(47821, boundPreferred.localPort)
            assertEquals(47821, LoopbackPortBinder.readPersistedPort(portFile))
        } finally {
            boundPreferred.close()
        }

        // When all fixed ports fail, falls back cleanly to ephemeral port 0
        val fallbackZero = LoopbackPortBinder.bindLoopbackSocket(
            portFile = portFile,
            socketFactory = { p ->
                if (p != 0) throw IOException("simulated bind failure on $p")
                ServerSocket(0, 5, InetAddress.getByName("127.0.0.1"))
            },
        )
        try {
            assertTrue(fallbackZero.localPort > 0)
        } finally {
            fallbackZero.close()
        }
    }
}
