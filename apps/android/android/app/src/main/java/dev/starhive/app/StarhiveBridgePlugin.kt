package dev.starhive.app

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.view.HapticFeedbackConstants
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.content.FileProvider
import androidx.core.view.WindowInsetsControllerCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.security.MessageDigest
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Narrow native Android JS bridge exposing `window.__STARHIVE_ANDROID__` with 100% parity
 * against `RawAndroidBridge` in `packages/web/src/lib/clientBridge.ts`.
 *
 * Security invariants:
 * - Never exposes Ed25519/X25519 private keys or upstream cookies to WebView JS.
 * - Verifies WebView origin matches `http://127.0.0.1:<port>` on native invocations.
 * - `openExternal` strictly whitelists `http://` and `https://` schemes.
 * - In-app APK updater pins `grassX1998/starhive`, enforces SemVer upgrade-only (anti-downgrade),
 *   whitelists GitHub HTTPS download hosts, streams APK directly to disk while computing SHA-256
 *   (zero heap OOM), and checks `canRequestPackageInstalls()` before launching FileProvider installer.
 */
sealed class QrScanOutcome {
    data class Success(val text: String) : QrScanOutcome()
    data object Cancelled : QrScanOutcome()
    data class Error(val message: String) : QrScanOutcome()
}

class StarhiveBridgePlugin(
    private val activity: Activity,
    private val webView: WebView,
    private val vault: IdentityVault,
    private val proxyServer: LocalProxyServer,
    private val launchQrScanner: (onResult: (QrScanOutcome) -> Unit) -> Unit,
    private val requestNotificationPermission: (onResult: (Boolean) -> Unit) -> Unit = { it(false) },
    private val tsnetController: TsnetController? = null,
    private val dedupeStore: ConfirmationDedupeStore = ConfirmationDedupeStore(activity.applicationContext),
) {
    companion object {
        const val WEB_MESSAGE_OBJECT_NAME = "_StarhiveNativePort"
        private const val GITHUB_RELEASES_API =
            "https://api.github.com/repos/grassX1998/starhive/releases/latest"
        private const val TAILSCALE_PACKAGE = "com.tailscale.ipn"
        private const val PLAY_STORE_TAILSCALE =
            "https://play.google.com/store/apps/details?id=com.tailscale.ipn"
        private val SEMVER_STRICT = Regex("^(\\d+)\\.(\\d+)\\.(\\d+)$")
        private val ALLOWED_GITHUB_HOSTS = setOf(
            "api.github.com",
            "github.com",
            "objects.githubusercontent.com",
            "release-assets.githubusercontent.com",
            "github-releases.githubusercontent.com",
        )
        private const val MAX_APK_BYTES = 250L * 1024 * 1024

        internal data class PendingUpdate(
            val version: String,
            val apkUrl: String,
            val shaUrl: String,
        )

        internal data class ParsedBridgeMessage(
            val type: String,
            val id: Int = 0,
            val method: String = "",
            val argJson: String = "",
        )

        internal fun isValidLegacyBridgeToken(provided: String?, expected: String?): Boolean {
            if (provided.isNullOrBlank() || expected.isNullOrBlank()) return false
            return CryptoUtils.constantTimeEquals(provided, expected)
        }

        internal fun isAllowedWebMessageOrigin(
            isMainFrame: Boolean,
            sourceOrigin: String?,
            expectedPort: Int,
        ): Boolean {
            if (!isMainFrame || sourceOrigin.isNullOrBlank() || expectedPort !in 1..65535) {
                return false
            }
            return sourceOrigin == "http://127.0.0.1:$expectedPort"
        }

        internal fun <T> launchTailscaleIntent(
            launchIntent: T?,
            startActivity: (T) -> Unit,
            playStoreIntentFactory: () -> T,
        ): Result<Unit> {
            if (launchIntent != null) {
                return runCatching { startActivity(launchIntent) }.fold(
                    onSuccess = { Result.success(Unit) },
                    onFailure = { err ->
                        Result.failure(
                            IllegalStateException("无法打开 Tailscale 应用，请手动切换或检查应用权限", err),
                        )
                    },
                )
            }
            return runCatching { startActivity(playStoreIntentFactory()) }.fold(
                onSuccess = { Result.success(Unit) },
                onFailure = { err ->
                    Result.failure(
                        IllegalStateException("未安装 Tailscale 且无法打开应用商店，请手动安装 Tailscale", err),
                    )
                },
            )
        }

        internal fun parseWebMessage(rawMessage: String?): ParsedBridgeMessage? {
            if (rawMessage.isNullOrBlank()) return null
            return runCatching {
                val obj = JSONObject(rawMessage)
                when (val type = obj.optString("type")) {
                    "exitApp" -> ParsedBridgeMessage(type = "exitApp")
                    "invokeAsync" -> {
                        val id = obj.optInt("id", 0)
                        val method = obj.optString("method")
                        val argJson = obj.optString("argJson", "")
                        if (id <= 0 || method.isBlank()) null
                        else ParsedBridgeMessage(type = "invokeAsync", id = id, method = method, argJson = argJson)
                    }
                    else -> null
                }
            }.getOrNull()
        }
    }

    private val ioExecutor = Executors.newFixedThreadPool(4)
    private val publicHttpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        // Verify every redirect hop stays on HTTPS + whitelisted GitHub release domains
        .addNetworkInterceptor { chain ->
            val req = chain.request()
            val url = req.url
            if (url.scheme != "https" || url.host.lowercase() !in ALLOWED_GITHUB_HOSTS) {
                throw SecurityException("blocked redirect to untrusted host: ${url.host}")
            }
            chain.proceed(req)
        }
        .build()

    private val pendingUpdate = AtomicReference<PendingUpdate?>(null)
    private val legacyBridgeToken = AtomicReference<String>(CryptoUtils.randomTokenHex(24))

    @Volatile
    private var currentWebViewUrl: String? = null

    @Volatile
    private var webMessageListenerEnabled: Boolean = false

    private val installInProgress = AtomicBoolean(false)
    private val notificationPermissionRequested = AtomicBoolean(false)

    fun setWebMessageListenerEnabled(enabled: Boolean) {
        webMessageListenerEnabled = enabled
    }

    fun onWebViewUrlChanged(url: String?) {
        currentWebViewUrl = url
        if (!isTrustedLoopbackPage()) {
            legacyBridgeToken.set(CryptoUtils.randomTokenHex(24))
        }
    }

    /** JS bootstrap snippet injected at document start to define `window.__STARHIVE_ANDROID__`. */
    fun buildInjectedJs(): String {
        val bridgeTokenLiteral = if (webMessageListenerEnabled) "" else legacyBridgeToken.get()
        return """
        (function() {
          if (window.self !== window.top) return;
          if (window.__STARHIVE_ANDROID__) return;
          const legacyToken = ${JSONObject.quote(bridgeTokenLiteral)};
          const pending = new Map();
          const backListeners = new Set();
          const resumeListeners = new Set();
          const revokedListeners = new Set();
          const notificationClickListeners = new Set();
          let pendingNotificationTarget = null;
          let seq = 0;

          window.__starhiveAndroidResolve = function(id, ok, payloadJson) {
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            let parsed = null;
            try { parsed = payloadJson ? JSON.parse(payloadJson) : null; } catch (_) {}
            if (ok) entry.resolve(parsed);
            else entry.reject(new Error((parsed && parsed.error) || 'native bridge error'));
          };

          window.__starhiveAndroidDispatchBack = function() {
            const list = Array.from(backListeners);
            for (let i = list.length - 1; i >= 0; i--) {
              try {
                if (list[i]() === true) return true;
              } catch (_) {}
            }
            return false;
          };

          window.__starhiveAndroidDispatchResume = function() {
            resumeListeners.forEach(function(fn) { try { fn(); } catch (_) {} });
          };

          window.__starhiveAndroidDispatchRevoked = function(reason) {
            revokedListeners.forEach(function(fn) { try { fn(String(reason || 'device_revoked')); } catch (_) {} });
          };

          window.__starhiveAndroidDispatchNotificationClick = function(targetJson) {
            let parsed = undefined;
            try { parsed = targetJson ? JSON.parse(targetJson) : undefined; } catch (_) {}
            if (notificationClickListeners.size === 0) {
              pendingNotificationTarget = parsed !== undefined ? parsed : null;
              return;
            }
            notificationClickListeners.forEach(function(fn) { try { fn(parsed); } catch (_) {} });
          };

          function callAsync(method, arg) {
            return new Promise(function(resolve, reject) {
              const id = ++seq;
              pending.set(id, { resolve: resolve, reject: reject });
              const argJson = arg !== undefined ? JSON.stringify(arg) : '';
              if (window._StarhiveNativePort && typeof window._StarhiveNativePort.postMessage === 'function') {
                window._StarhiveNativePort.postMessage(JSON.stringify({
                  type: 'invokeAsync',
                  id: id,
                  method: method,
                  argJson: argJson
                }));
              } else if (window._StarhiveNative && typeof window._StarhiveNative.invokeAsync === 'function') {
                window._StarhiveNative.invokeAsync(legacyToken, id, method, argJson);
              } else {
                pending.delete(id);
                reject(new Error('native bridge unavailable'));
              }
            });
          }

          window.__STARHIVE_ANDROID__ = {
            platform: 'android',
            getBackendInfo: function() { return callAsync('getBackendInfo'); },
            scanQrCode: function() { return callAsync('scanQrCode'); },
            probeTailnet: function() { return callAsync('probeTailnet'); },
            openTailscaleApp: function() { return callAsync('openTailscaleApp'); },
            openExternal: function(url) { return callAsync('openExternal', { url: String(url || '') }); },
            syncStatusBarTheme: function(theme) { return callAsync('syncStatusBarTheme', { theme: theme }); },
            haptic: function(kind) { return callAsync('haptic', { kind: kind }); },
            checkForUpdates: function() { return callAsync('checkForUpdates'); },
            installUpdate: function() { return callAsync('installUpdate'); },
            notifyAttention: function(payload) { return callAsync('notifyAttention', payload || {}); },
            cancelAttentionNotification: function(id) { return callAsync('cancelAttentionNotification', { id: String(id || '') }); },
            getNotificationSettings: function() { return callAsync('getNotificationSettings'); },
            setNotificationSettings: function(patch) { return callAsync('setNotificationSettings', patch || {}); },
            openBatteryOptimizationSettings: function() { return callAsync('openBatteryOptimizationSettings'); },
            openNotificationChannelSettings: function(channel) {
              return callAsync('openNotificationChannelSettings', channel ? { channel: String(channel) } : {});
            },
            onNotificationClick: function(listener) {
              notificationClickListeners.add(listener);
              if (pendingNotificationTarget !== null) {
                const queued = pendingNotificationTarget;
                pendingNotificationTarget = null;
                Promise.resolve().then(function() {
                  try { listener(queued); } catch (_) {}
                });
              }
              return function() { notificationClickListeners.delete(listener); };
            },
            onBackButton: function(listener) {
              backListeners.add(listener);
              return function() { backListeners.delete(listener); };
            },
            onAppResume: function(listener) {
              resumeListeners.add(listener);
              return function() { resumeListeners.delete(listener); };
            },
            onHostRevoked: function(listener) {
              revokedListeners.add(listener);
              return function() { revokedListeners.delete(listener); };
            },
            exitApp: function() {
              if (window._StarhiveNativePort && typeof window._StarhiveNativePort.postMessage === 'function') {
                window._StarhiveNativePort.postMessage(JSON.stringify({ type: 'exitApp' }));
              } else if (window._StarhiveNative && typeof window._StarhiveNative.exitApp === 'function') {
                window._StarhiveNative.exitApp(legacyToken);
              }
            }
          };
        })();
    """.trimIndent()
    }

    private fun isTrustedLoopbackPage(): Boolean {
        val url = currentWebViewUrl ?: return false
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return false
        return uri.scheme == "http" && uri.host == "127.0.0.1" && uri.port == proxyServer.port
    }

    /** Primary origin- and main-frame-verified entry point used by `WebViewCompat.addWebMessageListener`. */
    fun handleWebMessage(
        rawMessage: String?,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        allowedOriginUri: Uri,
    ) {
        if (!isMainFrame ||
            sourceOrigin != allowedOriginUri ||
            !isAllowedWebMessageOrigin(isMainFrame, sourceOrigin.toString(), proxyServer.port)
        ) {
            return
        }
        val msg = parseWebMessage(rawMessage) ?: return
        when (msg.type) {
            "invokeAsync" -> dispatchInvokeAsync(msg.id, msg.method, msg.argJson)
            "exitApp" -> activity.runOnUiThread { activity.finish() }
        }
    }

    @JavascriptInterface
    fun invokeAsync(token: String, callId: Int, method: String, argJson: String) {
        if (webMessageListenerEnabled ||
            !isTrustedLoopbackPage() ||
            !isValidLegacyBridgeToken(token, legacyBridgeToken.get())
        ) {
            resolveJs(callId, false, JSONObject().put("error", "untrusted origin").toString())
            return
        }
        dispatchInvokeAsync(callId, method, argJson)
    }

    private fun dispatchInvokeAsync(callId: Int, method: String, argJson: String) {
        when (method) {
            "getBackendInfo" -> {
                val res = JSONObject().apply {
                    put("version", BuildConfig.VERSION_NAME)
                    put("wsBaseUrl", "ws://127.0.0.1:${proxyServer.port}")
                    put("mode", if (vault.isPaired()) "paired" else "unpaired")
                    proxyServer.activeNodeLabel()?.let { put("activeNodeLabel", it) }
                }
                resolveJs(callId, true, res.toString())
            }
            "scanQrCode" -> {
                activity.runOnUiThread {
                    launchQrScanner { outcome ->
                        when (outcome) {
                            is QrScanOutcome.Success -> {
                                if (outcome.text.isBlank()) {
                                    resolveJs(callId, true, "null")
                                } else {
                                    resolveJs(callId, true, JSONObject().put("text", outcome.text).toString())
                                }
                            }
                            is QrScanOutcome.Cancelled -> {
                                resolveJs(callId, true, "null")
                            }
                            is QrScanOutcome.Error -> {
                                resolveJs(
                                    callId,
                                    false,
                                    JSONObject().put("error", outcome.message).toString(),
                                )
                            }
                        }
                    }
                }
            }
            "probeTailnet" -> ioExecutor.execute {
                val payload = try {
                    runTailnetProbe()
                } catch (_: Throwable) {
                    JSONObject()
                        .put("checked", true)
                        .put("reachable", false)
                        .put("mode", "none")
                        .put("embeddedAvailable", false)
                        .put("hint", "网络诊断异常，请稍后重试")
                }
                resolveJs(callId, true, payload.toString())
            }
            "openTailscaleApp" -> {
                activity.runOnUiThread {
                    val launchIntent = runCatching {
                        activity.packageManager.getLaunchIntentForPackage(TAILSCALE_PACKAGE)
                    }.getOrNull()
                    val result = launchTailscaleIntent(
                        launchIntent = launchIntent,
                        startActivity = { intent -> activity.startActivity(intent) },
                        playStoreIntentFactory = { Intent(Intent.ACTION_VIEW, Uri.parse(PLAY_STORE_TAILSCALE)) },
                    )
                    if (result.isSuccess) {
                        resolveJs(callId, true, "true")
                    } else {
                        val errMsg = result.exceptionOrNull()?.message ?: "无法打开 Tailscale 应用，请手动前往系统应用列表打开"
                        resolveJs(callId, false, JSONObject().put("error", errMsg).toString())
                    }
                }
            }
            "openExternal" -> {
                val rawUrl = runCatching { JSONObject(argJson).optString("url") }.getOrDefault("")
                val parsed = runCatching { Uri.parse(rawUrl) }.getOrNull()
                val scheme = parsed?.scheme?.lowercase()
                if (parsed == null || (scheme != "https" && scheme != "http")) {
                    resolveJs(callId, true, "false")
                    return
                }
                activity.runOnUiThread {
                    val ok = runCatching {
                        activity.startActivity(Intent(Intent.ACTION_VIEW, parsed))
                        true
                    }.getOrDefault(false)
                    resolveJs(callId, true, ok.toString())
                }
            }
            "syncStatusBarTheme" -> {
                val theme = runCatching { JSONObject(argJson).optString("theme", "dark") }.getOrDefault("dark")
                val isLight = theme == "light"
                activity.runOnUiThread {
                    val controller = WindowInsetsControllerCompat(activity.window, activity.window.decorView)
                    controller.isAppearanceLightStatusBars = isLight
                    controller.isAppearanceLightNavigationBars = isLight
                    resolveJs(callId, true, "null")
                }
            }
            "haptic" -> {
                val kind = runCatching { JSONObject(argJson).optString("kind", "light") }.getOrDefault("light")
                val code = when (kind) {
                    "success", "medium" -> HapticFeedbackConstants.CONTEXT_CLICK
                    "warning" -> HapticFeedbackConstants.LONG_PRESS
                    else -> HapticFeedbackConstants.KEYBOARD_TAP
                }
                activity.runOnUiThread {
                    webView.performHapticFeedback(code)
                    resolveJs(callId, true, "null")
                }
            }
            "notifyAttention" -> {
                val payload = LocalNotificationHelper.parsePayload(argJson)
                if (payload == null || !dedupeStore.isChannelEnabledByUser(payload.channelId)) {
                    resolveJs(callId, true, JSONObject().put("notified", false).toString())
                    return
                }
                if (!dedupeStore.recordIfNew(payload.id)) {
                    resolveJs(callId, true, JSONObject().put("notified", false).toString())
                    return
                }
                if (LocalNotificationHelper.canPostNotifications(activity)) {
                    val posted = LocalNotificationHelper.postAttentionNotification(activity, payload)
                    if (posted) dedupeStore.markPosted(payload.id)
                    resolveJs(callId, true, JSONObject().put("notified", posted).toString())
                } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                    notificationPermissionRequested.compareAndSet(false, true)
                ) {
                    activity.runOnUiThread {
                        requestNotificationPermission { granted ->
                            val posted = if (granted) {
                                LocalNotificationHelper.postAttentionNotification(activity, payload)
                            } else {
                                false
                            }
                            if (posted) dedupeStore.markPosted(payload.id)
                            resolveJs(callId, true, JSONObject().put("notified", posted).toString())
                        }
                    }
                } else {
                    resolveJs(callId, true, JSONObject().put("notified", false).toString())
                }
            }
            "cancelAttentionNotification" -> {
                val id = LocalNotificationHelper.parseCancelId(argJson)
                if (id == null) {
                    resolveJs(callId, true, JSONObject().put("cancelled", false).toString())
                    return
                }
                dedupeStore.markCancelled(id)
                val cancelled = LocalNotificationHelper.cancelAttentionNotification(activity, id)
                resolveJs(callId, true, JSONObject().put("cancelled", cancelled).toString())
            }
            "getNotificationSettings" -> {
                val snap = NotificationSettingsController.snapshotJson(activity, dedupeStore)
                resolveJs(callId, true, snap.toString())
            }
            "setNotificationSettings" -> {
                val patch = NotificationSettingsController.parseSettingsPatch(argJson)
                val needPermissionPrompt = patch.backgroundSyncEnabled == true &&
                    !LocalNotificationHelper.canPostNotifications(activity) &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                if (needPermissionPrompt) {
                    activity.runOnUiThread {
                        requestNotificationPermission { _ ->
                            val snap = NotificationSettingsController.applyPatch(activity, dedupeStore, argJson)
                            resolveJs(callId, true, snap.toString())
                        }
                    }
                } else {
                    val snap = NotificationSettingsController.applyPatch(activity, dedupeStore, argJson)
                    resolveJs(callId, true, snap.toString())
                }
            }
            "openBatteryOptimizationSettings" -> {
                activity.runOnUiThread {
                    val ok = NotificationSettingsController.openBatteryOptimizationSettings(activity)
                    resolveJs(callId, true, ok.toString())
                }
            }
            "openNotificationChannelSettings" -> {
                activity.runOnUiThread {
                    val ok = NotificationSettingsController.openNotificationChannelSettings(activity, argJson)
                    resolveJs(callId, true, ok.toString())
                }
            }
            "checkForUpdates" -> ioExecutor.execute {
                resolveJs(callId, true, checkGithubApkUpdate().toString())
            }
            "installUpdate" -> ioExecutor.execute {
                try {
                    downloadVerifyAndPromptInstallApk()
                    resolveJs(callId, true, "null")
                } catch (e: Exception) {
                    resolveJs(callId, false, JSONObject().put("error", e.message ?: "APK update failed").toString())
                }
            }
            else -> resolveJs(callId, false, JSONObject().put("error", "unknown method: $method").toString())
        }
    }

    @JavascriptInterface
    fun exitApp(token: String) {
        if (webMessageListenerEnabled ||
            !isTrustedLoopbackPage() ||
            !isValidLegacyBridgeToken(token, legacyBridgeToken.get())
        ) {
            return
        }
        activity.runOnUiThread { activity.finish() }
    }

    fun dispatchBackToJs(onUnhandled: () -> Unit) {
        webView.evaluateJavascript("window.__starhiveAndroidDispatchBack && window.__starhiveAndroidDispatchBack()") { res ->
            if (res != "true") onUnhandled()
        }
    }

    fun dispatchResumeToJs() {
        webView.evaluateJavascript("window.__starhiveAndroidDispatchResume && window.__starhiveAndroidDispatchResume()", null)
    }

    fun dispatchRevokedToJs(reason: String) {
        val escaped = JSONObject.quote(reason)
        activity.runOnUiThread {
            webView.evaluateJavascript(
                "window.__starhiveAndroidDispatchRevoked && window.__starhiveAndroidDispatchRevoked($escaped);",
                null,
            )
        }
    }

    fun dispatchNotificationClickToJs(targetJson: String?) {
        val escaped = if (targetJson.isNullOrBlank()) "null" else JSONObject.quote(targetJson)
        activity.runOnUiThread {
            webView.evaluateJavascript(
                "window.__starhiveAndroidDispatchNotificationClick && window.__starhiveAndroidDispatchNotificationClick($escaped);",
                null,
            )
        }
    }

    fun shutdown() {
        ioExecutor.shutdownNow()
    }

    private fun resolveJs(callId: Int, ok: Boolean, payloadJson: String) {
        val escaped = JSONObject.quote(payloadJson)
        activity.runOnUiThread {
            webView.evaluateJavascript(
                "window.__starhiveAndroidResolve && window.__starhiveAndroidResolve($callId, $ok, $escaped);",
                null,
            )
        }
    }

    /**
     * Reports active connection diagnostics prioritizing:
     * 1. Direct LAN endpoint reachability (`mode = "lan"`);
     * 2. Embedded userspace `tsnet` status (`mode = "embedded"`, zero external Tailscale App required);
     * 3. External system Tailnet interface (`100.64.0.0/10`, `mode = "external"`) fallback.
     */
    private fun runTailnetProbe(): JSONObject {
        val node = proxyServer.activeNodeEndpoint()
        val tsnetStatus = tsnetController?.status()
        val embeddedAvailable = tsnetController?.isNativeAvailable() == true
        val embeddedProxy = tsnetController?.activeProxyConfig()
        val systemTailnetIp = findLocalTailnetIp()
        val pairingProgress = proxyServer.pairingProgressMessage()

        var mode = "none"
        var reachable = false
        var latencyMs: Long? = null
        var tailnetIp: String? = null
        var hint: String? = null

        val effectiveLan = node != null && NetworkAddressClassifier.isEffectiveLanHost(node.host, node.isLan)

        // 1. Check direct LAN endpoint first if active node is LAN
        if (node != null && effectiveLan) {
            val started = System.nanoTime()
            val lanOk = runCatching {
                Socket().use { s ->
                    s.connect(InetSocketAddress(node.host, node.webPort), 2_000)
                }
                latencyMs = (System.nanoTime() - started) / 1_000_000L
                true
            }.getOrDefault(false)
            if (lanOk) {
                mode = "lan"
                reachable = true
                tailnetIp = tsnetStatus?.tailnetIp?.takeIf { it.isNotBlank() } ?: systemTailnetIp
                hint = "当前通过局域网直连，低延迟免中继"
            }
        }

        // 2. Embedded userspace tsnet status
        if (!reachable && tsnetStatus != null && tsnetStatus.running) {
            mode = "embedded"
            tailnetIp = tsnetStatus.tailnetIp.takeIf { it.isNotBlank() }
            if (node != null && !effectiveLan && embeddedProxy != null) {
                val started = System.nanoTime()
                reachable = probeNodeViaPinnedClient(node, embeddedProxy)
                if (reachable) {
                    latencyMs = (System.nanoTime() - started) / 1_000_000L
                }
            } else {
                reachable = tsnetStatus.state == "running" ||
                    tsnetStatus.backendState == "Running" ||
                    !tailnetIp.isNullOrBlank()
            }
            hint = if (reachable) {
                "已通过内嵌安全网络接入集群，无需安装外部 Tailscale"
            } else if (tsnetStatus.lastError.isNotBlank()) {
                "内嵌安全网络连接异常：${tsnetStatus.lastError}"
            } else {
                "内嵌安全网络正在连接集群…"
            }
        }

        // 3. Fallback to external system Tailnet interface (100.64.0.0/10)
        if (mode == "none" && systemTailnetIp != null) {
            mode = "external"
            tailnetIp = systemTailnetIp
            if (node != null) {
                val started = System.nanoTime()
                reachable = runCatching {
                    Socket().use { s ->
                        s.connect(InetSocketAddress(node.host, node.webPort), 2_500)
                    }
                    latencyMs = (System.nanoTime() - started) / 1_000_000L
                    true
                }.getOrDefault(false)
            } else {
                reachable = true
            }
            hint = if (reachable) {
                "已通过外部 Tailscale 网络接入"
            } else {
                "外部 Tailscale 已开启但目标节点暂不可达"
            }
        }

        // 4. Unpaired with embedded tsnet ready: never block user with external Tailscale prompt
        if (mode == "none" && embeddedAvailable) {
            mode = "embedded"
            reachable = true
            hint = if (vault.isPaired()) {
                "内嵌安全网络待命中，可自动重连集群"
            } else {
                "已内置安全网络引擎，扫码即可一键直连或自动入网"
            }
        }

        if (mode == "none") {
            hint = "未检测到私有网络，可在同一局域网扫码直连或开启 Tailscale"
        }

        return JSONObject().apply {
            put("checked", true)
            put("reachable", reachable)
            put("mode", mode)
            put("embeddedAvailable", embeddedAvailable)
            tailnetIp?.let { put("tailnetIp", it) }
            node?.label?.let { put("activeNodeLabel", it) }
            latencyMs?.let { put("latencyMs", it) }
            hint?.let { put("hint", it) }
            pairingProgress?.let { put("pairingProgress", it) }
        }
    }

    private fun probeNodeViaPinnedClient(node: UpstreamNodeEndpoint, proxyConfig: TsnetProxyConfig): Boolean {
        return runCatching {
            val client = CryptoUtils.getGoTlsProxiedOkHttpClient(
                expectedSpkiPin = node.spkiPin,
                wsMode = false,
                tlsProxyInfo = tsnetController?.ensureTlsProxy(),
                useTsnetRoute = true,
                fallbackProxyConfig = proxyConfig,
                connectTimeoutSec = 4L,
            )
            val hostFormatted = if (node.host.contains(':') && !node.host.startsWith('[')) "[${node.host}]" else node.host
            val req = Request.Builder()
                .url("https://$hostFormatted:${node.webPort}/api/health")
                .get()
                .build()
            client.newCall(req).execute().use { res ->
                res.code in 200..499
            }
        }.getOrDefault(false)
    }

    private fun findLocalTailnetIp(): String? {
        return runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return null
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address) {
                        val b = addr.address
                        val b0 = b[0].toInt() and 0xFF
                        val b1 = b[1].toInt() and 0xFF
                        if (b0 == 100 && (b1 and 0xC0) == 64) {
                            return addr.hostAddress
                        }
                    }
                }
            }
            null
        }.getOrNull()
    }

    private fun isAllowedGithubAssetUrl(rawUrl: String): Boolean {
        val uri = runCatching { Uri.parse(rawUrl) }.getOrNull() ?: return false
        val host = uri.host?.lowercase() ?: return false
        return uri.scheme?.lowercase() == "https" && host in ALLOWED_GITHUB_HOSTS
    }

    private fun isNewerSemver(candidate: String, current: String): Boolean {
        val cMatch = SEMVER_STRICT.matchEntire(candidate.trim().removePrefix("v")) ?: return false
        val curClean = current.trim().removePrefix("v").substringBefore('-').substringBefore('+')
        val curMatch = SEMVER_STRICT.matchEntire(curClean) ?: return false
        for (i in 1..3) {
            val cv = cMatch.groupValues[i].toInt()
            val curV = curMatch.groupValues[i].toInt()
            if (cv != curV) return cv > curV
        }
        return false
    }

    private fun checkGithubApkUpdate(): JSONObject {
        return try {
            val req = Request.Builder()
                .url(GITHUB_RELEASES_API)
                .header("Accept", "application/vnd.github+json")
                .header("User-Agent", "starhive-android/${BuildConfig.VERSION_NAME}")
                .build()
            publicHttpClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) {
                    return JSONObject().put("status", "error").put("error", "GitHub API HTTP ${res.code}")
                }
                val release = JSONObject(res.body?.string().orEmpty())
                val tag = release.optString("tag_name").trim().removePrefix("v")
                val assets = release.optJSONArray("assets")
                var apkUrl: String? = null
                var shaUrl: String? = null
                if (assets != null) {
                    for (i in 0 until assets.length()) {
                        val a = assets.getJSONObject(i)
                        val name = a.optString("name")
                        val dl = a.optString("browser_download_url")
                        if (name.endsWith("-android-arm64.apk") && isAllowedGithubAssetUrl(dl)) apkUrl = dl
                        if (name.endsWith("-android-arm64.apk.sha256") && isAllowedGithubAssetUrl(dl)) shaUrl = dl
                    }
                }
                if (SEMVER_STRICT.matches(tag) &&
                    isNewerSemver(tag, BuildConfig.VERSION_NAME) &&
                    apkUrl != null &&
                    shaUrl != null
                ) {
                    pendingUpdate.set(PendingUpdate(version = tag, apkUrl = apkUrl, shaUrl = shaUrl))
                    JSONObject().put("status", "available").put("version", tag)
                } else {
                    pendingUpdate.set(null)
                    JSONObject().put("status", "idle").put("version", BuildConfig.VERSION_NAME)
                }
            }
        } catch (e: Exception) {
            JSONObject().put("status", "error").put("error", e.message ?: "update check failed")
        }
    }

    private fun downloadVerifyAndPromptInstallApk() {
        if (!installInProgress.compareAndSet(false, true)) {
            throw IllegalStateException("APK update already in progress")
        }
        try {
            val pending = pendingUpdate.get() ?: throw IllegalStateException("no pending APK update")
            val apkUrl = pending.apkUrl
            val shaUrl = pending.shaUrl
            val ver = pending.version.takeIf { SEMVER_STRICT.matches(it) }
                ?: throw IllegalStateException("invalid release version format")
            require(isAllowedGithubAssetUrl(apkUrl) && isAllowedGithubAssetUrl(shaUrl)) {
                "untrusted APK download URL"
            }

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !activity.packageManager.canRequestPackageInstalls()
            ) {
                activity.runOnUiThread {
                    val intent = Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:${activity.packageName}"),
                    )
                    activity.startActivity(intent)
                }
                throw IllegalStateException("请先在系统设置中授予 Starhive 安装未知应用权限，授权后再次点击安装")
            }

            val expectedSha = publicHttpClient.newCall(Request.Builder().url(shaUrl).build()).execute().use { res ->
                if (!res.isSuccessful) throw IllegalStateException("failed to fetch APK sha256")
                res.body?.string().orEmpty().trim().split(Regex("\\s+")).firstOrNull()?.lowercase()
                    ?.takeIf { it.length == 64 && it.all { c -> c in '0'..'9' || c in 'a'..'f' } }
                    ?: throw IllegalStateException("invalid APK sha256 file format")
            }

            val updatesDir = File(activity.cacheDir, "updates").apply { mkdirs() }
            val tmpApk = File(updatesDir, ".Starhive-$ver-android-arm64.apk.tmp")
            val finalApk = File(updatesDir, "Starhive-$ver-android-arm64.apk")

            // Stream APK directly to disk while hashing (prevents OOM on large APKs)
            publicHttpClient.newCall(Request.Builder().url(apkUrl).build()).execute().use { res ->
                if (!res.isSuccessful) throw IllegalStateException("failed to download APK (HTTP ${res.code})")
                val bodyStream = res.body?.byteStream() ?: throw IllegalStateException("empty APK body")
                val digest = MessageDigest.getInstance("SHA-256")
                val buf = ByteArray(32 * 1024)
                var total = 0L
                try {
                    FileOutputStream(tmpApk).use { fos ->
                        while (true) {
                            val n = bodyStream.read(buf)
                            if (n <= 0) break
                            total += n
                            if (total > MAX_APK_BYTES) throw SecurityException("APK exceeds maximum size limit")
                            digest.update(buf, 0, n)
                            fos.write(buf, 0, n)
                        }
                        fos.fd.sync()
                    }
                } catch (e: Exception) {
                    tmpApk.delete()
                    throw e
                }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                if (!CryptoUtils.constantTimeEquals(actualSha, expectedSha)) {
                    tmpApk.delete()
                    throw SecurityException("APK SHA-256 verification failed")
                }
                if (finalApk.exists()) finalApk.delete()
                if (!tmpApk.renameTo(finalApk)) {
                    tmpApk.delete()
                    throw IllegalStateException("failed to finalize downloaded APK")
                }
            }

            val apkUri = FileProvider.getUriForFile(
                activity,
                "${activity.packageName}.fileprovider",
                finalApk,
            )
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(apkUri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.runOnUiThread { activity.startActivity(intent) }
        } finally {
            installInProgress.set(false)
        }
    }
}
