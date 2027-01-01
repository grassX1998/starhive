import type {
  BotUiListProjectFilesResponse,
  BotUiPageBundle,
  BotUiReadDataResponse,
  BotUiReadProjectFileResponse,
} from '@starhive/protocol'
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { useActiveTheme, useResolvedScheme } from '../../../hooks/useScheme'
import { getClientBridge } from '../../../lib/clientBridge'
import {
  isPageHidden,
  subscribePageVisibility,
  subscribeTrimMemory,
} from '../../../lib/pageLifecycle'
import { encodeBytesToBase64, triggerBrowserDownload } from '../../editor/fileDownload'
import { BotAssetPreviewOverlay, type BotAssetPreviewState } from './BotAssetPreviewOverlay'
import { BotPageConfirmDialog } from './BotPageConfirmDialog'
import {
  BotPageErrorBoundary,
  buildFixPrompt,
  SandboxFallbackBanner,
  type SandboxErrorState,
} from './BotPageFallback'
import {
  classifyAssetPreviewKind,
  createBotPageBridge,
  createChannelToken,
  decodeBundleFileBytes,
  resolveBundleAssetFile,
  type BotPageBridge,
  type BotPageConfirmRequest,
  type BotPageSwipeEvent,
  type HostBridgeSnapshot,
  type PageRuntimeError,
} from './pageBridge'
import { compileBotPageBundle } from './pageCompiler'
import styles from './pageHost.module.css'

/** 默认 `starhive:ready` 握手超时时间（3 秒）。 */
export const BOT_PAGE_READY_TIMEOUT_MS = 3_000

/** 沙箱隐藏后自动回收 iframe 的默认宽限期（60 秒）。 */
export const BOT_PAGE_HIDDEN_RECYCLE_MS = 60_000

/** 严格沙箱权限：严禁 allow-same-origin / allow-top-navigation / allow-popups-to-escape-sandbox。 */
export const BOT_PAGE_IFRAME_SANDBOX = 'allow-scripts allow-forms allow-modals'

export interface BotPageSandboxProps {
  bundle: BotUiPageBundle
  hostState: HostBridgeSnapshot
  readData: (key: string) => Promise<BotUiReadDataResponse>
  listProjectFiles: (projectPath: string, relDir?: string) => Promise<BotUiListProjectFilesResponse>
  readProjectFile: (projectPath: string, relPath: string) => Promise<BotUiReadProjectFileResponse>
  onPrefillChat: (text: string) => void
  onOpenTab: (tabId: string) => void
  onOpenTask: (chatId: string) => void
  onRunFlow: (flowId: string) => Promise<unknown>
  resolveFlowName?: (flowId: string) => string | undefined
  onOpenExternal?: (url: string) => void
  onRollback?: () => Promise<void> | void
  onBackToOverview?: () => void
  /** 移动端沙箱内右滑返回宿主轨道驱动回调；仅传入时注入轻量桥接脚本，桌面端零开销。 */
  onSwipeBack?: (event: BotPageSwipeEvent) => void
  subscribeDataPush?: (listener: (key: string, data: BotUiReadDataResponse) => void) => () => void
  hidden?: boolean
  hiddenRecycleMs?: number
  readyTimeoutMs?: number
  externalError?: string | null
}

interface PendingConfirmItem {
  request: BotPageConfirmRequest
  resolve: (confirmed: boolean) => void
}

export { BotPageErrorBoundary }

function BotPageSandboxInner(props: BotPageSandboxProps): ReactNode {
  const {
    bundle,
    hostState,
    hidden = false,
    hiddenRecycleMs = BOT_PAGE_HIDDEN_RECYCLE_MS,
    readyTimeoutMs = BOT_PAGE_READY_TIMEOUT_MS,
    externalError = null,
    subscribeDataPush,
    onPrefillChat,
    onRollback,
    onBackToOverview,
  } = props

  const activeTheme = useActiveTheme()
  const resolvedScheme = useResolvedScheme()
  const initialThemeRef = useRef(activeTheme)
  const initialSchemeRef = useRef(resolvedScheme)
  initialThemeRef.current = activeTheme
  initialSchemeRef.current = resolvedScheme

  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const bridgeRef = useRef<BotPageBridge | null>(null)
  const propsRef = useRef(props)
  propsRef.current = props

  const [ready, setReady] = useState(false)
  const [runtimeError, setRuntimeError] = useState<SandboxErrorState | null>(null)
  const [rollingBack, setRollingBack] = useState(false)
  const [previewAsset, setPreviewAsset] = useState<BotAssetPreviewState | null>(null)
  const [assetNotice, setAssetNotice] = useState<string | null>(null)
  const assetNoticeTimerRef = useRef<number | null>(null)
  const [confirmQueue, setConfirmQueue] = useState<PendingConfirmItem[]>([])
  const confirmQueueRef = useRef<PendingConfirmItem[]>([])
  confirmQueueRef.current = confirmQueue
  const [pageHidden, setPageHidden] = useState(() => isPageHidden())
  const [recycled, setRecycled] = useState(() => isPageHidden())
  const [reloadNonce, setReloadNonce] = useState(0)
  const hiddenRef = useRef(hidden)
  hiddenRef.current = hidden

  useEffect(() => {
    const unsubVis = subscribePageVisibility(nextHidden => {
      setPageHidden(nextHidden)
      if (nextHidden) setRecycled(true)
    })
    const unsubTrim = subscribeTrimMemory(() => {
      if (hiddenRef.current || isPageHidden()) {
        setRecycled(true)
      }
    })
    return () => {
      unsubVis()
      unsubTrim()
    }
  }, [])

  useEffect(() => {
    if (pageHidden) {
      setRecycled(true)
      return
    }
    if (!hidden) {
      setRecycled(prev => {
        if (prev) setReloadNonce(n => n + 1)
        return false
      })
      return
    }
    const timer = window.setTimeout(() => {
      setRecycled(true)
    }, hiddenRecycleMs)
    return () => window.clearTimeout(timer)
  }, [hidden, pageHidden, hiddenRecycleMs])

  const channelToken = useMemo(() => createChannelToken(), [bundle.page.id, bundle.rev, reloadNonce])

  const enableSwipeBack = props.onSwipeBack !== undefined

  const compiled = useMemo(() => {
    try {
      return {
        result: compileBotPageBundle({
          bundle,
          theme: initialThemeRef.current,
          scheme: initialSchemeRef.current,
          channelToken,
          enableSwipeBack,
        }),
        error: null as SandboxErrorState | null,
      }
    } catch (err) {
      return {
        result: null,
        error: {
          kind: 'compile' as const,
          message: err instanceof Error ? err.message : String(err),
          ...(err instanceof Error && err.stack !== undefined ? { stack: err.stack } : {}),
        },
      }
    }
  }, [bundle, channelToken, enableSwipeBack])

  const enqueueConfirm = useCallback((request: BotPageConfirmRequest): Promise<boolean> => {
    return new Promise<boolean>(resolve => {
      setConfirmQueue(prev => [...prev, { request, resolve }])
    })
  }, [])

  const settleCurrentConfirm = useCallback((confirmed: boolean): void => {
    setConfirmQueue(prev => {
      const [head, ...rest] = prev
      head?.resolve(confirmed)
      return rest
    })
  }, [])

  const showAssetNotice = useCallback((message: string): void => {
    setAssetNotice(message)
    if (assetNoticeTimerRef.current !== null) {
      window.clearTimeout(assetNoticeTimerRef.current)
    }
    assetNoticeTimerRef.current = window.setTimeout(() => {
      assetNoticeTimerRef.current = null
      setAssetNotice(null)
    }, 3_500)
  }, [])

  useEffect(() => {
    return () => {
      if (assetNoticeTimerRef.current !== null) {
        window.clearTimeout(assetNoticeTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (hidden) {
      setPreviewAsset(null)
    }
  }, [hidden])

  useEffect(() => {
    setReady(false)
    setRuntimeError(null)
    setPreviewAsset(null)

    if (recycled || compiled.result === null) return

    let isReady = false
    const timer = window.setTimeout(() => {
      if (!isReady) {
        setRuntimeError({
          kind: 'timeout',
          message: `页面在 ${Math.round(readyTimeoutMs / 1000)} 秒内未完成 starhive:ready 握手`,
        })
      }
    }, readyTimeoutMs)

    const bridge = createBotPageBridge({
      getIframe: () => iframeRef.current,
      channelToken,
      pageId: bundle.page.id,
      pageTitle: bundle.page.title,
      bundle,
      handlers: {
        getHostState: () => propsRef.current.hostState,
        readData: key => propsRef.current.readData(key),
        listProjectFiles: (projectPath, relDir) =>
          propsRef.current.listProjectFiles(projectPath, relDir),
        readProjectFile: (projectPath, relPath) =>
          propsRef.current.readProjectFile(projectPath, relPath),
        prefillChat: text => propsRef.current.onPrefillChat(text),
        openTab: tabId => propsRef.current.onOpenTab(tabId),
        openTask: chatId => propsRef.current.onOpenTask(chatId),
        confirmAction: enqueueConfirm,
        runFlow: flowId => propsRef.current.onRunFlow(flowId),
        resolveFlowName: flowId => propsRef.current.resolveFlowName?.(flowId),
        openExternal: (url: string) => {
          if (propsRef.current.onOpenExternal !== undefined) {
            propsRef.current.onOpenExternal(url)
          } else {
            void getClientBridge().openExternal(url)
          }
        },
        openAsset: async ({ file, path, mode, filename }) => {
          const targetFile = file ?? resolveBundleAssetFile(bundle, path)
          const previewKind = classifyAssetPreviewKind(targetFile)
          const clientBridge = getClientBridge()
          const targetMime =
            targetFile.mimeType.split(';', 1)[0]?.trim().toLowerCase() || 'application/octet-stream'

          if (mode === 'download' || previewKind === 'download') {
            const bytes = decodeBundleFileBytes(targetFile)
            if (clientBridge.kind === 'android' && clientBridge.supportsNativeFileSave) {
              const base64 =
                targetFile.encoding === 'base64' ? targetFile.content : encodeBytesToBase64(bytes)
              const saveRes = await clientBridge.saveLocalFile({
                base64,
                filename,
                mimeType: targetMime,
              })
              showAssetNotice(
                saveRes.saved
                  ? `已保存 ${saveRes.filename ?? filename} 到下载目录`
                  : `保存 ${filename} 失败`,
              )
              return { opened: saveRes.saved, mode: 'download', path: targetFile.path, filename }
            }
            triggerBrowserDownload([bytes], filename, { mimeType: targetMime })
            return { opened: true, mode: 'download', path: targetFile.path, filename }
          }

          if (clientBridge.kind === 'android' && clientBridge.supportsNativeFileOpen) {
            const base64 =
              targetFile.encoding === 'base64'
                ? targetFile.content
                : encodeBytesToBase64(decodeBundleFileBytes(targetFile))
            const openRes = await clientBridge.openLocalFile({
              base64,
              filename,
              mimeType: targetMime,
            })
            if (openRes.opened) {
              return { opened: true, mode: 'preview', path: targetFile.path, filename }
            }
            if (openRes.reason === 'no_handler' && clientBridge.supportsNativeFileSave) {
              const saveRes = await clientBridge.saveLocalFile({
                base64,
                filename,
                mimeType: targetMime,
              })
              showAssetNotice(
                saveRes.saved
                  ? `未检测到可用的阅读器应用，已将 ${saveRes.filename ?? filename} 保存到下载目录`
                  : `未检测到可用的阅读器应用，且保存 ${filename} 失败`,
              )
              return { opened: saveRes.saved, mode: 'download', path: targetFile.path, filename }
            }
          }

          setPreviewAsset({ file: targetFile, filename, previewKind })
          return { opened: true, mode: 'preview', path: targetFile.path, filename }
        },
        onReady: () => {
          isReady = true
          window.clearTimeout(timer)
          setReady(true)
          setRuntimeError(prev => (prev?.kind === 'timeout' ? null : prev))
          bridge.pushTheme(initialThemeRef.current, initialSchemeRef.current)
          bridge.pushHostState(propsRef.current.hostState)
        },
        onRuntimeError: (err: PageRuntimeError) => {
          setRuntimeError({
            kind: 'runtime',
            message: err.message,
            ...(err.stack !== undefined ? { stack: err.stack } : {}),
          })
        },
        ...(enableSwipeBack
          ? {
              onSwipe: (ev: BotPageSwipeEvent) => {
                if (hiddenRef.current && ev.phase !== 'cancel') return
                propsRef.current.onSwipeBack?.(ev)
              },
            }
          : {}),
      },
    })

    bridgeRef.current = bridge
    const unsubData = subscribeDataPush?.((key, data) => {
      bridge.pushDataChange(key, data)
    })

    return () => {
      window.clearTimeout(timer)
      unsubData?.()
      bridge.dispose()
      bridgeRef.current = null
      for (const pending of confirmQueueRef.current) {
        pending.resolve(false)
      }
      setConfirmQueue([])
    }
  }, [bundle.page.id, bundle.page.title, bundle.rev, channelToken, compiled.result, enableSwipeBack, enqueueConfirm, readyTimeoutMs, recycled, showAssetNotice, subscribeDataPush])

  useEffect(() => {
    bridgeRef.current?.pushTheme(activeTheme, resolvedScheme)
  }, [activeTheme, resolvedScheme])

  useEffect(() => {
    bridgeRef.current?.pushHostState(hostState)
  }, [hostState])

  const activeError: SandboxErrorState | null =
    compiled.error ??
    runtimeError ??
    (externalError !== null && externalError.length > 0
      ? { kind: 'external', message: externalError }
      : null)

  const handleRollback = useCallback(() => {
    if (onRollback === undefined || rollingBack) return
    setRollingBack(true)
    void Promise.resolve(onRollback())
      .catch((err: unknown) => {
        setRuntimeError({
          kind: 'external',
          message: err instanceof Error ? err.message : String(err),
        })
      })
      .finally(() => {
        setRollingBack(false)
      })
  }, [onRollback, rollingBack])

  const handleSendErrorToBot = useCallback(() => {
    if (activeError === null) return
    onPrefillChat(buildFixPrompt(bundle.page.id, bundle.page.title, activeError))
  }, [activeError, bundle.page.id, bundle.page.title, onPrefillChat])

  const currentConfirm = confirmQueue[0]?.request ?? null

  return (
    <div
      className={`${styles.sandboxRoot}${hidden ? ` ${styles.sandboxHidden}` : ''}`}
      data-testid={`bot-page-sandbox-${bundle.page.id}`}
      data-ready={ready ? 'true' : 'false'}
      data-recycled={recycled ? 'true' : 'false'}
    >
      {activeError !== null ? (
        <SandboxFallbackBanner
          error={activeError}
          rollingBack={rollingBack}
          canRollback={onRollback !== undefined}
          onRollback={handleRollback}
          onSendErrorToBot={handleSendErrorToBot}
          {...(onBackToOverview !== undefined ? { onBackToOverview } : {})}
        />
      ) : null}

      <div className={styles.frameWrap}>
        {!recycled && !ready && activeError === null ? (
          <div className={styles.loadingBar} aria-hidden="true" />
        ) : null}
        {!recycled && compiled.result !== null ? (
          <iframe
            key={reloadNonce}
            ref={iframeRef}
            className={styles.sandboxFrame}
            title={bundle.page.title}
            sandbox={BOT_PAGE_IFRAME_SANDBOX}
            referrerPolicy="no-referrer"
            srcDoc={compiled.result.srcDoc}
          />
        ) : null}
      </div>

      <BotPageConfirmDialog
        request={currentConfirm}
        onConfirm={() => settleCurrentConfirm(true)}
        onCancel={() => settleCurrentConfirm(false)}
      />

      <BotAssetPreviewOverlay
        asset={previewAsset}
        onClose={() => setPreviewAsset(null)}
      />

      {assetNotice !== null ? (
        <div
          className={styles.assetNotice}
          role="status"
          aria-live="polite"
          data-testid="bot-page-asset-notice"
        >
          {assetNotice}
        </div>
      ) : null}
    </div>
  )
}

/** Bot 自举页严格沙箱容器：含独立 ErrorBoundary、主题实时同步、3s 握手超时与兜底恢复条。 */
export function BotPageSandbox(props: BotPageSandboxProps): ReactNode {
  return (
    <BotPageErrorBoundary
      resetKey={`${props.bundle.page.id}:${props.bundle.rev}`}
      pageId={props.bundle.page.id}
      pageTitle={props.bundle.page.title}
      onPrefillChat={props.onPrefillChat}
      {...(props.onRollback !== undefined ? { onRollback: props.onRollback } : {})}
      {...(props.onBackToOverview !== undefined ? { onBackToOverview: props.onBackToOverview } : {})}
    >
      <BotPageSandboxInner {...props} />
    </BotPageErrorBoundary>
  )
}
