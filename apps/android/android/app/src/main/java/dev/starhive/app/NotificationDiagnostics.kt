package dev.starhive.app

import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * Process-level runtime diagnostic snapshot for the Android notification sync pipeline.
 * Replaces silent exception swallowing so the Settings diagnostic card can display live
 * connection state, last successful sync timestamp, heartbeat interval, and latest error.
 */
object NotificationDiagnostics {
    const val WS_STATE_CONNECTED = "connected"
    const val WS_STATE_CONNECTING = "connecting"
    const val WS_STATE_DISCONNECTED = "disconnected"
    const val WS_STATE_OFFLINE = "offline"

    private val wsState = AtomicReference(WS_STATE_DISCONNECTED)
    private val activeNodeLabel = AtomicReference<String?>(null)
    private val lastSyncAtMs = AtomicLong(0L)
    private val lastError = AtomicReference<String?>(null)
    private val lastErrorAtMs = AtomicLong(0L)
    private val bgPingIntervalSec = AtomicLong(CryptoUtils.WS_PING_INTERVAL_BG_SEC)
    private val fcmStatus = AtomicReference<String?>(null)
    private val fcmLastError = AtomicReference<String?>(null)
    private val fcmLastRegisteredAtMs = AtomicLong(0L)
    private val fcmLastWakeAtMs = AtomicLong(0L)
    private val fcmLastWakeOutcome = AtomicReference<String?>(null)

    fun markConnecting(pingIntervalSec: Long = bgPingIntervalSec.get()) {
        wsState.set(WS_STATE_CONNECTING)
        bgPingIntervalSec.set(pingIntervalSec)
    }

    fun markConnected(
        nodeLabel: String?,
        pingIntervalSec: Long,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        wsState.set(WS_STATE_CONNECTED)
        activeNodeLabel.set(nodeLabel?.trim()?.takeIf { it.isNotEmpty() })
        bgPingIntervalSec.set(pingIntervalSec)
        lastSyncAtMs.set(nowMs)
        lastError.set(null)
        lastErrorAtMs.set(0L)
    }

    fun markSynced(nowMs: Long = System.currentTimeMillis()) {
        if (nowMs > lastSyncAtMs.get()) {
            lastSyncAtMs.set(nowMs)
        }
    }

    fun markDisconnected(error: String? = null, nowMs: Long = System.currentTimeMillis()) {
        wsState.set(WS_STATE_DISCONNECTED)
        val cleanErr = sanitizeError(error)
        if (cleanErr != null) {
            lastError.set(cleanErr)
            lastErrorAtMs.set(nowMs)
        }
    }

    fun markOffline() {
        wsState.set(WS_STATE_OFFLINE)
    }

    fun recordError(error: String?, nowMs: Long = System.currentTimeMillis()) {
        val cleanErr = sanitizeError(error) ?: return
        lastError.set(cleanErr)
        lastErrorAtMs.set(nowMs)
    }

    fun updateFcmRegistration(
        status: String,
        lastError: String? = null,
        lastRegisteredAtMs: Long = 0L,
    ) {
        fcmStatus.set(status.trim().takeIf { it.isNotEmpty() })
        fcmLastError.set(sanitizeError(lastError))
        if (lastRegisteredAtMs > 0L) {
            fcmLastRegisteredAtMs.set(lastRegisteredAtMs)
        } else if (status == "unpaired") {
            fcmLastRegisteredAtMs.set(0L)
        }
    }

    fun recordFcmWake(
        outcome: String,
        nowMs: Long = System.currentTimeMillis(),
    ) {
        fcmLastWakeOutcome.set(sanitizeError(outcome))
        if (nowMs > 0L) {
            fcmLastWakeAtMs.set(nowMs)
        }
    }

    fun getWsState(): String = wsState.get()

    fun getActiveNodeLabel(): String? = activeNodeLabel.get()

    fun getLastSyncAtMs(): Long = lastSyncAtMs.get()

    fun getLastError(): String? = lastError.get()

    fun getLastErrorAtMs(): Long = lastErrorAtMs.get()

    fun getBgPingIntervalSec(): Long = bgPingIntervalSec.get()

    fun getFcmStatus(): String? = fcmStatus.get()

    fun getFcmLastError(): String? = fcmLastError.get()

    fun getFcmLastRegisteredAtMs(): Long = fcmLastRegisteredAtMs.get()

    fun getFcmLastWakeAtMs(): Long = fcmLastWakeAtMs.get()

    fun getFcmLastWakeOutcome(): String? = fcmLastWakeOutcome.get()

    fun reset() {
        wsState.set(WS_STATE_DISCONNECTED)
        activeNodeLabel.set(null)
        lastSyncAtMs.set(0L)
        lastError.set(null)
        lastErrorAtMs.set(0L)
        bgPingIntervalSec.set(CryptoUtils.WS_PING_INTERVAL_BG_SEC)
        fcmStatus.set(null)
        fcmLastError.set(null)
        fcmLastRegisteredAtMs.set(0L)
        fcmLastWakeAtMs.set(0L)
        fcmLastWakeOutcome.set(null)
    }

    internal fun sanitizeError(raw: String?): String? {
        val clean = raw?.replace('\n', ' ')?.replace('\r', ' ')?.trim().orEmpty()
        if (clean.isEmpty()) return null
        return if (clean.length <= 140) clean else "${clean.substring(0, 139)}…"
    }

    internal fun summarizeException(t: Throwable): String {
        val name = t.javaClass.simpleName.ifEmpty { "Error" }
        val msg = sanitizeError(t.message)
        return if (msg != null) "$name: $msg" else name
    }

    fun appendToJson(
        target: JSONObject,
        fallbackLastSyncAtMs: Long = 0L,
        wakeupChannelMode: String = "local_live",
        fcmStatusFallback: String? = null,
        fcmLastErrorFallback: String? = null,
        fcmLastRegisteredAtMsFallback: Long = 0L,
    ): JSONObject {
        val effectiveSyncAt = maxOf(lastSyncAtMs.get(), fallbackLastSyncAtMs)
        target.put("wsState", wsState.get())
        activeNodeLabel.get()?.let { target.put("activeNodeLabel", it) }
        target.put("lastSyncAtMs", effectiveSyncAt)
        lastError.get()?.let { target.put("lastError", it) }
        val errAt = lastErrorAtMs.get()
        if (errAt > 0L) target.put("lastErrorAtMs", errAt)
        target.put("wakeupChannelMode", wakeupChannelMode)
        target.put("bgPingIntervalSec", bgPingIntervalSec.get())
        val effectiveFcmStatus = fcmStatus.get() ?: fcmStatusFallback
        if (!effectiveFcmStatus.isNullOrBlank()) {
            target.put("fcmStatus", effectiveFcmStatus)
        }
        val effectiveFcmError = fcmLastError.get() ?: sanitizeError(fcmLastErrorFallback)
        if (!effectiveFcmError.isNullOrBlank()) {
            target.put("fcmLastError", effectiveFcmError)
        }
        val effectiveFcmRegAt = maxOf(fcmLastRegisteredAtMs.get(), fcmLastRegisteredAtMsFallback)
        if (effectiveFcmRegAt > 0L) {
            target.put("fcmLastRegisteredAtMs", effectiveFcmRegAt)
        }
        val wakeAt = fcmLastWakeAtMs.get()
        if (wakeAt > 0L) {
            target.put("fcmLastWakeAtMs", wakeAt)
        }
        fcmLastWakeOutcome.get()?.let { target.put("fcmLastWakeOutcome", it) }
        return target
    }
}
