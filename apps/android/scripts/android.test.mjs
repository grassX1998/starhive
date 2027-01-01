import { generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { deflateRawSync } from 'node:zlib'

import {
  WORKSPACE_DOMAIN_SEP,
  buildDeviceLoginSigningPayload,
  desktopStatusResponseSchema,
  deviceLoginVerifyRequestSchema,
  gatewayInfoResponseSchema,
  parseFeatureHeader,
  spkiPinSchema,
  workspacePairSubmitRequestSchema,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import {
  buildAndroidGradleEnv,
  computeVersionCode,
  parseAndroidBuildArgs,
  resolveAndroidArtifactNames,
  resolveAndroidSigningPubKeyPem,
  validateAndroidSigningEnv,
} from '../../../scripts/build-android.mjs'
import { TAILSCALE_VERSION } from '../../../scripts/net/constants.mjs'
import {
  MIN_ELF_PAGE_ALIGN,
  TSNET_LDFLAGS,
  TSNET_OMIT_TAGS,
  buildGomobileBindArgs,
  buildTsnetAar,
  computeTsnetSourceHash,
  parseBuildTsnetArgs,
  parseElfLoadAlignments,
  resolveTargetAbis,
  verifyArchiveElf16kAlignment,
  verifyElf16kAlignment,
  verifyTsnetGoTailscaleVersion,
} from './build-tsnet-aar.mjs'
import { syncAndroidWebAssets } from './sync-web.mjs'

const scriptDir = dirname(fileURLToPath(import.meta.url))
const androidDir = resolve(scriptDir, '..')
const repoRoot = resolve(androidDir, '../..')
const kotlinDir = join(androidDir, 'android/app/src/main/java/dev/starhive/app')

describe('M6: Android pure client app contracts, protocol schemas & build tooling', () => {
  const cleanups = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('syncAndroidWebAssets copies web dist and rejects eager monaco-editor preloads', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-android-sync-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))

    const src = join(tmp, 'web-dist')
    const distWeb = join(tmp, 'dist-web')
    const assetsPub = join(tmp, 'assets-public')
    mkdirSync(join(src, 'assets'), { recursive: true })
    writeFileSync(join(src, 'index.html'), '<!doctype html><script type="module" src="/assets/index.js"></script>')
    writeFileSync(join(src, 'index.html.gz'), 'gz-html')
    writeFileSync(join(src, 'assets/index.js'), 'console.log("ok")')
    writeFileSync(join(src, 'assets/index.js.gz'), 'gz-js')
    writeFileSync(join(src, 'assets/index.js.br'), 'br-js')

    await syncAndroidWebAssets({ srcDir: src, distWebDir: distWeb, assetsPublicDir: assetsPub })
    expect(existsSync(join(distWeb, 'index.html'))).toBe(true)
    expect(existsSync(join(assetsPub, 'assets/index.js'))).toBe(true)
    // Pre-compressed .gz/.br files must be stripped so Android AAPT2 never fails with Duplicate resources
    expect(existsSync(join(assetsPub, 'index.html.gz'))).toBe(false)
    expect(existsSync(join(assetsPub, 'assets/index.js.gz'))).toBe(false)
    expect(existsSync(join(assetsPub, 'assets/index.js.br'))).toBe(false)
    expect(existsSync(join(distWeb, 'assets/index.js.gz'))).toBe(false)

    writeFileSync(join(src, 'index.html'), '<script src="/assets/monaco-editor.js"></script>')
    await expect(
      syncAndroidWebAssets({ srcDir: src, distWebDir: distWeb, assetsPublicDir: assetsPub }),
    ).rejects.toThrow(/monaco-editor/i)
  })

  it('build-android.mjs validates args, signing env completeness, prerelease-aware versionCode, public key injection, and unsigned artifact naming', async () => {
    const parsed = parseAndroidBuildArgs([
      '--version',
      'v1.4.2',
      '--out',
      'dist/apk',
      '--signing-pub-key',
      'pub.pem',
      '--unsigned',
    ])
    expect(parsed).toEqual({
      version: '1.4.2',
      out: 'dist/apk',
      unsigned: true,
      skipWebBuild: false,
      skipTsnetBuild: false,
      signingPubKey: 'pub.pem',
    })
    expect(parseAndroidBuildArgs(['--skip-tsnet-build'])?.skipTsnetBuild).toBe(true)
    expect(() => parseAndroidBuildArgs(['--version', 'not-semver'])).toThrow(/invalid --version/)
    expect(() => parseAndroidBuildArgs(['--unknown', '1'])).toThrow(/unknown option/)

    // Ed25519 public key resolution & private key stripping in Gradle env
    const kp = generateKeyPairSync('ed25519')
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString()
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-android-pubkey-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const pubPath = join(tmp, 'release-signing.pub.pem')
    writeFileSync(pubPath, pubPem, 'utf8')
    const resolvedPub = await resolveAndroidSigningPubKeyPem({ signingPubKeyPath: pubPath, env: {} })
    expect(resolvedPub).toBe(pubPem)
    const gradleEnv = buildAndroidGradleEnv(
      {
        PATH: '/usr/bin',
        STARHIVE_RELEASE_SIGNING_KEY: 'must-be-stripped',
      },
      {
        version: '1.4.2',
        versionCode: computeVersionCode('1.4.2'),
        unsigned: true,
        releaseSigningPubKeyPem: resolvedPub,
      },
    )
    expect('STARHIVE_RELEASE_SIGNING_KEY' in gradleEnv).toBe(false)
    expect(gradleEnv.STARHIVE_RELEASE_SIGNING_PUBKEY_PEM).toBe(pubPem)
    expect(gradleEnv.STARHIVE_VERSION).toBe('1.4.2')

    const buildGradle = readFileSync(join(androidDir, 'android/app/build.gradle'), 'utf8')
    expect(buildGradle).toContain('RELEASE_SIGNING_PUBKEY_PEM')
    expect(buildGradle).toContain('STARHIVE_RELEASE_SIGNING_PUBKEY_PEM')

    // Monotonic versionCode ordering across prereleases and stable releases
    expect(computeVersionCode('1.4.1')).toBeLessThan(computeVersionCode('1.4.2-alpha.1'))
    expect(computeVersionCode('1.4.2-alpha.1')).toBeLessThan(computeVersionCode('1.4.2-alpha.2'))
    expect(computeVersionCode('1.4.2-alpha.2')).toBeLessThan(computeVersionCode('1.4.2-beta.1'))
    expect(computeVersionCode('1.4.2-beta.1')).toBeLessThan(computeVersionCode('1.4.2-rc.1'))
    expect(computeVersionCode('1.4.2-rc.1')).toBeLessThan(computeVersionCode('1.4.2-rc.2'))
    expect(computeVersionCode('1.4.2-rc.2')).toBeLessThan(computeVersionCode('1.4.2'))
    expect(computeVersionCode('1.4.2')).toBeLessThan(computeVersionCode('1.4.3-rc.1'))

    expect(resolveAndroidArtifactNames('1.4.2')).toEqual({
      apkName: 'Starhive-1.4.2-android-arm64.apk',
      sha256Name: 'Starhive-1.4.2-android-arm64.apk.sha256',
    })
    expect(resolveAndroidArtifactNames('1.4.2', true)).toEqual({
      apkName: 'Starhive-1.4.2-android-arm64-unsigned.apk',
      sha256Name: 'Starhive-1.4.2-android-arm64-unsigned.apk.sha256',
    })

    // Signed builds require all 4 signing env vars + existing keystore file
    expect(() => validateAndroidSigningEnv({}, false)).toThrow(/ANDROID_KEYSTORE_PATH/)
    expect(() =>
      validateAndroidSigningEnv({ ANDROID_KEYSTORE_PATH: '/tmp/ks.jks' }, false),
    ).toThrow(/ANDROID_KEYSTORE_PASSWORD/)
    expect(() => validateAndroidSigningEnv({}, true)).not.toThrow()
  })

  it('enforces Android security invariants: backup/transfer disabled, Tailscale query & loopback-only cleartext', () => {
    const manifest = readFileSync(join(androidDir, 'android/app/src/main/AndroidManifest.xml'), 'utf8')
    expect(manifest).toContain('xmlns:tools="http://schemas.android.com/tools"')
    expect(manifest).toContain('android:allowBackup="false"')
    expect(manifest).toContain('android:dataExtractionRules="@xml/data_extraction_rules"')
    expect(manifest).toContain('<package android:name="com.tailscale.ipn" />')
    expect(manifest).toContain('android:networkSecurityConfig="@xml/network_security_config"')
    expect(manifest).toContain('android.permission.POST_NOTIFICATIONS')
    // Portrait-locked QR scanner activity + manifest override against zxing sensorLandscape default
    expect(manifest).toContain('android:name=".PortraitCaptureActivity"')
    expect(manifest).toContain('android:screenOrientation="portrait"')
    expect(manifest).toContain('android:name="com.journeyapps.barcodescanner.CaptureActivity"')
    expect(manifest).toContain('tools:replace="screenOrientation"')
    // Opt-in remoteMessaging Foreground Service (zero cloud push / FCM)
    expect(manifest).toContain('android:name=".StarhiveApplication"')
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE')
    expect(manifest).toContain('android.permission.FOREGROUND_SERVICE_REMOTE_MESSAGING')
    expect(manifest).toContain('android.permission.RECEIVE_BOOT_COMPLETED')
    expect(manifest).toContain('android.permission.UPDATE_PACKAGES_WITHOUT_USER_ACTION')
    expect(manifest).toContain('android:name=".NotificationSyncService"')
    expect(manifest).toContain('android:foregroundServiceType="remoteMessaging"')
    expect(manifest).toContain('android:name=".BootCompletedReceiver"')
    expect(manifest).toContain('android.intent.action.BOOT_COMPLETED')
    expect(manifest).toContain('android.intent.action.MY_PACKAGE_REPLACED')
    expect(manifest).toContain('android:name=".ApkInstallResultReceiver"')
    expect(manifest).toContain('android:name=".StarhiveFcmService"')
    expect(manifest).not.toContain('firebase.analytics')
    expect(manifest).not.toContain('firebase.crashlytics')

    const portraitKt = readFileSync(join(kotlinDir, 'PortraitCaptureActivity.kt'), 'utf8')
    expect(portraitKt).toContain('class PortraitCaptureActivity : CaptureActivity()')
    expect(portraitKt).toContain('WindowInsetsCompat.Type.systemBars()')
    expect(portraitKt).toContain('FEATURE_CAMERA_FLASH')
    expect(portraitKt).toContain('setTorchOn()')
    expect(portraitKt).toContain('setTorchOff()')

    const scannerLayout = readFileSync(
      join(androidDir, 'android/app/src/main/res/layout/activity_portrait_capture.xml'),
      'utf8',
    )
    expect(scannerLayout).toContain('com.journeyapps.barcodescanner.DecoratedBarcodeView')
    expect(scannerLayout).toContain('@+id/zxing_barcode_scanner')
    expect(scannerLayout).toContain('@+id/qr_btn_close')
    expect(scannerLayout).toContain('@+id/qr_btn_torch')

    const mainKtCheck = readFileSync(join(kotlinDir, 'MainActivity.kt'), 'utf8')
    expect(mainKtCheck).toContain('setCaptureActivity(PortraitCaptureActivity::class.java)')
    expect(mainKtCheck).toContain('Manifest.permission.CAMERA')
    expect(mainKtCheck).toContain('QrScanOutcome.Error(')
    // External browser launch & multi-window fallback while preserving 403 subresource isolation
    expect(manifest).toContain('android.intent.action.VIEW')
    expect(manifest).toContain('android.intent.category.BROWSABLE')
    expect(manifest).toContain('android:scheme="https"')
    expect(manifest).toContain('android:scheme="http"')
    expect(mainKtCheck).toContain('setSupportMultipleWindows(true)')
    expect(mainKtCheck).toContain('override fun onCreateWindow(')
    expect(mainKtCheck).toContain('if (!isUserGesture')
    expect(mainKtCheck).toContain('ExternalUrlLauncher.openExternal(')
    expect(mainKtCheck).toContain('403')

    const externalLauncherKt = readFileSync(join(kotlinDir, 'ExternalUrlLauncher.kt'), 'utf8')
    expect(externalLauncherKt).toContain('CATEGORY_BROWSABLE')
    expect(externalLauncherKt).toContain('isLoopbackHost(')
    expect(externalLauncherKt).toContain('normalizeExternalUrl(')

    const bridgeKtExternal = readFileSync(join(kotlinDir, 'StarhiveBridgePlugin.kt'), 'utf8')
    expect(bridgeKtExternal).toContain('ExternalUrlLauncher.openExternal(')

    const pairingKtCheck = readFileSync(join(kotlinDir, 'PairingClient.kt'), 'utf8')
    expect(pairingKtCheck).toContain('fun normalizePairingToken(')
    expect(pairingKtCheck).toContain('fun decodeBase64UrlFlexible(')
    expect(pairingKtCheck).toContain('obj.isNull("webServerPin")')

    const extractRules = readFileSync(
      join(androidDir, 'android/app/src/main/res/xml/data_extraction_rules.xml'),
      'utf8',
    )
    expect(extractRules).toContain('<cloud-backup>')
    expect(extractRules).toContain('<device-transfer>')

    const netSec = readFileSync(
      join(androidDir, 'android/app/src/main/res/xml/network_security_config.xml'),
      'utf8',
    )
    expect(netSec).toContain('<base-config cleartextTrafficPermitted="false" />')
    expect(netSec).toContain('<domain includeSubdomains="false">127.0.0.1</domain>')
  })

  it('validates exact protocol schemas & byte-level crypto parity against @starhive/protocol', () => {
    const cryptoKt = readFileSync(join(kotlinDir, 'CryptoUtils.kt'), 'utf8')
    const vaultKt = readFileSync(join(kotlinDir, 'IdentityVault.kt'), 'utf8')
    const pairingKt = readFileSync(join(kotlinDir, 'PairingClient.kt'), 'utf8')
    const proxyKt = readFileSync(join(kotlinDir, 'LocalProxyServer.kt'), 'utf8')
    const wsKt = readFileSync(join(kotlinDir, 'LoopbackWsBridge.kt'), 'utf8')

    // 1. SPKI pin double-slash format (`sha256//...`) verified with real spkiPinSchema
    expect(spkiPinSchema.safeParse(`sha256//${'A'.repeat(43)}=`).success).toBe(true)
    expect(spkiPinSchema.safeParse(`sha256/${'A'.repeat(43)}=`).success).toBe(false)
    expect(cryptoKt).toContain('Regex("^sha256//[A-Za-z0-9+/]{43}=?$")')
    expect(cryptoKt).toContain('return "sha256//${Base64.getEncoder().encodeToString(sha256(spkiDer))}"')

    // 2. Pure quoteJsonString (no Android JSONObject.quote call escaping `/`) + exact domain separators
    expect(cryptoKt).not.toContain('JSONObject.quote(')
    expect(cryptoKt).toContain('fun quoteJsonString(s: String)')
    expect(WORKSPACE_DOMAIN_SEP.webLogin).toBe('starhive.ws.v1.webLogin\n')
    expect(WORKSPACE_DOMAIN_SEP.joinRequest).toBe('starhive.ws.v1.ns3.joinRequest\n')
    expect(cryptoKt).toContain('const val DOMAIN_SEP_WEB_LOGIN = "starhive.ws.v1.webLogin\\n"')
    expect(cryptoKt).toContain('const val DOMAIN_SEP_JOIN_REQUEST = "starhive.ws.v1.ns3.joinRequest\\n"')

    const expectedLoginPayload = buildDeviceLoginSigningPayload({
      workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      deviceId: 'dev_1234567890abcdef',
      nonce: 'nonce-abc',
    })
    expect(expectedLoginPayload.startsWith('starhive.ws.v1.webLogin\n')).toBe(true)

    // 3. PairingClient uses exact `{ inviteCode, request }` & `Authorization: Bearer <pollToken>`
    expect(pairingKt).toContain('.put("inviteCode", parsed.inviteCode)')
    expect(pairingKt).toContain('.put("request", signedRequest)')
    expect(pairingKt).toContain('.header("Authorization", "Bearer $pollToken")')
    const sampleSubmit = workspacePairSubmitRequestSchema.safeParse({
      inviteCode: 'inv_123',
      request: {
        data: {
          requestId: 'req-1',
          workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
          deviceId: 'dev_1234567890abcdef',
          signPubKey: 'MCowBQYDK2VwAyEAtesttesttesttesttesttesttest=',
          boxPubKey: 'MCowBQYDK2VuAyEAtesttesttesttesttesttesttest=',
          hostname: 'Pixel 9',
          os: 'android',
          arch: 'arm64',
          deviceKind: 'client',
          sasCode: '123456',
          inviteHash: 'a'.repeat(64),
          createdAt: '2026-12-02T00:00:00.000Z',
          expiresAt: '2026-12-03T00:00:00.000Z',
        },
        signerDeviceId: 'dev_1234567890abcdef',
        signature: 'sig',
      },
    })
    expect(sampleSubmit.success).toBe(true)

    // 4. LocalProxyServer cold-start /api/gateway + /api/desktop/* match strict protocol schemas
    const unpairedGateway = gatewayInfoResponseSchema.safeParse({
      version: '0.1.0',
      protocol: 2,
      startedAt: '2026-12-02T00:00:00.000Z',
      principal: {
        kind: 'desktop',
        id: 'dev_1234567890abcdef',
        role: 'member',
        authMethod: 'desktop-ipc',
      },
      clientMode: 'unpaired',
    })
    expect(unpairedGateway.success).toBe(true)
    const desktopIdle = desktopStatusResponseSchema.safeParse({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: { phase: 'idle' },
    })
    expect(desktopIdle.success).toBe(true)
    const desktopPending = desktopStatusResponseSchema.safeParse({
      mode: 'unpaired',
      localBrokerAvailable: false,
      pairing: {
        phase: 'pending',
        requestId: 'req-1',
        sasCode: '123456',
        workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
        expiresAt: '2026-12-03T00:00:00.000Z',
      },
    })
    expect(desktopPending.success).toBe(true)

    // 5. Device challenge verify uses strict `{ challengeId, deviceId, signature }` (no nonce)
    expect(
      deviceLoginVerifyRequestSchema.safeParse({
        challengeId: 'ch-1',
        deviceId: 'dev_1234567890abcdef',
        signature: 'sig',
      }).success,
    ).toBe(true)
    const sessionStoreKt = readFileSync(join(kotlinDir, 'UpstreamSessionStore.kt'), 'utf8')
    expect(sessionStoreKt).toContain('.put("challengeId", challengeId)')
    expect(sessionStoreKt).toContain('fun getOrLoginCookie(')
    expect(sessionStoreKt).toContain('prewarmPreferredNodeAsync(')
    expect(proxyKt).toContain('sessionStore.ensureUpstreamCookie(')
    expect(proxyKt).toContain('pathOnly == "/api/devices"')
    expect(proxyKt).toContain('pathOnly == "/api/gateway"')
    expect(proxyKt).toContain('headers["origin"] != expectedOrigin')
    expect(proxyKt).toContain('reqBuilder.header("Origin", baseOrigin)')
    expect(proxyKt).toContain('X-Starhive-Features')
    expect(proxyKt).toContain('vault.wipeAllIdentityAndWorkspace()')

    // 6. WebSocket bridge sets upstream Origin, awaits onOpen before 101, handles continuation frames,
    //    and triggers revocation ONLY on 4002 or 4001-with-revoked (not generic unauthorized 4001)
    expect(wsKt).toContain('.header("Origin", upstreamOrigin)')
    expect(wsKt).toContain('openLatch.await(')
    expect(wsKt).toContain('0x0 ->')
    expect(wsKt).toContain('isRevocationClose(code, reason)')
    expect(wsKt).toContain('onSessionExpired()')
    expect(wsKt).not.toContain('code == 4001 || code == 4002')
    expect(proxyKt).not.toContain('lower.contains("unauthorized")')
    expect(proxyKt).toContain('wsExecutor')
    expect(proxyKt).toContain('httpExecutor')
    expect(vaultKt).toContain('AndroidKeyStore')
    expect(vaultKt).toContain('AtomicFile(')
    expect(vaultKt).toContain('presence.optString("webServerPin")')

    // 7. WebView bridge uses origin/main-frame-scoped WebMessageListener and HTTP I/O uses Long bounds
    const mainKt = readFileSync(join(kotlinDir, 'MainActivity.kt'), 'utf8')
    const httpIoKt = readFileSync(join(kotlinDir, 'LoopbackHttpIo.kt'), 'utf8')
    const filePathsXml = readFileSync(
      join(androidDir, 'android/app/src/main/res/xml/file_paths.xml'),
      'utf8',
    )
    expect(mainKt).toContain('WebViewFeature.WEB_MESSAGE_LISTENER')
    expect(mainKt).toContain('WebViewCompat.addWebMessageListener(')
    expect(mainKt).toContain('WindowInsetsCompat.Type.ime()')
    expect(mainKt).toContain('--ime-inset-bottom')
    expect(mainKt).toContain('override fun onShowFileChooser(')
    expect(mainKt).toContain('cancelPendingFileChooser()')
    expect(mainKt).toContain('allowFileAccessFromFileURLs = false')
    expect(mainKt).toContain('allowUniversalAccessFromFileURLs = false')
    expect(mainKt).toContain('FileProvider.getUriForFile(')
    expect(filePathsXml).toContain('path="camera_uploads/"')
    expect(filePathsXml).toContain('path="shared_files/"')
    expect(httpIoKt).toContain('toLongOrNull(16)')
    expect(httpIoKt).toContain('BadRequestException')
  })

  it('StarhiveBridgePlugin exposes 100% method parity with RawAndroidBridge and pins grassX1998/starhive', () => {
    const bridgeKt = readFileSync(join(kotlinDir, 'StarhiveBridgePlugin.kt'), 'utf8')
    const clientBridgeTs = readFileSync(
      join(repoRoot, 'packages/web/src/lib/clientBridge.ts'),
      'utf8',
    )

    const requiredMethods = [
      'getBackendInfo',
      'scanQrCode',
      'probeTailnet',
      'openTailscaleApp',
      'openExternal',
      'openLocalFile',
      'saveLocalFile',
      'syncStatusBarTheme',
      'haptic',
      'getUpdateState',
      'checkForUpdates',
      'installUpdate',
      'setAutoUpdatePolicy',
      'dismissUpdateVersion',
      'onUpdateState',
      'notifyAttention',
      'cancelAttentionNotification',
      'getNotificationSettings',
      'setNotificationSettings',
      'getPowerMode',
      'setPowerMode',
      'openBatteryOptimizationSettings',
      'openNotificationChannelSettings',
      'onNotificationClick',
      'onBackButton',
      'onAppResume',
      'onHostRevoked',
      'exitApp',
    ]
    for (const method of requiredMethods) {
      expect(clientBridgeTs).toContain(method)
      expect(bridgeKt).toContain(`${method}:`)
    }
    const notifKt = readFileSync(join(kotlinDir, 'LocalNotificationHelper.kt'), 'utf8')
    expect(notifKt).toContain('CHANNEL_CONFIRMATIONS_ID = "starhive_confirmations"')
    expect(notifKt).toContain('CHANNEL_DECISIONS_ID = "starhive_decisions"')
    expect(notifKt).toContain('CHANNEL_URGENT_ID = "starhive_urgent_v3"')
    expect(notifKt).toContain('IMPORTANCE_HIGH')
    expect(notifKt).toContain('deleteNotificationChannel(')
    expect(notifKt).toContain('URGENT_VIBRATION_PATTERN')
    expect(notifKt).toContain('AudioAttributes.USAGE_NOTIFICATION')
    expect(notifKt).toContain('getUrgentChannelDiagnostics(')
    expect(notifKt).toContain('"sound_disabled"')
    expect(notifKt).toContain('"ringer_silent"')
    expect(notifKt).not.toContain('NotificationCompat.DEFAULT_ALL')
    expect(notifKt).toContain('CHANNEL_BG_SYNC_ID = "starhive_bg_sync"')
    expect(notifKt).toContain('cancelAttentionNotification(')
    expect(notifKt).toContain('buildForegroundServiceNotification(')
    expect(notifKt).toContain('EXTRA_NOTIFICATION_TARGET_JSON')
    expect(notifKt).toContain('POST_NOTIFICATIONS')
    expect(notifKt).not.toContain('firebase')

    const manifestXml = readFileSync(
      join(repoRoot, 'apps/android/android/app/src/main/AndroidManifest.xml'),
      'utf8',
    )
    expect(manifestXml).toContain('android.permission.VIBRATE')

    const syncSvcKt = readFileSync(join(kotlinDir, 'NotificationSyncService.kt'), 'utf8')
    expect(syncSvcKt).toContain('FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING')
    expect(syncSvcKt).toContain('/ws/ui?features=chat.v2,chat.v3,tasks.v1,hostAgent.v1,bot.v1&mode=bg')
    const wsPathMatch = syncSvcKt.match(/\/ws\/ui\?features=([^"&]+)&mode=bg/)
    expect(wsPathMatch).not.toBeNull()
    const parsedBgFeatures = parseFeatureHeader(wsPathMatch?.[1])
    expect(parsedBgFeatures).toContain('bot.v1')
    expect(parsedBgFeatures).toContain('chat.v2')
    expect(syncSvcKt).toContain('bot.listSummaries')
    expect(syncSvcKt).toContain('state_board')
    expect(syncSvcKt).toContain('device.status')
    expect(syncSvcKt).toContain('deliverBackgroundNotification(')
    expect(syncSvcKt).toContain('handleDeviceRevoked()')

    const syncSmKt = readFileSync(join(kotlinDir, 'NotificationSyncStateMachine.kt'), 'utf8')
    expect(syncSmKt).toContain('optJSONObject("replyPreview")')
    expect(syncSmKt).toContain('optJSONObject("lastAssistantReply")')
    expect(syncSmKt).toContain('preserveDeviceChatKeys')

    const dedupeKt = readFileSync(join(kotlinDir, 'ConfirmationDedupeStore.kt'), 'utf8')
    expect(dedupeKt).toContain('fun <T> reconcileActiveSet')
    expect(dedupeKt).toContain('fun computeCancelledIds')
    expect(dedupeKt).toContain('baselineInitialized')
    expect(dedupeKt).toContain('replyBaselineInitialized')
    expect(dedupeKt).toContain('key.startsWith("host_att:")')
    expect(dedupeKt).toContain('key.startsWith("plan_approval:")')
    expect(dedupeKt).toContain('key.contains(":batch:")')
    expect(dedupeKt).toContain('autoEnableBackgroundSyncIfFirstGrant()')

    const bundleBuildScript = readFileSync(
      join(repoRoot, 'scripts/build-desktop-bundle.mjs'),
      'utf8',
    )
    expect(bundleBuildScript).toContain("DEFAULT_MIN_ANDROID_SHELL_VERSION = '0.206.4'")

    const watchdogKt = readFileSync(join(kotlinDir, 'NotificationWatchdogWorker.kt'), 'utf8')
    expect(watchdogKt).toContain('UNIQUE_WORK_NAME = "starhive_notification_watchdog"')
    expect(watchdogKt).toContain('PeriodicWorkRequestBuilder')
    expect(watchdogKt).toContain('L0_BURST_TSNET_TIMEOUT_MS = 10_000L')
    expect(watchdogKt).toContain('runL0BurstPoll(')

    const powerKt = readFileSync(join(kotlinDir, 'PowerModeController.kt'), 'utf8')
    expect(powerKt.split('\n').length).toBeLessThanOrEqual(650)
    expect(powerKt).toContain('L2_FOREGROUND')
    expect(powerKt).toContain('L1_LOW_POWER_LIVE')
    expect(powerKt).toContain('L0_DEEP_SLEEP')
    expect(powerKt).toContain('BACKGROUND_GRACE_MS = 20_000L')
    expect(powerKt).toContain('L1_IDLE_DOWNGRADE_MS = 5 * 60 * 1_000L')

    const tsnetCtlKt = readFileSync(join(kotlinDir, 'TsnetController.kt'), 'utf8')
    expect(tsnetCtlKt).toContain('fun hibernate()')
    expect(tsnetCtlKt).toContain('ensureStartedPreferringLanAsync(')
    expect(tsnetCtlKt).toContain('ensureStartedOnDemandForTailnet(')

    const measureScript = join(androidDir, 'scripts/measure-battery.sh')
    expect(existsSync(measureScript)).toBe(true)
    const measureContent = readFileSync(measureScript, 'utf8')
    expect(measureContent).toContain('dumpsys batterystats')
    expect(measureContent).toContain('dumpsys meminfo')
    expect(measureContent).toContain('dumpsys cpuinfo')
    expect(measureContent).toContain('dumpsys activity processes')

    const bootKt = readFileSync(join(kotlinDir, 'BootCompletedReceiver.kt'), 'utf8')
    expect(bootKt).toContain('ACTION_BOOT_COMPLETED')
    expect(bootKt).toContain('ACTION_MY_PACKAGE_REPLACED')

    const portBinderKt = readFileSync(join(kotlinDir, 'LoopbackPortBinder.kt'), 'utf8')
    expect(portBinderKt).toContain('PREFERRED_LOOPBACK_PORT = 47821')
    expect(portBinderKt).toContain('FALLBACK_PORT_END = 47830')

    const buildGradleWork = readFileSync(join(androidDir, 'android/app/build.gradle'), 'utf8')
    expect(buildGradleWork).toContain('androidx.work:work-runtime-ktx')
    expect(bridgeKt).toContain('AndroidApkUpdater(')
    expect(bridgeKt).toContain('ApkPackageInstaller.hasInstallPermission(')
    expect(bridgeKt).toContain('ApkPackageInstaller.installApk(')
    expect(bridgeKt).toContain('triggerSilentUpdateCheckIfDue()')
    expect(bridgeKt).toContain('resumePendingInstallIfAuthorized()')
    expect(bridgeKt).toContain('_StarhiveNativePort')
    expect(bridgeKt).toContain('isValidLegacyBridgeToken(')

    const localFileKt = readFileSync(join(kotlinDir, 'LocalFileHelper.kt'), 'utf8')
    expect(localFileKt).toContain('SHARED_FILES_DIR_NAME = "shared_files"')
    expect(localFileKt).toContain('MAX_FILE_BYTES = 16 * 1024 * 1024')
    expect(localFileKt).toContain('FileProvider.getUriForFile(')
    expect(localFileKt).toContain('Intent.ACTION_VIEW')
    expect(localFileKt).toContain('Intent.FLAG_GRANT_READ_URI_PERMISSION')
    expect(localFileKt).toContain('ActivityNotFoundException')
    expect(localFileKt).toContain('MediaStore.Downloads.EXTERNAL_CONTENT_URI')
    expect(localFileKt).toContain('Intent.ACTION_SEND')
    expect(localFileKt).toContain('cleanupExpiredCacheFiles(')

    const updaterKt = readFileSync(join(kotlinDir, 'AndroidApkUpdater.kt'), 'utf8')
    expect(updaterKt).toContain('GITHUB_OWNER = "grassX1998"')
    expect(updaterKt).toContain('GITHUB_REPO = "starhive"')
    expect(updaterKt).toContain('https://github.com/$GITHUB_OWNER/$GITHUB_REPO/releases/latest')
    expect(updaterKt).toContain('https://api.github.com/repos/$GITHUB_OWNER/$GITHUB_REPO/releases/latest')
    expect(updaterKt).toContain('followRedirects(false)')
    expect(updaterKt).toContain('If-None-Match')
    expect(updaterKt).toContain('X-RateLimit-Reset')
    expect(updaterKt).toContain('NET_CAPABILITY_NOT_METERED')
    expect(updaterKt).toContain('DEFAULT_CHECK_COOLDOWN_MS')
    expect(updaterKt).toContain('verifyCachedApk(')
    expect(updaterKt).toContain('cleanupUpdatesDir(')
    expect(updaterKt).toContain('APK SHA-256 verification failed')
    expect(updaterKt).toContain('isNewerSemver(')
    expect(updaterKt).toContain('installInProgress.compareAndSet(false, true)')
    expect(updaterKt).toContain('AtomicReference<PendingUpdate?>')

    const installerKt = readFileSync(join(kotlinDir, 'ApkPackageInstaller.kt'), 'utf8')
    expect(installerKt).toContain('USER_ACTION_NOT_REQUIRED')
    expect(installerKt).toContain('STATUS_PENDING_USER_ACTION')
    expect(installerKt).toContain('STATUS_FAILURE_STORAGE')
    expect(installerKt).toContain('canRequestPackageInstalls()')
    expect(installerKt).toContain('class ApkInstallResultReceiver : BroadcastReceiver()')

    const mainKtUpdate = readFileSync(join(kotlinDir, 'MainActivity.kt'), 'utf8')
    expect(mainKtUpdate).toContain('SILENT_UPDATE_COLD_START_DELAY_MS')
    expect(mainKtUpdate).toContain('reconcileNotificationSyncOnResume()')
    expect(mainKtUpdate).toContain('bridge.triggerSilentUpdateCheckIfDue()')
    expect(mainKtUpdate).toContain('bridge.resumePendingInstallIfAuthorized()')
    expect(mainKtUpdate).toContain('webBundleManager.prepareActiveBundleOnBoot()')
    expect(mainKtUpdate).toContain('webBundleManager.markActiveBundleHealthy()')

    const bundleMgrKt = readFileSync(join(kotlinDir, 'AndroidWebBundleManager.kt'), 'utf8')
    expect(bundleMgrKt).toContain('BuildConfig.RELEASE_SIGNING_PUBKEY_PEM')
    expect(bundleMgrKt).toContain('CryptoUtils.verifyEd25519Raw(')
    expect(bundleMgrKt).toContain('minAndroidShellVersion')
    expect(bundleMgrKt).toContain('extractWebAssetsFromTarGz(')
    expect(bundleMgrKt).toContain('prepareActiveBundleOnBoot()')
    expect(bundleMgrKt).toContain('markActiveBundleHealthy()')
    expect(bundleMgrKt).toContain('activatePendingBundleNow()')
    expect(bundleMgrKt).toContain('resolveActiveAsset(')

    const proxyKt = readFileSync(join(kotlinDir, 'LocalProxyServer.kt'), 'utf8')
    expect(proxyKt).toContain('webBundleManager?.resolveActiveAsset(')
    expect(proxyKt).toContain('readActiveBundleOrAsset(')
    expect(bridgeKt).toContain('put("shellVersion", BuildConfig.VERSION_NAME)')
    expect(bridgeKt).toContain('put("bundleSource", webBundleManager?.bundleSource() ?: "builtin")')
    expect(bridgeKt).toContain('apkUpdater.isHotUpdateActive()')
    expect(bridgeKt).toContain('apkUpdater.applyPendingHotUpdate')
    expect(updaterKt).toContain('tryEvaluateWebOtaForTag(')
    expect(updaterKt).toContain('downloadPendingHotBundle(')
    const wsKt = readFileSync(join(kotlinDir, 'LoopbackWsBridge.kt'), 'utf8')
    const pairingKt = readFileSync(join(kotlinDir, 'PairingClient.kt'), 'utf8')
    const vaultKt = readFileSync(join(kotlinDir, 'IdentityVault.kt'), 'utf8')
    expect(proxyKt).toContain('sanitizeRequestPath(')
    expect(proxyKt).toContain('activeSockets')
    expect(proxyKt).toContain('activeUpstreamWs')
    expect(wsKt).toContain('onUpstreamCreated(')
    expect(pairingKt).toContain('cancelPollForSeqLocked(')
    expect(vaultKt).toContain('catch (_: ProviderException)')
    expect(vaultKt).toContain('resetCorruptedKeystoreAndIdentity()')
  })

  it('all Android Kotlin sources have balanced nested block comments and release CI avoids retired macos-14', () => {
    const collectKtFiles = dir => {
      const files = []
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) files.push(...collectKtFiles(full))
        else if (entry.isFile() && entry.name.endsWith('.kt')) files.push(full)
      }
      return files
    }

    const ktFiles = collectKtFiles(join(androidDir, 'android/app/src'))
    expect(ktFiles.length).toBeGreaterThanOrEqual(8)

    for (const file of ktFiles) {
      const src = readFileSync(file, 'utf8')
      let depth = 0
      let i = 0
      while (i < src.length) {
        if (depth > 0) {
          if (src[i] === '/' && src[i + 1] === '*') {
            depth += 1
            i += 2
            continue
          }
          if (src[i] === '*' && src[i + 1] === '/') {
            depth -= 1
            i += 2
            continue
          }
          i += 1
          continue
        }
        // Line comment
        if (src[i] === '/' && src[i + 1] === '/') {
          const nl = src.indexOf('\n', i + 2)
          i = nl < 0 ? src.length : nl + 1
          continue
        }
        // Block comment start
        if (src[i] === '/' && src[i + 1] === '*') {
          depth = 1
          i += 2
          continue
        }
        // Raw triple-quoted string
        if (src.startsWith('"""', i)) {
          const end = src.indexOf('"""', i + 3)
          i = end < 0 ? src.length : end + 3
          continue
        }
        // Regular string or char literal
        if (src[i] === '"' || src[i] === "'") {
          const quote = src[i]
          i += 1
          while (i < src.length && src[i] !== quote) {
            i += src[i] === '\\' ? 2 : 1
          }
          i += 1
          continue
        }
        i += 1
      }
      expect(depth, `Unclosed Kotlin nested block comment in ${file}`).toBe(0)
    }

    const releaseYml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).not.toContain('runs-on: macos-14')
    expect(releaseYml).toContain('runs-on: macos-15')
  })

  it('ships unified Orbital Eclipse app icons (Android/macOS/Windows), 24dp notification icon, and light/night status bar styles', () => {
    const manifest = readFileSync(join(androidDir, 'android/app/src/main/AndroidManifest.xml'), 'utf8')
    expect(manifest).toContain('android:icon="@mipmap/ic_launcher"')
    expect(manifest).toContain('android:roundIcon="@mipmap/ic_launcher_round"')
    expect(manifest).not.toContain('sym_def_app_icon')

    const notifKt = readFileSync(join(kotlinDir, 'LocalNotificationHelper.kt'), 'utf8')
    expect(notifKt).toContain('.setSmallIcon(R.drawable.ic_stat_starhive)')
    expect(notifKt).not.toContain('ic_dialog_info')

    const resDir = join(androidDir, 'android/app/src/main/res')
    for (const rel of [
      'mipmap-anydpi-v26/ic_launcher.xml',
      'mipmap-anydpi-v26/ic_launcher_round.xml',
      'drawable/ic_launcher_background.xml',
      'drawable/ic_launcher_foreground.xml',
      'drawable/ic_launcher_monochrome.xml',
      'drawable/ic_stat_starhive.xml',
    ]) {
      expect(existsSync(join(resDir, rel)), `missing Android icon resource ${rel}`).toBe(true)
    }

    const adaptiveXml = readFileSync(join(resDir, 'mipmap-anydpi-v26/ic_launcher.xml'), 'utf8')
    expect(adaptiveXml).toContain('@drawable/ic_launcher_background')
    expect(adaptiveXml).toContain('@drawable/ic_launcher_foreground')
    expect(adaptiveXml).toContain('@drawable/ic_launcher_monochrome')

    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47])
    for (const density of ['mdpi', 'hdpi', 'xhdpi', 'xxhdpi', 'xxxhdpi']) {
      for (const name of ['ic_launcher.png', 'ic_launcher_round.png']) {
        const p = join(resDir, `mipmap-${density}/${name}`)
        expect(existsSync(p), `missing ${p}`).toBe(true)
        const buf = readFileSync(p)
        expect(buf.subarray(0, 4).equals(pngMagic)).toBe(true)
      }
    }

    // Desktop macOS & Windows icon binary headers
    const desktopBuild = join(repoRoot, 'apps/desktop/build')
    expect(readFileSync(join(desktopBuild, 'icon.png')).subarray(0, 4).equals(pngMagic)).toBe(true)
    expect(readFileSync(join(desktopBuild, 'icon.icns')).subarray(0, 4).toString('ascii')).toBe('icns')
    expect(
      readFileSync(join(desktopBuild, 'icon.ico'))
        .subarray(0, 4)
        .equals(Buffer.from([0x00, 0x00, 0x01, 0x00])),
    ).toBe(true)

    // Android status bar & navigation bar light/night theme styles + MainActivity fallback sync
    const lightStyle = readFileSync(join(resDir, 'values/styles.xml'), 'utf8')
    const lightV27Style = readFileSync(join(resDir, 'values-v27/styles.xml'), 'utf8')
    const nightStyle = readFileSync(join(resDir, 'values-night/styles.xml'), 'utf8')
    const nightV27Style = readFileSync(join(resDir, 'values-night-v27/styles.xml'), 'utf8')
    expect(lightStyle).toContain('#F5F5F6')
    expect(lightStyle).toContain('<item name="android:windowLightStatusBar">true</item>')
    expect(lightV27Style).toContain('<item name="android:windowLightNavigationBar">true</item>')
    expect(nightStyle).toContain('#181818')
    expect(nightStyle).toContain('<item name="android:windowLightStatusBar">false</item>')
    expect(nightV27Style).toContain('<item name="android:windowLightNavigationBar">false</item>')

    const mainKt = readFileSync(join(kotlinDir, 'MainActivity.kt'), 'utf8')
    expect(mainKt).toContain('applySystemBarAppearance(')
    expect(mainKt).toContain('Configuration.UI_MODE_NIGHT_MASK')
    expect(mainKt).toContain('document.documentElement.dataset.scheme')
  })

  it('pins tsnet-go to TAILSCALE_VERSION, validates AAR build script caching, and wires CI/Gradle', async () => {
    const goMod = readFileSync(join(androidDir, 'tsnet-go/go.mod'), 'utf8')
    expect(goMod).toContain(`tailscale.com v${TAILSCALE_VERSION}`)

    const parsed = parseBuildTsnetArgs(['--out', 'tmp/out.aar', '--force'])
    expect(parsed?.force).toBe(true)
    expect(parsed?.target).toBe('android/arm64')
    expect(parsed?.out.endsWith('tmp/out.aar')).toBe(true)
    expect(parsed?.verifyOnly).toBeNull()
    const x86Parsed = parseBuildTsnetArgs(['--target', 'android/amd64'])
    expect(x86Parsed?.target).toBe('android/amd64')
    expect(resolveTargetAbis('android/arm64,android/amd64')).toEqual({
      normalizedTarget: 'android/arm64,android/amd64',
      abis: ['arm64-v8a', 'x86_64'],
    })
    expect(() => parseBuildTsnetArgs(['--target', 'android/386'])).toThrow(/unsupported --target/)
    const verifyParsed = parseBuildTsnetArgs(['--verify-elf-16k', 'dist/app.apk'])
    expect(verifyParsed?.verifyOnly?.endsWith('dist/app.apk')).toBe(true)
    expect(() => parseBuildTsnetArgs(['--bogus', '1'])).toThrow(/unknown option/)

    const bindArgs = buildGomobileBindArgs('/tmp/tsnet-go.aar')
    expect(bindArgs).toContain('-target=android/arm64')
    expect(buildGomobileBindArgs('/tmp/tsnet-go.aar', 'android/amd64')).toContain(
      '-target=android/amd64',
    )
    expect(bindArgs).toContain('-androidapi=26')
    expect(TSNET_LDFLAGS).toContain('-extldflags=-Wl,-z,max-page-size=16384')
    expect(bindArgs).toContain(`-ldflags=${TSNET_LDFLAGS}`)
    expect(bindArgs.some(arg => arg.startsWith('-tags=') && arg.includes('ts_omit_ssh'))).toBe(true)
    expect(TSNET_OMIT_TAGS).not.toContain('ts_omit_netstack')
    expect(TSNET_OMIT_TAGS).not.toContain('ts_omit_bakedroots')

    // Verify source-hash cache short-circuits rebuild when AAR and stamp match
    const tmp = mkdtempSync(join(tmpdir(), 'starhive-tsnet-cache-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))
    const fakeGoDir = join(tmp, 'go-src')
    mkdirSync(fakeGoDir, { recursive: true })
    writeFileSync(
      join(fakeGoDir, 'go.mod'),
      `module example.com/test\n\nrequire tailscale.com v${TAILSCALE_VERSION}\n`,
    )
    writeFileSync(join(fakeGoDir, 'bridge.go'), 'package tsnetbridge\n')
    const outAar = join(tmp, 'tsnet-go.aar')
    const hash = computeTsnetSourceHash(fakeGoDir)
    const x86Hash = computeTsnetSourceHash(fakeGoDir, 'android/amd64')
    expect(x86Hash).not.toBe(hash)
    writeFileSync(outAar, 'fake-aar-bytes')
    writeFileSync(`${outAar}.input-sha256`, `${hash}\n`)

    const cachedResult = await buildTsnetAar({ goDir: fakeGoDir, out: outAar })
    expect(cachedResult.cached).toBe(true)
    expect(cachedResult.inputHash).toBe(hash)

    // Version mismatch in go.mod fails closed before building or using cache
    const badGoDir = join(tmp, 'go-src-bad')
    mkdirSync(badGoDir, { recursive: true })
    writeFileSync(join(badGoDir, 'go.mod'), 'module example.com/test\n\nrequire tailscale.com v1.106.0\n')
    expect(() => verifyTsnetGoTailscaleVersion(badGoDir)).toThrow(/version mismatch/i)
    await expect(buildTsnetAar({ goDir: badGoDir, out: outAar })).rejects.toThrow(/version mismatch/i)

    // Gradle optional AAR wiring & ProGuard keep rules & Kotlin wrapper
    const buildGradle = readFileSync(join(androidDir, 'android/app/build.gradle'), 'utf8')
    expect(buildGradle).toContain("file('libs/tsnet-go.aar')")
    expect(buildGradle).toContain('if (tsnetAarFile.exists())')
    expect(buildGradle).toContain('STARHIVE_ANDROID_ABIS')
    expect(buildGradle).toContain('arm64-v8a')

    const proguard = readFileSync(join(androidDir, 'android/app/proguard-rules.pro'), 'utf8')
    expect(proguard).toContain('-keep class dev.starhive.app.tsnet.**')
    expect(proguard).toContain('-keep class go.**')

    const engineKt = readFileSync(join(kotlinDir, 'TsnetEngine.kt'), 'utf8')
    expect(engineKt).toContain('dev.starhive.app.tsnet.tsnetbridge.Tsnetbridge')
    expect(engineKt).toContain('fun notifyNetworkChanged()')
    expect(engineKt).toContain('catch (t: Throwable)')
    expect(engineKt).toContain('DEFAULT_SEQ_CLASS = "go.Seq"')
    expect(engineKt).toContain('fun loadFailureReason()')

    const releaseYml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).toContain('apps/android/scripts/build-tsnet-aar.mjs')
    expect(releaseYml).toContain('--verify-elf-16k')
    expect(releaseYml).toContain('gomobile init')
    expect(releaseYml).toContain('Android APK Size')

    const bridgeGo = readFileSync(join(androidDir, 'tsnet-go/bridge.go'), 'utf8')
    expect(bridgeGo).toContain('recoverAsError(')
    expect(bridgeGo).toContain('runServerUp(')
    expect(bridgeGo).toContain('ensureAndroidSandboxEnv(')
    expect(bridgeGo).toContain('TS_LOGS_DIR')
    expect(bridgeGo).toContain('func EnsureTlsProxyJson()')
    expect(bridgeGo).toContain('func StopTlsProxy()')

    const tlsProxyGo = readFileSync(join(androidDir, 'tsnet-go/tls_proxy.go'), 'utf8')
    expect(tlsProxyGo).toContain('X-Starhive-Proxy-Token')
    expect(tlsProxyGo).toContain('X-Starhive-Spki-Pin')
    expect(tlsProxyGo).toContain('SPKI_PIN_MISMATCH')
    expect(tlsProxyGo).toContain('CERT_EXPIRED')
    expect(tlsProxyGo).toContain('TSNET_NOT_RUNNING')
    expect(tlsProxyGo).toContain('handleWebSocket(')

    const goTlsProxyKt = readFileSync(join(kotlinDir, 'GoTlsProxyClient.kt'), 'utf8')
    expect(goTlsProxyKt).toContain('class GoTlsProxyInterceptor')
    expect(goTlsProxyKt).toContain('class GoTlsProxyException')

    const tlsDiagnosticsKt = readFileSync(join(kotlinDir, 'TlsDiagnostics.kt'), 'utf8')
    expect(tlsDiagnosticsKt).toContain('object TlsDiagnostics')
    expect(tlsDiagnosticsKt).toContain('SPKI_PIN_MISMATCH')

    const caTrustGo = readFileSync(join(androidDir, 'tsnet-go/ca_trust.go'), 'utf8')
    expect(caTrustGo).toContain('installCAToBakedRoots(')

    const netmonAndroidGo = readFileSync(join(androidDir, 'tsnet-go/netmon_android.go'), 'utf8')
    expect(netmonAndroidGo).toContain('UpdateLastKnownDefaultRouteInterface')
    expect(netmonAndroidGo).toContain('UpdateLastKnownDefaultGateway')

    // Stage 3 seamless onboarding contracts: TsnetController, pair-v2, LAN-first failover & roaming
    const controllerKt = readFileSync(join(kotlinDir, 'TsnetController.kt'), 'utf8')
    expect(controllerKt).toContain('/bootstrap/ca.crt')
    expect(controllerKt).toContain('CryptoUtils.verifyCaCertSha256(')
    expect(controllerKt).toContain('fun startWithBootstrap(')
    expect(controllerKt).toContain('fun stopAndWipeState(')
    expect(controllerKt).toContain('buildInterfacesJsonFromLinkProperties(')

    const vaultKt = readFileSync(join(kotlinDir, 'IdentityVault.kt'), 'utf8')
    expect(vaultKt).toContain('tsnet-config.enc')
    expect(vaultKt).toContain('fun saveTsnetConfig(')
    expect(vaultKt).toContain('fun wipeTsnetState(')
    expect(vaultKt).toContain('buildOrderedOnlineWebNodes(')

    const pairingKt = readFileSync(join(kotlinDir, 'PairingClient.kt'), 'utf8')
    expect(pairingKt).toContain('starhive-pair-v2:')
    expect(pairingKt).not.toContain('starhive-pair-v1:')
    expect(pairingKt).toContain('正在接入集群网络…')
    expect(pairingKt).toContain('tsnetWarmupExecutor')

    const proxyKt = readFileSync(join(kotlinDir, 'LocalProxyServer.kt'), 'utf8')
    expect(proxyKt).toContain('orderCandidateNodes(')
    expect(proxyKt).toContain('resolveClientForNode(')
    expect(proxyKt).toContain('tsnetController?.stopAndWipeState()')
    expect(proxyKt).toContain('fun cancelActiveWebSockets()')
    expect(proxyKt).toContain('createElasticBoundedPool(')
    expect(proxyKt).toContain('allowCoreThreadTimeOut(true)')

    const cryptoKt = readFileSync(join(kotlinDir, 'CryptoUtils.kt'), 'utf8')
    expect(cryptoKt).toContain('WS_PING_INTERVAL_FG_SEC = 45L')
    expect(cryptoKt).toContain('WS_PING_INTERVAL_BG_CELLULAR_SEC = 50L')
    expect(cryptoKt).toContain('WS_PING_INTERVAL_BG_WIFI_SEC = 90L')
    expect(cryptoKt).toContain('resolveBgWsPingIntervalSec(')
    expect(cryptoKt).toContain('pingInterval(effectivePingSec, TimeUnit.SECONDS)')

    const appKt = readFileSync(join(kotlinDir, 'StarhiveApplication.kt'), 'utf8')
    expect(appKt).toContain('ConnectivityManager.NetworkCallback')
    expect(appKt).toContain('NetworkChangeFilter()')
    expect(appKt).toContain('tsnetController.ensureStartedFromVaultAsync()')
    expect(appKt).toContain('TsnetController(vault, applicationContext)')

    const mainKt = readFileSync(join(kotlinDir, 'MainActivity.kt'), 'utf8')
    expect(mainKt).toContain('StarhiveApplication.from(this)')
    expect(mainKt).toContain('tsnetController.rebind(onComplete = finishResume)')
    expect(mainKt).toContain('proxyServer.closeActiveWebSocketsGracefully(')
    expect(mainKt).toContain('app.fcmPushRegistrar.syncRegistrationAsync(app)')
    expect(mainKt).toContain('app.ensureNetworkReadyPreferringLan()')
    expect(mainKt).toContain('WebViewBackgroundFreezeController(')
    expect(mainKt).toContain('__starhiveAndroidOnBackground')
    expect(mainKt).toContain('override fun onTrimMemory(')
    expect(mainKt).toContain('tsnetController.closeIdleConnections()')

    const freezeKt = readFileSync(join(kotlinDir, 'WebViewBackgroundFreezeController.kt'), 'utf8')
    expect(freezeKt).toContain('DEFAULT_FREEZE_DELAY_MS = 5_000L')
    expect(freezeKt).toContain('DEFAULT_WS_DISCONNECT_DELAY_MS = 90_000L')
    expect(freezeKt).toContain('shouldDisconnectWebSocketsOnTrim(')

    const classifierKt = readFileSync(join(kotlinDir, 'NetworkAddressClassifier.kt'), 'utf8')
    expect(classifierKt).toContain('LAN_PROBE_TIMEOUT_MS = 500L')

    const syncSvcBgKt = readFileSync(join(kotlinDir, 'NotificationSyncService.kt'), 'utf8')
    expect(syncSvcBgKt).toContain('/ws/ui?features=chat.v2,chat.v3,tasks.v1,hostAgent.v1,bot.v1&mode=bg')
    expect(syncSvcBgKt).toContain('resolveBgWsPingIntervalSec(')
    expect(syncSvcBgKt).toContain('shouldForceReconnectOnNetworkChange(')
    expect(syncSvcBgKt).toContain('NotificationDiagnostics.')
    expect(syncSvcBgKt).toContain('SUSPEND_OFFLINE')

    const updaterKt = readFileSync(join(kotlinDir, 'AndroidApkUpdater.kt'), 'utf8')
    expect(updaterKt).toContain('requireExplicitShellGate')

    const bridgeKt = readFileSync(join(kotlinDir, 'StarhiveBridgePlugin.kt'), 'utf8')
    expect(bridgeKt).toContain('mode = "embedded"')
    expect(bridgeKt).toContain('mode = "lan"')
    expect(bridgeKt).toContain('launchTailscaleIntent(')
  })

  it('enforces 16 KB ELF PT_LOAD alignment gate for raw ELF64 buffers and ZIP/AAR/APK archives', () => {
    const buildSyntheticElf64 = alignments => {
      const phoff = 64
      const phentsize = 56
      const buf = Buffer.alloc(phoff + phentsize * alignments.length)
      buf[0] = 0x7f
      buf[1] = 0x45
      buf[2] = 0x4c
      buf[3] = 0x46
      buf[4] = 2 // ELF64
      buf[5] = 1 // little-endian
      buf.writeBigUInt64LE(BigInt(phoff), 32)
      buf.writeUInt16LE(phentsize, 54)
      buf.writeUInt16LE(alignments.length, 56)
      alignments.forEach((align, idx) => {
        const base = phoff + idx * phentsize
        buf.writeUInt32LE(1, base) // PT_LOAD
        buf.writeBigUInt64LE(BigInt(align), base + 48)
      })
      return buf
    }

    const buildZip = files => {
      const localParts = []
      const cdParts = []
      let offset = 0
      for (const file of files) {
        const nameBuf = Buffer.from(file.name, 'utf8')
        const method = file.deflate ? 8 : 0
        const payload = file.deflate ? deflateRawSync(file.data) : file.data
        const local = Buffer.alloc(30 + nameBuf.length)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(20, 4)
        local.writeUInt16LE(method, 8)
        local.writeUInt32LE(payload.length, 18)
        local.writeUInt32LE(file.data.length, 22)
        local.writeUInt16LE(nameBuf.length, 26)
        nameBuf.copy(local, 30)
        localParts.push(local, payload)

        const cd = Buffer.alloc(46 + nameBuf.length)
        cd.writeUInt32LE(0x02014b50, 0)
        cd.writeUInt16LE(20, 4)
        cd.writeUInt16LE(20, 6)
        cd.writeUInt16LE(method, 10)
        cd.writeUInt32LE(payload.length, 20)
        cd.writeUInt32LE(file.data.length, 24)
        cd.writeUInt16LE(nameBuf.length, 28)
        cd.writeUInt32LE(offset, 42)
        nameBuf.copy(cd, 46)
        cdParts.push(cd)
        offset += local.length + payload.length
      }
      const cdBuf = Buffer.concat(cdParts)
      const eocd = Buffer.alloc(22)
      eocd.writeUInt32LE(0x06054b50, 0)
      eocd.writeUInt16LE(files.length, 8)
      eocd.writeUInt16LE(files.length, 10)
      eocd.writeUInt32LE(cdBuf.length, 12)
      eocd.writeUInt32LE(offset, 16)
      return Buffer.concat([...localParts, cdBuf, eocd])
    }

    const elf16k = buildSyntheticElf64([MIN_ELF_PAGE_ALIGN, 0x10000])
    const elf4k = buildSyntheticElf64([MIN_ELF_PAGE_ALIGN, 0x1000])

    expect(parseElfLoadAlignments(elf16k)).toEqual({
      elfClass: 64,
      loadAlignments: [16384, 65536],
    })
    expect(() => verifyElf16kAlignment(elf16k, 'good.so')).not.toThrow()
    expect(() => verifyElf16kAlignment(elf4k, 'bad.so')).toThrow(/16 KB ELF page alignment/)

    const tmp = mkdtempSync(join(tmpdir(), 'starhive-elf-align-'))
    cleanups.push(() => rmSync(tmp, { recursive: true, force: true }))

    const goodAar = join(tmp, 'good.aar')
    writeFileSync(
      goodAar,
      buildZip([
        { name: 'classes.jar', data: Buffer.from('jar'), deflate: true },
        { name: 'jni/arm64-v8a/libgojni.so', data: elf16k, deflate: true },
      ]),
    )
    const verified = verifyArchiveElf16kAlignment(goodAar, {
      requiredEntrySuffix: 'arm64-v8a/libgojni.so',
    })
    expect(verified.checked).toHaveLength(1)
    expect(verified.checked[0].loadAlignments).toEqual([16384, 65536])

    const multiAbiAar = join(tmp, 'multi-abi.aar')
    writeFileSync(
      multiAbiAar,
      buildZip([
        { name: 'jni/arm64-v8a/libgojni.so', data: elf16k, deflate: true },
        { name: 'jni/x86_64/libgojni.so', data: elf16k, deflate: true },
      ]),
    )
    const verifiedMulti = verifyArchiveElf16kAlignment(multiAbiAar, {
      requiredEntrySuffixes: ['arm64-v8a/libgojni.so', 'x86_64/libgojni.so'],
    })
    expect(verifiedMulti.checked).toHaveLength(2)

    const badApk = join(tmp, 'bad.apk')
    writeFileSync(
      badApk,
      buildZip([{ name: 'lib/arm64-v8a/libgojni.so', data: elf4k, deflate: false }]),
    )
    expect(() =>
      verifyArchiveElf16kAlignment(badApk, { requiredEntrySuffix: 'arm64-v8a/libgojni.so' }),
    ).toThrow(/PT_LOAD\[1\]=0x1000/)

    const missingSoAar = join(tmp, 'missing.aar')
    writeFileSync(
      missingSoAar,
      buildZip([{ name: 'jni/arm64-v8a/other.so', data: elf16k, deflate: false }]),
    )
    expect(() =>
      verifyArchiveElf16kAlignment(missingSoAar, { requiredEntrySuffix: 'arm64-v8a/libgojni.so' }),
    ).toThrow(/arm64-v8a\/libgojni\.so/)
  })

  it('conditionally applies google-services plugin and supports optional CI Base64 injection with cleanup', () => {
    const appGradle = readFileSync(join(androidDir, 'android/app/build.gradle'), 'utf8')
    expect(appGradle).toContain('firebase-messaging-ktx')
    expect(appGradle).toMatch(/if\s*\(\s*file\(['"]google-services\.json['"]\)\.exists\(\)\s*\)/)
    expect(appGradle).toContain("apply plugin: 'com.google.gms.google-services'")

    const manifest = readFileSync(
      join(androidDir, 'android/app/src/main/AndroidManifest.xml'),
      'utf8',
    )
    expect(manifest).toContain('android:name=".StarhiveFcmService"')
    expect(manifest).toContain('com.google.firebase.MESSAGING_EVENT')

    const releaseYml = readFileSync(join(repoRoot, '.github/workflows/release.yml'), 'utf8')
    expect(releaseYml).toContain('ANDROID_GOOGLE_SERVICES_JSON_B64')
    expect(releaseYml).toContain('GOOGLE_SERVICES_PATH="apps/android/android/app/google-services.json"')
    expect(releaseYml).toMatch(/trap\s+'rm -f .*\$GOOGLE_SERVICES_PATH/)

    expect(existsSync(join(androidDir, 'android/app/google-services.json'))).toBe(false)
  })
})
