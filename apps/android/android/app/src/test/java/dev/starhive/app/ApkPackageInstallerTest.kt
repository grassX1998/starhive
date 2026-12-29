package dev.starhive.app

import android.app.PendingIntent
import android.content.pm.PackageInstaller
import android.os.Build
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream

class ApkPackageInstallerTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    @After
    fun tearDown() {
        ApkPackageInstaller.clearResultListenersForTest()
    }

    @Test
    fun shouldRequestUserActionNotRequired_onlyOnApi31AndAbove() {
        assertFalse(ApkPackageInstaller.shouldRequestUserActionNotRequired(Build.VERSION_CODES.R))
        assertTrue(ApkPackageInstaller.shouldRequestUserActionNotRequired(Build.VERSION_CODES.S))
        assertTrue(ApkPackageInstaller.shouldRequestUserActionNotRequired(35))
    }

    @Test
    fun pendingIntentFlags_includesMutableOnApi31Plus() {
        assertEquals(
            PendingIntent.FLAG_UPDATE_CURRENT,
            ApkPackageInstaller.pendingIntentFlags(Build.VERSION_CODES.R),
        )
        assertEquals(
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
            ApkPackageInstaller.pendingIntentFlags(Build.VERSION_CODES.S),
        )
    }

    @Test
    fun canInstallPackages_respectsApiLevelAndPermissionCallback() {
        assertTrue(ApkPackageInstaller.canInstallPackages(25) { false })
        assertFalse(ApkPackageInstaller.canInstallPackages(Build.VERSION_CODES.O) { false })
        assertTrue(ApkPackageInstaller.canInstallPackages(Build.VERSION_CODES.O) { true })
        assertTrue(ApkPackageInstaller.canInstallPackages(35) { true })
    }

    @Test
    fun mapInstallStatus_coversAllPackageInstallerStatuses() {
        val pending = ApkPackageInstaller.mapInstallStatus(
            PackageInstaller.STATUS_PENDING_USER_ACTION,
            version = "0.180.0",
        )
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.PENDING_USER_ACTION, pending.kind)
        assertEquals("0.180.0", pending.version)

        val success = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_SUCCESS)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.SUCCESS, success.kind)

        val aborted = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_FAILURE_ABORTED)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.ABORTED, aborted.kind)
        assertTrue(aborted.message.contains("取消"))

        val storage = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_FAILURE_STORAGE)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.FAILURE, storage.kind)
        assertTrue(storage.message.contains("存储空间不足"))

        val conflict = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_FAILURE_CONFLICT)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.FAILURE, conflict.kind)
        assertTrue(conflict.message.contains("签名"))

        val incompatible = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_FAILURE_INCOMPATIBLE)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.FAILURE, incompatible.kind)
        assertTrue(incompatible.message.contains("不兼容"))

        val invalid = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_FAILURE_INVALID)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.FAILURE, invalid.kind)
        assertTrue(invalid.message.contains("损坏"))

        val blocked = ApkPackageInstaller.mapInstallStatus(PackageInstaller.STATUS_FAILURE_BLOCKED)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.FAILURE, blocked.kind)
        assertTrue(blocked.message.contains("拦截"))

        val generic = ApkPackageInstaller.mapInstallStatus(
            PackageInstaller.STATUS_FAILURE,
            statusMessage = "INSTALL_FAILED_TEST",
        )
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.FAILURE, generic.kind)
        assertTrue(generic.message.contains("INSTALL_FAILED_TEST"))
    }

    @Test
    fun commitApkToSession_streamsBytesSetsApi31FlagAndCommits() {
        val payload = "signed-starhive-apk-stream-payload".toByteArray()
        val apkFile = File(tempFolder.root, "Starhive-0.180.0-android-arm64.apk").apply {
            writeBytes(payload)
        }
        val written = ByteArrayOutputStream()
        var createdRequireNoAction: Boolean? = null
        var fsynced = false
        var committedVersion: String? = null
        var abandoned = false

        val adapter = object : ApkPackageInstaller.Companion.SessionWriterAdapter {
            override fun createSession(requireUserActionNotRequired: Boolean, sizeBytes: Long): Int {
                createdRequireNoAction = requireUserActionNotRequired
                assertEquals(payload.size.toLong(), sizeBytes)
                return 42
            }

            override fun openWrite(sessionId: Int, name: String, sizeBytes: Long): OutputStream {
                assertEquals(42, sessionId)
                assertEquals(ApkPackageInstaller.STREAM_ENTRY_NAME, name)
                return written
            }

            override fun fsync(sessionId: Int, out: OutputStream) {
                assertEquals(42, sessionId)
                fsynced = true
            }

            override fun commit(sessionId: Int, version: String) {
                assertEquals(42, sessionId)
                committedVersion = version
            }

            override fun abandon(sessionId: Int) {
                abandoned = true
            }
        }

        val sessionId = ApkPackageInstaller.commitApkToSession(
            apkFile = apkFile,
            adapter = adapter,
            sdkInt = Build.VERSION_CODES.S,
            version = "0.180.0",
        )
        assertEquals(42, sessionId)
        assertEquals(true, createdRequireNoAction)
        assertTrue(fsynced)
        assertEquals("0.180.0", committedVersion)
        assertFalse(abandoned)
        assertArrayEquals(payload, written.toByteArray())
    }

    @Test
    fun commitApkToSession_abandonsSessionOnCommitFailure() {
        val apkFile = File(tempFolder.root, "Starhive-0.181.0-android-arm64.apk").apply {
            writeBytes("apk-bytes".toByteArray())
        }
        var abandonedSessionId: Int? = null
        val adapter = object : ApkPackageInstaller.Companion.SessionWriterAdapter {
            override fun createSession(requireUserActionNotRequired: Boolean, sizeBytes: Long): Int = 99
            override fun openWrite(sessionId: Int, name: String, sizeBytes: Long): OutputStream = ByteArrayOutputStream()
            override fun fsync(sessionId: Int, out: OutputStream) {}
            override fun commit(sessionId: Int, version: String) {
                throw IllegalStateException("commit failed")
            }

            override fun abandon(sessionId: Int) {
                abandonedSessionId = sessionId
            }
        }

        try {
            ApkPackageInstaller.commitApkToSession(
                apkFile = apkFile,
                adapter = adapter,
                sdkInt = Build.VERSION_CODES.R,
                version = "0.181.0",
            )
            fail("expected commit failure")
        } catch (e: IllegalStateException) {
            assertEquals("commit failed", e.message)
        }
        assertEquals(99, abandonedSessionId)
    }

    @Test
    fun dispatchInstallStatus_notifiesRegisteredListenersAndRespectsRemoval() {
        val received = mutableListOf<ApkPackageInstaller.Companion.InstallResultEvent>()
        val listener: (ApkPackageInstaller.Companion.InstallResultEvent) -> Unit = { received.add(it) }
        ApkPackageInstaller.addResultListener(listener)

        ApkPackageInstaller.dispatchInstallStatus(PackageInstaller.STATUS_SUCCESS, version = "0.182.0")
        assertEquals(1, received.size)
        assertEquals(ApkPackageInstaller.Companion.InstallResultKind.SUCCESS, received[0].kind)

        ApkPackageInstaller.removeResultListener(listener)
        ApkPackageInstaller.dispatchInstallStatus(PackageInstaller.STATUS_FAILURE_ABORTED, version = "0.182.0")
        assertEquals(1, received.size)
    }
}
