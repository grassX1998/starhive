package dev.starhive.app

import android.app.Application
import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Build
import android.os.SystemClock
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

/**
 * Process-level Application singleton hosting long-lived Starhive Android infrastructure:
 * - [IdentityVault]: hardware-backed Ed25519/X25519 identity & workspace snapshot storage;
 * - [TsnetController]: embedded userspace Go `tsnet` engine surviving `MainActivity` backgrounding;
 * - [ConfirmationDedupeStore]: shared persistent dedupe & notification preference state;
 * - Process-wide `ConnectivityManager.NetworkCallback` for seamless Wi-Fi / 5G roaming.
 */
class StarhiveApplication : Application() {
    companion object {
        fun from(context: Context): StarhiveApplication {
            return context.applicationContext as StarhiveApplication
        }
    }

    lateinit var vault: IdentityVault
        private set

    lateinit var tsnetController: TsnetController
        private set

    lateinit var dedupeStore: ConfirmationDedupeStore
        private set

    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private val networkChangeFilter = NetworkChangeFilter()
    private val foregroundActivities = AtomicInteger(0)
    private val lastNetworkChangeElapsedMs = AtomicLong(0L)
    private val networkAvailableListeners = CopyOnWriteArraySet<() -> Unit>()

    override fun onCreate() {
        super.onCreate()
        vault = IdentityVault(applicationContext)
        dedupeStore = ConfirmationDedupeStore(applicationContext)
        tsnetController = TsnetController(vault, applicationContext)
        tsnetController.setNetworkInterfacesProvider {
            collectActiveNetworkInterfacesJson(getSystemService(ConnectivityManager::class.java))
        }
        registerNetworkRoamingCallback()
        if (vault.isPaired()) {
            tsnetController.ensureStartedFromVaultAsync()
        }
    }

    fun isAppInForeground(): Boolean = foregroundActivities.get() > 0

    fun onActivityStarted() {
        foregroundActivities.incrementAndGet()
    }

    fun onActivityStopped() {
        val next = foregroundActivities.decrementAndGet()
        if (next < 0) foregroundActivities.set(0)
    }

    fun hasNetworkChangedSince(elapsedMs: Long): Boolean {
        val last = lastNetworkChangeElapsedMs.get()
        return last > 0L && last >= elapsedMs
    }

    fun addNetworkAvailableListener(listener: () -> Unit) {
        networkAvailableListeners.add(listener)
    }

    fun removeNetworkAvailableListener(listener: () -> Unit) {
        networkAvailableListeners.remove(listener)
    }

    private fun collectActiveNetworkInterfacesJson(
        cm: ConnectivityManager?,
        network: Network? = null,
        linkProperties: LinkProperties? = null,
    ): String? {
        val lp = linkProperties ?: runCatching {
            val target = network ?: cm?.activeNetwork ?: return@runCatching null
            cm?.getLinkProperties(target)
        }.getOrNull() ?: return null

        val addrs = lp.linkAddresses.mapNotNull { la ->
            val hostAddr = la.address?.hostAddress?.substringBefore('%')?.trim()
            if (hostAddr.isNullOrEmpty()) null else "$hostAddr/${la.prefixLength}"
        }
        val defaultGateway = lp.routes
            .firstOrNull { it.isDefaultRoute && it.hasGateway() }
            ?.gateway
            ?.hostAddress
            ?.substringBefore('%')
            ?.trim()
        val mtu = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) lp.mtu else 1500
        return TsnetController.buildInterfacesJsonFromLinkProperties(
            ifName = lp.interfaceName,
            mtu = mtu,
            linkAddresses = addrs,
            defaultGateway = defaultGateway,
        )
    }

    private fun extractSubstantiveTransports(caps: NetworkCapabilities?): Set<Int>? {
        if (caps == null) return null
        val transports = LinkedHashSet<Int>()
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) {
            transports.add(NetworkChangeFilter.TRANSPORT_CELLULAR)
        }
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)) {
            transports.add(NetworkChangeFilter.TRANSPORT_WIFI)
        }
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) {
            transports.add(NetworkChangeFilter.TRANSPORT_ETHERNET)
        }
        if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
            transports.add(NetworkChangeFilter.TRANSPORT_VPN)
        }
        return transports
    }

    private fun isValidatedCapabilities(caps: NetworkCapabilities?): Boolean {
        if (caps == null) return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }

    private fun notifyNetworkAvailableListeners() {
        for (listener in networkAvailableListeners) {
            runCatching { listener() }
        }
    }

    private fun registerNetworkRoamingCallback() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        collectActiveNetworkInterfacesJson(cm)?.let { tsnetController.updateNetworkInterfaces(it) }
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                val fg = isAppInForeground()
                val tsnetRunning = tsnetController.isRunning()
                val caps = runCatching { cm.getNetworkCapabilities(network) }.getOrNull()
                val linkSig = if (fg || tsnetRunning) {
                    collectActiveNetworkInterfacesJson(cm, network = network)
                } else {
                    null
                }
                val decision = networkChangeFilter.onAvailable(
                    networkId = network.toString(),
                    transports = extractSubstantiveTransports(caps),
                    linkSignature = linkSig,
                    validated = isValidatedCapabilities(caps),
                    isAppInForeground = fg,
                    isTsnetRunning = tsnetRunning,
                )
                if (decision.recordNetworkChange) {
                    lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                }
                if (decision.shouldNotifyTsnet) {
                    tsnetController.notifyNetworkChanged(linkSig)
                }
                if (decision.wakeOfflineListeners) {
                    notifyNetworkAvailableListeners()
                }
            }

            override fun onLost(network: Network) {
                val fg = isAppInForeground()
                val tsnetRunning = tsnetController.isRunning()
                val decision = networkChangeFilter.onLost(
                    networkId = network.toString(),
                    isAppInForeground = fg,
                    isTsnetRunning = tsnetRunning,
                )
                if (decision.recordNetworkChange) {
                    lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                }
                if (decision.shouldNotifyTsnet) {
                    tsnetController.notifyNetworkChanged("[]")
                }
            }

            override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                val fg = isAppInForeground()
                val tsnetRunning = tsnetController.isRunning()
                if (!fg && !tsnetRunning) return
                val linkSig = collectActiveNetworkInterfacesJson(
                    cm,
                    network = network,
                    linkProperties = linkProperties,
                )
                val decision = networkChangeFilter.onLinkPropertiesChanged(
                    networkId = network.toString(),
                    linkSignature = linkSig,
                    isAppInForeground = fg,
                    isTsnetRunning = tsnetRunning,
                )
                if (decision.recordNetworkChange) {
                    lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                }
                if (decision.shouldNotifyTsnet) {
                    tsnetController.notifyNetworkChanged(linkSig)
                }
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                val fg = isAppInForeground()
                val tsnetRunning = tsnetController.isRunning()
                val decision = networkChangeFilter.onCapabilitiesChanged(
                    networkId = network.toString(),
                    transports = extractSubstantiveTransports(networkCapabilities) ?: emptySet(),
                    validated = isValidatedCapabilities(networkCapabilities),
                    isAppInForeground = fg,
                    isTsnetRunning = tsnetRunning,
                )
                if (decision.recordNetworkChange) {
                    lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                }
                if (decision.shouldNotifyTsnet) {
                    tsnetController.notifyNetworkChanged(
                        collectActiveNetworkInterfacesJson(cm, network = network),
                    )
                }
                if (decision.wakeOfflineListeners) {
                    notifyNetworkAvailableListeners()
                }
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        }
    }

    override fun onTerminate() {
        val cb = networkCallback
        networkCallback = null
        if (cb != null) {
            runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
        }
        tsnetController.shutdown()
        super.onTerminate()
    }
}
