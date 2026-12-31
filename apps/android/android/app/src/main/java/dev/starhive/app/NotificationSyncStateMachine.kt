package dev.starhive.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure protocol state machine handling `/ws/ui` `bot.listSummaries`, `bot.rpc(get)`,
 * `bot.event(state_board|turn_end)`, `devices.subscribe`, `device.status`, `chats.changed`,
 * `chat.list`, and workspace `joinRequests` with persistent first-time baseline seeding,
 * reconnect catch-up delivery (including `lastAssistantReply`), and dynamic `offlineBotIds` recovery.
 */
internal open class NotificationSyncStateMachine(
    private val dedupeStore: ConfirmationDedupeStore,
    private val sendFrame: (String) -> Boolean,
    private val onNotify: (LocalNotificationHelper.AttentionPayload) -> Unit,
    private val onCancel: (String) -> Unit,
    private val subscribeDevicesOnOpen: Boolean = false,
    private val onRunningTasksCountChanged: (Int) -> Unit = {},
    private val nowMs: () -> Long = { System.currentTimeMillis() },
    private val initialChatSyncTimeoutMs: Long = DEFAULT_INITIAL_CHAT_SYNC_TIMEOUT_MS,
) {
    companion object {
        internal const val DEFAULT_INITIAL_CHAT_SYNC_TIMEOUT_MS = 3_000L
    }

    private data class PendingBotReply(
        val seq: Int,
        val origin: String,
        val text: String,
    )

    private val reqSeq = AtomicInteger(0)
    private val pendingRequests = ConcurrentHashMap<String, Pair<String, String>>() // reqId -> (kind, targetId)
    private val botLabels = ConcurrentHashMap<String, String>()
    private val runningTasksByBot = ConcurrentHashMap<String, Int>()
    private val offlineBotIds = ConcurrentHashMap.newKeySet<String>()
    private val onlineDeviceIds = ConcurrentHashMap.newKeySet<String>()
    private val activeItemsByBot = ConcurrentHashMap<String, List<LocalNotificationHelper.AttentionPayload>>()
    private val activeItemsByDeviceChats = ConcurrentHashMap<String, List<LocalNotificationHelper.AttentionPayload>>()
    private val activeJoinRequests = AtomicReference<List<LocalNotificationHelper.AttentionPayload>>(emptyList())
    private val pendingBaselineGets = ConcurrentHashMap.newKeySet<String>()
    private val pendingSummaryGets = ConcurrentHashMap.newKeySet<String>()
    private val pendingSummaryReplies = ConcurrentHashMap<String, PendingBotReply>()
    private val observedSummaryBotIds = ConcurrentHashMap.newKeySet<String>()
    private val pendingReplyByBot = ConcurrentHashMap<String, PendingBotReply>()
    private val pendingInitialDevices = AtomicBoolean(false)
    private val pendingInitialChatListDevices = ConcurrentHashMap.newKeySet<String>()

    @Volatile
    private var initialChatSyncDeadlineMs: Long = 0L

    @Volatile
    private var initialSyncWasFirstBaseline: Boolean = false

    @Volatile
    var baselineCompleted: Boolean = false
        private set

    /**
     * True once both Bot summaries/boards AND initial device `chat.list` reconciliation
     * (when `subscribeDevicesOnOpen == true`) have completed or timed out.
     */
    val fullReconcileCompleted: Boolean
        get() = baselineCompleted && !isWaitingForInitialDeviceChats()

    fun snapshotOfflineBotIds(): Set<String> = HashSet(offlineBotIds)

    fun onSocketOpened() {
        pendingRequests.clear()
        pendingBaselineGets.clear()
        pendingSummaryGets.clear()
        pendingSummaryReplies.clear()
        observedSummaryBotIds.clear()
        activeItemsByBot.clear()
        activeItemsByDeviceChats.clear()
        pendingReplyByBot.clear()
        pendingInitialChatListDevices.clear()
        initialSyncWasFirstBaseline = false
        baselineCompleted = false
        if (subscribeDevicesOnOpen) {
            pendingInitialDevices.set(true)
            initialChatSyncDeadlineMs = nowMs() + initialChatSyncTimeoutMs
        } else {
            pendingInitialDevices.set(false)
            initialChatSyncDeadlineMs = 0L
        }
        requestBotSummaries()
        if (subscribeDevicesOnOpen) {
            if (!requestDevicesSubscribe()) {
                pendingInitialDevices.set(false)
            }
        }
    }

    fun onWorkspaceStatus(workspaceStatus: JSONObject) {
        activeJoinRequests.set(NotificationAttentionParser.parseJoinRequestNotifications(workspaceStatus))
        if (baselineCompleted) {
            reconcileAll(isBaseline = false)
        }
    }

    fun onTextFrame(rawText: String) {
        val frame = runCatching { JSONObject(rawText) }.getOrNull() ?: return
        when (frame.optString("t")) {
            "res" -> handleResponse(frame)
            "evt" -> handleEvent(frame)
        }
    }

    private fun requestBotSummaries() {
        val reqId = "bg-sum-${reqSeq.incrementAndGet()}"
        pendingRequests[reqId] = "summaries" to ""
        val frame = JSONObject()
            .put("t", "req")
            .put("id", reqId)
            .put("op", "bot.listSummaries")
            .put("body", JSONObject())
        sendFrame(frame.toString())
    }

    private fun requestDevicesSubscribe(): Boolean {
        val reqId = "bg-dev-${reqSeq.incrementAndGet()}"
        pendingRequests[reqId] = "devices" to ""
        val frame = JSONObject()
            .put("t", "req")
            .put("id", reqId)
            .put("op", "devices.subscribe")
            .put("body", JSONObject())
        val sent = sendFrame(frame.toString())
        if (!sent) pendingRequests.remove(reqId)
        return sent
    }

    private fun requestChatList(deviceId: String): Boolean {
        val reqId = "bg-chats-${reqSeq.incrementAndGet()}"
        pendingRequests[reqId] = "chat_list" to deviceId
        val frame = JSONObject()
            .put("t", "req")
            .put("id", reqId)
            .put("op", "chat.list")
            .put("body", JSONObject().put("deviceId", deviceId))
        val sent = sendFrame(frame.toString())
        if (!sent) pendingRequests.remove(reqId)
        return sent
    }

    private fun isWaitingForInitialDeviceChats(): Boolean {
        if (!subscribeDevicesOnOpen) return false
        if (!pendingInitialDevices.get() && pendingInitialChatListDevices.isEmpty()) return false
        if (nowMs() >= initialChatSyncDeadlineMs) {
            pendingInitialDevices.set(false)
            pendingInitialChatListDevices.clear()
            return false
        }
        return true
    }

    private fun handleResponse(frame: JSONObject) {
        val reqId = frame.optString("id")
        val meta = pendingRequests.remove(reqId) ?: return
        val ok = frame.optBoolean("ok", false)
        val body = frame.optJSONObject("body")
        when (meta.first) {
            "summaries" -> {
                if (!ok || body == null) {
                    if (!baselineCompleted) finalizeBaseline()
                    return
                }
                handleSummariesResponse(body)
            }
            "get" -> {
                val botId = meta.second
                if (ok && body != null) {
                    val summaryTitle = body.optJSONObject("summary")?.optString("title")?.trim()
                    if (!summaryTitle.isNullOrEmpty()) botLabels[botId] = summaryTitle
                    val board = body.optJSONObject("board")
                    if (board != null) {
                        val label = botLabels[botId] ?: botId
                        activeItemsByBot[botId] =
                            NotificationAttentionParser.parseBoardNotifications(botId, label, board)
                    }
                }
                pendingBaselineGets.remove(botId)
                pendingSummaryGets.remove(botId)
                if (!baselineCompleted) {
                    if (pendingBaselineGets.isEmpty()) finalizeBaseline()
                } else {
                    if (ok && body != null) {
                        reconcileAll(isBaseline = false)
                    }
                    if (pendingSummaryGets.isEmpty()) {
                        reconcileSummaryReplies(forceSeedBaseline = false)
                    }
                }
            }
            "devices" -> {
                val wasInitial = pendingInitialDevices.getAndSet(false)
                if (!ok || body == null) {
                    if (wasInitial && baselineCompleted) reconcileAfterInitialDeviceChatsUpdate()
                    return
                }
                val devices = body.optJSONArray("devices")
                if (devices != null) {
                    for (i in 0 until devices.length()) {
                        val dev = devices.optJSONObject(i) ?: continue
                        val deviceId = dev.optString("deviceId").trim()
                        if (deviceId.isEmpty()) continue
                        if (dev.optString("status") == "online") {
                            onlineDeviceIds.add(deviceId)
                            if (wasInitial) pendingInitialChatListDevices.add(deviceId)
                            if (!requestChatList(deviceId) && wasInitial) {
                                pendingInitialChatListDevices.remove(deviceId)
                            }
                        } else {
                            onlineDeviceIds.remove(deviceId)
                            pendingInitialChatListDevices.remove(deviceId)
                        }
                    }
                }
                if (wasInitial && pendingInitialChatListDevices.isEmpty() && baselineCompleted) {
                    reconcileAfterInitialDeviceChatsUpdate()
                }
            }
            "chat_list" -> {
                val deviceId = meta.second
                val wasPendingInitial = pendingInitialChatListDevices.remove(deviceId)
                if (ok && body != null) {
                    val chats = body.optJSONArray("chats") ?: JSONArray()
                    activeItemsByDeviceChats[deviceId] =
                        NotificationAttentionParser.parseChatListNotifications(deviceId, chats)
                }
                if (baselineCompleted) {
                    if (wasPendingInitial) {
                        reconcileAfterInitialDeviceChatsUpdate()
                    } else if (ok && body != null) {
                        reconcileAll(isBaseline = false)
                    }
                }
            }
        }
    }

    private fun handleSummariesResponse(body: JSONObject) {
        offlineBotIds.clear()
        val offlineArr = body.optJSONArray("offlineBotIds")
        if (offlineArr != null) {
            for (i in 0 until offlineArr.length()) {
                val id = offlineArr.optString(i, "").trim()
                if (id.isNotEmpty()) offlineBotIds.add(id)
            }
        }
        val summaries = body.optJSONObject("summaries") ?: JSONObject()
        val toFetch = ArrayList<String>()
        runningTasksByBot.clear()
        pendingSummaryReplies.clear()
        observedSummaryBotIds.clear()
        pendingSummaryGets.clear()
        val keys = summaries.keys()
        while (keys.hasNext()) {
            val botId = keys.next()
            val sum = summaries.optJSONObject(botId) ?: continue
            val title = sum.optString("title").trim()
            if (title.isNotEmpty()) botLabels[botId] = title
            if (botId in offlineBotIds) continue
            observedSummaryBotIds.add(botId)
            val lastReply = sum.optJSONObject("lastAssistantReply")
            val lastReplySeq = lastReply?.optInt("seq", 0) ?: 0
            if (lastReply != null && lastReplySeq > 0) {
                pendingSummaryReplies[botId] = PendingBotReply(
                    seq = lastReplySeq,
                    origin = lastReply.optString("origin", "user").trim().ifEmpty { "user" },
                    text = lastReply.optString("preview", ""),
                )
            }
            runningTasksByBot[botId] = sum.optInt("runningTasksCount", 0).coerceAtLeast(0)
            val unconfirmed = sum.optInt("unconfirmedTasksCount", 0)
            val decisions = sum.optInt("pendingDecisionsCount", 0)
            if (unconfirmed > 0 || decisions > 0) {
                toFetch.add(botId)
            } else {
                activeItemsByBot[botId] = emptyList()
            }
        }
        emitRunningTasksTotal()
        if (toFetch.isEmpty()) {
            if (!baselineCompleted) {
                finalizeBaseline()
            } else {
                reconcileAll(isBaseline = false)
                reconcileSummaryReplies(forceSeedBaseline = false)
            }
            return
        }
        pendingSummaryGets.addAll(toFetch)
        if (!baselineCompleted) {
            pendingBaselineGets.clear()
            pendingBaselineGets.addAll(toFetch)
        }
        for (botId in toFetch) {
            val reqId = "bg-get-${reqSeq.incrementAndGet()}"
            pendingRequests[reqId] = "get" to botId
            val req = JSONObject()
                .put("t", "req")
                .put("id", reqId)
                .put("op", "bot.rpc")
                .put("body", JSONObject().put("botId", botId).put("action", "get"))
            if (!sendFrame(req.toString())) {
                pendingRequests.remove(reqId)
                pendingBaselineGets.remove(botId)
                pendingSummaryGets.remove(botId)
            }
        }
        if (!baselineCompleted && pendingBaselineGets.isEmpty()) {
            finalizeBaseline()
        } else if (baselineCompleted && pendingSummaryGets.isEmpty()) {
            reconcileAll(isBaseline = false)
            reconcileSummaryReplies(forceSeedBaseline = false)
        }
    }

    private fun handleEvent(frame: JSONObject) {
        when (frame.optString("op")) {
            "bot.event" -> handleBotEvent(frame.optJSONObject("body") ?: return)
            "device.status" -> handleDeviceStatusEvent(frame.optJSONObject("body") ?: return)
            "chats.changed" -> {
                val deviceId = frame.optJSONObject("body")?.optString("deviceId")?.trim().orEmpty()
                if (deviceId.isNotEmpty()) requestChatList(deviceId)
            }
        }
    }

    private fun handleDeviceStatusEvent(body: JSONObject) {
        val device = body.optJSONObject("device") ?: return
        val deviceId = device.optString("deviceId").trim()
        if (deviceId.isEmpty()) return
        val status = device.optString("status").trim()
        if (status == "online") {
            val wasOffline = onlineDeviceIds.add(deviceId)
            if (wasOffline || offlineBotIds.isNotEmpty()) {
                requestBotSummaries()
            }
            requestChatList(deviceId)
        } else {
            onlineDeviceIds.remove(deviceId)
            activeItemsByDeviceChats.remove(deviceId)
            val wasPending = pendingInitialChatListDevices.remove(deviceId)
            if (wasPending && baselineCompleted) {
                reconcileAfterInitialDeviceChatsUpdate()
            }
        }
    }

    private fun handleBotEvent(body: JSONObject) {
        val botId = body.optString("botId").trim()
        if (botId.isEmpty()) return
        val ev = body.optJSONObject("event") ?: return
        // Live bot.event proves the host recovered online -> dynamically clear stale offline marker
        offlineBotIds.remove(botId)
        when (ev.optString("type")) {
            "summary_updated" -> {
                val sum = ev.optJSONObject("summary")
                val title = sum?.optString("title")?.trim()
                if (!title.isNullOrEmpty()) botLabels[botId] = title
                if (sum != null && sum.has("runningTasksCount")) {
                    runningTasksByBot[botId] = sum.optInt("runningTasksCount", 0).coerceAtLeast(0)
                    emitRunningTasksTotal()
                }
            }
            "state_board" -> {
                val board = ev.optJSONObject("board") ?: return
                val label = botLabels[botId] ?: botId
                activeItemsByBot[botId] =
                    NotificationAttentionParser.parseBoardNotifications(botId, label, board)
                if (board.has("runningTasksCount")) {
                    runningTasksByBot[botId] = board.optInt("runningTasksCount", 0).coerceAtLeast(0)
                    emitRunningTasksTotal()
                }
                if (!baselineCompleted) return
                reconcileAll(isBaseline = false)
            }
            "entry_appended" -> {
                val entry = ev.optJSONObject("entry") ?: return
                if (entry.optString("kind") != "assistant") return
                val seq = entry.optInt("seq", 0)
                if (seq <= 0) return
                pendingReplyByBot[botId] = PendingBotReply(
                    seq = seq,
                    origin = entry.optString("origin", "user").trim().ifEmpty { "user" },
                    text = entry.optString("text", ""),
                )
            }
            "turn_end" -> {
                val legacyPending = pendingReplyByBot.remove(botId)
                if (ev.optBoolean("aborted", false)) return
                val previewObj = ev.optJSONObject("replyPreview")
                val seq = previewObj?.optInt("seq", 0)?.takeIf { it > 0 } ?: legacyPending?.seq ?: return
                val origin = previewObj?.optString("origin", "")?.trim()?.ifEmpty { null }
                    ?: legacyPending?.origin
                    ?: "user"
                val text = if (previewObj != null) {
                    previewObj.optString("text", "")
                } else {
                    legacyPending?.text.orEmpty()
                }
                if (!baselineCompleted) return
                notifyBotReplyIfEligible(botId = botId, seq = seq, origin = origin, rawText = text)
            }
        }
    }

    private fun notifyBotReplyIfEligible(
        botId: String,
        seq: Int,
        origin: String,
        rawText: String,
    ) {
        if (seq <= 0) return
        val replyId = NotificationAttentionParser.buildReplyNotificationId(botId, seq)
        if (dedupeStore.hasSeen(replyId) || seq <= dedupeStore.getLastReplySeq(botId)) {
            dedupeStore.recordReplySeq(botId, seq)
            return
        }
        // Dedupe against pending confirmations referencing the exact same reportSeq so
        // a single turn never pops two overlapping notifications.
        val hasMatchingConfirmation = activeItemsByBot[botId].orEmpty().any { item ->
            item.channelId == LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID &&
                item.id.endsWith(":$seq")
        }
        if (hasMatchingConfirmation) {
            dedupeStore.recordReplySeq(botId, seq)
            return
        }
        val label = botLabels[botId] ?: botId
        val payload = NotificationAttentionParser.buildReplyNotification(
            botId = botId,
            botLabel = label,
            seq = seq,
            origin = origin,
            rawText = rawText,
        )
        onNotify(payload)
    }

    private fun reconcileSummaryReplies(forceSeedBaseline: Boolean) {
        if (observedSummaryBotIds.isEmpty() && pendingSummaryReplies.isEmpty()) return
        val isReplyFirstBaseline = forceSeedBaseline || !dedupeStore.isReplyBaselineInitialized()
        if (isReplyFirstBaseline) {
            val seqByBot = HashMap<String, Int>()
            for (botId in observedSummaryBotIds) {
                if (botId in offlineBotIds) continue
                seqByBot[botId] = pendingSummaryReplies[botId]?.seq ?: 0
            }
            dedupeStore.seedReplyBaseline(seqByBot)
            return
        }
        for ((botId, reply) in pendingSummaryReplies.entries) {
            if (botId in offlineBotIds) continue
            notifyBotReplyIfEligible(
                botId = botId,
                seq = reply.seq,
                origin = reply.origin,
                rawText = reply.text,
            )
        }
    }

    private fun emitRunningTasksTotal() {
        var total = 0
        for ((botId, count) in runningTasksByBot.entries) {
            if (botId !in offlineBotIds) total += count
        }
        runCatching { onRunningTasksCountChanged(total) }
    }

    private fun finalizeBaseline() {
        baselineCompleted = true
        val isFirstBaseline = !dedupeStore.isBaselineInitialized()
        val waitingForChats = isWaitingForInitialDeviceChats()
        initialSyncWasFirstBaseline = isFirstBaseline && waitingForChats
        reconcileAll(isBaseline = isFirstBaseline, preserveDeviceChatKeys = waitingForChats)
        reconcileSummaryReplies(forceSeedBaseline = isFirstBaseline)
        if (isFirstBaseline && !waitingForChats) {
            dedupeStore.markBaselineInitialized()
        }
    }

    private fun reconcileAfterInitialDeviceChatsUpdate() {
        val waiting = isWaitingForInitialDeviceChats()
        if (initialSyncWasFirstBaseline) {
            reconcileAll(isBaseline = true, preserveDeviceChatKeys = waiting)
            if (!waiting) {
                initialSyncWasFirstBaseline = false
                dedupeStore.markBaselineInitialized()
            }
        } else {
            reconcileAll(isBaseline = false, preserveDeviceChatKeys = waiting)
        }
    }

    private fun reconcileAll(
        isBaseline: Boolean,
        preserveDeviceChatKeys: Boolean = isWaitingForInitialDeviceChats(),
    ) {
        val allActive = ArrayList<LocalNotificationHelper.AttentionPayload>()
        for ((botId, list) in activeItemsByBot.entries) {
            if (botId in offlineBotIds) continue
            allActive.addAll(list)
        }
        for ((_, list) in activeItemsByDeviceChats.entries) {
            allActive.addAll(list)
        }
        allActive.addAll(activeJoinRequests.get())
        val res = dedupeStore.reconcileActiveSet(
            currentActiveItems = allActive,
            isBaseline = isBaseline,
            preserveDeviceChatKeys = preserveDeviceChatKeys,
        ) { it.id }
        for (cancelId in res.toCancel) {
            onCancel(cancelId)
        }
        if (!isBaseline) {
            for (payload in res.toNotify) {
                onNotify(payload)
            }
        }
    }
}
