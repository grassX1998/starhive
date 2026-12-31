package dev.starhive.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure JVM unit tests for [UpstreamSessionStore]:
 * - Per-device singleflight login deduplication under high concurrency;
 * - Cross-component cookie & activeNode sharing between proxy and background sync;
 * - Error propagation without poisoning subsequent retries;
 * - Persisted LastConnectedEndpoint lifecycle and revocation cleanup.
 */
class UpstreamSessionStoreTest {
    @Test
    fun concurrentLoginsForSameDeviceDeduplicateViaSingleflightAndShareCookie() {
        val store = UpstreamSessionStore()
        val loginCalls = AtomicInteger(0)
        val startedLatch = CountDownLatch(1)
        val releaseLatch = CountDownLatch(1)
        val workers = 6
        val pool = Executors.newFixedThreadPool(workers)

        try {
            val futures = (0 until workers).map {
                pool.submit<String> {
                    store.getOrLoginCookie("dev_node_1") {
                        loginCalls.incrementAndGet()
                        startedLatch.countDown()
                        assertTrue(releaseLatch.await(3, TimeUnit.SECONDS))
                        "session-cookie-abc"
                    }
                }
            }

            assertTrue(startedLatch.await(3, TimeUnit.SECONDS))
            // Give sibling threads a moment to join the in-flight singleflight future
            Thread.sleep(60)
            releaseLatch.countDown()

            val results = futures.map { it.get(3, TimeUnit.SECONDS) }
            assertEquals(1, loginCalls.get())
            assertEquals(List(workers) { "session-cookie-abc" }, results)

            // Subsequent calls hit cache without invoking loginAction
            val cached = store.getOrLoginCookie("dev_node_1") {
                loginCalls.incrementAndGet()
                "should-not-run"
            }
            assertEquals("session-cookie-abc", cached)
            assertEquals(1, loginCalls.get())

            // Invalidation forces fresh login
            store.invalidateCookie("dev_node_1")
            assertNull(store.getCachedCookie("dev_node_1"))
            val refreshed = store.getOrLoginCookie("dev_node_1") {
                loginCalls.incrementAndGet()
                "session-cookie-def"
            }
            assertEquals("session-cookie-def", refreshed)
            assertEquals(2, loginCalls.get())
        } finally {
            pool.shutdownNow()
            store.shutdown()
        }
    }

    @Test
    fun loginFailurePropagatesToWaitersAndAllowsSubsequentRetry() {
        val store = UpstreamSessionStore()
        val attempts = AtomicInteger(0)
        val started = CountDownLatch(1)
        val release = CountDownLatch(1)
        val pool = Executors.newFixedThreadPool(3)

        try {
            val futures = (0 until 3).map {
                pool.submit<Throwable?> {
                    try {
                        store.getOrLoginCookie("dev_flaky") {
                            attempts.incrementAndGet()
                            started.countDown()
                            release.await(3, TimeUnit.SECONDS)
                            throw IllegalStateException("upstream_timeout")
                        }
                        null
                    } catch (t: Throwable) {
                        t
                    }
                }
            }
            assertTrue(started.await(3, TimeUnit.SECONDS))
            Thread.sleep(50)
            release.countDown()

            val errors = futures.map { it.get(3, TimeUnit.SECONDS) }
            assertEquals(1, attempts.get())
            assertTrue(errors.all { it is IllegalStateException && it.message == "upstream_timeout" })
            assertNull(store.getCachedCookie("dev_flaky"))

            // Next attempt recovers cleanly
            val recovered = store.getOrLoginCookie("dev_flaky") {
                attempts.incrementAndGet()
                "recovered-cookie"
            }
            assertEquals("recovered-cookie", recovered)
            assertEquals(2, attempts.get())
        } finally {
            pool.shutdownNow()
            store.shutdown()
        }
    }

    @Test
    fun sharesActiveNodePersistsLastEndpointAndClearsOnRevocation() {
        val persisted = AtomicReference<LastConnectedEndpoint?>(null)
        val cleared = AtomicInteger(0)
        val store = UpstreamSessionStore(
            readLastEndpoint = { persisted.get() },
            saveLastEndpoint = { persisted.set(it) },
            clearLastEndpoint = {
                persisted.set(null)
                cleared.incrementAndGet()
            },
        )
        try {
            val pin = "sha256//${"S".repeat(43)}="
            val node = UpstreamNodeEndpoint("dev_home", "HomeMac", "192.168.1.50", 18080, pin, isLan = true)

            store.markActiveNode(node, networkSignature = "wifi:192.168.1.1")
            assertEquals(node, store.getActiveNode())
            assertEquals(
                LastConnectedEndpoint("dev_home", "192.168.1.50", 18080, isLan = true, networkSignature = "wifi:192.168.1.1"),
                store.getLastConnectedEndpoint(),
            )

            // clearActiveNodeIfMatches ignores non-matching deviceId
            store.clearActiveNodeIfMatches("other_device")
            assertEquals(node, store.getActiveNode())
            store.clearActiveNodeIfMatches("dev_home")
            assertNull(store.getActiveNode())

            // Persisted endpoint remains available for cold-start fallback until explicitly wiped
            assertEquals("dev_home", store.getLastConnectedEndpoint()?.deviceId)

            store.getOrLoginCookie("dev_home") { "cookie-1" }
            store.markActiveNode(node, networkSignature = "wifi:192.168.1.1")
            store.clearAll(clearPersistedEndpoint = true)
            assertNull(store.getActiveNode())
            assertNull(store.getCachedCookie("dev_home"))
            assertNull(store.getLastConnectedEndpoint())
            assertEquals(1, cleared.get())
        } finally {
            store.shutdown()
        }
    }
}
