package dev.starhive.app

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.view.HapticFeedbackConstants
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.core.view.WindowInsetsControllerCompat
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.util.concurrent.Executors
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
    private val webBundleManager: AndroidWebBundleManager? = null,
    private val dedupeStore: ConfirmationDedupeStore = ConfirmationDedupeStore(activity.applicationContext),
    private val powerModeController: PowerModeController? = null,
) {
    companion object {
        const val WEB_MESSAGE_OBJECT_NAME = "_StarhiveNativePort"
        private const val TAILSCALE_PACKAGE = "com.tailscale.ipn"
        private const val PLAY_STORE_TAILSCALE =
            "https://play.google.com/store/apps/details?id=com.tailscale.ipn"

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
    private val apkUpdater = AndroidApkUpdater(
        prefsStore = SharedPrefsApkUpdatePrefsStore(activity.applicationContext),
        isUnmeteredNetwork = { AndroidApkUpdater.isUnmeteredNetwork(activity.applicationContext) },
        updatesDirProvider = { File(activity.cacheDir, "updates") },
        webBundleManager = webBundleManager,
        onStateChanged = { stateJson -> dispatchUpdateStateToJs(stateJson.toString()) },
    )
    private val legacyBridgeToken = AtomicReference<String>(CryptoUtils.randomTokenHex(24))
    private val pendingInstallAfterPermissionGrant = AtomicBoolean(false)

    private val installResultListener: (ApkPackageInstaller.Companion.InstallResultEvent) -> Unit = { event ->
        when (event.kind) {
            ApkPackageInstaller.Companion.InstallResultKind.PENDING_USER_ACTION -> {
                apkUpdater.markInstalling(event.version)
            }
            ApkPackageInstaller.Companion.InstallResultKind.SUCCESS -> {
                apkUpdater.markInstallSucceeded()
            }
            ApkPackageInstaller.Companion.InstallResultKind.ABORTED -> {
                apkUpdater.markInstallAborted(File(activity.cacheDir, "updates"))
            }
            ApkPackageInstaller.Companion.InstallResultKind.FAILURE -> {
                apkUpdater.markInstallError(event.message)
            }
        }
    }

    init {
        ApkPackageInstaller.addResultListener(installResultListener)
    }

    @Volatile
    private var currentWebViewUrl: String? = null

    @Volatile
    private var webMessageListenerEnabled: Boolean = false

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
          const updateStateListeners = new Set();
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

          window.__starhiveAndroidDispatchUpdateState = function(stateJson) {
            let parsed = null;
            try { parsed = stateJson ? JSON.parse(stateJson) : null; } catch (_) {}
            if (!parsed) return;
            updateStateListeners.forEach(function(fn) { try { fn(parsed); } catch (_) {} });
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
            openLocalFile: function(payload) { return callAsync('openLocalFile', payload || {}); },
            saveLocalFile: function(payload) { return callAsync('saveLocalFile', payload || {}); },
            syncStatusBarTheme: function(theme) { return callAsync('syncStatusBarTheme', { theme: theme }); },
            haptic: function(kind) { return callAsync('haptic', { kind: kind }); },
            getUpdateState: function() { return callAsync('getUpdateState'); },
            checkForUpdates: function() { return callAsync('checkForUpdates'); },
            installUpdate: function() { return callAsync('installUpdate'); },
            setAutoUpdatePolicy: function(policy) {
              return callAsync('setAutoUpdatePolicy', { policy: String(policy || '') });
            },
            dismissUpdateVersion: function(version) {
              return callAsync('dismissUpdateVersion', { version: String(version || '') });
            },
            onUpdateState: function(listener) {
              updateStateListeners.add(listener);
              return function() { updateStateListeners.delete(listener); };
            },
            notifyAttention: function(payload) { return callAsync('notifyAttention', payload || {}); },
            cancelAttentionNotification: function(id) { return callAsync('cancelAttentionNotification', { id: String(id || '') }); },
            getNotificationSettings: function() { return callAsync('getNotificationSettings'); },
            setNotificationSettings: function(patch) { return callAsync('setNotificationSettings', patch || {}); },
            sendTestNotification: function(opts) {
              return callAsync('sendTestNotification', opts && typeof opts === 'object' ? opts : {});
            },
            getPowerMode: function() { return callAsync('getPowerMode'); },
            setPowerMode: function(mode) { return callAsync('setPowerMode', { mode: String(mode || '') }); },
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
                    put("version", webBundleManager?.effectiveVersion() ?: BuildConfig.VERSION_NAME)
                    put("shellVersion", BuildConfig.VERSION_NAME)
                    put("bundleSource", webBundleManager?.bundleSource() ?: "builtin")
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
                val safeUrl = ExternalUrlLauncher.normalizeExternalUrl(rawUrl, proxyServer.port)
                if (safeUrl == null) {
                    resolveJs(callId, true, "false")
                    return
                }
                activity.runOnUiThread {
                    val ok = ExternalUrlLauncher.openExternal(activity, safeUrl, proxyServer.port)
                    resolveJs(callId, true, ok.toString())
                }
            }
            "openLocalFile" -> ioExecutor.execute {
                try {
                    val decoded = LocalFileHelper.decodePayload(argJson, blockApkInstallMime = true)
                    val file = LocalFileHelper.prepareOpenFile(activity, decoded)
                    activity.runOnUiThread {
                        val res = runCatching {
                            LocalFileHelper.launchViewIntent(activity, file, decoded)
                        }.getOrElse { err ->
                            JSONObject()
                                .put("opened", false)
                                .put("filename", decoded.filename)
                                .put("reason", err.message ?: "open_failed")
                        }
                        resolveJs(callId, true, res.toString())
                    }
                } catch (e: Exception) {
                    resolveJs(callId, false, JSONObject().put("error", e.message ?: "openLocalFile failed").toString())
                }
            }
            "saveLocalFile" -> ioExecutor.execute {
                try {
                    val decoded = LocalFileHelper.decodePayload(argJson, blockApkInstallMime = false)
                    val res = LocalFileHelper.saveToDownloadsOrShare(activity, decoded) { chooser ->
                        activity.runOnUiThread {
                            runCatching { activity.startActivity(chooser) }
                        }
                    }
                    resolveJs(callId, true, res.toString())
                } catch (e: Exception) {
                    resolveJs(callId, false, JSONObject().put("error", e.message ?: "saveLocalFile failed").toString())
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
                if (dedupeStore.hasSeen(payload.id)) {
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
            "sendTestNotification" -> {
                val delayMs = runCatching {
                    if (argJson.isNullOrBlank()) 0L else JSONObject(argJson).optLong("delayMs", 0L)
                }.getOrDefault(0L).coerceIn(0L, LocalNotificationHelper.MAX_TEST_NOTIFICATION_DELAY_MS)
                val respondTest = {
                    val (sent, reason) = LocalNotificationHelper.sendTestNotification(activity, delayMs)
                    val res = JSONObject().put("sent", sent)
                    if (reason != null) res.put("reason", reason)
                    if (delayMs > 0L) res.put("scheduledDelayMs", delayMs)
                    resolveJs(callId, true, res.toString())
                }
                if (!LocalNotificationHelper.canPostNotifications(activity) &&
                    Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                ) {
                    activity.runOnUiThread {
                        requestNotificationPermission { _ -> respondTest() }
                    }
                } else {
                    respondTest()
                }
            }
            "getPowerMode" -> {
                val snap = powerModeController?.toStatusJson() ?: JSONObject()
                    .put("mode", PowerMode.SMART.wireValue)
                    .put("tier", PowerTier.L2_FOREGROUND.wireValue)
                    .put("runningTasksCount", 0)
                    .put("isCharging", false)
                    .put("lanBypassActive", tsnetController?.isLanBypassActive() == true)
                resolveJs(callId, true, snap.toString())
            }
            "setPowerMode" -> {
                val parsed = PowerModeController.parseModePatch(argJson) ?: PowerMode.SMART
                val ctl = powerModeController
                val snap = if (ctl != null) {
                    ctl.setMode(parsed)
                    if (ctl.getTier() == PowerTier.L2_FOREGROUND &&
                        ctl.shouldPrewarmForegroundServiceInL2() &&
                        vault.isPaired() &&
                        !NotificationSyncService.isRunning()
                    ) {
                        NotificationSyncService.start(activity.applicationContext)
                    }
                    ctl.toStatusJson()
                } else {
                    JSONObject()
                        .put("mode", parsed.wireValue)
                        .put("tier", PowerTier.L2_FOREGROUND.wireValue)
                        .put("runningTasksCount", 0)
                        .put("isCharging", false)
                        .put("lanBypassActive", tsnetController?.isLanBypassActive() == true)
                }
                resolveJs(callId, true, snap.toString())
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
            "getUpdateState" -> {
                resolveJs(callId, true, apkUpdater.getUpdateState().toString())
            }
            "setAutoUpdatePolicy" -> {
                val rawPolicy = runCatching { JSONObject(argJson).optString("policy", "") }.getOrDefault("")
                val next = apkUpdater.setAutoUpdatePolicy(rawPolicy)
                resolveJs(callId, true, next.toString())
                ioExecutor.execute {
                    runCatching {
                        apkUpdater.triggerAutoDownloadIfEligible(File(activity.cacheDir, "updates"))
                    }
                }
            }
            "dismissUpdateVersion" -> {
                val version = runCatching { JSONObject(argJson).optString("version", "") }.getOrDefault("")
                val next = apkUpdater.dismissUpdateVersion(version)
                resolveJs(callId, true, next.toString())
            }
            "checkForUpdates" -> ioExecutor.execute {
                resolveJs(callId, true, checkGithubApkUpdate().toString())
            }
            "installUpdate" -> ioExecutor.execute {
                try {
                    if (apkUpdater.isHotUpdateActive()) {
                        val applied = apkUpdater.applyPendingHotUpdate {
                            activity.runOnUiThread {
                                webView.reload()
                            }
                        }
                        if (!applied) {
                            throw IllegalStateException("热更新资源包尚未就绪，请重新检查更新")
                        }
                    } else {
                        downloadVerifyAndPromptInstallApk()
                    }
                    resolveJs(callId, true, "null")
                } catch (e: Exception) {
                    resolveJs(callId, false, JSONObject().put("error", e.message ?: "update failed").toString())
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

    fun dispatchUpdateStateToJs(stateJson: String) {
        val escaped = JSONObject.quote(stateJson)
        activity.runOnUiThread {
            webView.evaluateJavascript(
                "window.__starhiveAndroidDispatchUpdateState && window.__starhiveAndroidDispatchUpdateState($escaped);",
                null,
            )
        }
    }

    fun triggerSilentUpdateCheckIfDue() {
        ioExecutor.execute {
            runCatching {
                apkUpdater.checkForUpdates(
                    force = false,
                    autoDownload = true,
                    updatesDir = File(activity.cacheDir, "updates"),
                )
            }
        }
    }

    fun resumePendingInstallIfAuthorized() {
        if (!pendingInstallAfterPermissionGrant.compareAndSet(true, false)) return
        if (ApkPackageInstaller.hasInstallPermission(activity)) {
            ioExecutor.execute {
                runCatching { downloadVerifyAndPromptInstallApk() }
            }
        } else {
            apkUpdater.markInstallAborted(File(activity.cacheDir, "updates"))
        }
    }

    fun shutdown() {
        ApkPackageInstaller.removeResultListener(installResultListener)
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

    private fun checkGithubApkUpdate(): JSONObject {
        return apkUpdater.checkForUpdates(
            force = true,
            autoDownload = true,
            updatesDir = File(activity.cacheDir, "updates"),
        )
    }

    private fun downloadVerifyAndPromptInstallApk() {
        val updatesDir = File(activity.cacheDir, "updates")
        apkUpdater.downloadVerifyAndInstall(
            updatesDir = updatesDir,
            ensureInstallPermission = {
                if (!ApkPackageInstaller.hasInstallPermission(activity)) {
                    pendingInstallAfterPermissionGrant.set(true)
                    activity.runOnUiThread {
                        ApkPackageInstaller.openUnknownSourcesSettings(activity)
                    }
                    throw IllegalStateException("请先在系统设置中授予 Starhive 安装未知应用权限，授权返回后将自动继续安装")
                }
            },
            launchInstaller = { finalApk ->
                val ver = apkUpdater.currentPendingUpdate()?.version ?: BuildConfig.VERSION_NAME
                ApkPackageInstaller.installApk(activity, finalApk, ver)
            },
        )
    }
}
