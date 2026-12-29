package dev.starhive.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class FcmWakeupAndFallbackTest {
    @Test
    fun `computeWorkspaceWakeHash matches 16-char lowercase sha256 prefix`() {
        val h1 = FcmPushRegistrar.computeWorkspaceWakeHash("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa")
        val h2 = FcmPushRegistrar.computeWorkspaceWakeHash("ws_aaaaaaaaaaaaaaaaaaaaaaaaaa")
        val h3 = FcmPushRegistrar.computeWorkspaceWakeHash("ws_bbbbbbbbbbbbbbbbbbbbbbbbbb")
        assertEquals(16, h1.length)
        assertTrue(h1.matches(Regex("^[0-9a-f]{16}$")))
        assertEquals(h1, h2)
        assertFalse(h1 == h3)
    }

    @Test
    fun `registrar gracefully degrades with zero crash when GMS is absent`() {
        val healthStates = ArrayList<Boolean>()
        var outcome: FcmPushRegistrar.RegistrationOutcome? = null
        val uploadCalled = AtomicBoolean(false)
        val registrar = FcmPushRegistrar(
            context = null,
            isGmsAvailableProvider = { false },
            isFirebaseConfiguredProvider = { true },
            fetchTokenAsync = { cb -> cb("tok_should_not_be_used") },
        )

        registrar.evaluateAndSync(
            isPaired = true,
            workspaceId = "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            uploadToken = {
                uploadCalled.set(true)
                true
            },
            onHealthChanged = { healthStates.add(it) },
            onComplete = { outcome = it },
        )

        assertEquals(FcmPushRegistrar.RegistrationOutcome.DEGRADED_NO_GMS, outcome)
        assertFalse(uploadCalled.get())
        assertFalse(registrar.isHealthyRegistered())
        assertEquals(listOf(false), healthStates)
        assertEquals(15L, NotificationWatchdogWorker.resolveRepeatIntervalMinutes(registrar.isHealthyRegistered()))
    }

    @Test
    fun `registrar gracefully degrades when google-services json is not configured`() {
        var outcome: FcmPushRegistrar.RegistrationOutcome? = null
        val registrar = FcmPushRegistrar(
            context = null,
            isGmsAvailableProvider = { true },
            isFirebaseConfiguredProvider = { false },
            fetchTokenAsync = { cb -> cb("tok_should_not_be_used") },
        )

        registrar.evaluateAndSync(
            isPaired = true,
            workspaceId = "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            uploadToken = { true },
            onComplete = { outcome = it },
        )

        assertEquals(FcmPushRegistrar.RegistrationOutcome.DEGRADED_NOT_CONFIGURED, outcome)
        assertFalse(registrar.isHealthyRegistered())
        assertEquals(15L, NotificationWatchdogWorker.resolveRepeatIntervalMinutes(false))
    }

    @Test
    fun `registrar uploads token, relaxes WorkManager period to 60m, deduplicates same token, and cleans up atomically`() {
        val uploadCount = AtomicInteger(0)
        val deletedRemote = AtomicBoolean(false)
        val deletedFirebase = AtomicBoolean(false)
        var lastOutcome: FcmPushRegistrar.RegistrationOutcome? = null
        val registrar = FcmPushRegistrar(
            context = null,
            isGmsAvailableProvider = { true },
            isFirebaseConfiguredProvider = { true },
            fetchTokenAsync = { cb -> cb("fcm_valid_token_001") },
            deleteFirebaseToken = { deletedFirebase.set(true) },
        )

        registrar.evaluateAndSync(
            isPaired = true,
            workspaceId = "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            uploadToken = {
                uploadCount.incrementAndGet()
                true
            },
            onComplete = { lastOutcome = it },
        )
        assertEquals(FcmPushRegistrar.RegistrationOutcome.REGISTERED, lastOutcome)
        assertTrue(registrar.isHealthyRegistered())
        assertEquals(1, uploadCount.get())
        assertEquals(60L, NotificationWatchdogWorker.resolveRepeatIntervalMinutes(registrar.isHealthyRegistered()))

        // Re-sync with identical token + workspace skips redundant network upload
        registrar.evaluateAndSync(
            isPaired = true,
            workspaceId = "ws_aaaaaaaaaaaaaaaaaaaaaaaaaa",
            uploadToken = {
                uploadCount.incrementAndGet()
                true
            },
            onComplete = { lastOutcome = it },
        )
        assertEquals(FcmPushRegistrar.RegistrationOutcome.REGISTERED, lastOutcome)
        assertEquals(1, uploadCount.get())

        // Atomic unregister clears healthy state even if remote delete throws
        registrar.performAtomicUnregister(
            deleteRemoteToken = {
                deletedRemote.set(true)
                throw RuntimeException("network unreachable")
            },
        )
        assertTrue(deletedRemote.get())
        assertTrue(deletedFirebase.get())
        assertFalse(registrar.isHealthyRegistered())
        assertEquals(15L, NotificationWatchdogWorker.resolveRepeatIntervalMinutes(registrar.isHealthyRegistered()))
    }

    @Test
    fun `StarhiveFcmService validates workspace hash and enforces 10s debounce window`() {
        val wsId = "ws_cccccccccccccccccccccccccc"
        val wsHash = FcmPushRegistrar.computeWorkspaceWakeHash(wsId)
        val lastAccepted = AtomicLong(0L)

        // 1. Valid wakeup -> PROCEED
        assertEquals(
            StarhiveFcmService.Companion.WakeupDecision.PROCEED,
            StarhiveFcmService.evaluateWakeupMessage(
                data = mapOf("t" to "wake", "ws" to wsHash, "seq" to "1", "ts" to "1700000000000"),
                currentWorkspaceId = wsId,
                isPaired = true,
                backgroundSyncEnabled = true,
                isAppInForeground = false,
                nowElapsedMs = 100_000L,
                lastAcceptedRef = lastAccepted,
            ),
        )

        // 2. Burst within 10s -> DROPPED_DEBOUNCE
        assertEquals(
            StarhiveFcmService.Companion.WakeupDecision.DROPPED_DEBOUNCE,
            StarhiveFcmService.evaluateWakeupMessage(
                data = mapOf("t" to "wake", "ws" to wsHash, "seq" to "2", "ts" to "1700000003000"),
                currentWorkspaceId = wsId,
                isPaired = true,
                backgroundSyncEnabled = true,
                isAppInForeground = false,
                nowElapsedMs = 105_000L,
                lastAcceptedRef = lastAccepted,
            ),
        )

        // 3. After 10s -> PROCEED again
        assertEquals(
            StarhiveFcmService.Companion.WakeupDecision.PROCEED,
            StarhiveFcmService.evaluateWakeupMessage(
                data = mapOf("t" to "wake", "ws" to wsHash, "seq" to "3", "ts" to "1700000012000"),
                currentWorkspaceId = wsId,
                isPaired = true,
                backgroundSyncEnabled = true,
                isAppInForeground = false,
                nowElapsedMs = 110_500L,
                lastAcceptedRef = lastAccepted,
            ),
        )

        // 4. Mismatched workspace hash -> IGNORED_WORKSPACE_MISMATCH
        assertEquals(
            StarhiveFcmService.Companion.WakeupDecision.IGNORED_WORKSPACE_MISMATCH,
            StarhiveFcmService.evaluateWakeupMessage(
                data = mapOf("t" to "wake", "ws" to "0000000000000000", "seq" to "4", "ts" to "1"),
                currentWorkspaceId = wsId,
                isPaired = true,
                backgroundSyncEnabled = true,
                isAppInForeground = false,
                nowElapsedMs = 130_000L,
                lastAcceptedRef = lastAccepted,
            ),
        )

        // 5. Invalid payload -> IGNORED_INVALID_PAYLOAD
        assertEquals(
            StarhiveFcmService.Companion.WakeupDecision.IGNORED_INVALID_PAYLOAD,
            StarhiveFcmService.evaluateWakeupMessage(
                data = mapOf("t" to "other", "ws" to wsHash),
                currentWorkspaceId = wsId,
                isPaired = true,
                backgroundSyncEnabled = true,
                isAppInForeground = false,
                nowElapsedMs = 150_000L,
                lastAcceptedRef = lastAccepted,
            ),
        )

        // 6. Foreground -> IGNORED_FOREGROUND
        assertEquals(
            StarhiveFcmService.Companion.WakeupDecision.IGNORED_FOREGROUND,
            StarhiveFcmService.evaluateWakeupMessage(
                data = mapOf("t" to "wake", "ws" to wsHash),
                currentWorkspaceId = wsId,
                isPaired = true,
                backgroundSyncEnabled = true,
                isAppInForeground = true,
                nowElapsedMs = 170_000L,
                lastAcceptedRef = lastAccepted,
            ),
        )
    }
}
