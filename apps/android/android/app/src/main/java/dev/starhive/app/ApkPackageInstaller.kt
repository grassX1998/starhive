package dev.starhive.app

import android.app.Activity
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.os.Build
import android.provider.Settings
import java.io.File
import java.io.FileInputStream
import java.io.OutputStream
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Modern `PackageInstaller` session-based APK installer.
 *
 * - On Android 12+ (API 31+), requests `USER_ACTION_NOT_REQUIRED` so eligible self-updates can
 *   install with minimal friction when permitted by the platform.
 * - Handles `STATUS_PENDING_USER_ACTION` transparently inside [ApkInstallResultReceiver] by
 *   launching the system confirmation Intent cleanly.
 * - Maps `STATUS_SUCCESS`, `STATUS_FAILURE_ABORTED`, `STATUS_FAILURE_STORAGE`, and other
 *   `PackageInstaller` status codes into clear user-facing outcomes.
 * - Guides users to `ACTION_MANAGE_UNKNOWN_APP_SOURCES` when `canRequestPackageInstalls()` is
 *   not yet granted.
 */
class ApkPackageInstaller {
    companion object {
        const val ACTION_INSTALL_RESULT = "dev.starhive.app.action.APK_INSTALL_RESULT"
        const val EXTRA_VERSION = "dev.starhive.app.extra.APK_VERSION"
        internal const val STREAM_ENTRY_NAME = "starhive-update.apk"

        enum class InstallResultKind {
            PENDING_USER_ACTION,
            SUCCESS,
            ABORTED,
            FAILURE,
        }

        data class InstallResultEvent(
            val kind: InstallResultKind,
            val statusCode: Int,
            val message: String,
            val version: String? = null,
        )

        internal interface SessionWriterAdapter {
            fun createSession(requireUserActionNotRequired: Boolean, sizeBytes: Long): Int
            fun openWrite(sessionId: Int, name: String, sizeBytes: Long): OutputStream
            fun fsync(sessionId: Int, out: OutputStream)
            fun commit(sessionId: Int, version: String)
            fun abandon(sessionId: Int)
        }

        private val listeners = CopyOnWriteArraySet<(InstallResultEvent) -> Unit>()

        fun addResultListener(listener: (InstallResultEvent) -> Unit) {
            listeners.add(listener)
        }

        fun removeResultListener(listener: (InstallResultEvent) -> Unit) {
            listeners.remove(listener)
        }

        internal fun clearResultListenersForTest() {
            listeners.clear()
        }

        internal fun shouldRequestUserActionNotRequired(sdkInt: Int): Boolean {
            return sdkInt >= Build.VERSION_CODES.S
        }

        internal fun pendingIntentFlags(sdkInt: Int): Int {
            return if (sdkInt >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
        }

        internal fun canInstallPackages(
            sdkInt: Int,
            canRequestPackageInstalls: () -> Boolean,
        ): Boolean {
            if (sdkInt < Build.VERSION_CODES.O) return true
            return canRequestPackageInstalls()
        }

        internal fun mapInstallStatus(
            status: Int,
            statusMessage: String? = null,
            version: String? = null,
        ): InstallResultEvent {
            val detail = statusMessage?.trim()?.takeIf { it.isNotEmpty() }
            return when (status) {
                PackageInstaller.STATUS_PENDING_USER_ACTION -> InstallResultEvent(
                    kind = InstallResultKind.PENDING_USER_ACTION,
                    statusCode = status,
                    message = "等待系统确认安装",
                    version = version,
                )
                PackageInstaller.STATUS_SUCCESS -> InstallResultEvent(
                    kind = InstallResultKind.SUCCESS,
                    statusCode = status,
                    message = "安装完成",
                    version = version,
                )
                PackageInstaller.STATUS_FAILURE_ABORTED -> InstallResultEvent(
                    kind = InstallResultKind.ABORTED,
                    statusCode = status,
                    message = "已取消安装",
                    version = version,
                )
                PackageInstaller.STATUS_FAILURE_STORAGE -> InstallResultEvent(
                    kind = InstallResultKind.FAILURE,
                    statusCode = status,
                    message = "设备存储空间不足，请清理空间后重试安装",
                    version = version,
                )
                PackageInstaller.STATUS_FAILURE_CONFLICT -> InstallResultEvent(
                    kind = InstallResultKind.FAILURE,
                    statusCode = status,
                    message = "安装包签名与当前应用冲突，请卸载旧版本后重新安装",
                    version = version,
                )
                PackageInstaller.STATUS_FAILURE_INCOMPATIBLE -> InstallResultEvent(
                    kind = InstallResultKind.FAILURE,
                    statusCode = status,
                    message = "安装包与当前设备架构或系统版本不兼容",
                    version = version,
                )
                PackageInstaller.STATUS_FAILURE_INVALID -> InstallResultEvent(
                    kind = InstallResultKind.FAILURE,
                    statusCode = status,
                    message = "安装包文件无效或已损坏，请重新下载",
                    version = version,
                )
                PackageInstaller.STATUS_FAILURE_BLOCKED -> InstallResultEvent(
                    kind = InstallResultKind.FAILURE,
                    statusCode = status,
                    message = "安装被系统安全策略拦截，请检查系统安装权限设置",
                    version = version,
                )
                else -> InstallResultEvent(
                    kind = InstallResultKind.FAILURE,
                    statusCode = status,
                    message = if (detail != null) "安装失败：$detail" else "安装失败（错误码 $status）",
                    version = version,
                )
            }
        }

        internal fun dispatchInstallStatus(
            status: Int,
            statusMessage: String? = null,
            version: String? = null,
        ): InstallResultEvent {
            val event = mapInstallStatus(status, statusMessage, version)
            for (listener in listeners) {
                runCatching { listener(event) }
            }
            return event
        }

        internal fun commitApkToSession(
            apkFile: File,
            adapter: SessionWriterAdapter,
            sdkInt: Int,
            version: String,
        ): Int {
            require(apkFile.exists() && apkFile.isFile && apkFile.length() > 0L) {
                "APK file missing or empty: ${apkFile.name}"
            }
            val sizeBytes = apkFile.length()
            val requireNoAction = shouldRequestUserActionNotRequired(sdkInt)
            val sessionId = adapter.createSession(requireNoAction, sizeBytes)
            try {
                adapter.openWrite(sessionId, STREAM_ENTRY_NAME, sizeBytes).use { out ->
                    FileInputStream(apkFile).use { input ->
                        val buf = ByteArray(32 * 1024)
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            out.write(buf, 0, n)
                        }
                    }
                    adapter.fsync(sessionId, out)
                }
                adapter.commit(sessionId, version)
                return sessionId
            } catch (e: Exception) {
                runCatching { adapter.abandon(sessionId) }
                throw e
            }
        }

        fun hasInstallPermission(context: Context): Boolean {
            return canInstallPackages(Build.VERSION.SDK_INT) {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    context.packageManager.canRequestPackageInstalls()
                } else {
                    true
                }
            }
        }

        fun openUnknownSourcesSettings(activity: Activity) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val intent = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${activity.packageName}"),
                )
                activity.startActivity(intent)
            }
        }

        fun installApk(context: Context, apkFile: File, version: String): Int {
            val appCtx = context.applicationContext
            val packageInstaller = appCtx.packageManager.packageInstaller
            val activeSessions = HashMap<Int, PackageInstaller.Session>()
            val adapter = object : SessionWriterAdapter {
                override fun createSession(requireUserActionNotRequired: Boolean, sizeBytes: Long): Int {
                    val params = PackageInstaller.SessionParams(
                        PackageInstaller.SessionParams.MODE_FULL_INSTALL,
                    ).apply {
                        setAppPackageName(appCtx.packageName)
                        setSize(sizeBytes)
                        if (requireUserActionNotRequired && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                            setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
                        }
                    }
                    return packageInstaller.createSession(params)
                }

                override fun openWrite(sessionId: Int, name: String, sizeBytes: Long): OutputStream {
                    val session = packageInstaller.openSession(sessionId)
                    activeSessions[sessionId] = session
                    return session.openWrite(name, 0L, sizeBytes)
                }

                override fun fsync(sessionId: Int, out: OutputStream) {
                    activeSessions[sessionId]?.fsync(out)
                }

                override fun commit(sessionId: Int, version: String) {
                    val session = activeSessions.remove(sessionId)
                        ?: throw IllegalStateException("PackageInstaller session $sessionId not open")
                    try {
                        val callbackIntent = Intent(appCtx, ApkInstallResultReceiver::class.java).apply {
                            action = ACTION_INSTALL_RESULT
                            putExtra(EXTRA_VERSION, version)
                        }
                        val pendingIntent = PendingIntent.getBroadcast(
                            appCtx,
                            sessionId,
                            callbackIntent,
                            pendingIntentFlags(Build.VERSION.SDK_INT),
                        )
                        session.commit(pendingIntent.intentSender)
                    } finally {
                        session.close()
                    }
                }

                override fun abandon(sessionId: Int) {
                    activeSessions.remove(sessionId)?.close()
                    packageInstaller.abandonSession(sessionId)
                }
            }
            return commitApkToSession(
                apkFile = apkFile,
                adapter = adapter,
                sdkInt = Build.VERSION.SDK_INT,
                version = version,
            )
        }
    }
}

class ApkInstallResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null || intent.action != ApkPackageInstaller.ACTION_INSTALL_RESULT) return
        val status = intent.getIntExtra(
            PackageInstaller.EXTRA_STATUS,
            PackageInstaller.STATUS_FAILURE,
        )
        val statusMessage = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        val version = intent.getStringExtra(ApkPackageInstaller.EXTRA_VERSION)

        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            val confirmIntent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                intent.getParcelableExtra(Intent.EXTRA_INTENT, Intent::class.java)
            } else {
                @Suppress("DEPRECATION")
                intent.getParcelableExtra(Intent.EXTRA_INTENT)
            }
            if (confirmIntent != null) {
                val launchResult = runCatching {
                    confirmIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    context.startActivity(confirmIntent)
                }
                if (launchResult.isSuccess) {
                    ApkPackageInstaller.dispatchInstallStatus(status, statusMessage, version)
                } else {
                    ApkPackageInstaller.dispatchInstallStatus(
                        PackageInstaller.STATUS_FAILURE,
                        launchResult.exceptionOrNull()?.message ?: "无法拉起系统安装确认页",
                        version,
                    )
                }
            } else {
                ApkPackageInstaller.dispatchInstallStatus(
                    PackageInstaller.STATUS_FAILURE,
                    "系统未返回安装确认界面",
                    version,
                )
            }
            return
        }

        ApkPackageInstaller.dispatchInstallStatus(status, statusMessage, version)
    }
}
