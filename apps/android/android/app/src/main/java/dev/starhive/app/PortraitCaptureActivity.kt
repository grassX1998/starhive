package dev.starhive.app

import android.app.Activity
import android.content.pm.PackageManager
import android.os.Bundle
import android.view.View
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView

/**
 * Portrait-locked QR scanner activity replacing zxing's default `sensorLandscape` CaptureActivity.
 * Adapts to Android 15 edge-to-edge system bars, provides explicit close & flashlight controls,
 * and preserves zxing's continuous autofocus + aspect-preserving preview scaling.
 */
class PortraitCaptureActivity : CaptureActivity(), DecoratedBarcodeView.TorchListener {
    private var scannerView: DecoratedBarcodeView? = null
    private var torchButton: TextView? = null
    private var torchEnabled: Boolean = false

    override fun onCreate(savedInstanceState: Bundle?) {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        super.onCreate(savedInstanceState)
        val controller = WindowInsetsControllerCompat(window, window.decorView)
        controller.isAppearanceLightStatusBars = false
        controller.isAppearanceLightNavigationBars = false
    }

    override fun initializeContent(): DecoratedBarcodeView {
        setContentView(R.layout.activity_portrait_capture)
        val barcodeView = findViewById<DecoratedBarcodeView>(R.id.zxing_barcode_scanner)
        scannerView = barcodeView
        barcodeView.setTorchListener(this)
        // Hide zxing's built-in bottom status text because we render our own inset-aware hint bar.
        barcodeView.statusView?.visibility = View.GONE

        val topBar = findViewById<View>(R.id.qr_top_bar)
        val bottomBar = findViewById<View>(R.id.qr_bottom_bar)
        val closeBtn = findViewById<TextView>(R.id.qr_btn_close)
        val torchBtn = findViewById<TextView>(R.id.qr_btn_torch)
        torchButton = torchBtn

        closeBtn.setOnClickListener {
            setResult(Activity.RESULT_CANCELED)
            finish()
        }

        val hasFlash = packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)
        if (hasFlash) {
            torchBtn.visibility = View.VISIBLE
            updateTorchUi(false)
            torchBtn.setOnClickListener {
                if (torchEnabled) {
                    barcodeView.setTorchOff()
                } else {
                    barcodeView.setTorchOn()
                }
            }
        } else {
            torchBtn.visibility = View.GONE
        }

        val initialTopPadding = topBar.paddingTop
        val initialBottomPadding = bottomBar.paddingBottom
        val root = findViewById<View>(R.id.qr_scanner_root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            topBar.setPadding(
                topBar.paddingLeft,
                initialTopPadding + bars.top,
                topBar.paddingRight,
                topBar.paddingBottom,
            )
            bottomBar.setPadding(
                bottomBar.paddingLeft,
                bottomBar.paddingTop,
                bottomBar.paddingRight,
                initialBottomPadding + bars.bottom,
            )
            insets
        }
        ViewCompat.requestApplyInsets(root)

        return barcodeView
    }

    override fun onTorchOn() {
        torchEnabled = true
        updateTorchUi(true)
    }

    override fun onTorchOff() {
        torchEnabled = false
        updateTorchUi(false)
    }

    private fun updateTorchUi(enabled: Boolean) {
        val label = getString(if (enabled) R.string.qr_scanner_torch_off else R.string.qr_scanner_torch_on)
        torchButton?.text = label
        torchButton?.contentDescription = label
    }

    override fun onDestroy() {
        scannerView?.setTorchListener(null)
        scannerView = null
        torchButton = null
        super.onDestroy()
    }
}
