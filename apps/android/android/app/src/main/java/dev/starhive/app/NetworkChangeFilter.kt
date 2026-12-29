package dev.starhive.app

/**
 * Filters noisy Android `ConnectivityManager.NetworkCallback` events (such as Wi-Fi RSSI or
 * 5G/LTE bandwidth estimate churn) so Go `tsnet` is only notified when the active network ID,
 * substantive transport set (Wi-Fi / Cellular / VPN / Ethernet), or LinkProperties signature
 * genuinely changes.
 *
 * Also suppresses `tsnet` wakeups completely when the app is in background AND `tsnet` is not running.
 */
internal class NetworkChangeFilter {
    companion object {
        // Mirrors android.net.NetworkCapabilities.TRANSPORT_* constants for pure JVM testing.
        internal const val TRANSPORT_CELLULAR = 0
        internal const val TRANSPORT_WIFI = 1
        internal const val TRANSPORT_ETHERNET = 3
        internal const val TRANSPORT_VPN = 4

        internal val SUBSTANTIVE_TRANSPORTS = setOf(
            TRANSPORT_CELLULAR,
            TRANSPORT_WIFI,
            TRANSPORT_ETHERNET,
            TRANSPORT_VPN,
        )
    }

    internal data class Decision(
        val shouldNotifyTsnet: Boolean,
        val recordNetworkChange: Boolean,
        val wakeOfflineListeners: Boolean = false,
    )

    private val lock = Any()
    private var lastNetworkId: String? = null
    private var lastTransports: Set<Int>? = null
    private var lastLinkSignature: String? = null
    private var lastValidated: Boolean = false

    fun onAvailable(
        networkId: String,
        transports: Set<Int>?,
        linkSignature: String?,
        validated: Boolean,
        isAppInForeground: Boolean,
        isTsnetRunning: Boolean,
    ): Decision = synchronized(lock) {
        val normalizedTransports = transports?.intersect(SUBSTANTIVE_TRANSPORTS)
        lastNetworkId = networkId
        if (normalizedTransports != null) {
            lastTransports = normalizedTransports
        }
        if (linkSignature != null) {
            lastLinkSignature = linkSignature
        }
        lastValidated = validated
        val allowTsnet = isAppInForeground || isTsnetRunning
        Decision(
            shouldNotifyTsnet = allowTsnet,
            recordNetworkChange = true,
            wakeOfflineListeners = true,
        )
    }

    fun onLost(
        networkId: String,
        isAppInForeground: Boolean,
        isTsnetRunning: Boolean,
    ): Decision = synchronized(lock) {
        if (lastNetworkId == null || lastNetworkId == networkId) {
            lastNetworkId = null
            lastTransports = null
            lastLinkSignature = null
            lastValidated = false
        }
        val allowTsnet = isAppInForeground || isTsnetRunning
        Decision(
            shouldNotifyTsnet = allowTsnet,
            recordNetworkChange = true,
            wakeOfflineListeners = false,
        )
    }

    fun onCapabilitiesChanged(
        networkId: String,
        transports: Set<Int>,
        validated: Boolean,
        isAppInForeground: Boolean,
        isTsnetRunning: Boolean,
    ): Decision = synchronized(lock) {
        val normalized = transports.intersect(SUBSTANTIVE_TRANSPORTS)
        val networkChanged = lastNetworkId != networkId
        val transportsChanged = lastTransports != null && lastTransports != normalized
        val becameValidated = validated && !lastValidated

        lastNetworkId = networkId
        lastTransports = normalized
        lastValidated = validated

        val substantiveChange = networkChanged || transportsChanged
        val allowTsnet = isAppInForeground || isTsnetRunning
        Decision(
            shouldNotifyTsnet = substantiveChange && allowTsnet,
            recordNetworkChange = substantiveChange,
            wakeOfflineListeners = becameValidated,
        )
    }

    fun onLinkPropertiesChanged(
        networkId: String,
        linkSignature: String?,
        isAppInForeground: Boolean,
        isTsnetRunning: Boolean,
    ): Decision = synchronized(lock) {
        val networkChanged = lastNetworkId != networkId
        val linkChanged = linkSignature != null && lastLinkSignature != linkSignature
        lastNetworkId = networkId
        if (linkSignature != null) {
            lastLinkSignature = linkSignature
        }
        val substantiveChange = networkChanged || linkChanged
        val allowTsnet = isAppInForeground || isTsnetRunning
        Decision(
            shouldNotifyTsnet = substantiveChange && allowTsnet,
            recordNetworkChange = substantiveChange,
            wakeOfflineListeners = false,
        )
    }
}
