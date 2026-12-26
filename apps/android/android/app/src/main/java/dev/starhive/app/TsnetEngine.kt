package dev.starhive.app

import org.json.JSONArray
import org.json.JSONObject
import java.lang.reflect.InvocationTargetException
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Configuration passed to the embedded userspace Go tsnet engine.
 */
data class TsnetStartConfig(
    val stateDir: String,
    val controlHost: String,
    val controlIp: String = "",
    val controlPort: Int = 8444,
    val controlUrl: String = "",
    val controlPin: String = "",
    val caSha256: String = "",
    val caCertPath: String = "",
    val authKey: String = "",
    val hostname: String = "starhive-android",
    val ephemeral: Boolean = false,
    val startupTimeoutMs: Int = 30_000,
) {
    fun toJsonString(): String {
        val obj = JSONObject()
            .put("stateDir", stateDir)
            .put("hostname", hostname)
            .put("controlHost", controlHost)
            .put("controlPort", controlPort)
            .put("ephemeral", ephemeral)
            .put("startupTimeoutMs", startupTimeoutMs)
        if (controlIp.isNotBlank()) obj.put("controlIp", controlIp)
        if (controlUrl.isNotBlank()) obj.put("controlUrl", controlUrl)
        if (controlPin.isNotBlank()) obj.put("controlPin", controlPin)
        if (caSha256.isNotBlank()) obj.put("caSha256", caSha256)
        if (caCertPath.isNotBlank()) obj.put("caCertPath", caCertPath)
        if (authKey.isNotBlank()) obj.put("authKey", authKey)
        return obj.toString()
    }
}

/**
 * Snapshot returned by Go tsnet StatusJson().
 */
data class TsnetStatus(
    val running: Boolean,
    val state: String,
    val proxyHost: String,
    val proxyPort: Int,
    val proxyUser: String,
    val proxyPassword: String,
    val tailnetIp: String,
    val tailnetIps: List<String>,
    val backendState: String,
    val controlUrl: String,
    val caCertPath: String,
    val lastError: String,
    val health: List<String> = emptyList(),
    val lastControlError: String = "",
    val clientCapVersion: Int = 0,
) {
    val hasLoopbackProxy: Boolean
        get() = running && proxyHost == "127.0.0.1" && proxyPort in 1..65535 &&
            proxyUser.isNotEmpty() && proxyPassword.isNotEmpty()

    fun diagnosticSummary(): String {
        val parts = ArrayList<String>()
        val err = lastError.trim()
        if (err.isNotEmpty()) parts.add(err)
        val ctrlErr = lastControlError.trim()
        if (ctrlErr.isNotEmpty() && parts.none { it.contains(ctrlErr) }) {
            parts.add(ctrlErr)
        }
        val healthText = health
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .take(3)
            .joinToString("; ")
        if (healthText.isNotEmpty() && parts.none { it.contains(healthText) }) {
            parts.add(healthText)
        }
        if (parts.isEmpty() && backendState.isNotBlank()) {
            parts.add("backendState=$backendState")
        }
        return parts.joinToString(" | ")
    }

    companion object {
        fun stopped(): TsnetStatus = TsnetStatus(
            running = false,
            state = "stopped",
            proxyHost = "",
            proxyPort = 0,
            proxyUser = "",
            proxyPassword = "",
            tailnetIp = "",
            tailnetIps = emptyList(),
            backendState = "",
            controlUrl = "",
            caCertPath = "",
            lastError = "",
            health = emptyList(),
            lastControlError = "",
            clientCapVersion = 0,
        )

        fun fromJson(raw: String): TsnetStatus {
            val trimmed = raw.trim()
            if (trimmed.isEmpty()) return stopped()
            val obj = JSONObject(trimmed)
            val ipsArr: JSONArray? = obj.optJSONArray("tailnetIps")
            val ips = ArrayList<String>()
            if (ipsArr != null) {
                for (i in 0 until ipsArr.length()) {
                    val v = ipsArr.optString(i, "").trim()
                    if (v.isNotEmpty()) ips.add(v)
                }
            }
            val healthArr: JSONArray? = obj.optJSONArray("health")
            val health = ArrayList<String>()
            if (healthArr != null) {
                for (i in 0 until healthArr.length()) {
                    val v = healthArr.optString(i, "").trim()
                    if (v.isNotEmpty()) health.add(v)
                }
            }
            return TsnetStatus(
                running = obj.optBoolean("running", false),
                state = obj.optString("state", "stopped"),
                proxyHost = obj.optString("proxyHost", ""),
                proxyPort = obj.optInt("proxyPort", 0),
                proxyUser = obj.optString("proxyUser", ""),
                proxyPassword = obj.optString("proxyPassword", ""),
                tailnetIp = obj.optString("tailnetIp", ""),
                tailnetIps = ips,
                backendState = obj.optString("backendState", ""),
                controlUrl = obj.optString("controlUrl", ""),
                caCertPath = obj.optString("caCertPath", ""),
                lastError = obj.optString("lastError", ""),
                health = health,
                lastControlError = obj.optString("lastControlError", ""),
                clientCapVersion = obj.optInt("clientCapVersion", 0),
            )
        }
    }
}

/**
 * Low-level bridge to the gomobile-generated Go tsnet AAR.
 * Abstracted behind an interface so pure JVM unit tests run reliably even without the AAR.
 */
interface TsnetNativeBridge {
    fun isAvailable(): Boolean
    fun loadFailureReason(): String? = null
    fun start(configJson: String)
    fun stop()
    fun rebind()
    fun notifyNetworkChanged()
    fun statusJson(): String
    fun setInterfacesJson(interfacesJson: String)
    fun ensureTlsProxyJson(): String? = null
    fun stopTlsProxy() {}
}

/**
 * Default reflection-backed bridge targeting `dev.starhive.app.tsnet.tsnetbridge.Tsnetbridge`
 * generated by `gomobile bind -javapkg=dev.starhive.app.tsnet`.
 *
 * Captures all [Throwable]s (including [UnsatisfiedLinkError], [ExceptionInInitializerError],
 * and [NoClassDefFoundError]) during native library initialization and atomically caches the
 * first failure so repeated calls degrade cleanly without crashing the app process.
 */
class ReflectionTsnetNativeBridge(
    private val className: String = DEFAULT_BRIDGE_CLASS,
    private val appContext: Any? = null,
    private val seqClassName: String = DEFAULT_SEQ_CLASS,
) : TsnetNativeBridge {

    private sealed class LoadState {
        data class Loaded(val bridgeClass: Class<*>) : LoadState()
        data class Failed(val reason: String) : LoadState()
    }

    private val loadLock = Any()
    private val loadState = AtomicReference<LoadState?>(null)
    private val seqContextInitialized = AtomicBoolean(false)

    private fun recordLoadFailure(t: Throwable): LoadState.Failed {
        val reason = formatSanitizedFailure(t)
        val failed = LoadState.Failed(reason)
        loadState.compareAndSet(null, failed)
        return (loadState.get() as? LoadState.Failed) ?: failed
    }

    private fun initGoSeqContextIfNeeded() {
        val ctx = appContext ?: return
        if (!seqContextInitialized.compareAndSet(false, true)) return
        try {
            val seqClass = Class.forName(seqClassName)
            val method = seqClass.methods.firstOrNull { m ->
                m.name == "setContext" &&
                    m.parameterTypes.size == 1 &&
                    m.parameterTypes[0].isAssignableFrom(ctx.javaClass)
            }
            method?.invoke(null, ctx)
        } catch (t: Throwable) {
            val root = if (t is InvocationTargetException) t.targetException ?: t else t
            if (root is LinkageError || root is Error) {
                recordLoadFailure(root)
            }
        }
    }

    private fun resolveClassOrNull(): Class<*>? {
        loadState.get()?.let { existing ->
            return (existing as? LoadState.Loaded)?.bridgeClass
        }
        synchronized(loadLock) {
            loadState.get()?.let { existing ->
                return (existing as? LoadState.Loaded)?.bridgeClass
            }
            initGoSeqContextIfNeeded()
            loadState.get()?.let { existing ->
                return (existing as? LoadState.Loaded)?.bridgeClass
            }
            return try {
                val cls = Class.forName(className)
                loadState.set(LoadState.Loaded(cls))
                cls
            } catch (t: Throwable) {
                recordLoadFailure(t)
                null
            }
        }
    }

    private fun requireClass(): Class<*> {
        resolveClassOrNull()?.let { return it }
        val detail = loadFailureReason()?.let { ": $it" } ?: ""
        throw IllegalStateException("Embedded tsnet AAR is not available ($className)$detail")
    }

    private fun invokeStatic(methodName: String, paramTypes: Array<Class<*>>, vararg args: Any?): Any? {
        val cls = requireClass()
        return try {
            val method = cls.getMethod(methodName, *paramTypes)
            method.invoke(null, *args)
        } catch (err: InvocationTargetException) {
            val target = err.targetException ?: err
            if (target is LinkageError || (target is Error && target !is OutOfMemoryError)) {
                val failed = recordLoadFailure(target)
                throw IllegalStateException("Embedded tsnet native error (${failed.reason})", target)
            }
            if (target is Exception) throw target
            throw IllegalStateException("Embedded tsnet invocation failed: ${formatSanitizedFailure(target)}", target)
        } catch (t: Throwable) {
            if (t is OutOfMemoryError) throw t
            if (t is LinkageError || t is Error) {
                val failed = recordLoadFailure(t)
                throw IllegalStateException("Embedded tsnet native error (${failed.reason})", t)
            }
            if (t is Exception) throw t
            throw IllegalStateException("Embedded tsnet invocation failed: ${formatSanitizedFailure(t)}", t)
        }
    }

    override fun isAvailable(): Boolean = resolveClassOrNull() != null

    override fun loadFailureReason(): String? = (loadState.get() as? LoadState.Failed)?.reason

    override fun start(configJson: String) {
        invokeStatic("start", arrayOf(String::class.java), configJson)
    }

    override fun stop() {
        if (!isAvailable()) return
        runCatching { invokeStatic("stop", emptyArray()) }
    }

    override fun rebind() {
        invokeStatic("rebind", emptyArray())
    }

    override fun notifyNetworkChanged() {
        invokeStatic("notifyNetworkChanged", emptyArray())
    }

    override fun statusJson(): String {
        if (!isAvailable()) return STOPPED_STATUS_JSON
        return runCatching {
            (invokeStatic("statusJson", emptyArray()) as? String) ?: STOPPED_STATUS_JSON
        }.getOrDefault(STOPPED_STATUS_JSON)
    }

    override fun setInterfacesJson(interfacesJson: String) {
        if (!isAvailable()) return
        runCatching { invokeStatic("setInterfacesJson", arrayOf(String::class.java), interfacesJson) }
    }

    override fun ensureTlsProxyJson(): String? {
        if (!isAvailable()) return null
        return runCatching {
            invokeStatic("ensureTlsProxyJson", emptyArray()) as? String
        }.getOrNull()
    }

    override fun stopTlsProxy() {
        if (!isAvailable()) return
        runCatching { invokeStatic("stopTlsProxy", emptyArray()) }
    }

    companion object {
        const val DEFAULT_BRIDGE_CLASS = "dev.starhive.app.tsnet.tsnetbridge.Tsnetbridge"
        const val DEFAULT_SEQ_CLASS = "go.Seq"
        private const val STOPPED_STATUS_JSON = """{"running":false,"state":"stopped"}"""
        private val SENSITIVE_TOKEN_REGEX = Regex(
            """(?i)(?:hskey|tskey)-[A-Za-z0-9_-]+|sha256//[A-Za-z0-9+/=]+|(?:"?(?:authKey|preAuthKey|controlPin|pin|token|password|secret)"?\s*[:=]\s*"?[^",\s}]+"?)""",
        )

        internal fun formatSanitizedFailure(t: Throwable): String {
            val cause = if (t is ExceptionInInitializerError && t.exception != null) t.exception!! else t
            val rawMsg = (cause.message ?: t.message).orEmpty()
                .replace(SENSITIVE_TOKEN_REGEX, "[REDACTED]")
                .replace(Regex("\\s+"), " ")
                .trim()
                .take(160)
            return if (rawMsg.isEmpty()) cause.javaClass.simpleName else "${cause.javaClass.simpleName}: $rawMsg"
        }
    }
}

/**
 * High-level Kotlin wrapper around the embedded Go tsnet engine.
 */
class TsnetEngine(
    private val bridge: TsnetNativeBridge = ReflectionTsnetNativeBridge(),
) {
    fun isNativeAvailable(): Boolean = runCatching { bridge.isAvailable() }.getOrDefault(false)

    fun loadFailureReason(): String? = runCatching { bridge.loadFailureReason() }.getOrNull()

    fun start(config: TsnetStartConfig) {
        require(config.stateDir.isNotBlank()) { "stateDir is required" }
        require(config.controlHost.isNotBlank() || config.controlUrl.isNotBlank()) {
            "controlHost or controlUrl is required"
        }
        bridge.start(config.toJsonString())
    }

    fun stop() {
        runCatching { bridge.stop() }
    }

    fun rebind() {
        bridge.rebind()
    }

    fun notifyNetworkChanged() {
        bridge.notifyNetworkChanged()
    }

    fun setInterfacesJson(interfacesJson: String) {
        runCatching { bridge.setInterfacesJson(interfacesJson) }
    }

    fun status(): TsnetStatus = runCatching {
        TsnetStatus.fromJson(bridge.statusJson())
    }.getOrElse { TsnetStatus.stopped() }

    fun ensureTlsProxy(): GoTlsProxyInfo? = runCatching {
        GoTlsProxyInfo.fromJson(bridge.ensureTlsProxyJson())
    }.getOrNull()

    fun stopTlsProxy() {
        runCatching { bridge.stopTlsProxy() }
    }
}
