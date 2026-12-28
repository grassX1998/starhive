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

    private fun registerNetworkRoamingCallback() {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return
        collectActiveNetworkInterfacesJson(cm)?.let { tsnetController.updateNetworkInterfaces(it) }
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                tsnetController.notifyNetworkChanged(collectActiveNetworkInterfacesJson(cm, network = network))
                for (listener in networkAvailableListeners) {
                    runCatching { listener() }
                }
            }

            override fun onLost(network: Network) {
                lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                tsnetController.notifyNetworkChanged("[]")
            }

            override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                lastNetworkChangeElapsedMs.set(SystemClock.elapsedRealtime())
                tsnetController.notifyNetworkChanged(
                    collectActiveNetworkInterfacesJson(cm, network = network, linkProperties = linkProperties),
                )
            }

            override fun onCapabilitiesChanged(network: Network, networkCapabilities: NetworkCapabilities) {
                tsnetController.notifyNetworkChanged(collectActiveNetworkInterfacesJson(cm, network = network))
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
