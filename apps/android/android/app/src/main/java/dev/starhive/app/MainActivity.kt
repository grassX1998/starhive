package dev.starhive.app

import android.annotation.SuppressLint
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.OnBackPressedCallback
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import java.io.ByteArrayInputStream

/**
 * Starhive Android pure client entry activity (`deviceKind = "client"`).
 * Boots the in-process `127.0.0.1` loopback proxy, injects the narrow `window.__STARHIVE_ANDROID__`
 * bridge at document start, restricts all WebView navigation and subresource requests strictly to
 * `http://127.0.0.1:<port>`, propagates Android 15 edge-to-edge safe-area insets, and wires QR scan & back stack.
 */
class MainActivity : AppCompatActivity() {
    private lateinit var vault: IdentityVault
    private lateinit var pairingClient: PairingClient
    private lateinit var proxyServer: LocalProxyServer
    private lateinit var webView: WebView
    private lateinit var bridge: StarhiveBridgePlugin

    private var pendingQrCallback: ((String?) -> Unit)? = null

    private val qrLauncher = registerForActivityResult(ScanContract()) { result ->
        val cb = pendingQrCallback
        pendingQrCallback = null
        cb?.invoke(result?.contents)
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        vault = IdentityVault(applicationContext)
        pairingClient = PairingClient(vault) {
            runOnUiThread {
                if (::webView.isInitialized) webView.reload()
            }
        }
        proxyServer = LocalProxyServer(
            context = applicationContext,
            vault = vault,
            pairingClient = pairingClient,
            onRevokedCallback = { reason ->
                // Let JS `onHostRevoked` show the revocation toast and switch cleanly to onboarding without clobbering it
                if (::bridge.isInitialized) bridge.dispatchRevokedToJs(reason)
            },
        )
        val loopbackPort = proxyServer.start()

        webView = WebView(this)
        setContentView(webView)

        // Propagate Android 15 edge-to-edge system bar insets cleanly to CSS safe-area variables
        ViewCompat.setOnApplyWindowInsetsListener(webView) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val density = resources.displayMetrics.density.coerceAtLeast(1f)
            val topDp = bars.top / density
            val bottomDp = bars.bottom / density
            v.setPadding(bars.left, 0, bars.right, 0)
            webView.evaluateJavascript(
                "document.documentElement.style.setProperty('--safe-area-top','${topDp}px');" +
                    "document.documentElement.style.setProperty('--safe-area-bottom','${bottomDp}px');",
                null,
            )
            insets
        }

        bridge = StarhiveBridgePlugin(
            activity = this,
            webView = webView,
            vault = vault,
            proxyServer = proxyServer,
            launchQrScanner = { callback ->
                // Guard concurrent scan calls so previous Promise never hangs
                pendingQrCallback?.invoke(null)
                pendingQrCallback = callback
                val opts = ScanOptions().apply {
                    setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    setPrompt("扫描 Starhive 节点配对二维码")
                    setBeepEnabled(false)
                    setOrientationLocked(true)
                }
                qrLauncher.launch(opts)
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
                return !isAllowedLoopbackUri(request?.url)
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

        val bootUrl = proxyServer.bootstrapUrl()
        bridge.onWebViewUrlChanged(bootUrl)
        webView.loadUrl(bootUrl)
    }

    override fun onResume() {
        super.onResume()
        if (::bridge.isInitialized) bridge.dispatchResumeToJs()
    }

    override fun onDestroy() {
        pendingQrCallback?.invoke(null)
        pendingQrCallback = null
        if (::bridge.isInitialized) bridge.shutdown()
        if (::pairingClient.isInitialized) pairingClient.shutdown()
        if (::proxyServer.isInitialized) proxyServer.stop()
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }
}
