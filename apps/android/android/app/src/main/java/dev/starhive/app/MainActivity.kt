package dev.starhive.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.os.SystemClock
import android.provider.MediaStore
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.io.ByteArrayInputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Starhive Android pure client entry activity (`deviceKind = "client"`).
 * Boots the in-process `127.0.0.1` loopback proxy, injects the narrow `window.__STARHIVE_ANDROID__`
 * bridge at document start, restricts all WebView navigation and subresource requests strictly to
 * `http://127.0.0.1:<port>`, propagates Android 15 edge-to-edge safe-area & IME insets, wires
 * image-only `onShowFileChooser` (gallery + camera via FileProvider), QR scan & back stack.
 */
class MainActivity : AppCompatActivity() {
    companion object {
        internal const val IMAGE_MIME_TYPE = "image/*"
        internal const val ANY_MIME_TYPE = "*/*"
        internal const val CAMERA_CACHE_DIR = "camera_uploads"
        internal const val HARD_RESUME_BACKGROUND_THRESHOLD_MS =
            WebViewBackgroundFreezeController.DEFAULT_WS_DISCONNECT_DELAY_MS
        internal const val SILENT_UPDATE_COLD_START_DELAY_MS = 4_000L

        private val IMAGE_EXTENSIONS = setOf(
            ".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".avif", ".heic", ".heif",
        )

        internal fun shouldHardResetOnResume(
            pausedAtElapsedMs: Long?,
            nowElapsedMs: Long,
            networkChangedWhilePaused: Boolean,
            webSocketsDisconnected: Boolean = false,
            thresholdMs: Long = HARD_RESUME_BACKGROUND_THRESHOLD_MS,
        ): Boolean {
            if (networkChangedWhilePaused) return true
            if (!webSocketsDisconnected) return false
            if (pausedAtElapsedMs == null) return false
            return (nowElapsedMs - pausedAtElapsedMs) >= thresholdMs
        }

        internal fun computeInsetsCssScript(
            systemBarTopPx: Int,
            systemBarBottomPx: Int,
            imeBottomPx: Int,
            density: Float,
        ): String {
            val safeDensity = density.coerceAtLeast(1f)
            val topDp = systemBarTopPx.coerceAtLeast(0) / safeDensity
            val bottomDp = systemBarBottomPx.coerceAtLeast(0) / safeDensity
            val imeVisibleBottomPx = (imeBottomPx - systemBarBottomPx).coerceAtLeast(0)
            val imeDp = imeVisibleBottomPx / safeDensity
            return "document.documentElement.style.setProperty('--safe-area-top','${topDp}px');" +
                "document.documentElement.style.setProperty('--safe-area-bottom','${bottomDp}px');" +
                "document.documentElement.style.setProperty('--ime-inset-bottom','${imeDp}px');"
        }

        internal fun resolveAcceptedImageMime(acceptTypes: Array<String>?): String {
            if (acceptTypes == null || acceptTypes.isEmpty()) return ANY_MIME_TYPE
            val tokens = acceptTypes
                .flatMap { it.split(',') }
                .map { it.trim().lowercase() }
                .filter { it.isNotEmpty() }
            if (tokens.isEmpty()) return ANY_MIME_TYPE
            val allImage = tokens.all { t ->
                t.startsWith("image/") || t in IMAGE_EXTENSIONS
            }
            return if (allImage) IMAGE_MIME_TYPE else ANY_MIME_TYPE
        }

        internal fun buildQrScanOptions(): ScanOptions {
            return ScanOptions().apply {
                setCaptureActivity(PortraitCaptureActivity::class.java)
                setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                setPrompt("")
                setBeepEnabled(false)
                setOrientationLocked(true)
                setBarcodeImageEnabled(false)
            }
        }
    }

    private lateinit var app: StarhiveApplication
    private lateinit var vault: IdentityVault
    private lateinit var tsnetController: TsnetController
    private lateinit var dedupeStore: ConfirmationDedupeStore
    private lateinit var webBundleManager: AndroidWebBundleManager
    private lateinit var pairingClient: PairingClient
    private lateinit var proxyServer: LocalProxyServer
    private lateinit var webView: WebView
    private lateinit var bridge: StarhiveBridgePlugin
    private lateinit var freezeController: WebViewBackgroundFreezeController

    private var pendingQrCallback: ((QrScanOutcome) -> Unit)? = null
    private var pendingNotificationPermissionCallback: ((Boolean) -> Unit)? = null
    private var pendingNotificationTargetJson: String? = null
    private var pendingFileChooserCallback: ValueCallback<Array<Uri>>? = null
    private var pendingCameraPhotoUri: Uri? = null
    private var pendingCameraPhotoFile: File? = null
    private var lastInsetsScript: String? = null
    private var pageFinished = false

    @Volatile
    private var pausedAtElapsedMs: Long? = null

    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted && ::dedupeStore.isInitialized && ::vault.isInitialized) {
            NotificationSettingsController.onNotificationPermissionGranted(
                context = applicationContext,
                dedupeStore = dedupeStore,
                isPaired = vault.isPaired(),
            )
        }
        val cb = pendingNotificationPermissionCallback
        pendingNotificationPermissionCallback = null
        cb?.invoke(granted)
    }

    private val cameraPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (pendingQrCallback == null) return@registerForActivityResult
        if (granted) {
            launchPortraitQrScanner()
        } else {
            val cb = pendingQrCallback
            pendingQrCallback = null
            cb?.invoke(QrScanOutcome.Error("需要相机权限才能扫描二维码，请在系统设置中授予相机权限"))
        }
    }

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val cb = pendingQrCallback
        pendingQrCallback = null
        val contents = result?.contents
        if (contents.isNullOrBlank()) {
            cb?.invoke(QrScanOutcome.Cancelled)
        } else {
            cb?.invoke(QrScanOutcome.Success(contents))
        }
    }

    private fun startQrScanFlow(callback: (QrScanOutcome) -> Unit) {
        // Guard concurrent scan calls so previous Promise never hangs
        pendingQrCallback?.invoke(QrScanOutcome.Cancelled)
        pendingQrCallback = null

        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            callback(QrScanOutcome.Error("当前设备未检测到可用摄像头，请改用复制粘贴配对码"))
            return
        }

        pendingQrCallback = callback
        val hasCameraPermission = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.CAMERA,
        ) == PackageManager.PERMISSION_GRANTED
        if (hasCameraPermission) {
            launchPortraitQrScanner()
        } else {
            try {
                cameraPermissionLauncher.launch(Manifest.permission.CAMERA)
            } catch (_: Exception) {
                val cb = pendingQrCallback
                pendingQrCallback = null
                cb?.invoke(QrScanOutcome.Error("无法请求相机权限，请在系统设置中开启后重试"))
            }
        }
    }

    private fun launchPortraitQrScanner() {
        try {
            qrLauncher.launch(buildQrScanOptions())
        } catch (_: Exception) {
            val cb = pendingQrCallback
            pendingQrCallback = null
            cb?.invoke(QrScanOutcome.Error("无法启动扫码界面，请重试或改用粘贴配对码"))
        }
    }

    private val fileChooserLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val callback = pendingFileChooserCallback
        pendingFileChooserCallback = null
        val cameraUri = pendingCameraPhotoUri
        pendingCameraPhotoUri = null
        val cameraFile = pendingCameraPhotoFile
        pendingCameraPhotoFile = null

        if (callback == null) {
            cameraFile?.delete()
            return@registerForActivityResult
        }

        if (result.resultCode != Activity.RESULT_OK) {
            cameraFile?.delete()
            callback.onReceiveValue(null)
            return@registerForActivityResult
        }

        val uris = extractChooserUris(result.data, cameraUri, cameraFile)
        callback.onReceiveValue(uris)
    }

    private fun cancelPendingFileChooser() {
        pendingFileChooserCallback?.onReceiveValue(null)
        pendingFileChooserCallback = null
        pendingCameraPhotoUri = null
        pendingCameraPhotoFile?.delete()
        pendingCameraPhotoFile = null
    }

    private fun extractChooserUris(
        data: Intent?,
        cameraUri: Uri?,
        cameraFile: File?,
    ): Array<Uri>? {
        val picked = ArrayList<Uri>()
        val clip = data?.clipData
        if (clip != null && clip.itemCount > 0) {
            for (i in 0 until clip.itemCount) {
                clip.getItemAt(i)?.uri?.let { picked.add(it) }
            }
        } else {
            data?.data?.let { picked.add(it) }
        }
        if (picked.isNotEmpty()) {
            cameraFile?.delete()
            return picked.toTypedArray()
        }
        if (cameraUri != null && cameraFile != null && cameraFile.exists() && cameraFile.length() > 0L) {
            return arrayOf(cameraUri)
        }
        cameraFile?.delete()
        return null
    }

    private fun createCameraCaptureIntent(): Intent? {
        return try {
            val dir = File(cacheDir, CAMERA_CACHE_DIR).apply { mkdirs() }
            val photoFile = File(dir, "capture-${UUID.randomUUID()}.jpg")
            val photoUri = FileProvider.getUriForFile(this, "${packageName}.fileprovider", photoFile)
            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, photoUri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            if (intent.resolveActivity(packageManager) == null) {
                photoFile.delete()
                null
            } else {
                pendingCameraPhotoFile = photoFile
                pendingCameraPhotoUri = photoUri
                intent
            }
        } catch (_: Exception) {
            pendingCameraPhotoFile?.delete()
            pendingCameraPhotoFile = null
            pendingCameraPhotoUri = null
            null
        }
    }

    private fun ensureNotificationPermissionAndSync() {
        if (!::dedupeStore.isInitialized || !::vault.isInitialized || !vault.isPaired()) return
        if (LocalNotificationHelper.canPostNotifications(this)) {
            NotificationSettingsController.onNotificationPermissionGranted(
                context = applicationContext,
                dedupeStore = dedupeStore,
                isPaired = true,
            )
            NotificationSyncService.syncWithSettings(applicationContext)
        } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            !dedupeStore.hasPromptedNotificationPermission()
        ) {
            dedupeStore.markNotificationPermissionPrompted()
            runCatching { notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS) }
        }
    }

    private fun reconcileNotificationSyncOnResume() {
        if (!::dedupeStore.isInitialized || !::vault.isInitialized || !vault.isPaired()) return
        if (!LocalNotificationHelper.canPostNotifications(this)) return
        NotificationSettingsController.onNotificationPermissionGranted(
            context = applicationContext,
            dedupeStore = dedupeStore,
            isPaired = true,
        )
        NotificationSyncService.syncWithSettings(applicationContext)
    }

    private fun applySystemBarAppearance(isLight: Boolean) {
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = isLight
        controller.isAppearanceLightNavigationBars = isLight
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        val isNightMode =
            (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        applySystemBarAppearance(isLight = !isNightMode)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        app = StarhiveApplication.from(this)
        vault = app.vault
        tsnetController = app.tsnetController
        dedupeStore = app.dedupeStore
        webBundleManager = AndroidWebBundleManager(
            bundlesRootDir = File(filesDir, "web-bundles"),
        )
        webBundleManager.prepareActiveBundleOnBoot()
        if (vault.isPaired()) {
            app.ensureNetworkReadyPreferringLan()
            ensureNotificationPermissionAndSync()
        }
        pairingClient = PairingClient(vault, tsnetController) {
            runOnUiThread {
                ensureNotificationPermissionAndSync()
                app.fcmPushRegistrar.syncRegistrationAsync(app)
                if (::webView.isInitialized) webView.reload()
            }
        }
        proxyServer = LocalProxyServer(
            context = applicationContext,
            vault = vault,
            pairingClient = pairingClient,
            tsnetController = tsnetController,
            webBundleManager = webBundleManager,
            sessionStore = app.sessionStore,
            onRevokedCallback = { reason ->
                NotificationWatchdogWorker.cancel(applicationContext)
                NotificationSyncService.stop(applicationContext)
                dedupeStore.clearAll()
                app.powerModeController.clearAll()
                // Let JS `onHostRevoked` show the revocation toast and switch cleanly to onboarding without clobbering it
                if (::bridge.isInitialized) bridge.dispatchRevokedToJs(reason)
            },
        )
        val loopbackPort = proxyServer.start()

        webView = WebView(this)
        setContentView(webView)

        // Propagate Android 15 edge-to-edge system bar & IME insets cleanly to CSS variables
        ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            v.setPadding(bars.left, 0, bars.right, 0)
            val script = computeInsetsCssScript(bars.top, bars.bottom, ime.bottom, density)
            lastInsetsScript = script
            webView.evaluateJavascript(script, null)
            insets
        }

        bridge = StarhiveBridgePlugin(
            activity = this,
            webView = webView,
            vault = vault,
            proxyServer = proxyServer,
            tsnetController = tsnetController,
            webBundleManager = webBundleManager,
            dedupeStore = dedupeStore,
            powerModeController = app.powerModeController,
            launchQrScanner = { callback ->
                startQrScanFlow(callback)
            },
            requestNotificationPermission = { callback ->
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
                    callback(true)
                } else {
                    pendingNotificationPermissionCallback?.invoke(false)
                    pendingNotificationPermissionCallback = callback
                    notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                }
            },
        )

        @Suppress("DEPRECATION")
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            allowFileAccessFromFileURLs = false
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = true
            setSupportMultipleWindows(true)
        }
        val allowedOrigin = "http://127.0.0.1:$loopbackPort"
        val allowedOriginUri = Uri.parse(allowedOrigin)
        val isAllowedLoopbackUri: (Uri?) -> Boolean = { uri ->
            uri != null &&
                uri.scheme?.lowercase() == "http" &&
                uri.host == "127.0.0.1" &&
                uri.port == loopbackPort
        }

        // Prefer origin- & main-frame-scoped WebMessageListener so sandboxed `<iframe srcDoc>`
        // can never reach native bridge methods; fall back to addJavascriptInterface only on old WebViews.
        val hasWebMessageListener = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
        bridge.setWebMessageListenerEnabled(hasWebMessageListener)
        if (hasWebMessageListener) {
            WebViewCompat.addWebMessageListener(
                webView,
                StarhiveBridgePlugin.WEB_MESSAGE_OBJECT_NAME,
                setOf(allowedOrigin),
            ) { _, message, sourceOrigin, isMainFrame, _ ->
                bridge.handleWebMessage(
                    rawMessage = message.data,
                    sourceOrigin = sourceOrigin,
                    isMainFrame = isMainFrame,
                    allowedOriginUri = allowedOriginUri,
                )
            }
        } else {
            webView.addJavascriptInterface(bridge, "_StarhiveNative")
        }

        val hasDocStartScript = WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        if (hasDocStartScript) {
            WebViewCompat.addDocumentStartJavaScript(webView, bridge.buildInjectedJs(), setOf(allowedOrigin))
        }

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val uri = request?.url
                if (isAllowedLoopbackUri(uri)) {
                    return false
                }
                if (request?.isForMainFrame != false) {
                    ExternalUrlLauncher.openExternal(this@MainActivity, uri?.toString(), loopbackPort)
                }
                return true
            }

            override fun shouldInterceptRequest(
                view: WebView?,
                request: WebResourceRequest?,
            ): WebResourceResponse? {
                val uri = request?.url
                if (isAllowedLoopbackUri(uri) || uri?.scheme == "data" || uri?.scheme == "blob") {
                    return null
                }
                // Block all external subresource requests (prevents tracking / LAN probing)
                return WebResourceResponse(
                    "text/plain",
                    "utf-8",
                    403,
                    "Forbidden",
                    emptyMap(),
                    ByteArrayInputStream(ByteArray(0)),
                )
            }

            override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                super.onPageStarted(view, url, favicon)
                bridge.onWebViewUrlChanged(url)
                if (!hasDocStartScript && isAllowedLoopbackUri(url?.let { Uri.parse(it) })) {
                    view?.evaluateJavascript(bridge.buildInjectedJs(), null)
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                pageFinished = true
                val isAllowedLoopback = isAllowedLoopbackUri(url?.let { Uri.parse(it) })
                val script = lastInsetsScript
                if (script != null && isAllowedLoopback) {
                    view?.evaluateJavascript(script, null)
                }
                if (isAllowedLoopback) {
                    webBundleManager.markActiveBundleHealthy()
                    // Fallback sync for older WebViews without DOCUMENT_START_SCRIPT so status bar
                    // contrast always matches the active web scheme on onboarding & main views.
                    view?.evaluateJavascript("document.documentElement.dataset.scheme || ''") { raw ->
                        val scheme = raw?.trim()?.trim('"')
                        if (scheme == "light" || scheme == "dark") {
                            applySystemBarAppearance(isLight = scheme == "light")
                        }
                    }
                }
                val queuedTarget = pendingNotificationTargetJson
                if (queuedTarget != null && isAllowedLoopback) {
                    pendingNotificationTargetJson = null
                    bridge.dispatchNotificationClickToJs(queuedTarget)
                }
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onCreateWindow(
                view: WebView?,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?,
            ): Boolean {
                if (!isUserGesture || view == null) return false
                val hitUrl = view.hitTestResult?.extra
                if (!hitUrl.isNullOrBlank() && ExternalUrlLauncher.isSafeExternalUrl(hitUrl, loopbackPort)) {
                    ExternalUrlLauncher.openExternal(this@MainActivity, hitUrl, loopbackPort)
                    return false
                }
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val disposed = AtomicBoolean(false)
                val tempWebView = WebView(this@MainActivity)
                val destroyTemp = {
                    if (disposed.compareAndSet(false, true)) {
                        tempWebView.destroy()
                    }
                }
                tempWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        subView: WebView?,
                        request: WebResourceRequest?,
                    ): Boolean {
                        ExternalUrlLauncher.openExternal(
                            this@MainActivity,
                            request?.url?.toString(),
                            loopbackPort,
                        )
                        destroyTemp()
                        return true
                    }

                    override fun shouldInterceptRequest(
                        subView: WebView?,
                        request: WebResourceRequest?,
                    ): WebResourceResponse {
                        return WebResourceResponse(
                            "text/plain",
                            "utf-8",
                            403,
                            "Forbidden",
                            emptyMap(),
                            ByteArrayInputStream(ByteArray(0)),
                        )
                    }
                }
                tempWebView.postDelayed({ destroyTemp() }, 3_000L)
                transport.webView = tempWebView
                resultMsg.sendToTarget()
                return true
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                // Guard concurrent calls so a previous <input type="file"> never hangs permanently
                cancelPendingFileChooser()
                if (filePathCallback == null) return false

                pendingFileChooserCallback = filePathCallback
                val mime = resolveAcceptedImageMime(fileChooserParams?.acceptTypes)
                val imageOnly = mime == IMAGE_MIME_TYPE
                val pickIntent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = mime
                    if (imageOnly) {
                        putExtra(Intent.EXTRA_MIME_TYPES, arrayOf(IMAGE_MIME_TYPE))
                    }
                    if (fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }
                val cameraIntent = if (imageOnly) createCameraCaptureIntent() else null
                val chooserTitle = if (imageOnly) "选择图片" else "选择文件"
                val chooserIntent = Intent.createChooser(pickIntent, chooserTitle).apply {
                    if (cameraIntent != null) {
                        putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(cameraIntent))
                    }
                }
                return try {
                    fileChooserLauncher.launch(chooserIntent)
                    true
                } catch (_: Exception) {
                    cancelPendingFileChooser()
                    false
                }
            }
        }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    bridge.dispatchBackToJs {
                        if (webView.canGoBack()) {
                            webView.goBack()
                        } else {
                            finish()
                        }
                    }
                }
            },
        )

        pendingNotificationTargetJson =
            intent?.getStringExtra(LocalNotificationHelper.EXTRA_NOTIFICATION_TARGET_JSON)

        val bootUrl = proxyServer.bootstrapUrl()
        bridge.onWebViewUrlChanged(bootUrl)
        webView.loadUrl(bootUrl)

        val mainHandler = Handler(Looper.getMainLooper())
        freezeController = WebViewBackgroundFreezeController(
            scheduleDelayed = { delayMs, task ->
                mainHandler.postDelayed(task, delayMs)
                Runnable { mainHandler.removeCallbacks(task) }
            },
            onNotifyBackground = {
                if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                    webView.evaluateJavascript(
                        "try{if(typeof window.__starhiveAndroidOnBackground==='function')window.__starhiveAndroidOnBackground();}catch(_){}",
                        null,
                    )
                }
            },
            onNotifyForeground = {
                if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                    webView.evaluateJavascript(
                        "try{if(typeof window.__starhiveAndroidOnForeground==='function')window.__starhiveAndroidOnForeground();}catch(_){}",
                        null,
                    )
                }
            },
            onDisconnectWebSockets = {
                if (::proxyServer.isInitialized) proxyServer.closeActiveWebSocketsGracefully("app_backgrounded")
            },
            onFreezeWebView = {
                if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                    webView.onPause()
                    webView.pauseTimers()
                }
            },
            onUnfreezeWebView = {
                if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                    webView.resumeTimers()
                    webView.onResume()
                }
            },
            onNotifyTrimMemory = { level ->
                if (!isFinishing && !isDestroyed && ::webView.isInitialized) {
                    webView.evaluateJavascript(
                        "try{if(typeof window.__starhiveAndroidOnTrimMemory==='function')window.__starhiveAndroidOnTrimMemory($level);}catch(_){}",
                        null,
                    )
                }
            },
            onCloseIdleConnections = {
                if (::tsnetController.isInitialized) tsnetController.closeIdleConnections()
            },
        )

        webView.postDelayed(
            {
                if (!isFinishing && !isDestroyed && ::bridge.isInitialized) {
                    bridge.triggerSilentUpdateCheckIfDue()
                }
            },
            SILENT_UPDATE_COLD_START_DELAY_MS,
        )
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val targetJson = intent.getStringExtra(LocalNotificationHelper.EXTRA_NOTIFICATION_TARGET_JSON)
        if (!targetJson.isNullOrBlank()) {
            if (pageFinished && ::bridge.isInitialized) {
                bridge.dispatchNotificationClickToJs(targetJson)
            } else {
                pendingNotificationTargetJson = targetJson
            }
        }
    }

    override fun onStart() {
        super.onStart()
        if (::app.isInitialized) app.onActivityStarted()
        if (::freezeController.isInitialized) freezeController.onForeground()
    }

    override fun onStop() {
        if (::freezeController.isInitialized) freezeController.onBackground()
        if (::app.isInitialized) app.onActivityStopped()
        super.onStop()
    }

    override fun onTrimMemory(level: Int) {
        super.onTrimMemory(level)
        if (::freezeController.isInitialized) freezeController.onTrimMemory(level)
    }

    override fun onPause() {
        super.onPause()
        pausedAtElapsedMs = SystemClock.elapsedRealtime()
    }

    override fun onResume() {
        super.onResume()
        reconcileNotificationSyncOnResume()
        if (::bridge.isInitialized) {
            bridge.resumePendingInstallIfAuthorized()
            bridge.triggerSilentUpdateCheckIfDue()
        }
        val pausedAt = pausedAtElapsedMs
        pausedAtElapsedMs = null
        val wsDisconnected = if (::freezeController.isInitialized) {
            freezeController.consumeWebSocketsDisconnected()
        } else {
            false
        }
        val netChanged = pausedAt != null && ::app.isInitialized && app.hasNetworkChangedSince(pausedAt)

        val needHardReset = shouldHardResetOnResume(
            pausedAtElapsedMs = pausedAt,
            nowElapsedMs = SystemClock.elapsedRealtime(),
            networkChangedWhilePaused = netChanged,
            webSocketsDisconnected = wsDisconnected,
        )
        if (!needHardReset) {
            if (::bridge.isInitialized) bridge.dispatchResumeToJs()
            return
        }

        val finishResume = {
            runOnUiThread {
                if (!isFinishing && !isDestroyed && ::bridge.isInitialized) {
                    bridge.dispatchResumeToJs()
                }
            }
        }
        if (::tsnetController.isInitialized) {
            tsnetController.rebind(onComplete = finishResume)
        } else {
            finishResume()
        }
    }

    override fun onDestroy() {
        if (::freezeController.isInitialized) freezeController.onDestroy()
        cancelPendingFileChooser()
        pendingQrCallback?.invoke(QrScanOutcome.Cancelled)
        pendingQrCallback = null
        pendingNotificationPermissionCallback?.invoke(false)
        pendingNotificationPermissionCallback = null
        if (::bridge.isInitialized) bridge.shutdown()
        if (::pairingClient.isInitialized) pairingClient.shutdown()
        if (::proxyServer.isInitialized) proxyServer.stop()
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }
}
