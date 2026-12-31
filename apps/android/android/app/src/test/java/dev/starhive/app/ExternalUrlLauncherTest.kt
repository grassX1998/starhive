package dev.starhive.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalUrlLauncherTest {
    @Test
    fun acceptsSafeHttpAndHttpsExternalUrls() {
        assertEquals(
            "https://github.com/grassX1998/starhive/pull/524",
            ExternalUrlLauncher.normalizeExternalUrl(
                "  https://github.com/grassX1998/starhive/pull/524  ",
                localLoopbackPort = 43210,
            ),
        )
        assertEquals(
            "http://example.com/docs?tab=checks#summary",
            ExternalUrlLauncher.normalizeExternalUrl(
                "http://example.com/docs?tab=checks#summary",
                localLoopbackPort = 43210,
            ),
        )
        assertTrue(ExternalUrlLauncher.isSafeExternalUrl("HTTPS://GITHUB.COM/org/repo", 43210))
    }

    @Test
    fun rejectsUnsafeSchemesAndMalformedUrls() {
        val rejected = listOf(
            null,
            "",
            "   ",
            "javascript:alert(1)",
            "JAVASCRIPT:void(0)",
            "file:///etc/passwd",
            "intent://github.com/#Intent;scheme=https;end",
            "content://dev.starhive.app.fileprovider/camera_uploads/a.jpg",
            "data:text/html,<script>alert(1)</script>",
            "blob:http://127.0.0.1:43210/abc",
            "mailto:test@example.com",
            "tel:+123456789",
            "https://",
            "http:///relative",
            "https://github.com/foo\nbar",
            "/relative/path",
        )
        for (url in rejected) {
            assertNull("Expected rejection for: $url", ExternalUrlLauncher.normalizeExternalUrl(url, 43210))
            assertFalse("Expected isSafeExternalUrl=false for: $url", ExternalUrlLauncher.isSafeExternalUrl(url, 43210))
        }
    }

    @Test
    fun rejectsLocalLoopbackProxyAddresses() {
        val loopbackUrls = listOf(
            "http://127.0.0.1:43210/",
            "http://127.0.0.1:43210/api/health",
            "https://127.0.0.1:43210/login",
            "http://127.0.0.2:8080/",
            "http://localhost:18080/chats",
            "http://sub.localhost:8080/",
            "http://[::1]:43210/",
            "http://0.0.0.0:8080/",
        )
        for (url in loopbackUrls) {
            assertNull("Expected loopback rejection for: $url", ExternalUrlLauncher.normalizeExternalUrl(url, 43210))
        }
    }

    @Test
    fun openWithLaunchesNormalizedUrlAndFailsClosedOnError() {
        val launched = mutableListOf<String>()
        assertTrue(
            ExternalUrlLauncher.openWith(" https://github.com/grassX1998/starhive/pull/524 ", 43210) {
                launched.add(it)
            },
        )
        assertEquals(listOf("https://github.com/grassX1998/starhive/pull/524"), launched)

        assertFalse(
            ExternalUrlLauncher.openWith("javascript:alert(1)", 43210) {
                launched.add(it)
            },
        )
        assertEquals(1, launched.size)

        assertFalse(
            ExternalUrlLauncher.openWith("https://github.com/grassX1998/starhive", 43210) {
                throw IllegalStateException("no browser installed")
            },
        )
    }
}
