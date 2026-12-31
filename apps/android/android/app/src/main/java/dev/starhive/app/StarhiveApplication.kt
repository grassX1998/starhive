package dev.starhive.app

import android.app.Application
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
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
        internal const val L0_HIBERNATE_CLOSE_FLUSH_MS = 250L

        fun from(context: Context): StarhiveApplication {
            return context.applicationContext as StarhiveApplication
        }

        /**
         * Pure JVM-testable foreground check that treats locked or screen-off devices as
         * backgrounded so notifications are never dropped during lockscreen transitions.
         */
        internal fun evaluateForegroundState(
            foregroundActivityCount: Int,
            isScreenInteractive: Boolean,
            isKeyguardLocked: Boolean,
        ): Boolean = foregroundActivityCount > 0 && isScreenInteractive && !isKeyguardLocked
    }

    lateinit var vault: IdentityVault
        private set

    lateinit var tsnetController: TsnetController
        private set

    lateinit var dedupeStore: ConfirmationDedupeStore
        private set

    lateinit var powerModeController: PowerModeController
        private set

    lateinit var fcmPushRegistrar: FcmPushRegistrar
        private set

    lateinit var sessionStore: UpstreamSessionStore
        private set

    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var powerReceiver: BroadcastReceiver? = null
    private val mainHandler = Handler(Looper.getMainLooper())
    private var pendingL0HibernateTask: Runnable? = null
    private val networkChangeFilter = NetworkChangeFilter()
    private val foregroundActivities = AtomicInteger(0)
    private val lastNetworkChangeElapsedMs = AtomicLong(0L)
    private val networkAvailableListeners = CopyOnWriteArraySet<() -> Unit>()
    private val networkSubstantiveChangeListeners = CopyOnWriteArraySet<() -> Unit>()

    override fun onCreate() {
        super.onCreate()
        vault = IdentityVault(applicationContext)
        dedupeStore = ConfirmationDedupeStore(applicationContext)
        fcmPushRegistrar = FcmPushRegistrar(applicationContext)
        sessionStore = UpstreamSessionStore(
            readLastEndpoint = vault::readLastConnectedEndpoint,
            saveLastEndpoint = vault::saveLastConnectedEndpoint,
            clearLastEndpoint = vault::clearLastConnectedEndpoint,
        )
        tsnetController = TsnetController(vault, applicationContext)
        tsnetController.setNetworkInterfacesProvider {
            collectActiveNetworkInterfacesJson(getSystemService(ConnectivityManager::class.java))
        }
        powerModeController = PowerModeController(
            context = applicationContext,
            scheduleDelayed = { delayMs, task ->
                mainHandler.postDelayed(task, delayMs)
                Runnable { mainHandler.removeCallbacks(task) }
            },
            isChargingProvider = { isDeviceCharging() },
            isBackgroundSyncEnabledProvider = { dedupeStore.getSettings().backgroundSyncEnabled },
            isLanBypassActiveProvider = { tsnetController.isLanBypassActive() },
            hasHealthyWakeupChannelProvider = { fcmPushRegistrar.isHealthyRegistered() },
            onEnterL2 = {
                cancelPendingL0Hibernate()
                if (vault.isPaired()) {
                    ensureNetworkReadyPreferringLan()
                    ensureForegroundSyncServiceInL2()
                }
            },
            onEnterL1 = {
                cancelPendingL0Hibernate()
                if (vault.isPaired() && dedupeStore.getSettings().backgroundSyncEnabled) {
                    ensureNetworkReadyPreferringLan()
                    when (
                        NotificationSyncService.evaluateL1FgsAction(
                            isServiceRunning = NotificationSyncService.isRunning(),
                            isAppInForeground = isAppInForeground(),
                        )
                    ) {
                        NotificationSyncService.L1KeepAliveOutcome.ALREADY_RUNNING -> Unit
                        NotificationSyncService.L1KeepAliveOutcome.STARTED_IN_FOREGROUND -> {
                            NotificationSyncService.start(applicationContext)
                        }
                        NotificationSyncService.L1KeepAliveOutcome.BLOCKED_IN_BACKGROUND -> {
                            powerModeController.onForegroundServiceUnavailable()
                        }
                    }
                }
            },
            onEnterL0 = {
                // Stop FGS first so its upstream WS can flush a clean Close frame before tsnet hibernates.
                NotificationSyncService.stop(applicationContext)
                scheduleL0TsnetHibernate()
            },
        )
        registerPowerReceiver()
        addNetworkAvailableListener {
            if (vault.isPaired() && (!fcmPushRegistrar.isHealthyRegistered() || fcmPushRegistrar.isRenewalDue())) {
                fcmPushRegistrar.syncRegistrationAsync(this)
            }
        }
        registerNetworkRoamingCallback()
        if (vault.isPaired()) {
            ensureNetworkReadyPreferringLan()
            fcmPushRegistrar.syncRegistrationAsync(this)
        }
    }

    private fun cancelPendingL0Hibernate() {
        val task = pendingL0HibernateTask
        pendingL0HibernateTask = null
        if (task != null) {
            mainHandler.removeCallbacks(task)
        }
    }

    private fun scheduleL0TsnetHibernate() {
        cancelPendingL0Hibernate()
        val task = Runnable {
            pendingL0HibernateTask = null
            if (!isAppInForeground() && powerModeController.getTier() == PowerTier.L0_DEEP_SLEEP) {
                tsnetController.hibernate()
            }
        }
        pendingL0HibernateTask = task
        mainHandler.postDelayed(task, L0_HIBERNATE_CLOSE_FLUSH_MS)
    }

    fun ensureNetworkReadyPreferringLan() {
        if (!vault.isPaired()) return
        tsnetController.ensureStartedPreferringLanAsync(
            nodesProvider = { vault.listOnlineWebNodes() },
            isCellularNetwork = isCellularNetworkActive(),
            onReady = {
                prewarmUpstreamSessionAsync()
                if (::fcmPushRegistrar.isInitialized &&
                    vault.isPaired() &&
                    (!fcmPushRegistrar.isHealthyRegistered() || fcmPushRegistrar.isRenewalDue())
                ) {
                    fcmPushRegistrar.syncRegistrationAsync(this)
                }
            },
        )
    }

    fun prewarmUpstreamSessionAsync() {
        if (!vault.isPaired() || !::sessionStore.isInitialized) return
        sessionStore.prewarmPreferredNodeAsync(
            nodesProvider = { vault.listOnlineWebNodes() },
            isCellularProvider = { isCellularNetworkActive() },
            networkSignatureProvider = { currentNetworkSignature() },
            workspaceIdProvider = { vault.getWorkspaceId() },
            deviceIdProvider = { vault.getDeviceId() },
            signChallenge = { wsId, nonce -> vault.signWebLoginChallenge(wsId, nonce) },
            clientProvider = { node -> resolvePrewarmClient(node) },
        )
    }

    private fun resolvePrewarmClient(node: UpstreamNodeEndpoint): okhttp3.OkHttpClient {
        val tlsProxyInfo = tsnetController.ensureTlsProxy()
        if (NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)) {
            return CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = node.spkiPin,
                wsMode = false,
                tlsProxyInfo = tlsProxyInfo,
                useTsnetRoute = false,
                fallbackProxyConfig = null,
                connectTimeoutSec = 3L,
            )
        }
        val proxyConfig = tsnetController.activeProxyConfig()
        return CryptoUtils.getGoTlsProxiedOkHttpClient(
            expectedSpkiPin = node.spkiPin,
            wsMode = false,
            tlsProxyInfo = tlsProxyInfo,
            useTsnetRoute = NetworkAddressClassifier.shouldUseEmbeddedTsnetRoute(node, proxyConfig != null),
            fallbackProxyConfig = proxyConfig,
            connectTimeoutSec = 8L,
        )
    }

    fun currentNetworkSignature(): String {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return ""
        val active = cm.activeNetwork ?: return ""
        val caps = runCatching { cm.getNetworkCapabilities(active) }.getOrNull() ?: return ""
        val lp = runCatching { cm.getLinkProperties(active) }.getOrNull()
        val defaultGw = lp?.routes
            ?.firstOrNull { it.isDefaultRoute && it.hasGateway() }
            ?.gateway
            ?.hostAddress
            ?.substringBefore('%')
            ?.trim()
            .orEmpty()
        val transport = when {
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
            else -> "other"
        }
        return if (transport == "wifi" || transport == "ethernet") {
            if (defaultGw.isNotEmpty()) "$transport:$defaultGw" else transport
        } else {
            transport
        }
    }

    fun isDeviceCharging(): Boolean {
        val bm = getSystemService(BatteryManager::class.java)
        if (bm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            return runCatching { bm.isCharging }.getOrDefault(false)
        }
        val status = runCatching {
            registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
                ?.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        }.getOrNull() ?: -1
        return status == BatteryManager.BATTERY_STATUS_CHARGING ||
            status == BatteryManager.BATTERY_STATUS_FULL
    }

    fun isCellularNetworkActive(): Boolean {
        val cm = getSystemService(ConnectivityManager::class.java) ?: return false
        val active = cm.activeNetwork ?: return false
        val caps = runCatching { cm.getNetworkCapabilities(active) }.getOrNull() ?: return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
    }

    fun isAppInForeground(): Boolean {
        val count = foregroundActivities.get()
        if (count <= 0) return false
        val pm = getSystemService(PowerManager::class.java)
        val isInteractive = pm?.let { runCatching { it.isInteractive }.getOrDefault(true) } ?: true
        val km = getSystemService(KeyguardManager::class.java)
        val isLocked = km?.let { runCatching { it.isKeyguardLocked }.getOrDefault(false) } ?: false
        return evaluateForegroundState(count, isInteractive, isLocked)
    }

    fun ensureForegroundSyncServiceInL2() {
        if (!vault.isPaired()) return
        if (!::powerModeController.isInitialized) return
        if (powerModeController.shouldPrewarmForegroundServiceInL2() && !NotificationSyncService.isRunning()) {
            NotificationSyncService.start(applicationContext)
        }
    }

    fun onActivityStarted() {
        foregroundActivities.incrementAndGet()
        if (::powerModeController.isInitialized) {
            powerModeController.onForeground()
            ensureForegroundSyncServiceInL2()
        }
        if (::fcmPushRegistrar.isInitialized &&
            vault.isPaired() &&
            (!fcmPushRegistrar.isHealthyRegistered() || fcmPushRegistrar.isRenewalDue())
        ) {
            fcmPushRegistrar.syncRegistrationAsync(this)
        }
    }

    fun onActivityStopped() {
        val next = foregroundActivities.decrementAndGet()
        if (next <= 0) {
            foregroundActivities.set(0)
            if (::powerModeController.isInitialized) {
                powerModeController.onBackground()
            }
        }
    }

    private fun registerPowerReceiver() {
        val receiver = object : BroadcastReceiver() {
            override fun onReceive(context: Context?, intent: Intent?) {
                when (intent?.action) {
                    Intent.ACTION_POWER_CONNECTED -> powerModeController.onChargingChanged(true)
                    Intent.ACTION_POWER_DISCONNECTED -> powerModeController.onChargingChanged(false)
                }
            }
        }
        runCatching {
            val filter = IntentFilter().apply {
                addAction(Intent.ACTION_POWER_CONNECTED)
                addAction(Intent.ACTION_POWER_DISCONNECTED)
            }
            registerReceiver(receiver, filter)
            powerReceiver = receiver
        }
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

    fun addNetworkSubstantiveChangeListener(listener: () -> Unit) {
        networkSubstantiveChangeListeners.add(listener)
    }

    fun removeNetworkSubstantiveChangeListener(listener: () -> Unit) {
        networkSubstantiveChangeListeners.remove(listener)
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

    private fun notifyNetworkSubstantiveChangeListeners() {
        for (listener in networkSubstantiveChangeListeners) {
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
                    notifyNetworkSubstantiveChangeListeners()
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
                    notifyNetworkSubstantiveChangeListeners()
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
                    notifyNetworkSubstantiveChangeListeners()
                }
                if (decision.shouldNotifyTsnet) {
                    tsnetController.notifyNetworkChanged(
                        collectActiveNetworkInterfacesJson(cm, network = network),
                    )
                }
                val isCellularOnly = networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
                    !networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
                    !networkCapabilities.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                if (isCellularOnly &&
                    tsnetController.isLanBypassActive() &&
                    (fg || powerModeController.getTier() == PowerTier.L1_LOW_POWER_LIVE) &&
                    vault.isPaired()
                ) {
                    tsnetController.ensureStartedFromVaultAsync()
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
        val pr = powerReceiver
        powerReceiver = null
        if (pr != null) {
            runCatching { unregisterReceiver(pr) }
        }
        val cb = networkCallback
        networkCallback = null
        if (cb != null) {
            runCatching { getSystemService(ConnectivityManager::class.java)?.unregisterNetworkCallback(cb) }
        }
        if (::sessionStore.isInitialized) sessionStore.shutdown()
        tsnetController.shutdown()
        super.onTerminate()
    }
}
