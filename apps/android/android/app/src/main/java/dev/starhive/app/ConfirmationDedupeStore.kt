package dev.starhive.app

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * User-configurable notification and background sync preferences persisted locally on Android.
 */
data class NotificationSettings(
    val backgroundSyncEnabled: Boolean = false,
    val confirmationsEnabled: Boolean = true,
    val decisionsEnabled: Boolean = true,
    val repliesEnabled: Boolean = true,
) {
    fun toJson(
        permissionGranted: Boolean = false,
        batteryOptimizationIgnored: Boolean = false,
        serviceRunning: Boolean = false,
    ): JSONObject = JSONObject()
        .put("backgroundSyncEnabled", backgroundSyncEnabled)
        .put("confirmationsEnabled", confirmationsEnabled)
        .put("decisionsEnabled", decisionsEnabled)
        .put("repliesEnabled", repliesEnabled)
        .put("permissionGranted", permissionGranted)
        .put("batteryOptimizationIgnored", batteryOptimizationIgnored)
        .put("serviceRunning", serviceRunning)
}

/**
 * Shared persistent deduplication, active-notification tracking, and notification preference store
 * used by both foreground WebView bridge and background `NotificationSyncService`.
 *
 * Pure JVM-testable when constructed with a [File] directly.
 */
class ConfirmationDedupeStore(private val stateFile: File) {
    constructor(context: Context) : this(
        File(File(context.filesDir, "workspace").apply { mkdirs() }, STATE_FILE_NAME),
    )

    data class ReconcileResult<T>(
        val toNotify: List<T>,
        val toCancel: List<String>,
    )

    companion object {
        private const val STATE_FILE_NAME = "notification-state.json"
        private const val STATE_VERSION = 1
        internal const val MAX_SEEN_KEYS = 200
        internal const val MAX_ACTIVE_POSTED_IDS = 100

        /**
         * Stateful notification IDs (without a per-round sequence number) that should be removed
         * from `seenKeys` once resolved or explicitly cancelled so a subsequent occurrence on the
         * same bot/chat notifies again.
         */
        internal fun isRecurrentStatefulKey(key: String): Boolean =
            key.startsWith("chat:") ||
                key.startsWith("host_att:") ||
                key.startsWith("plan_approval:") ||
                key.contains(":batch:")

        internal fun isDeviceChatKey(key: String): Boolean =
            key.startsWith("chat:")

        /**
         * Parses `reply:<botId>:<seq>` (supporting colons inside `<botId>`, e.g. `bot:starhive`).
         */
        internal fun parseReplyKey(key: String): Pair<String, Int>? {
            if (!key.startsWith("reply:")) return null
            val lastColon = key.lastIndexOf(':')
            if (lastColon <= "reply:".length) return null
            val botId = key.substring("reply:".length, lastColon).trim()
            val seq = key.substring(lastColon + 1).toIntOrNull() ?: return null
            if (botId.isEmpty() || seq <= 0) return null
            return botId to seq
        }

        /**
         * One-shot event notifications that are not part of the state-board active set and must
         * not be auto-cancelled during periodic state reconciliation.
         */
        internal fun isEphemeralEventKey(key: String): Boolean =
            key.startsWith("reply:") || key.startsWith("test:")
    }

    private val lock = Any()
    private val seenKeys = LinkedHashSet<String>()
    private val activePostedIds = LinkedHashSet<String>()
    private val lastReplySeqByBot = LinkedHashMap<String, Int>()
    private var settings = NotificationSettings()
    private var baselineInitialized = false
    private var replyBaselineInitialized = false
    private var lastReconciledAtMs = 0L
    private var backgroundSyncAutoEnabledOnce = false
    private var permissionPromptedOnce = false
    private var loaded = false

    fun getSettings(): NotificationSettings = synchronized(lock) {
        ensureLoadedLocked()
        settings
    }

    fun isBaselineInitialized(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        baselineInitialized
    }

    fun isReplyBaselineInitialized(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        replyBaselineInitialized
    }

    fun getLastReplySeq(botId: String): Int = synchronized(lock) {
        ensureLoadedLocked()
        lastReplySeqByBot[botId.trim()] ?: 0
    }

    fun recordReplySeq(botId: String, seq: Int) = synchronized(lock) {
        ensureLoadedLocked()
        val clean = botId.trim()
        if (clean.isEmpty() || seq <= 0) return
        val prev = lastReplySeqByBot[clean] ?: 0
        if (seq > prev) {
            lastReplySeqByBot[clean] = seq
            trimReplySeqLocked()
            persistLocked()
        }
    }

    fun seedReplyBaseline(seqByBot: Map<String, Int>) = synchronized(lock) {
        ensureLoadedLocked()
        var dirty = false
        for ((rawBotId, seq) in seqByBot.entries) {
            val botId = rawBotId.trim()
            if (botId.isEmpty() || seq < 0) continue
            val prev = lastReplySeqByBot[botId]
            if (prev == null || seq > prev) {
                lastReplySeqByBot[botId] = seq
                dirty = true
            }
            if (seq > 0) {
                val replyKey = NotificationAttentionParser.buildReplyNotificationId(botId, seq)
                if (seenKeys.add(replyKey)) dirty = true
            }
        }
        if (!replyBaselineInitialized) {
            replyBaselineInitialized = true
            dirty = true
        }
        if (dirty) {
            trimLocked(seenKeys, MAX_SEEN_KEYS)
            trimReplySeqLocked()
            persistLocked()
        }
    }

    fun lastReconciledAtMs(): Long = synchronized(lock) {
        ensureLoadedLocked()
        lastReconciledAtMs
    }

    fun markBaselineInitialized(nowMs: Long = System.currentTimeMillis()) = synchronized(lock) {
        ensureLoadedLocked()
        if (!baselineInitialized || !replyBaselineInitialized || nowMs > lastReconciledAtMs) {
            baselineInitialized = true
            replyBaselineInitialized = true
            if (nowMs > lastReconciledAtMs) lastReconciledAtMs = nowMs
            persistLocked()
        }
    }

    fun hasAutoEnabledBackgroundSync(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        backgroundSyncAutoEnabledOnce
    }

    fun hasPromptedNotificationPermission(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        permissionPromptedOnce
    }

    fun markNotificationPermissionPrompted() = synchronized(lock) {
        ensureLoadedLocked()
        if (!permissionPromptedOnce) {
            permissionPromptedOnce = true
            persistLocked()
        }
    }

    /**
     * Automatically enables `backgroundSyncEnabled = true` once upon the user's first
     * notification permission grant. Subsequent calls are no-ops so an explicit user opt-out
     * is always respected.
     */
    fun autoEnableBackgroundSyncIfFirstGrant(): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        if (backgroundSyncAutoEnabledOnce) return false
        backgroundSyncAutoEnabledOnce = true
        if (!settings.backgroundSyncEnabled) {
            settings = settings.copy(backgroundSyncEnabled = true)
        }
        persistLocked()
        true
    }

    fun updateSettings(
        backgroundSyncEnabled: Boolean? = null,
        confirmationsEnabled: Boolean? = null,
        decisionsEnabled: Boolean? = null,
        repliesEnabled: Boolean? = null,
    ): NotificationSettings = synchronized(lock) {
        ensureLoadedLocked()
        val next = settings.copy(
            backgroundSyncEnabled = backgroundSyncEnabled ?: settings.backgroundSyncEnabled,
            confirmationsEnabled = confirmationsEnabled ?: settings.confirmationsEnabled,
            decisionsEnabled = decisionsEnabled ?: settings.decisionsEnabled,
            repliesEnabled = repliesEnabled ?: settings.repliesEnabled,
        )
        var dirty = next != settings
        if (backgroundSyncEnabled != null && !backgroundSyncAutoEnabledOnce) {
            backgroundSyncAutoEnabledOnce = true
            dirty = true
        }
        if (dirty) {
            settings = next
            persistLocked()
        }
        settings
    }

    fun isChannelEnabledByUser(channelId: String): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        when (channelId) {
            LocalNotificationHelper.CHANNEL_CONFIRMATIONS_ID -> settings.confirmationsEnabled
            LocalNotificationHelper.CHANNEL_DECISIONS_ID -> settings.decisionsEnabled
            LocalNotificationHelper.CHANNEL_REPLIES_ID -> settings.repliesEnabled
            LocalNotificationHelper.CHANNEL_URGENT_ID ->
                settings.confirmationsEnabled || settings.decisionsEnabled || settings.repliesEnabled
            else -> true
        }
    }

    fun hasSeen(key: String): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        val clean = key.trim()
        clean.isNotEmpty() && seenKeys.contains(clean)
    }

    /**
     * Atomically records [key] if it has not been notified recently.
     * Returns `true` only the first time [key] is observed.
     */
    fun recordIfNew(key: String): Boolean = synchronized(lock) {
        ensureLoadedLocked()
        val clean = key.trim()
        if (clean.isEmpty() || seenKeys.contains(clean)) return false
        seenKeys.add(clean)
        trimLocked(seenKeys, MAX_SEEN_KEYS)
        persistLocked()
        true
    }

    /** Silently seeds baseline keys without triggering new notifications. */
    fun seedBaseline(activeKeys: Collection<String>) = synchronized(lock) {
        ensureLoadedLocked()
        var dirty = false
        for (raw in activeKeys) {
            val clean = raw.trim()
            if (clean.isNotEmpty() && seenKeys.add(clean)) {
                dirty = true
            }
        }
        if (dirty) {
            trimLocked(seenKeys, MAX_SEEN_KEYS)
            persistLocked()
        }
    }

    /**
     * Records a notification as both seen and actively posted after system notification delivery
     * succeeds. Recording `seenKeys` here (instead of prematurely before foreground checks)
     * prevents foreground/background dedupe deadlocks.
     */
    fun markPosted(id: String) = synchronized(lock) {
        ensureLoadedLocked()
        val clean = id.trim()
        if (clean.isEmpty()) return
        val seenAdded = seenKeys.add(clean)
        val postedAdded = activePostedIds.add(clean)
        var replySeqAdvanced = false
        val parsedReply = parseReplyKey(clean)
        if (parsedReply != null) {
            val (botId, seq) = parsedReply
            val prev = lastReplySeqByBot[botId] ?: 0
            if (seq > prev) {
                lastReplySeqByBot[botId] = seq
                replySeqAdvanced = true
            }
        }
        if (seenAdded || postedAdded || replySeqAdvanced) {
            trimLocked(seenKeys, MAX_SEEN_KEYS)
            trimLocked(activePostedIds, MAX_ACTIVE_POSTED_IDS)
            trimReplySeqLocked()
            persistLocked()
        }
    }

    fun markCancelled(id: String) = synchronized(lock) {
        ensureLoadedLocked()
        val clean = id.trim()
        if (clean.isEmpty()) return
        val removedPosted = activePostedIds.remove(clean)
        val removedSeen = if (isRecurrentStatefulKey(clean)) seenKeys.remove(clean) else false
        if (removedPosted || removedSeen) {
            persistLocked()
        }
    }

    fun snapshotActivePostedIds(): Set<String> = synchronized(lock) {
        ensureLoadedLocked()
        LinkedHashSet(activePostedIds)
    }

    fun snapshotSeenKeys(): Set<String> = synchronized(lock) {
        ensureLoadedLocked()
        LinkedHashSet(seenKeys)
    }

    /**
     * Computes notification IDs that were previously posted and are no longer in [currentActiveKeys],
     * removing them from `activePostedIds` so the caller can cancel them in one pass.
     */
    fun computeCancelledIds(currentActiveKeys: Set<String>): List<String> = synchronized(lock) {
        ensureLoadedLocked()
        val toCancel = ArrayList<String>()
        val iter = activePostedIds.iterator()
        while (iter.hasNext()) {
            val postedId = iter.next()
            if (postedId !in currentActiveKeys) {
                toCancel.add(postedId)
                iter.remove()
            }
        }
        if (toCancel.isNotEmpty()) {
            persistLocked()
        }
        toCancel
    }

    /**
     * Reconciles the latest cluster-wide active item snapshot against seen & posted state:
     * - When [isBaseline] is true (first-ever pairing / post-clear baseline): silently seeds all
     *   active items into `seenKeys`, marks `baselineInitialized = true`, and returns stale
     *   `toCancel` IDs resolved on other devices while disconnected.
     * - When [isBaseline] is false (reconnects & live updates): returns unseen active items in
     *   `toNotify` WITHOUT prematurely writing them into `seenKeys` (callers must call
     *   [markPosted] only after actually posting a notification), and returns resolved IDs in
     *   `toCancel`.
     */
    fun <T> reconcileActiveSet(
        currentActiveItems: List<T>,
        isBaseline: Boolean,
        nowMs: Long = System.currentTimeMillis(),
        preserveDeviceChatKeys: Boolean = false,
        keyOf: (T) -> String,
    ): ReconcileResult<T> = synchronized(lock) {
        ensureLoadedLocked()
        val currentKeys = LinkedHashSet<String>(currentActiveItems.size)
        val toNotify = ArrayList<T>()
        var dirty = false

        for (item in currentActiveItems) {
            val key = keyOf(item).trim()
            if (key.isEmpty()) continue
            currentKeys.add(key)
            if (isBaseline) {
                if (seenKeys.add(key)) dirty = true
            } else if (!seenKeys.contains(key)) {
                toNotify.add(item)
            }
        }

        if (isBaseline && !baselineInitialized) {
            baselineInitialized = true
            dirty = true
        }
        if (nowMs > lastReconciledAtMs) {
            lastReconciledAtMs = nowMs
            dirty = true
        }

        val toCancel = ArrayList<String>()
        val iter = activePostedIds.iterator()
        while (iter.hasNext()) {
            val postedId = iter.next()
            if (isEphemeralEventKey(postedId)) continue
            if (preserveDeviceChatKeys && isDeviceChatKey(postedId)) continue
            if (postedId !in currentKeys) {
                toCancel.add(postedId)
                iter.remove()
                dirty = true
            }
        }

        // Clear resolved stateful keys (`chat:*`, `host_att:*`, `plan_approval:*`, `*:batch:*`)
        // from `seenKeys` so a second approval/CI failure on the same bot/chat notifies again.
        val seenIter = seenKeys.iterator()
        while (seenIter.hasNext()) {
            val seenKey = seenIter.next()
            if (preserveDeviceChatKeys && isDeviceChatKey(seenKey)) continue
            if (isRecurrentStatefulKey(seenKey) && seenKey !in currentKeys) {
                seenIter.remove()
                dirty = true
            }
        }

        if (dirty) {
            trimLocked(seenKeys, MAX_SEEN_KEYS)
            trimLocked(activePostedIds, MAX_ACTIVE_POSTED_IDS)
            persistLocked()
        }
        ReconcileResult(toNotify = toNotify, toCancel = toCancel)
    }

    /** Clears all persisted notification state (used on device revocation / workspace reset). */
    fun clearAll() = synchronized(lock) {
        seenKeys.clear()
        activePostedIds.clear()
        lastReplySeqByBot.clear()
        settings = NotificationSettings()
        baselineInitialized = false
        replyBaselineInitialized = false
        lastReconciledAtMs = 0L
        backgroundSyncAutoEnabledOnce = false
        permissionPromptedOnce = false
        loaded = true
        runCatching { if (stateFile.exists()) stateFile.delete() }
    }

    private fun ensureLoadedLocked() {
        if (loaded) return
        loaded = true
        if (!stateFile.exists()) return
        runCatching {
            val obj = JSONObject(stateFile.readText(Charsets.UTF_8))
            val settingsObj = obj.optJSONObject("settings")
            if (settingsObj != null) {
                settings = NotificationSettings(
                    backgroundSyncEnabled = settingsObj.optBoolean("backgroundSyncEnabled", false),
                    confirmationsEnabled = settingsObj.optBoolean("confirmationsEnabled", true),
                    decisionsEnabled = settingsObj.optBoolean("decisionsEnabled", true),
                    repliesEnabled = settingsObj.optBoolean("repliesEnabled", true),
                )
            }
            baselineInitialized = obj.optBoolean("baselineInitialized", false)
            replyBaselineInitialized = obj.optBoolean("replyBaselineInitialized", false)
            lastReconciledAtMs = obj.optLong("lastReconciledAtMs", 0L).coerceAtLeast(0L)
            backgroundSyncAutoEnabledOnce = obj.optBoolean("backgroundSyncAutoEnabledOnce", false)
            permissionPromptedOnce = obj.optBoolean("permissionPromptedOnce", false)
            val replySeqObj = obj.optJSONObject("lastReplySeqByBot")
            if (replySeqObj != null) {
                val keys = replySeqObj.keys()
                while (keys.hasNext()) {
                    val botId = keys.next().trim()
                    val seq = replySeqObj.optInt(botId, -1)
                    if (botId.isNotEmpty() && seq >= 0) {
                        lastReplySeqByBot[botId] = seq
                    }
                }
                trimReplySeqLocked()
            }
            val seenArr = obj.optJSONArray("seenKeys")
            if (seenArr != null) {
                for (i in 0 until seenArr.length()) {
                    val k = seenArr.optString(i, "").trim()
                    if (k.isNotEmpty()) seenKeys.add(k)
                }
                trimLocked(seenKeys, MAX_SEEN_KEYS)
            }
            val postedArr = obj.optJSONArray("activePostedIds")
            if (postedArr != null) {
                for (i in 0 until postedArr.length()) {
                    val id = postedArr.optString(i, "").trim()
                    if (id.isNotEmpty()) activePostedIds.add(id)
                }
                trimLocked(activePostedIds, MAX_ACTIVE_POSTED_IDS)
            }
        }
    }

    private fun trimLocked(set: LinkedHashSet<String>, maxSize: Int) {
        while (set.size > maxSize) {
            val first = set.iterator().next()
            set.remove(first)
        }
    }

    private fun trimReplySeqLocked() {
        while (lastReplySeqByBot.size > MAX_SEEN_KEYS) {
            val first = lastReplySeqByBot.keys.iterator().next()
            lastReplySeqByBot.remove(first)
        }
    }

    private fun persistLocked() {
        runCatching {
            stateFile.parentFile?.mkdirs()
            val seenArr = JSONArray()
            for (k in seenKeys) seenArr.put(k)
            val postedArr = JSONArray()
            for (id in activePostedIds) postedArr.put(id)
            val replySeqObj = JSONObject()
            for ((botId, seq) in lastReplySeqByBot.entries) replySeqObj.put(botId, seq)
            val root = JSONObject()
                .put("v", STATE_VERSION)
                .put(
                    "settings",
                    JSONObject()
                        .put("backgroundSyncEnabled", settings.backgroundSyncEnabled)
                        .put("confirmationsEnabled", settings.confirmationsEnabled)
                        .put("decisionsEnabled", settings.decisionsEnabled)
                        .put("repliesEnabled", settings.repliesEnabled),
                )
                .put("baselineInitialized", baselineInitialized)
                .put("replyBaselineInitialized", replyBaselineInitialized)
                .put("lastReconciledAtMs", lastReconciledAtMs)
                .put("backgroundSyncAutoEnabledOnce", backgroundSyncAutoEnabledOnce)
                .put("permissionPromptedOnce", permissionPromptedOnce)
                .put("seenKeys", seenArr)
                .put("activePostedIds", postedArr)
                .put("lastReplySeqByBot", replySeqObj)
            val tmp = File(stateFile.parentFile, "${stateFile.name}.tmp")
            tmp.writeText(root.toString(), Charsets.UTF_8)
            if (!tmp.renameTo(stateFile)) {
                stateFile.writeText(root.toString(), Charsets.UTF_8)
                tmp.delete()
            }
        }
    }
}
