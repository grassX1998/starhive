import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BrowserWindow, Menu, Notification, Tray, app, ipcMain, nativeImage, net, protocol, safeStorage, screen, session, shell, type IpcMainInvokeEvent } from 'electron'

import { applyDesktopAttentionBadge, dispatchDesktopAttentionNotification, sanitizeNotificationPayload, type AttentionNotificationHost } from './attentionBridge.js'

import { DesktopBundleManager, createDesktopBundleUpdater, loadDesktopBundleTrust, type DesktopRuntimePaths } from './bundleManager.js'
import { DesktopHostManager } from './hostManager.js'
import { DesktopIdentityVault } from './identityVault.js'
import { attachToLocalBroker, probeLocalBroker, type AttachedLocalBrokerHandle } from './localBrokerProbe.js'
import { HotBundleStabilityMonitor, createSerialQueue } from './mainLifecycle.js'
import { DesktopPreferencesStore, attachWindowBoundsPersistence, resolveInitialWindowBounds } from './preferences.js'
import { DESKTOP_APP_ORIGIN, DESKTOP_APP_SCHEME, DESKTOP_SESSION_COOKIE, DESKTOP_SPLASH_PATH, handleDesktopProtocolRequest, isAllowedDesktopPermission, isAllowedNavigationUrl, readDesktopProxyCookies, rewriteDesktopBackendHeaders } from './protocolHandler.js'
import { bootstrapDesktopBackend } from './startup.js'
import { buildApplicationMenuTemplate, buildTrayIconPng, buildTrayMenuTemplate, isSafeExternalUrl, shouldHideWindowOnClose } from './trayAndMenu.js'
import type { DesktopBackendTarget, DesktopBridgePublicInfo } from './types.js'
import { UPDATER_SESSION_PARTITION, createDesktopUpdateFetch } from './updateProxy.js'
import { createDesktopUpdater } from './updater.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_ROOT = resolve(HERE, '..')

protocol.registerSchemesAsPrivileged([
  {
    scheme: DESKTOP_APP_SCHEME,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
])

function resolveResourcesDir(): string {
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath
  if (app.isPackaged && typeof resourcesPath === 'string' && existsSync(resourcesPath)) {
    return resourcesPath
  }
  return join(APP_ROOT, 'resources')
}

async function clearStaleAuthCookies(): Promise<void> {
  for (const name of ['starhive_session', DESKTOP_SESSION_COOKIE]) {
    try {
      for (const c of await session.defaultSession.cookies.get({ name })) {
        const host = (c.domain ?? '127.0.0.1').replace(/^\./, '')
        await session.defaultSession.cookies.remove(`${c.secure ? 'https' : 'http'}://${host}${c.path ?? '/'}`, name)
      }
    } catch { /* ignore */ }
  }
}

async function bootstrap(): Promise<void> {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
    return
  }

  let mainWin: BrowserWindow | null = null
  let tray: Tray | null = null
  let attachedHandle: AttachedLocalBrokerHandle | null = null
  let localBrokerAvailable = false
  let hostManager: DesktopHostManager | null = null
  let isQuitting = false
  let cleanupCompleted = false

  const resourcesDir = resolveResourcesDir()
  const splashPath = join(APP_ROOT, 'renderer', 'splash.html')
  // Electron sandbox:true 要求 preload 必须为 CommonJS（.cjs）。
  const preloadPath = join(HERE, 'preload.cjs')

  const getMainWebContentsId = (): number | null =>
    mainWin !== null && !mainWin.isDestroyed() ? mainWin.webContents.id : null

  // 唯一事实源：模式 A 挂载目标优先，否则直接读取 hostManager 实时状态（崩溃后立即为 null）。
  const getActiveTarget = (): DesktopBackendTarget | null =>
    attachedHandle?.target ?? hostManager?.getTarget() ?? null

  // 统一后端生命周期切换串行互斥队列，杜绝并发 attach/restart/hot-bundle/quit 产生双后端或 WS 隧道泄漏。
  const enqueueBackendTransition = createSerialQueue()

  const stopAttachedHandleUnlocked = async (): Promise<void> => {
    const handle = attachedHandle
    attachedHandle = null
    if (handle !== null) {
      await handle.close().catch(() => undefined)
    }
  }

  const stopAllBackendsUnlocked = async (): Promise<void> => {
    await stopAttachedHandleUnlocked()
    await hostManager?.stop().catch(() => undefined)
  }

  const showWindow = (): void => {
    if (mainWin === null || mainWin.isDestroyed()) return
    if (mainWin.isMinimized()) mainWin.restore()
    mainWin.show()
    mainWin.focus()
  }

  const loadSplash = (mode: 'loading' | 'crash', message?: string): void => {
    if (mainWin === null || mainWin.isDestroyed()) return
    const params = new URLSearchParams({ mode })
    if (message !== undefined && message.length > 0) params.set('message', message.slice(0, 300))
    void mainWin.loadURL(`${DESKTOP_APP_ORIGIN}${DESKTOP_SPLASH_PATH}?${params.toString()}`)
  }

  app.on('second-instance', () => showWindow())

  await app.whenReady()
  await clearStaleAuthCookies()

  // 仅对 starhive-app://app 与运行时绑定的本地回环代理隧道源（proxyOrigin）审慎放行白名单权限，其余一律拒绝。
  session.defaultSession.setPermissionRequestHandler((wc, permission, callback, details) => {
    const url = details?.requestingUrl || wc.getURL()
    callback(isAllowedDesktopPermission(permission, url, { proxyOrigin: getActiveTarget()?.proxyOrigin ?? null }))
  })
  session.defaultSession.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const url = details?.requestingUrl || (requestingOrigin && requestingOrigin !== 'null' ? requestingOrigin : wc?.getURL() ?? '')
    return isAllowedDesktopPermission(permission, url, { proxyOrigin: getActiveTarget()?.proxyOrigin ?? null })
  })

  const userDataDir = app.getPath('userData')
  const vault = new DesktopIdentityVault(userDataDir, safeStorage)
  const prefsStore = new DesktopPreferencesStore(userDataDir)
  const bundleManager = new DesktopBundleManager({
    resourcesDir,
    userDataDir,
    shellVersion: app.getVersion(),
  })
  let activeRuntime: DesktopRuntimePaths = bundleManager.resolveStartupRuntime()
  let lastRuntimeActivatedAt = Date.now()
  const bundleTrust = loadDesktopBundleTrust(resourcesDir, userDataDir)

  const emitUpdateState = (state: Parameters<Parameters<typeof createDesktopUpdater>[0]['onStateChange']>[0]): void => {
    if (mainWin !== null && !mainWin.isDestroyed()) {
      mainWin.webContents.send('starhive:updateState', state)
    }
  }

  const electronNetFetch: typeof fetch = (input, init) =>
    typeof net?.fetch === 'function'
      ? net.fetch(input instanceof URL ? input.toString() : input, init)
      : fetch(input, init)

  const updateFetch = createDesktopUpdateFetch({
    getUpdaterSession: () =>
      typeof session?.fromPartition === 'function'
        ? session.fromPartition(UPDATER_SESSION_PARTITION, { cache: false })
        : null,
    fallbackFetch: electronNetFetch,
    getBackendTarget: getActiveTarget,
  })

  const applyHotBundleUnlocked = async (nextRuntime: DesktopRuntimePaths): Promise<void> => {
    activeRuntime = nextRuntime
    lastRuntimeActivatedAt = Date.now()
    if (nextRuntime.source === 'bundle' && bundleManager.hasPendingBundle()) {
      stabilityMonitor.arm(nextRuntime.version)
    } else {
      stabilityMonitor.disarm()
    }
    if (attachedHandle === null && hostManager !== null) {
      hostManager.updateRuntime({
        hostScriptPath: nextRuntime.hostScriptPath,
        webDir: nextRuntime.webDir,
        version: nextRuntime.version,
      })
      await hostManager.restart()
    }
    await session.defaultSession.clearCache().catch(() => undefined)
    if (mainWin !== null && !mainWin.isDestroyed()) {
      await mainWin.loadURL(`${DESKTOP_APP_ORIGIN}/`)
    }
  }

  const applyHotBundle = (nextRuntime: DesktopRuntimePaths): Promise<void> =>
    enqueueBackendTransition(() => applyHotBundleUnlocked(nextRuntime))

  const stabilityMonitor = new HotBundleStabilityMonitor({
    onConfirm: () => {
      if (activeRuntime.source === 'bundle') {
        bundleManager.confirmActiveBundle()
      }
    },
    onRollback: (version, reason) => {
      void enqueueBackendTransition(async () => {
        if (isQuitting || activeRuntime.source !== 'bundle') return
        const fallback = bundleManager.rollbackActiveBundle(version)
        if (fallback === null) return
        try { await applyHotBundleUnlocked(fallback) } catch {
          loadSplash('crash', `热更新运行异常（${reason}），已回滚至 v${fallback.version}`)
        }
      })
    },
  })

  const bundleUpdater =
    bundleTrust.trustedPublicKeys.length > 0
      ? createDesktopBundleUpdater({
          bundleManager,
          trustedPublicKeys: bundleTrust.trustedPublicKeys,
          shellApiVersion: bundleTrust.shellApiVersion,
          userDataDir,
          fetchImpl: updateFetch.fetchImpl,
          describeRoute: updateFetch.describeRoute,
          onStateChange: emitUpdateState,
          onApplyHotBundle: applyHotBundle,
        })
      : undefined

  const updater = createDesktopUpdater({
    isPackaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    currentVersion: app.getVersion(),
    userDataDir,
    execPath: process.execPath,
    exitApp: () => app.exit(0),
    trustedPublicKeys: bundleTrust.trustedPublicKeys,
    fetchImpl: updateFetch.fetchImpl,
    describeRoute: updateFetch.describeRoute,
    ...(bundleUpdater !== undefined ? { bundleUpdater } : {}),
    onBeforeInstall: () =>
      enqueueBackendTransition(async () => {
        isQuitting = true
        stabilityMonitor.disarm()
        await stopAllBackendsUnlocked()
        cleanupCompleted = true
      }),
    onStateChange: emitUpdateState,
  })

  protocol.handle(DESKTOP_APP_SCHEME, req =>
    handleDesktopProtocolRequest(req, {
      getWebDir: () => activeRuntime.webDir,
      splashHtmlPath: splashPath,
      getTarget: getActiveTarget,
      refreshTarget: async opts => {
        const handle = attachedHandle
        if (handle === null || handle.refresh === undefined) return null
        return handle.refresh(opts)
      },
      getProxyCookies: (targetId, target) => readDesktopProxyCookies(session.defaultSession.cookies, target, targetId),
    }),
  )

  // 仅对本机回环 WebSocket 通道注入内存凭据；HTTP API 一律走 starhive-app://app/api/* 代理。
  // 注意：Chromium Match Pattern 不支持 `:*` 端口通配符，省略端口即匹配 127.0.0.1 的全部端口。
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['ws://127.0.0.1/*', 'http://127.0.0.1/*'], types: ['webSocket'] },
    (details, callback) => {
      const requestHeaders = rewriteDesktopBackendHeaders(details, {
        getMainWebContentsId,
        getTarget: getActiveTarget,
      })
      callback({ requestHeaders })
    },
  )

  const createMainWindow = (): BrowserWindow => {
    const displays = typeof screen?.getAllDisplays === 'function' ? screen.getAllDisplays() : []
    const initialBounds = resolveInitialWindowBounds(prefsStore.load().windowBounds, displays)
    const win = new BrowserWindow({
      width: initialBounds.width,
      height: initialBounds.height,
      ...(initialBounds.x !== undefined && initialBounds.y !== undefined
        ? { x: initialBounds.x, y: initialBounds.y }
        : {}),
      minWidth: 900,
      minHeight: 620,
      show: true,
      title: 'Starhive',
      ...(process.platform === 'darwin'
        ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 12 } }
        : {}),
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
      },
    })
    if (initialBounds.isMaximized) win.maximize()
    const flushWindowBounds = attachWindowBoundsPersistence(win, prefsStore, initialBounds)

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url)
      }
      return { action: 'deny' }
    })

    win.webContents.on('will-attach-webview', (...args: unknown[]) => {
      const event = args[0] as { preventDefault(): void } | undefined
      event?.preventDefault()
    })

    win.webContents.on('will-navigate', (...args: unknown[]) => {
      const event = args[0] as { preventDefault(): void } | undefined
      const url = typeof args[1] === 'string' ? args[1] : ''
      if (isAllowedNavigationUrl(url)) return
      event?.preventDefault()
      if (isSafeExternalUrl(url)) {
        void shell.openExternal(url)
      }
    })

    win.webContents.on('did-finish-load', () => {
      stabilityMonitor.notifyDidFinishLoad(win.webContents.getURL())
    })

    win.webContents.on('did-fail-load', (...args: unknown[]) => {
      const errorCode = typeof args[1] === 'number' ? args[1] : 0
      const errorDescription = typeof args[2] === 'string' ? args[2] : 'load failed'
      const isMainFrame = args[4] !== false
      // 忽略正常导航中止（ERR_ABORTED = -3）
      if (isMainFrame && errorCode !== -3) {
        stabilityMonitor.notifyFailure(`did-fail-load:${String(errorCode)}:${errorDescription}`)
      }
    })

    win.webContents.on('render-process-gone', (...args: unknown[]) => {
      const details = args[1] as { reason?: string } | undefined
      const reason = details?.reason ?? 'crashed'
      if (!stabilityMonitor.notifyFailure(`render-process-gone:${reason}`)) {
        if (!isQuitting) loadSplash('crash', `渲染进程异常退出（${reason}）`)
      }
    })

    win.on('close', (...args: unknown[]) => {
      flushWindowBounds()
      const event = args[0] as { preventDefault(): void } | undefined
      const minimizeToTray = prefsStore.load().minimizeToTrayOnClose
      if (shouldHideWindowOnClose(process.platform, { isQuitting, hasTray: tray !== null, ...(minimizeToTray !== undefined ? { minimizeToTrayOnClose: minimizeToTray } : {}) })) {
        event?.preventDefault()
        win.hide()
      }
    })

    return win
  }

  mainWin = createMainWindow()
  loadSplash('loading')

  const startOrRestartHostUnlocked = async (): Promise<void> => {
    await stopAttachedHandleUnlocked()
    if (hostManager === null) {
      hostManager = new DesktopHostManager({
        execPath: process.execPath,
        hostScriptPath: activeRuntime.hostScriptPath,
        dataRoot: userDataDir,
        webDir: activeRuntime.webDir,
        version: activeRuntime.version,
        vault,
        localBrokerAvailable: () => localBrokerAvailable,
        onCrash: info => {
          if (stabilityMonitor.notifyFailure(`host-crash:${String(info.code)}`)) return
          // 热更新包启动后 30 秒内异常崩溃时自动回滚至安全版本并恢复服务
          if (activeRuntime.source === 'bundle' && Date.now() - lastRuntimeActivatedAt < 30_000) {
            const failedVersion = activeRuntime.version
            void enqueueBackendTransition(async () => {
              if (isQuitting || activeRuntime.source !== 'bundle') return
              const fallback = bundleManager.rollbackActiveBundle(failedVersion)
              if (fallback === null) return
              try { await applyHotBundleUnlocked(fallback) } catch {
                loadSplash('crash', `本地 Host 异常退出（code=${String(info.code)}），已回滚至 v${fallback.version}`)
              }
            })
            return
          }
          loadSplash('crash', `本地 Host 异常退出（code=${String(info.code)}）`)
        },
        onRevoked: reason => {
          if (mainWin !== null && !mainWin.isDestroyed()) {
            mainWin.webContents.send('starhive:hostRevoked', reason)
          }
        },
        onIdentityPersisted: () => {
          prefsStore.update({ preferredMode: 'paired' })
        },
      })
    } else {
      hostManager.updateRuntime({
        hostScriptPath: activeRuntime.hostScriptPath,
        webDir: activeRuntime.webDir,
        version: activeRuntime.version,
      })
    }
    await hostManager.restart()
    if (mainWin !== null && !mainWin.isDestroyed()) {
      await mainWin.loadURL(`${DESKTOP_APP_ORIGIN}/`)
    }
  }

  const activateAttachedHandleUnlocked = async (handle: AttachedLocalBrokerHandle): Promise<void> => {
    await stopAllBackendsUnlocked()
    if (isQuitting) {
      await handle.close().catch(() => undefined)
      return
    }
    attachedHandle = handle
    localBrokerAvailable = true
    if (mainWin !== null && !mainWin.isDestroyed()) {
      await mainWin.loadURL(`${DESKTOP_APP_ORIGIN}/`)
    }
  }

  const startInitialOrReconnectBackendUnlocked = async (): Promise<void> => {
    await bootstrapDesktopBackend({
      prefsStore,
      probeLocalBroker: opts => probeLocalBroker(opts),
      attachLocalBroker: opts => attachToLocalBroker(opts),
      hasPairedIdentity: () => vault.tryLoad().identity !== undefined,
      startEmbeddedHost: startOrRestartHostUnlocked,
      onAttached: activateAttachedHandleUnlocked,
      onLocalBrokerProbed: available => {
        localBrokerAvailable = available
      },
    })
  }

  const assertMainSender = (event: IpcMainInvokeEvent): void => {
    const mainId = getMainWebContentsId()
    const mainFrame = mainWin !== null && !mainWin.isDestroyed() ? mainWin.webContents.mainFrame : null
    const frameUrl = event.senderFrame?.url ?? ''
    if (
      mainId === null ||
      mainFrame === null ||
      mainFrame === undefined ||
      event.sender.id !== mainId ||
      event.senderFrame !== mainFrame ||
      !isAllowedNavigationUrl(frameUrl)
    ) {
      throw new Error('unauthorized IPC sender')
    }
  }

  ipcMain.handle('starhive:getBackendInfo', (event): DesktopBridgePublicInfo => {
    assertMainSender(event)
    const target = getActiveTarget()
    return {
      platform: process.platform,
      arch: process.arch,
      version: activeRuntime.version,
      shellVersion: activeRuntime.shellVersion,
      bundleSource: activeRuntime.source,
      isPackaged: app.isPackaged,
      wsBaseUrl: target?.wsOrigin ?? null,
      proxyOrigin: target?.proxyOrigin ?? null,
      mode: target?.mode ?? 'unpaired',
      localBrokerAvailable,
    }
  })

  ipcMain.handle('starhive:openExternal', async (event, rawUrl: unknown) => {
    assertMainSender(event)
    if (typeof rawUrl !== 'string' || !isSafeExternalUrl(rawUrl)) return false
    await shell.openExternal(rawUrl)
    return true
  })

  ipcMain.handle('starhive:probeLocalBroker', async event => {
    assertMainSender(event)
    const savedRoot = prefsStore.load().localBrokerRoot
    const probe = await probeLocalBroker(
      savedRoot !== undefined && savedRoot.trim().length > 0 ? { brokerRoot: savedRoot.trim() } : undefined,
    )
    localBrokerAvailable = probe.available
    return {
      available: probe.available,
      brokerRoot: probe.brokerRoot,
      ...(probe.deviceId !== undefined ? { deviceId: probe.deviceId } : {}),
    }
  })

  // 严禁接受渲染进程传入的任意 brokerRoot 目录，始终使用主进程受控已保存目录或平台默认目录。
  ipcMain.handle('starhive:attachLocalBroker', async event => {
    assertMainSender(event)
    return enqueueBackendTransition(async () => {
      if (isQuitting) return { ok: false, error: 'application is shutting down' }
      try {
        const savedRoot = prefsStore.load().localBrokerRoot
        const controlledRoot =
          savedRoot !== undefined && savedRoot.trim().length > 0 ? savedRoot.trim() : undefined
        const nextHandle = await attachToLocalBroker(
          controlledRoot !== undefined ? { brokerRoot: controlledRoot } : undefined,
        )
        if (isQuitting) {
          await nextHandle.close().catch(() => undefined)
          return { ok: false, error: 'application is shutting down' }
        }
        prefsStore.update({
          autoAttachLocalBroker: true,
          preferredMode: 'attached',
        })
        await activateAttachedHandleUnlocked(nextHandle)
        return { ok: true }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    })
  })

  ipcMain.handle('starhive:restartHost', async event => {
    assertMainSender(event)
    return enqueueBackendTransition(async () => {
      try {
        loadSplash('loading')
        await startInitialOrReconnectBackendUnlocked()
        return { ok: true }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error)
        loadSplash('crash', msg)
        return { ok: false, error: msg }
      }
    })
  })

  const trayIconNormal = nativeImage.createFromBuffer(buildTrayIconPng({ hasAttention: false }), { width: 32, height: 32, scaleFactor: 2 })
  const trayIconAlert = nativeImage.createFromBuffer(buildTrayIconPng({ hasAttention: true }), { width: 32, height: 32, scaleFactor: 2 })
  const attentionHost: AttentionNotificationHost = {
    platform: process.platform,
    setDockBadge: (text: string) => app.dock?.setBadge(text),
    setAppBadgeCount: (count: number) => { app.setBadgeCount(count) },
    updateTray: (tooltip: string, count: number) => {
      tray?.setImage(count > 0 ? trayIconAlert : trayIconNormal)
      tray?.setToolTip(tooltip)
      tray?.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(menuCallbacks, count)))
    },
    isWindowFocused: () => mainWin !== null && !mainWin.isDestroyed() && mainWin.isFocused(),
    isNotificationSupported: () => Notification.isSupported(),
    showNativeNotification: (p, onClick) => {
      const n = new Notification({ title: p.title, body: p.body })
      n.on('click', onClick)
      n.show()
    },
    onNotificationClick: target => {
      showWindow()
      if (mainWin !== null && !mainWin.isDestroyed()) mainWin.webContents.send('starhive:notificationClick', target)
    },
  }

  ipcMain.handle('starhive:getUpdateState', e => { assertMainSender(e); return updater.getState() })
  ipcMain.handle('starhive:checkForUpdates', async e => { assertMainSender(e); return updater.checkForUpdates() })
  ipcMain.handle('starhive:installUpdate', async e => { assertMainSender(e); await updater.installAndRestart() })
  ipcMain.handle('starhive:setAttentionBadge', (e, rawCount: unknown) => { assertMainSender(e); return applyDesktopAttentionBadge(attentionHost, rawCount) })
  ipcMain.handle('starhive:notifyAttention', (e, rawPayload: unknown) => { assertMainSender(e); return dispatchDesktopAttentionNotification(attentionHost, rawPayload) })
  ipcMain.handle('starhive:showNotification', (e, rawPayload: unknown) => {
    assertMainSender(e)
    if (attentionHost.isWindowFocused()) return false
    const payload = sanitizeNotificationPayload(rawPayload)
    if (payload === null || !Notification.isSupported()) return false
    attentionHost.showNativeNotification(payload, () => attentionHost.onNotificationClick(payload.target))
    return true
  })

  const menuCallbacks = {
    onShowWindow: showWindow,
    onRestartHost: () => {
      void enqueueBackendTransition(async () => {
        loadSplash('loading')
        await startInitialOrReconnectBackendUnlocked()
      }).catch(err =>
        loadSplash('crash', err instanceof Error ? err.message : String(err)),
      )
    },
    onCheckUpdates: () => {
      void updater.checkForUpdates()
    },
    onQuit: () => {
      isQuitting = true
      app.quit()
    },
  }

  Menu.setApplicationMenu(
    Menu.buildFromTemplate(buildApplicationMenuTemplate(process.platform, menuCallbacks)),
  )

  try {
    tray = new Tray(trayIconNormal)
    tray.setToolTip('Starhive')
    tray.setContextMenu(Menu.buildFromTemplate(buildTrayMenuTemplate(menuCallbacks)))
    tray.on('click', showWindow)
  } catch {
    // 无托盘支持的桌面环境静默降级。
  }

  app.on('activate', () => showWindow())

  app.on('before-quit', (...args: unknown[]) => {
    isQuitting = true
    stabilityMonitor.disarm()
    updater.stopAutoCheck()
    if (cleanupCompleted) return
    const event = args[0] as { preventDefault(): void } | undefined
    event?.preventDefault()
    tray?.destroy()
    tray = null
    void enqueueBackendTransition(() => stopAllBackendsUnlocked()).finally(() => {
      cleanupCompleted = true
      app.quit()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      isQuitting = true
      app.quit()
    }
  })

  await enqueueBackendTransition(async () => {
    if (activeRuntime.source === 'bundle' && bundleManager.hasPendingBundle()) {
      stabilityMonitor.arm(activeRuntime.version)
    }
    try {
      await startInitialOrReconnectBackendUnlocked()
    } catch (error) {
      if (activeRuntime.source === 'bundle') {
        stabilityMonitor.disarm()
        activeRuntime = bundleManager.rollbackActiveBundle()
        lastRuntimeActivatedAt = Date.now()
        try {
          await startInitialOrReconnectBackendUnlocked()
        } catch (rollbackErr) {
          loadSplash(
            'crash',
            rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr),
          )
        }
      } else {
        loadSplash('crash', error instanceof Error ? error.message : String(error))
      }
    }
  })

  updater.startAutoCheck()
}

void bootstrap()
