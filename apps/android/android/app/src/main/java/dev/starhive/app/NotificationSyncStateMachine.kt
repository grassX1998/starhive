package dev.starhive.app

import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure protocol state machine handling `/ws/ui` `bot.listSummaries`, `bot.rpc(get)`,
 * `bot.event(state_board)`, `devices.subscribe`, `device.status`, `chats.changed`,
 * `chat.list`, and workspace `joinRequests` with persistent first-time baseline seeding,
 * reconnect catch-up delivery, and dynamic `offlineBotIds` recovery.
 */
internal open class NotificationSyncStateMachine(
    private val dedupeStore: ConfirmationDedupeStore,
    private val sendFrame: (String) -> Boolean,
    private val onNotify: (LocalNotificationHelper.AttentionPayload) -> Unit,
    private val onCancel: (String) -> Unit,
    private val subscribeDevicesOnOpen: Boolean = false,
    private val onRunningTasksCountChanged: (Int) -> Unit = {},
) {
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
    private val pendingReplyByBot = ConcurrentHashMap<String, PendingBotReply>()

    @Volatile
    var baselineCompleted: Boolean = false
        private set

    fun snapshotOfflineBotIds(): Set<String> = HashSet(offlineBotIds)

    fun onSocketOpened() {
        pendingRequests.clear()
        pendingBaselineGets.clear()
        activeItemsByBot.clear()
        activeItemsByDeviceChats.clear()
        pendingReplyByBot.clear()
        baselineCompleted = false
        requestBotSummaries()
        if (subscribeDevicesOnOpen) {
            requestDevicesSubscribe()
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

    private fun requestDevicesSubscribe() {
        val reqId = "bg-dev-${reqSeq.incrementAndGet()}"
        pendingRequests[reqId] = "devices" to ""
        val frame = JSONObject()
            .put("t", "req")
            .put("id", reqId)
            .put("op", "devices.subscribe")
            .put("body", JSONObject())
        sendFrame(frame.toString())
    }

    private fun requestChatList(deviceId: String) {
        val reqId = "bg-chats-${reqSeq.incrementAndGet()}"
        pendingRequests[reqId] = "chat_list" to deviceId
        val frame = JSONObject()
            .put("t", "req")
            .put("id", reqId)
            .put("op", "chat.list")
            .put("body", JSONObject().put("deviceId", deviceId))
        sendFrame(frame.toString())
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
                if (!baselineCompleted) {
                    if (pendingBaselineGets.isEmpty()) finalizeBaseline()
                } else if (ok && body != null) {
                    reconcileAll(isBaseline = false)
                }
            }
            "devices" -> {
                if (!ok || body == null) return
                val devices = body.optJSONArray("devices") ?: return
                for (i in 0 until devices.length()) {
                    val dev = devices.optJSONObject(i) ?: continue
                    val deviceId = dev.optString("deviceId").trim()
                    if (deviceId.isEmpty()) continue
                    if (dev.optString("status") == "online") {
                        onlineDeviceIds.add(deviceId)
                        requestChatList(deviceId)
                    } else {
                        onlineDeviceIds.remove(deviceId)
                    }
                }
            }
            "chat_list" -> {
                val deviceId = meta.second
                if (!ok || body == null) return
                val chats = body.optJSONArray("chats") ?: JSONArray()
                activeItemsByDeviceChats[deviceId] =
                    NotificationAttentionParser.parseChatListNotifications(deviceId, chats)
                if (baselineCompleted) {
                    reconcileAll(isBaseline = false)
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
        val keys = summaries.keys()
        while (keys.hasNext()) {
            val botId = keys.next()
            val sum = summaries.optJSONObject(botId) ?: continue
            val title = sum.optString("title").trim()
            if (title.isNotEmpty()) botLabels[botId] = title
            if (botId in offlineBotIds) continue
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
            if (!baselineCompleted) finalizeBaseline() else reconcileAll(isBaseline = false)
            return
        }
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
            }
        }
        if (!baselineCompleted && pendingBaselineGets.isEmpty()) {
            finalizeBaseline()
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
                val pending = pendingReplyByBot.remove(botId) ?: return
                if (ev.optBoolean("aborted", false)) return
                if (!baselineCompleted) return
                // Dedupe against pending confirmations referencing the exact same reportSeq so
                // a single turn never pops two overlapping notifications.
                val hasMatchingConfirmation = activeItemsByBot[botId].orEmpty().any { item ->
                    item.channelId == LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID &&
                        item.id.endsWith(":${pending.seq}")
                }
                if (hasMatchingConfirmation) return
                val label = botLabels[botId] ?: botId
                val payload = NotificationAttentionParser.buildReplyNotification(
                    botId = botId,
                    botLabel = label,
                    seq = pending.seq,
                    origin = pending.origin,
                    rawText = pending.text,
                )
                onNotify(payload)
            }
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
        reconcileAll(isBaseline = isFirstBaseline)
        if (isFirstBaseline) {
            dedupeStore.markBaselineInitialized()
        }
    }

    private fun reconcileAll(isBaseline: Boolean) {
        val allActive = ArrayList<LocalNotificationHelper.AttentionPayload>()
        for ((botId, list) in activeItemsByBot.entries) {
            if (botId in offlineBotIds) continue
            allActive.addAll(list)
        }
        for ((_, list) in activeItemsByDeviceChats.entries) {
            allActive.addAll(list)
        }
        allActive.addAll(activeJoinRequests.get())
        val res = dedupeStore.reconcileActiveSet(allActive, isBaseline = isBaseline) { it.id }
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
