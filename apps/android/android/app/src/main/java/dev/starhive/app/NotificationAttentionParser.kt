package dev.starhive.app

import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure JVM-testable parser converting Starhive cluster protocol payloads into
 * [LocalNotificationHelper.AttentionPayload] entries across all high-priority sources:
 * - Bot `state_board` (`pendingTaskConfirmations` & `pendingDecisions`)
 * - Non-Bot `chat.list` (`pendingApprovals > 0`, Mission paused/waiting/failed, CI failed)
 * - Workspace `/api/workspace/status` pending `joinRequests`
 */
object NotificationAttentionParser {
    internal fun isHighPriorityConfirmation(category: String, severity: String?): Boolean {
        // All pending confirmations (including plan_approval regardless of severity) require timely user attention.
        return category.trim().isNotEmpty() || severity != null || true
    }

    internal fun buildReplyNotificationId(botId: String, seq: Int): String = "reply:$botId:$seq"

    internal fun buildReplyNotification(
        botId: String,
        botLabel: String,
        seq: Int,
        origin: String,
        rawText: String,
    ): LocalNotificationHelper.AttentionPayload {
        val normalized = rawText.replace(Regex("\\s+"), " ").trim()
        val body = formatNotificationBody("", normalized, "Bot 已完成本轮回复，点击查看详情")
        val titlePrefix = if (origin == "event") "任务汇报" else "新回复"
        val target = JSONObject().apply {
            put("kind", "bot")
            put("botId", botId)
            if (seq > 0) put("reportSeq", seq)
        }
        return LocalNotificationHelper.AttentionPayload(
            id = buildReplyNotificationId(botId, seq),
            title = "$titlePrefix · $botLabel",
            body = body,
            channelId = LocalNotificationHelper.CHANNEL_REPLIES_ID,
            targetJson = target.toString(),
        )
    }

    internal fun buildConfirmationNotificationId(
        botId: String,
        chatId: String,
        reportSeq: Int?,
        createdAt: String,
    ): String = "confirm:$botId:$chatId:${reportSeq?.takeIf { it > 0 }?.toString() ?: createdAt}"

    internal fun buildDecisionNotificationId(botId: String, chatId: String, requestId: String): String =
        "decision:$botId:$chatId:$requestId"

    internal fun parseBoardNotifications(
        botId: String,
        botLabel: String,
        boardObj: JSONObject,
    ): List<LocalNotificationHelper.AttentionPayload> {
        val out = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val seen = HashSet<String>()

        val confirmations = boardObj.optJSONArray("pendingTaskConfirmations")
        if (confirmations != null) {
            for (i in 0 until confirmations.length()) {
                val item = confirmations.optJSONObject(i) ?: continue
                if (item.optString("state") != "pending") continue
                val category = item.optString("category")
                val severity = if (item.has("severity") && !item.isNull("severity")) {
                    item.optString("severity")
                } else {
                    null
                }
                if (!isHighPriorityConfirmation(category, severity)) continue
                val taskRef = item.optJSONObject("taskRef") ?: continue
                val chatId = taskRef.optString("chatId").trim()
                if (chatId.isEmpty()) continue
                val taskTitle = taskRef.optString("title").trim()
                val summary = item.optString("summary").trim()
                val reportSeq = item.optInt("reportSeq", 0).takeIf { it > 0 }
                val createdAt = item.optString("createdAt").trim()
                val confirmationId = item.optString("id").trim()
                val id = buildConfirmationNotificationId(botId, chatId, reportSeq, createdAt)
                if (!seen.add(id)) continue

                val body = formatNotificationBody(taskTitle, summary, "有新的任务汇报待确认")
                val target = JSONObject().apply {
                    put("kind", "bot")
                    put("botId", botId)
                    if (reportSeq != null) put("reportSeq", reportSeq)
                    if (confirmationId.isNotEmpty()) put("confirmationId", confirmationId)
                    put("chatId", chatId)
                }
                out.add(
                    LocalNotificationHelper.AttentionPayload(
                        id = id,
                        title = "待确认 · $botLabel",
                        body = body,
                        channelId = LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID,
                        targetJson = target.toString(),
                    ),
                )
            }
        }

        val decisions = boardObj.optJSONArray("pendingDecisions")
        if (decisions != null) {
            for (i in 0 until decisions.length()) {
                val item = decisions.optJSONObject(i) ?: continue
                val chatId = item.optString("chatId").trim()
                val requestId = item.optString("requestId").trim()
                if (chatId.isEmpty() || requestId.isEmpty()) continue
                val id = buildDecisionNotificationId(botId, chatId, requestId)
                if (!seen.add(id)) continue

                val kind = item.optString("kind").trim()
                val taskTitle = item.optString("taskTitle").trim()
                val summary = item.optString("summary").trim()
                val titlePrefix = when (kind) {
                    "question" -> "待确认问题"
                    "promotion" -> "待晋升工作区"
                    else -> "待审批"
                }
                val body = formatNotificationBody(taskTitle, summary, "有新的决策请求待处理")
                val target = JSONObject().apply {
                    put("kind", "bot")
                    put("botId", botId)
                    put("chatId", chatId)
                }
                out.add(
                    LocalNotificationHelper.AttentionPayload(
                        id = id,
                        title = "$titlePrefix · $botLabel",
                        body = body,
                        channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                        targetJson = target.toString(),
                    ),
                )
            }
        }
        return out
    }

    /**
     * Parses non-Bot chat list items (`chat.list` response) for high-priority attention items:
     * - Pending tool/command approvals (`pendingApprovals > 0`)
     * - Mission paused / waiting_decision / failed stages
     * - Non-auto-fixing CI failures
     */
    internal fun parseChatListNotifications(
        deviceId: String,
        chats: JSONArray,
    ): List<LocalNotificationHelper.AttentionPayload> {
        val out = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val seen = HashSet<String>()
        for (i in 0 until chats.length()) {
            val chat = chats.optJSONObject(i) ?: continue
            if (chat.optBoolean("closed", false) || chat.optBoolean("archived", false)) continue
            val chatId = chat.optString("chatId").trim()
            if (chatId.isEmpty()) continue
            val title = chat.optString("title").trim().ifEmpty {
                chat.optString("engine").trim().ifEmpty { "任务对话" }
            }
            val projectKey = chat.optString("projectKey").trim()
            val branch = chat.optJSONObject("worktree")?.optString("branch")?.trim().orEmpty()
            val locationBody = when {
                projectKey.isNotEmpty() && branch.isNotEmpty() -> "$projectKey ($branch)"
                projectKey.isNotEmpty() -> projectKey
                branch.isNotEmpty() -> branch
                else -> "请及时查看并处理"
            }
            val target = JSONObject().apply {
                put("kind", "chat")
                put("chatId", chatId)
                if (projectKey.isNotEmpty()) put("projectKey", projectKey)
            }.toString()

            val pendingApprovals = chat.optInt("pendingApprovals", 0)
            if (pendingApprovals > 0) {
                val id = "chat:waiting:$deviceId:$chatId"
                if (seen.add(id)) {
                    out.add(
                        LocalNotificationHelper.AttentionPayload(
                            id = id,
                            title = "待审批 · $title",
                            body = formatNotificationBody(locationBody, "有 $pendingApprovals 项待审批操作", locationBody),
                            channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                            targetJson = target,
                        ),
                    )
                }
                continue
            }

            val mission = chat.optJSONObject("missionProgress")
            if (mission != null) {
                val phase = mission.optString("phase").trim()
                val failedStages = mission.optInt("failedStages", 0)
                if (phase == "paused" || phase == "waiting_decision" || failedStages > 0) {
                    val id = "chat:mission:$deviceId:$chatId:$phase:$failedStages"
                    if (seen.add(id)) {
                        val reason = when {
                            failedStages > 0 -> "有 $failedStages 个阶段执行失败"
                            phase == "waiting_decision" -> "等待您的关键决策"
                            else -> "Mission 已暂停等待介入"
                        }
                        out.add(
                            LocalNotificationHelper.AttentionPayload(
                                id = id,
                                title = "Mission 待决策/异常 · $title",
                                body = formatNotificationBody(locationBody, reason, reason),
                                channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                                targetJson = target,
                            ),
                        )
                    }
                    continue
                }
            }

            val delivery = chat.optJSONObject("delivery")
            val ciStatus = delivery?.optString("ciStatus")?.trim().orEmpty()
            val autoFixing = delivery?.optBoolean("autoFixingCi", false) == true
            if (ciStatus == "failed" && !autoFixing) {
                val id = "chat:ci_failed:$deviceId:$chatId"
                if (seen.add(id)) {
                    out.add(
                        LocalNotificationHelper.AttentionPayload(
                            id = id,
                            title = "CI 失败 · $title",
                            body = locationBody,
                            channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                            targetJson = target,
                        ),
                    )
                }
            }
        }
        return out
    }

    /**
     * Parses pending device join requests from `/api/workspace/status`.
     */
    internal fun parseJoinRequestNotifications(
        workspaceStatus: JSONObject,
    ): List<LocalNotificationHelper.AttentionPayload> {
        val requests = workspaceStatus.optJSONArray("joinRequests") ?: return emptyList()
        val out = ArrayList<LocalNotificationHelper.AttentionPayload>()
        val seen = HashSet<String>()
        val targetJson = JSONObject().put("kind", "workspace-settings").toString()
        for (i in 0 until requests.length()) {
            val raw = requests.optJSONObject(i) ?: continue
            val data = raw.optJSONObject("data") ?: raw
            val requestId = data.optString("requestId").trim()
            if (requestId.isEmpty()) continue
            val id = "join:$requestId"
            if (!seen.add(id)) continue
            val hostname = data.optString("hostname").trim().ifEmpty { "新设备" }
            val sasCode = data.optString("sasCode").trim()
            val os = data.optString("os").trim()
            val arch = data.optString("arch").trim()
            val platformSuffix = if (os.isNotEmpty() || arch.isNotEmpty()) "（$os/$arch）" else ""
            val body = if (sasCode.isNotEmpty()) {
                "请核对 SAS 验证码 $sasCode$platformSuffix"
            } else {
                "有新设备申请加入工作区$platformSuffix"
            }
            out.add(
                LocalNotificationHelper.AttentionPayload(
                    id = id,
                    title = "新设备入域申请 · $hostname",
                    body = body,
                    channelId = LocalNotificationHelper.CHANNEL_DECISIONS_ID,
                    targetJson = targetJson,
                ),
            )
        }
        return out
    }

    private fun formatNotificationBody(taskTitle: String, summary: String, fallback: String): String {
        val combined = when {
            summary.isNotEmpty() && taskTitle.isNotEmpty() && !summary.startsWith(taskTitle) -> "$taskTitle：$summary"
            summary.isNotEmpty() -> summary
            taskTitle.isNotEmpty() -> taskTitle
            else -> fallback
        }
        return if (combined.length <= 160) combined else "${combined.substring(0, 159)}…"
    }
}
