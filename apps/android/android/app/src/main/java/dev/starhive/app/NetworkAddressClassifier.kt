package dev.starhive.app

import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Pure Kotlin network address classification & route selection helper (zero Android dependencies).
 *
 * Ensures Tailnet addresses (`100.64.0.0/10`, `::ffff:100.64.0.0/10`, `fd7a:115c:a1e0::/48`) are
 * never treated as direct LAN endpoints even when advertised in legacy Broker `lanIps` / hints.
 */
object NetworkAddressClassifier {
    const val LAN_PROBE_TIMEOUT_MS = 1_400L
    private val IPV6_LINK_LOCAL_PREFIX = Regex("^fe[89ab][0-9a-f]:")

    fun normalizeHost(raw: String): String =
        raw.trim()
            .removePrefix("[")
            .removeSuffix("]")
            .substringBefore('%')
            .lowercase()

    private fun parseIpv4Octets(normalized: String): IntArray? {
        val ipv4 = when {
            normalized.startsWith("::ffff:") -> normalized.removePrefix("::ffff:")
            normalized.startsWith("0:0:0:0:0:ffff:") -> normalized.removePrefix("0:0:0:0:0:ffff:")
            else -> normalized
        }
        val parts = ipv4.split('.')
        if (parts.size != 4) return null
        val out = IntArray(4)
        for (i in 0 until 4) {
            val seg = parts[i]
            if (seg.isEmpty() || seg.length > 3 || !seg.all { it in '0'..'9' }) return null
            val value = seg.toIntOrNull() ?: return null
            if (value !in 0..255) return null
            out[i] = value
        }
        return out
    }

    fun isTailnetIp(raw: String): Boolean {
        val normalized = normalizeHost(raw)
        if (normalized.isEmpty()) return false
        val octets = parseIpv4Octets(normalized)
        if (octets != null) {
            return octets[0] == 100 && octets[1] in 64..127
        }
        return normalized.startsWith("fd7a:115c:a1e0:")
    }

    fun isLinkLocalIp(raw: String): Boolean {
        val normalized = normalizeHost(raw)
        if (normalized.isEmpty()) return false
        val octets = parseIpv4Octets(normalized)
        if (octets != null) {
            return octets[0] == 169 && octets[1] == 254
        }
        return IPV6_LINK_LOCAL_PREFIX.containsMatchIn(normalized)
    }

    fun isLoopbackOrUnspecified(raw: String): Boolean {
        val normalized = normalizeHost(raw)
        if (normalized.isEmpty()) return true
        if (normalized == "localhost" ||
            normalized == "::1" ||
            normalized == "0:0:0:0:0:0:0:1" ||
            normalized == "0.0.0.0" ||
            normalized == "::" ||
            normalized == "0:0:0:0:0:0:0:0"
        ) {
            return true
        }
        val octets = parseIpv4Octets(normalized)
        return octets != null && octets[0] == 127
    }

    fun isEffectiveLanHost(host: String, declaredIsLan: Boolean): Boolean =
        declaredIsLan && !isTailnetIp(host)

    fun shouldUseEmbeddedTsnetRoute(
        node: UpstreamNodeEndpoint,
        hasEmbeddedTsnetProxy: Boolean,
    ): Boolean {
        if (isEffectiveLanHost(node.host, node.isLan)) return false
        return hasEmbeddedTsnetProxy
    }

    internal fun defaultTcpProbe(host: String, port: Int, timeoutMs: Int): Boolean {
        return runCatching {
            Socket().use { socket ->
                socket.connect(InetSocketAddress(host, port), timeoutMs.coerceAtLeast(100))
            }
            true
        }.getOrDefault(false)
    }

    /**
     * Concurrently probes cached effective-LAN nodes within [timeoutMs] (<1.5s default) and
     * returns the first reachable node so callers can bypass starting embedded Go `tsnet`.
     */
    fun probeReachableLanNode(
        nodes: List<UpstreamNodeEndpoint>,
        timeoutMs: Long = LAN_PROBE_TIMEOUT_MS,
        prober: (host: String, port: Int, timeoutMs: Int) -> Boolean = ::defaultTcpProbe,
    ): UpstreamNodeEndpoint? {
        val lanNodes = nodes.filter { isEffectiveLanHost(it.host, it.isLan) }
        if (lanNodes.isEmpty()) return null
        val boundedTimeoutMs = timeoutMs.coerceIn(100L, 5_000L)
        if (lanNodes.size == 1) {
            val single = lanNodes[0]
            return if (runCatching { prober(single.host, single.webPort, boundedTimeoutMs.toInt()) }.getOrDefault(false)) {
                single
            } else {
                null
            }
        }
        val winner = AtomicReference<UpstreamNodeEndpoint?>(null)
        val firstDone = CountDownLatch(1)
        val allDone = CountDownLatch(lanNodes.size)
        val pool = Executors.newFixedThreadPool(lanNodes.size.coerceAtMost(4)) { r ->
            Thread(r, "starhive-lan-probe").apply { isDaemon = true }
        }
        try {
            for (node in lanNodes) {
                pool.execute {
                    try {
                        if (winner.get() != null) return@execute
                        val ok = runCatching {
                            prober(node.host, node.webPort, boundedTimeoutMs.toInt())
                        }.getOrDefault(false)
                        if (ok && winner.compareAndSet(null, node)) {
                            firstDone.countDown()
                        }
                    } finally {
                        allDone.countDown()
                        if (allDone.count == 0L) {
                            firstDone.countDown()
                        }
                    }
                }
            }
            firstDone.await(boundedTimeoutMs + 100L, TimeUnit.MILLISECONDS)
            return winner.get()
        } finally {
            pool.shutdownNow()
        }
    }
}
