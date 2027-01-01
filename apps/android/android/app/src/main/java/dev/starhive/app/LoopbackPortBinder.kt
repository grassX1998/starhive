package dev.starhive.app

import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.ServerSocket

/**
 * Deterministic `127.0.0.1` loopback port binder for [LocalProxyServer] so Android WebView
 * keeps a stable `http://127.0.0.1:<port>` Origin across cold restarts (preserving IndexedDB
 * and localStorage persistence).
 *
 * Strategy:
 * 1. Always prefer [PREFERRED_LOOPBACK_PORT] (`47821`).
 * 2. On port conflict, try any previously persisted fallback port in `47822..47830` first,
 *    then probe the remaining ports in `47822..47830` in ascending order and persist the bound port.
 * 3. Finally fall back to ephemeral port `0` if every port in the fixed range is occupied.
 */
object LoopbackPortBinder {
    const val PREFERRED_LOOPBACK_PORT = 47821
    const val FALLBACK_PORT_START = 47822
    const val FALLBACK_PORT_END = 47830
    internal const val PORT_STATE_FILE_NAME = "loopback-port.txt"

    internal fun isStableRangePort(port: Int): Boolean =
        port in PREFERRED_LOOPBACK_PORT..FALLBACK_PORT_END

    internal fun buildCandidatePorts(persistedPort: Int?): List<Int> {
        val candidates = LinkedHashSet<Int>()
        candidates.add(PREFERRED_LOOPBACK_PORT)
        if (persistedPort != null && persistedPort in FALLBACK_PORT_START..FALLBACK_PORT_END) {
            candidates.add(persistedPort)
        }
        for (p in FALLBACK_PORT_START..FALLBACK_PORT_END) {
            candidates.add(p)
        }
        candidates.add(0)
        return candidates.toList()
    }

    internal fun readPersistedPort(portFile: File?): Int? {
        if (portFile == null || !portFile.exists()) return null
        return runCatching {
            val parsed = portFile.readText(Charsets.UTF_8).trim().toIntOrNull()
            if (parsed != null && isStableRangePort(parsed)) parsed else null
        }.getOrNull()
    }

    internal fun persistPort(portFile: File?, port: Int) {
        if (portFile == null || !isStableRangePort(port)) return
        runCatching {
            portFile.parentFile?.mkdirs()
            val tmp = File(portFile.parentFile, "${portFile.name}.tmp")
            tmp.writeText(port.toString(), Charsets.UTF_8)
            if (!tmp.renameTo(portFile)) {
                portFile.writeText(port.toString(), Charsets.UTF_8)
                tmp.delete()
            }
        }
    }

    internal fun bindLoopbackSocket(
        portFile: File? = null,
        socketFactory: (Int) -> ServerSocket = { port ->
            ServerSocket(port, 50, InetAddress.getByName("127.0.0.1"))
        },
    ): ServerSocket {
        val persisted = readPersistedPort(portFile)
        val candidates = buildCandidatePorts(persisted)
        var lastError: IOException? = null
        for (candidate in candidates) {
            try {
                val ss = socketFactory(candidate)
                if (isStableRangePort(ss.localPort)) {
                    persistPort(portFile, ss.localPort)
                }
                return ss
            } catch (e: IOException) {
                lastError = e
            }
        }
        throw lastError ?: IOException("unable to bind 127.0.0.1 loopback server socket")
    }
}
