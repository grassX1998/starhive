package dev.starhive.app

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class NotificationSyncTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun dedupeStoreBaselineDedupeCancelDiffAndPersistence() {
        val stateFile = File(tempFolder.root, "notification-state.json")
        val store = ConfirmationDedupeStore(stateFile)

        // Default settings
        val defaults = store.getSettings()
        assertFalse(defaults.backgroundSyncEnabled)
        assertTrue(defaults.confirmationsEnabled)
        assertTrue(defaults.decisionsEnabled)

        // Update settings & verify persistence across restart
        val updated = store.updateSettings(backgroundSyncEnabled = true, decisionsEnabled = false)
        assertTrue(updated.backgroundSyncEnabled)
        assertTrue(updated.confirmationsEnabled)
        assertFalse(updated.decisionsEnabled)
        assertTrue(store.isChannelEnabledByUser(LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID))
        assertFalse(store.isChannelEnabledByUser(LocalNotificationHelper.CHANNEL_DECISIONS_ID))

        // Baseline seeding: records seen keys without notifying
        val baselineRes = store.reconcileActiveSet(
            currentActiveItems = listOf("confirm:bot-1:chat-1:10", "confirm:bot-1:chat-2:11"),
            isBaseline = true,
            keyOf = { it },
        )
        assertTrue(baselineRes.toNotify.isEmpty())
        assertTrue(baselineRes.toCancel.isEmpty())
        assertTrue(store.hasSeen("confirm:bot-1:chat-1:10"))

        // Incremental update: only brand-new key is returned in toNotify
        val incRes = store.reconcileActiveSet(
            currentActiveItems = listOf("confirm:bot-1:chat-1:10", "confirm:bot-1:chat-3:12"),
            isBaseline = false,
            keyOf = { it },
        )
        assertEquals(listOf("confirm:bot-1:chat-3:12"), incRes.toNotify)
        store.markPosted("confirm:bot-1:chat-3:12")

        // Cross-device resolution: disappeared posted ID is emitted in toCancel
        val cancelRes = store.reconcileActiveSet(
            currentActiveItems = listOf("confirm:bot-1:chat-1:10"),
            isBaseline = false,
            keyOf = { it },
        )
        assertTrue(cancelRes.toNotify.isEmpty())
        assertEquals(listOf("confirm:bot-1:chat-3:12"), cancelRes.toCancel)

        // Reload from disk: settings & seen keys survive process restart (zero re-pop)
        val reloaded = ConfirmationDedupeStore(stateFile)
        assertTrue(reloaded.getSettings().backgroundSyncEnabled)
        assertFalse(reloaded.getSettings().decisionsEnabled)
        assertTrue(reloaded.hasSeen("confirm:bot-1:chat-3:12"))
        assertFalse(reloaded.recordIfNew("confirm:bot-1:chat-3:12"))
        assertTrue(reloaded.recordIfNew("confirm:bot-1:chat-4:13"))

        // Clear all resets state on revocation
        reloaded.clearAll()
        assertFalse(reloaded.getSettings().backgroundSyncEnabled)
        assertFalse(reloaded.hasSeen("confirm:bot-1:chat-3:12"))
    }

    @Test
    fun notificationSyncServiceParsesHighPriorityConfirmationsAndDecisions() {
        assertTrue(NotificationSyncService.isHighPriorityConfirmation("decision_needed", null))
        assertTrue(NotificationSyncService.isHighPriorityConfirmation("plan_approval", null))
        assertTrue(NotificationSyncService.isHighPriorityConfirmation("plan_approval", "high"))
        assertTrue(NotificationSyncService.isHighPriorityConfirmation("plan_approval", "critical"))
        assertTrue(NotificationSyncService.isHighPriorityConfirmation("plan_approval", "low"))
        assertTrue(NotificationSyncService.isHighPriorityConfirmation("plan_approval", "medium"))

        val board = JSONObject()
            .put(
                "pendingTaskConfirmations",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("id", "conf-hi")
                            .put("state", "pending")
                            .put("category", "plan_approval")
                            .put("severity", "high")
                            .put("reportSeq", 42)
                            .put("summary", "架构方案待审")
                            .put("createdAt", "2026-12-28T01:00:00Z")
                            .put(
                                "taskRef",
                                JSONObject().put("chatId", "chat-42").put("title", "高危重构"),
                            ),
                    )
                    .put(
                        JSONObject()
                            .put("id", "conf-low")
                            .put("state", "pending")
                            .put("category", "plan_approval")
                            .put("severity", "low")
                            .put("reportSeq", 43)
                            .put("summary", "低危巡检建议")
                            .put("createdAt", "2026-12-28T01:01:00Z")
                            .put(
                                "taskRef",
                                JSONObject().put("chatId", "chat-43").put("title", "日常巡检"),
                            ),
                    )
                    .put(
                        JSONObject()
                            .put("id", "conf-resolved")
                            .put("state", "resolved")
                            .put("category", "pr_merge")
                            .put("reportSeq", 44)
                            .put("summary", "已合入")
                            .put("createdAt", "2026-12-28T01:02:00Z")
                            .put(
                                "taskRef",
                                JSONObject().put("chatId", "chat-44").put("title", "已解决"),
                            ),
                    ),
            )
            .put(
                "pendingDecisions",
                JSONArray()
                    .put(
                        JSONObject()
                            .put("chatId", "chat-99")
                            .put("requestId", "req-99")
                            .put("kind", "approval")
                            .put("taskTitle", "数据库迁移")
                            .put("summary", "请求执行迁移脚本"),
                    )
                    .put(
                        JSONObject()
                            .put("chatId", "chat-100")
                            .put("requestId", "prom_100")
                            .put("kind", "promotion")
                            .put("taskTitle", "重构控制面")
                            .put("summary", "申请晋升至隔离 Worktree：方案已定稿"),
                    ),
            )

        val parsed = NotificationSyncService.parseBoardNotifications("bot-alpha", "研发助手", board)
        assertEquals(4, parsed.size)

        val confirm = parsed[0]
        assertEquals("confirm:bot-alpha:chat-42:42", confirm.id)
        assertEquals("待确认 · 研发助手", confirm.title)
        assertEquals("高危重构：架构方案待审", confirm.body)
        assertEquals(LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID, confirm.channelId)
        val confirmTarget = JSONObject(confirm.targetJson!!)
        assertEquals("bot", confirmTarget.getString("kind"))
        assertEquals("bot-alpha", confirmTarget.getString("botId"))
        assertEquals(42, confirmTarget.getInt("reportSeq"))
        assertEquals("conf-hi", confirmTarget.getString("confirmationId"))

        val lowPlan = parsed[1]
        assertEquals("confirm:bot-alpha:chat-43:43", lowPlan.id)

        val decision = parsed[2]
        assertEquals("decision:bot-alpha:chat-99:req-99", decision.id)
        assertEquals("待审批 · 研发助手", decision.title)
        assertEquals("数据库迁移：请求执行迁移脚本", decision.body)
        assertEquals(LocalNotificationHelper.CHANNEL_DECISIONS_ID, decision.channelId)

        val promoDecision = parsed[3]
        assertEquals("decision:bot-alpha:chat-100:prom_100", promoDecision.id)
        assertEquals("待晋升工作区 · 研发助手", promoDecision.title)
        assertEquals("重构控制面：申请晋升至隔离 Worktree：方案已定稿", promoDecision.body)
        assertEquals(LocalNotificationHelper.CHANNEL_DECISIONS_ID, promoDecision.channelId)
    }

    @Test
    fun syncStateMachineSeedsBaselineNotifiesDeltaAndCancelsResolved() {
        val stateFile = File(tempFolder.root, "sm-state.json")
        val store = ConfirmationDedupeStore(stateFile)
        val sentFrames = ArrayList<JSONObject>()
        val notified = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val cancelled = ArrayList<String>()

        val sm = NotificationSyncService.SyncStateMachine(
            dedupeStore = store,
            sendFrame = { raw ->
                sentFrames.add(JSONObject(raw))
                true
            },
            onNotify = { payload ->
                notified.add(payload)
                store.markPosted(payload.id)
            },
            onCancel = { id -> cancelled.add(id) },
        )

        // 1. Socket opens -> sends bot.listSummaries
        sm.onSocketOpened()
        assertEquals(1, sentFrames.size)
        assertEquals("bot.listSummaries", sentFrames[0].getString("op"))
        val sumReqId = sentFrames[0].getString("id")

        // 2. Summaries response with 1 active bot having unconfirmedTasksCount=1 -> requests bot.rpc(get)
        sm.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", sumReqId)
                .put("ok", true)
                .put(
                    "body",
                    JSONObject()
                        .put(
                            "summaries",
                            JSONObject().put(
                                "bot-alpha",
                                JSONObject()
                                    .put("title", "产品助手")
                                    .put("unconfirmedTasksCount", 1)
                                    .put("pendingDecisionsCount", 0),
                            ),
                        )
                        .put("offlineBotIds", JSONArray()),
                )
                .toString(),
        )
        assertEquals(2, sentFrames.size)
        assertEquals("bot.rpc", sentFrames[1].getString("op"))
        assertFalse(sm.baselineCompleted)

        // 3. bot.rpc(get) response -> seeds baseline silently (0 notifications)
        val getReqId = sentFrames[1].getString("id")
        val initialBoard = JSONObject().put(
            "pendingTaskConfirmations",
            JSONArray().put(
                JSONObject()
                    .put("id", "conf-1")
                    .put("state", "pending")
                    .put("category", "pr_merge")
                    .put("reportSeq", 10)
                    .put("summary", "旧待确认")
                    .put("createdAt", "2026-12-28T00:00:00Z")
                    .put("taskRef", JSONObject().put("chatId", "chat-1").put("title", "任务1")),
            ),
        )
        sm.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", getReqId)
                .put("ok", true)
                .put("body", JSONObject().put("board", initialBoard))
                .toString(),
        )
        assertTrue(sm.baselineCompleted)
        assertTrue(notified.isEmpty())

        // 4. Live bot.event(state_board) with new confirmation -> triggers notification
        val nextBoard = JSONObject().put(
            "pendingTaskConfirmations",
            JSONArray()
                .put(initialBoard.getJSONArray("pendingTaskConfirmations").getJSONObject(0))
                .put(
                    JSONObject()
                        .put("id", "conf-2")
                        .put("state", "pending")
                        .put("category", "decision_needed")
                        .put("reportSeq", 20)
                        .put("summary", "新待确认汇报")
                        .put("createdAt", "2026-12-28T01:00:00Z")
                        .put("taskRef", JSONObject().put("chatId", "chat-2").put("title", "任务2")),
                ),
        )
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot-alpha")
                        .put("event", JSONObject().put("type", "state_board").put("board", nextBoard)),
                )
                .toString(),
        )
        assertEquals(1, notified.size)
        assertEquals("confirm:bot-alpha:chat-2:20", notified[0].id)

        // 5. Cross-device resolution event -> auto-cancels posted notification
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot-alpha")
                        .put("event", JSONObject().put("type", "state_board").put("board", initialBoard)),
                )
                .toString(),
        )
        assertEquals(listOf("confirm:bot-alpha:chat-2:20"), cancelled)
    }

    @Test
    fun backoffAndBridgeSettingsParsersWorkCleanly() {
        assertEquals(2_000L, NotificationSyncService.computeBackoffMs(1))
        assertEquals(4_000L, NotificationSyncService.computeBackoffMs(2))
        assertEquals(8_000L, NotificationSyncService.computeBackoffMs(3))
        assertEquals(60_000L, NotificationSyncService.computeBackoffMs(10))
        val wsPath = NotificationSyncService.buildWsPathWithFeatures()
        assertEquals("/ws/ui?features=chat.v2,chat.v3,tasks.v1,hostAgent.v1,bot.v1&mode=bg", wsPath)
        val features = wsPath.substringAfter("features=").substringBefore("&").split(",").toSet()
        assertTrue(features.containsAll(setOf("chat.v2", "chat.v3", "tasks.v1", "hostAgent.v1", "bot.v1")))
        assertTrue(wsPath.contains("mode=bg"))

        // Notification ID never collides with FGS persistent notification ID
        assertNotEquals(
            LocalNotificationHelper.FOREGROUND_SERVICE_NOTIFICATION_ID,
            LocalNotificationHelper.notificationIdFor("any-id"),
        )
        assertEquals(
            LocalNotificationHelper.CHANNEL_BG_SYNC_ID,
            LocalNotificationHelper.resolveChannelId("bg_sync"),
        )

        val patch = NotificationSettingsController.parseSettingsPatch(
            """{"backgroundSyncEnabled":true,"confirmationsEnabled":false}""",
        )
        assertEquals(true, patch.backgroundSyncEnabled)
        assertEquals(false, patch.confirmationsEnabled)
        assertNull(patch.decisionsEnabled)

        assertEquals(
            LocalNotificationHelper.CHANNEL_URGENT_ID,
            NotificationSettingsController.parseChannelArg("""{"channel":"confirmations"}"""),
        )
        assertNull(NotificationSettingsController.parseChannelArg("{}"))

        val parsedMsg = StarhiveBridgePlugin.parseWebMessage(
            """{"type":"invokeAsync","id":11,"method":"setNotificationSettings","argJson":"{\"backgroundSyncEnabled\":true}"}""",
        )
        assertNotNull(parsedMsg)
        assertEquals("setNotificationSettings", parsedMsg?.method)
    }

    @Test
    fun recurrentChatKeysReNotifyAfterResolutionAndBotTurnEndNotifiesWithoutDuplicatingConfirmation() {
        val stateFile = File(tempFolder.root, "recurrent-reply-state.json")
        val store = ConfirmationDedupeStore(stateFile)

        // 1. Recurrent chat:waiting key clears from seenKeys once resolved so second approval notifies
        store.reconcileActiveSet(emptyList<String>(), isBaseline = true, keyOf = { it })
        val firstWaiting = store.reconcileActiveSet(listOf("chat:waiting:dev-1:chat-a"), isBaseline = false, keyOf = { it })
        assertEquals(listOf("chat:waiting:dev-1:chat-a"), firstWaiting.toNotify)
        store.markPosted("chat:waiting:dev-1:chat-a")

        val resolved = store.reconcileActiveSet(emptyList<String>(), isBaseline = false, keyOf = { it })
        assertEquals(listOf("chat:waiting:dev-1:chat-a"), resolved.toCancel)
        assertFalse(store.hasSeen("chat:waiting:dev-1:chat-a"))

        val secondWaiting = store.reconcileActiveSet(listOf("chat:waiting:dev-1:chat-a"), isBaseline = false, keyOf = { it })
        assertEquals(listOf("chat:waiting:dev-1:chat-a"), secondWaiting.toNotify)

        // 2. One-shot reply notification is never auto-cancelled by subsequent state_board reconciles
        store.markPosted("reply:bot-alpha:88")
        val afterBoard = store.reconcileActiveSet(emptyList<String>(), isBaseline = false, keyOf = { it })
        assertTrue(afterBoard.toCancel.isEmpty())

        // 3. Bot entry_appended + turn_end triggers reply notification, skipping when same reportSeq has confirmation
        val notified = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val sm = NotificationSyncService.SyncStateMachine(
            dedupeStore = store,
            sendFrame = { true },
            onNotify = { p ->
                notified.add(p)
                store.markPosted(p.id)
            },
            onCancel = {},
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
                        JSONObject().put(
                            "bot-alpha",
                            JSONObject().put("title", "研发助手").put("unconfirmedTasksCount", 0),
                        ),
                    ),
                )
                .toString(),
        )
        assertTrue(sm.baselineCompleted)

        // Normal user-triggered assistant reply -> notifies on turn_end
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot-alpha")
                        .put(
                            "event",
                            JSONObject()
                                .put("type", "entry_appended")
                                .put(
                                    "entry",
                                    JSONObject()
                                        .put("kind", "assistant")
                                        .put("seq", 91)
                                        .put("origin", "user")
                                        .put("text", "已完成方案设计与单测验证"),
                                ),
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
                        .put("botId", "bot-alpha")
                        .put("event", JSONObject().put("type", "turn_end")),
                )
                .toString(),
        )
        assertEquals(1, notified.size)
        assertEquals("reply:bot-alpha:91", notified[0].id)
        assertEquals("新回复 · 研发助手", notified[0].title)
        assertEquals(LocalNotificationHelper.CHANNEL_REPLIES_ID, notified[0].channelId)

        // Diagnostics state records connect/error/sync cleanly
        NotificationDiagnostics.reset()
        NotificationDiagnostics.markConnected("Mac-Studio", 50L, nowMs = 1_000L)
        assertEquals(NotificationDiagnostics.WS_STATE_CONNECTED, NotificationDiagnostics.getWsState())
        assertEquals("Mac-Studio", NotificationDiagnostics.getActiveNodeLabel())
        assertEquals(50L, NotificationDiagnostics.getBgPingIntervalSec())
        assertNull(NotificationDiagnostics.getLastError())
        NotificationDiagnostics.markDisconnected("timeout", nowMs = 2_000L)
        assertEquals("timeout", NotificationDiagnostics.getLastError())
    }

    @Test
    fun turnEndReplyPreviewNotifiesWithoutEntryAppendedAndDeduplicatesConfirmation() {
        val stateFile = File(tempFolder.root, "reply-preview-state.json")
        val store = ConfirmationDedupeStore(stateFile)
        store.markBaselineInitialized()
        val notified = ArrayList<LocalNotificationHelper.AttentionPayload>()

        val sm = NotificationSyncService.SyncStateMachine(
            dedupeStore = store,
            sendFrame = { true },
            onNotify = { p ->
                notified.add(p)
                store.markPosted(p.id)
            },
            onCancel = {},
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
                        JSONObject().put(
                            "bot:starhive",
                            JSONObject().put("title", "Starhive 总控").put("unconfirmedTasksCount", 0),
                        ),
                    ),
                )
                .toString(),
        )
        assertTrue(sm.baselineCompleted)

        // Direct turn_end with replyPreview (no entry_appended delivered on unsubscribed mode=bg socket)
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot:starhive")
                        .put(
                            "event",
                            JSONObject()
                                .put("type", "turn_end")
                                .put(
                                    "replyPreview",
                                    JSONObject()
                                        .put("seq", 101)
                                        .put("origin", "user")
                                        .put("text", "后台回复已送达"),
                                ),
                        ),
                )
                .toString(),
        )
        assertEquals(1, notified.size)
        assertEquals("reply:bot:starhive:101", notified[0].id)
        assertEquals("新回复 · Starhive 总控", notified[0].title)
        assertEquals("后台回复已送达", notified[0].body)
        assertEquals(101, store.getLastReplySeq("bot:starhive"))

        // Same seq re-sent -> suppressed by dedupeStore
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot:starhive")
                        .put(
                            "event",
                            JSONObject()
                                .put("type", "turn_end")
                                .put(
                                    "replyPreview",
                                    JSONObject().put("seq", 101).put("origin", "user").put("text", "重复"),
                                ),
                        ),
                )
                .toString(),
        )
        assertEquals(1, notified.size)

        // Matching confirmation on reportSeq=102 suppresses duplicate reply notification
        val board = JSONObject().put(
            "pendingTaskConfirmations",
            JSONArray().put(
                JSONObject()
                    .put("id", "conf-102")
                    .put("state", "pending")
                    .put("category", "pr_merge")
                    .put("reportSeq", 102)
                    .put("summary", "PR 已准备就绪")
                    .put("createdAt", "2026-12-29T01:00:00Z")
                    .put("taskRef", JSONObject().put("chatId", "chat-102").put("title", "通知修复")),
            ),
        )
        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot:starhive")
                        .put("event", JSONObject().put("type", "state_board").put("board", board)),
                )
                .toString(),
        )
        assertEquals(2, notified.size)
        assertEquals("confirm:bot:starhive:chat-102:102", notified[1].id)

        sm.onTextFrame(
            JSONObject()
                .put("t", "evt")
                .put("op", "bot.event")
                .put(
                    "body",
                    JSONObject()
                        .put("botId", "bot:starhive")
                        .put(
                            "event",
                            JSONObject()
                                .put("type", "turn_end")
                                .put(
                                    "replyPreview",
                                    JSONObject().put("seq", 102).put("origin", "event").put("text", "任务汇报"),
                                ),
                        ),
                )
                .toString(),
        )
        assertEquals(2, notified.size)
        assertEquals(102, store.getLastReplySeq("bot:starhive"))
    }

    @Test
    fun reconnectSummariesLastAssistantReplyCatchesUpMissedRepliesWithoutColdStartSpam() {
        val stateFile = File(tempFolder.root, "reply-catchup-state.json")
        val store1 = ConfirmationDedupeStore(stateFile)
        val notified1 = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val sm1 = NotificationSyncService.SyncStateMachine(
            dedupeStore = store1,
            sendFrame = { true },
            onNotify = { p ->
                notified1.add(p)
                store1.markPosted(p.id)
            },
            onCancel = {},
        )

        // 1. Cold start baseline: existing lastAssistantReply(seq=50) must be seeded silently (0 spam)
        sm1.onSocketOpened()
        sm1.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", "bg-sum-1")
                .put("ok", true)
                .put(
                    "body",
                    JSONObject().put(
                        "summaries",
                        JSONObject().put(
                            "bot:alpha",
                            JSONObject()
                                .put("title", "研发助手")
                                .put("unconfirmedTasksCount", 0)
                                .put(
                                    "lastAssistantReply",
                                    JSONObject()
                                        .put("seq", 50)
                                        .put("origin", "user")
                                        .put("preview", "历史旧消息"),
                                ),
                        ),
                    ),
                )
                .toString(),
        )
        assertTrue(sm1.baselineCompleted)
        assertTrue(notified1.isEmpty())
        assertEquals(50, store1.getLastReplySeq("bot:alpha"))

        // 2. Reconnect after disconnect: seq=55 arrived offline -> catch-up notifies once
        val store2 = ConfirmationDedupeStore(stateFile)
        val notified2 = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val sm2 = NotificationSyncService.SyncStateMachine(
            dedupeStore = store2,
            sendFrame = { true },
            onNotify = { p ->
                notified2.add(p)
                store2.markPosted(p.id)
            },
            onCancel = {},
        )
        sm2.onSocketOpened()
        sm2.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", "bg-sum-1")
                .put("ok", true)
                .put(
                    "body",
                    JSONObject().put(
                        "summaries",
                        JSONObject().put(
                            "bot:alpha",
                            JSONObject()
                                .put("title", "研发助手")
                                .put("unconfirmedTasksCount", 0)
                                .put(
                                    "lastAssistantReply",
                                    JSONObject()
                                        .put("seq", 55)
                                        .put("origin", "event")
                                        .put("preview", "断线期间任务已完成"),
                                ),
                        ),
                    ),
                )
                .toString(),
        )
        assertEquals(1, notified2.size)
        assertEquals("reply:bot:alpha:55", notified2[0].id)
        assertEquals("任务汇报 · 研发助手", notified2[0].title)
        assertEquals("断线期间任务已完成", notified2[0].body)

        // 3. Another reconnect with same seq=55 -> zero duplicate notification
        val sm3 = NotificationSyncService.SyncStateMachine(
            dedupeStore = ConfirmationDedupeStore(stateFile),
            sendFrame = { true },
            onNotify = { p -> notified2.add(p) },
            onCancel = {},
        )
        sm3.onSocketOpened()
        sm3.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", "bg-sum-1")
                .put("ok", true)
                .put(
                    "body",
                    JSONObject().put(
                        "summaries",
                        JSONObject().put(
                            "bot:alpha",
                            JSONObject()
                                .put("title", "研发助手")
                                .put("unconfirmedTasksCount", 0)
                                .put(
                                    "lastAssistantReply",
                                    JSONObject()
                                        .put("seq", 55)
                                        .put("origin", "event")
                                        .put("preview", "断线期间任务已完成"),
                                ),
                        ),
                    ),
                )
                .toString(),
        )
        assertEquals(1, notified2.size)
    }

    @Test
    fun markCancelledClearsRecurrentForegroundAndBatchKeysFromSeenKeys() {
        val stateFile = File(tempFolder.root, "recurrent-cancel-state.json")
        val store = ConfirmationDedupeStore(stateFile)
        val recurrentKeys = listOf(
            "host_att:bot:scn-1",
            "chat:dev-1::/repo\u0000chat-1",
            "plan_approval:dev-1::/repo\u0000plan-1",
            "decision:batch:2:host_att:bot:scn-1",
        )
        for (key in recurrentKeys) {
            assertTrue(ConfirmationDedupeStore.isRecurrentStatefulKey(key))
            store.markPosted(key)
            assertTrue(store.hasSeen(key))
            store.markCancelled(key)
            assertFalse("cancelled recurrent key $key must be cleared from seenKeys", store.hasSeen(key))
            assertFalse(key in store.snapshotActivePostedIds())
        }

        // Non-recurrent per-round key stays in seenKeys after markCancelled
        val oneShotKey = "confirm:bot-1:chat-1:42"
        assertFalse(ConfirmationDedupeStore.isRecurrentStatefulKey(oneShotKey))
        store.markPosted(oneShotKey)
        store.markCancelled(oneShotKey)
        assertTrue(store.hasSeen(oneShotKey))
    }

    @Test
    fun reconnectWaitsForInitialChatListBeforeCancellingDeviceChatNotificationsWithTimeoutGuard() {
        val stateFile = File(tempFolder.root, "chat-race-state.json")
        val store = ConfirmationDedupeStore(stateFile)
        store.markBaselineInitialized()
        store.markPosted("chat:waiting:dev-1:chat-still-open")
        store.markPosted("chat:waiting:dev-1:chat-resolved")

        var fakeNow = 10_000L
        val sent = ArrayList<JSONObject>()
        val notified = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val cancelled = ArrayList<String>()

        val sm = NotificationSyncService.SyncStateMachine(
            dedupeStore = store,
            sendFrame = { raw -> sent.add(JSONObject(raw)); true },
            onNotify = { p ->
                notified.add(p)
                store.markPosted(p.id)
            },
            onCancel = { id -> cancelled.add(id) },
            subscribeDevicesOnOpen = true,
            nowMs = { fakeNow },
            initialChatSyncTimeoutMs = 3_000L,
        )

        sm.onSocketOpened()
        val sumId = sent[0].getString("id")
        val devId = sent[1].getString("id")

        // bot.listSummaries returns BEFORE devices.subscribe -> must NOT falsely cancel chat:waiting:*
        sm.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", sumId)
                .put("ok", true)
                .put("body", JSONObject().put("summaries", JSONObject()).put("offlineBotIds", JSONArray()))
                .toString(),
        )
        assertTrue(sm.baselineCompleted)
        assertTrue("must not cancel chat:waiting before initial chat.list arrives", cancelled.isEmpty())
        assertTrue(store.hasSeen("chat:waiting:dev-1:chat-still-open"))

        // devices.subscribe returns dev-1 online -> requests chat.list
        sm.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", devId)
                .put("ok", true)
                .put(
                    "body",
                    JSONObject().put(
                        "devices",
                        JSONArray().put(JSONObject().put("deviceId", "dev-1").put("status", "online")),
                    ),
                )
                .toString(),
        )
        val chatListId = sent.last().getString("id")
        assertEquals("chat.list", sent.last().getString("op"))
        assertTrue(cancelled.isEmpty())

        // chat.list returns with chat-still-open active and chat-resolved gone
        sm.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", chatListId)
                .put("ok", true)
                .put(
                    "body",
                    JSONObject().put(
                        "chats",
                        JSONArray().put(
                            JSONObject()
                                .put("chatId", "chat-still-open")
                                .put("title", "仍在等待审批")
                                .put("projectKey", "starhive")
                                .put("pendingApprovals", 1),
                        ),
                    ),
                )
                .toString(),
        )
        // Only the truly resolved chat is cancelled; still-open chat is neither cancelled nor re-popped
        assertEquals(listOf("chat:waiting:dev-1:chat-resolved"), cancelled)
        assertTrue(notified.isEmpty())

        // Timeout guard: if devices/chat.list never arrives, stale chat:* is cleaned once deadline passes
        val sent2 = ArrayList<JSONObject>()
        val cancelled2 = ArrayList<String>()
        val smTimeout = NotificationSyncService.SyncStateMachine(
            dedupeStore = store,
            sendFrame = { raw -> sent2.add(JSONObject(raw)); true },
            onNotify = {},
            onCancel = { id -> cancelled2.add(id) },
            subscribeDevicesOnOpen = true,
            nowMs = { fakeNow },
            initialChatSyncTimeoutMs = 3_000L,
        )
        smTimeout.onSocketOpened()
        fakeNow += 3_500L
        smTimeout.onTextFrame(
            JSONObject()
                .put("t", "res")
                .put("id", sent2[0].getString("id"))
                .put("ok", true)
                .put("body", JSONObject().put("summaries", JSONObject()).put("offlineBotIds", JSONArray()))
                .toString(),
        )
        assertEquals(listOf("chat:waiting:dev-1:chat-still-open"), cancelled2)
    }
}
