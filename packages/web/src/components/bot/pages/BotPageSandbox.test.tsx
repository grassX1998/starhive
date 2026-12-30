import type { BotUiPageBundle } from '@starhive/protocol'
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ConnectionEvent } from '../../../conn/types'
import { PreviewOverlayScopeProvider } from '../../../layout/OverlayPortal'
import type {
  NativeOpenLocalFileResult,
  NativeSaveLocalFileResult,
} from '../../../lib/clientBridge'
import { BotPageConfirmDialog } from './BotPageConfirmDialog'
import { BOT_PAGE_IFRAME_SANDBOX, BotPageSandbox } from './BotPageSandbox'
import type { HostBridgeSnapshot } from './pageBridge'
import { BOT_PAGE_SANDBOX_CSP } from './pageCompiler'
import { touchMountedLru, useBotUiPages, type BotUiPagesConnection } from './useBotUiPages'

function makeBundle(overrides?: Partial<BotUiPageBundle>): BotUiPageBundle {
  return {
    page: {
      id: 'dash',
      title: '系统大盘',
      entry: 'index.html',
      order: 1,
    },
    rev: 'rev-100',
    entry: 'index.html',
    files: [
      {
        path: 'index.html',
        mimeType: 'text/html',
        encoding: 'utf8',
        content: '<!DOCTYPE html><html><head></head><body><h1>Dashboard</h1></body></html>',
        sizeBytes: 72,
      },
    ],
    totalBytes: 72,
    ...overrides,
  }
}

function makeHostState(): HostBridgeSnapshot {
  return {
    botId: 'bot:starhive',
    botKind: 'starhive',
    botName: 'Starhive',
    pageId: 'dash',
    pageTitle: '系统大盘',
    scheme: 'light',
    themeId: 'starhive-light',
    online: true,
    updatedAt: 1_700_000_000_000,
  }
}

describe('BotPageSandbox & BotPageConfirmDialog & useBotUiPages', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('严格设置 sandbox 属性与 referrerPolicy，并在 3s 未握手时展示兜底条及 3 个恢复动作', async () => {
    vi.useFakeTimers()
    const onRollback = vi.fn()
    const onPrefillChat = vi.fn()
    const onBackToOverview = vi.fn()

    render(
      <BotPageSandbox
        bundle={makeBundle()}
        hostState={makeHostState()}
        readData={vi.fn()}
        listProjectFiles={vi.fn()}
        readProjectFile={vi.fn()}
        onPrefillChat={onPrefillChat}
        onOpenTab={vi.fn()}
        onOpenTask={vi.fn()}
        onRunFlow={vi.fn()}
        onRollback={onRollback}
        onBackToOverview={onBackToOverview}
        readyTimeoutMs={3000}
      />,
    )

    const iframe = screen.getByTitle('系统大盘') as HTMLIFrameElement
    expect(iframe.getAttribute('sandbox')).toBe(BOT_PAGE_IFRAME_SANDBOX)
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-same-origin')
    expect(iframe.getAttribute('sandbox')).not.toContain('allow-top-navigation')
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer')

    expect(screen.queryByTestId('bot-page-fallback-banner')).toBeNull()

    await act(async () => {
      vi.advanceTimersByTime(3000)
    })

    expect(screen.getByTestId('bot-page-fallback-banner')).toHaveTextContent('自举页加载超时')

    fireEvent.click(screen.getByRole('button', { name: '回滚上一健康版本' }))
    expect(onRollback).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '把报错发给 Bot 修复' }))
    expect(onPrefillChat).toHaveBeenCalledWith(expect.stringContaining('系统大盘'))

    fireEvent.click(screen.getByRole('button', { name: '切回概览' }))
    expect(onBackToOverview).toHaveBeenCalledTimes(1)
  })

  it('入口文件缺失时展示编译异常兜底条而不崩溃', () => {
    const onPrefillChat = vi.fn()
    render(
      <BotPageSandbox
        bundle={makeBundle({ files: [] })}
        hostState={makeHostState()}
        readData={vi.fn()}
        listProjectFiles={vi.fn()}
        readProjectFile={vi.fn()}
        onPrefillChat={onPrefillChat}
        onOpenTab={vi.fn()}
        onOpenTask={vi.fn()}
        onRunFlow={vi.fn()}
        onBackToOverview={vi.fn()}
      />,
    )

    expect(screen.getByTestId('bot-page-fallback-banner')).toHaveTextContent('页面入口文件不存在')
  })

  it('桌面端不传 onSwipeBack 时零注入手势桥接；移动端传入后仅在 !hidden 时转发 starhive:swipe', () => {
    const onSwipeBack = vi.fn()
    const { rerender } = render(
      <BotPageSandbox
        bundle={makeBundle()}
        hostState={makeHostState()}
        readData={vi.fn()}
        listProjectFiles={vi.fn()}
        readProjectFile={vi.fn()}
        onPrefillChat={vi.fn()}
        onOpenTab={vi.fn()}
        onOpenTask={vi.fn()}
        onRunFlow={vi.fn()}
      />,
    )
    const desktopIframe = screen.getByTitle('系统大盘') as HTMLIFrameElement
    expect(desktopIframe.getAttribute('srcdoc')).not.toContain('installSwipeBackBridge')

    rerender(
      <BotPageSandbox
        bundle={makeBundle()}
        hostState={makeHostState()}
        readData={vi.fn()}
        listProjectFiles={vi.fn()}
        readProjectFile={vi.fn()}
        onPrefillChat={vi.fn()}
        onOpenTab={vi.fn()}
        onOpenTask={vi.fn()}
        onRunFlow={vi.fn()}
        onSwipeBack={onSwipeBack}
        hidden
      />,
    )
    const mobileIframe = screen.getByTitle('系统大盘') as HTMLIFrameElement
    const srcDoc = mobileIframe.getAttribute('srcdoc') ?? ''
    expect(srcDoc).toContain('installSwipeBackBridge')
    const token = /const TOKEN = "([0-9a-f]+)"/.exec(srcDoc)![1]!
    const fakeWin = { postMessage: vi.fn() } as unknown as Window
    Object.defineProperty(mobileIframe, 'contentWindow', { configurable: true, value: fakeWin })

    // hidden=true 时阻断 start/move/end
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'start' } }))
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'move', dx: 90 } }))
    })
    expect(onSwipeBack).not.toHaveBeenCalled()

    // 切回可见后正常放行
    rerender(
      <BotPageSandbox
        bundle={makeBundle()}
        hostState={makeHostState()}
        readData={vi.fn()}
        listProjectFiles={vi.fn()}
        readProjectFile={vi.fn()}
        onPrefillChat={vi.fn()}
        onOpenTab={vi.fn()}
        onOpenTask={vi.fn()}
        onRunFlow={vi.fn()}
        onSwipeBack={onSwipeBack}
        hidden={false}
      />,
    )
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'start' } }))
      window.dispatchEvent(new MessageEvent('message', { source: fakeWin, data: { type: 'starhive:swipe', channelToken: token, phase: 'end', dx: 120 } }))
    })
    expect(onSwipeBack).toHaveBeenCalledWith({ phase: 'start' })
    expect(onSwipeBack).toHaveBeenCalledWith({ phase: 'end', dx: 120 })
  })

  it('BotPageConfirmDialog 清晰展示来源自举页与目标动作，支持确认与取消', () => {
    const onConfirm = vi.fn()
    const onCancel = vi.fn()

    const { rerender } = render(
      <BotPageConfirmDialog
        request={{
          kind: 'runFlow',
          pageId: 'dash',
          pageTitle: '系统大盘',
          flowId: 'flow-1',
          flowName: '每日巡检',
        }}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )

    expect(screen.getByRole('dialog')).toHaveTextContent('系统大盘')
    expect(screen.getByRole('dialog')).toHaveTextContent('每日巡检')
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
    expect(onConfirm).toHaveBeenCalledTimes(1)

    rerender(
      <BotPageConfirmDialog
        request={{
          kind: 'openExternal',
          pageId: 'dash',
          pageTitle: '系统大盘',
          url: 'https://docs.example.com/guide',
        }}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    )

    expect(screen.getByRole('dialog')).toHaveTextContent('docs.example.com')
    expect(screen.getByRole('dialog')).toHaveTextContent('https://docs.example.com/guide')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(onCancel).toHaveBeenCalledTimes(1)
  })

  it('useBotUiPages 维护最多 3 个 LRU 保活页，并响应 ui_pages_changed 与 ui_data_changed', async () => {
    expect(touchMountedLru(['a', 'b', 'c'], 'd', 3)).toEqual(['b', 'c', 'd'])
    expect(touchMountedLru(['a', 'b', 'c'], 'a', 3)).toEqual(['b', 'c', 'a'])

    const listeners = new Set<(event: ConnectionEvent) => void>()
    const listPages = vi.fn(async () => ({
      schemaVersion: 1 as const,
      rev: 'r1',
      lastKnownGoodCommit: 'abc1234',
      pages: [
        { id: 'p1', title: 'P1', entry: 'index.html', order: 1 },
        { id: 'p2', title: 'P2', entry: 'index.html', order: 2 },
        { id: 'p3', title: 'P3', entry: 'index.html', order: 3 },
        { id: 'p4', title: 'P4', entry: 'index.html', order: 4 },
      ],
    }))
    const readPageBundle = vi.fn(async (_botId: string, pageId: string) => ({
      bundle: makeBundle({
        page: { id: pageId, title: pageId.toUpperCase(), entry: 'index.html', order: 1 },
        rev: `rev-${pageId}-${readPageBundle.mock.calls.length}`,
      }),
    }))
    const readData = vi.fn(async (_botId: string, key: string) => ({
      key,
      ext: '.json' as const,
      content: '{"v":2}',
      json: { v: 2 },
      sizeBytes: 7,
      updatedAt: '2026-12-16T09:00:00.000Z',
    }))

    const conn: BotUiPagesConnection = {
      bot: {
        ui: {
          listPages,
          readPageBundle,
          readData,
          listProjectFiles: vi.fn(),
          readProjectFile: vi.fn(),
          history: vi.fn(),
          rollback: vi.fn(async () => ({ commit: 'def5678', targetCommit: 'abc1234', rev: 'r2' })),
          deletePage: vi.fn(async () => ({ deleted: true, pageId: 'p1', commit: 'ghi9999', rev: 'r3' })),
        },
      },
      subscribe: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const { result } = renderHook(() => useBotUiPages(conn, 'bot:host-1'))
    await waitFor(() => expect(result.current.pages).toHaveLength(4))

    act(() => {
      result.current.activatePage('p1')
      result.current.activatePage('p2')
      result.current.activatePage('p3')
      result.current.activatePage('p4')
    })

    expect(result.current.mountedPageIds).toEqual(['p2', 'p3', 'p4'])
    await waitFor(() => expect(result.current.bundles.p4).toBeDefined())

    // 监听 ui_data_changed 零重载推送
    const dataPush = vi.fn()
    const unsub = result.current.subscribeDataPush(dataPush)
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'bot-event',
          botId: 'bot:host-1',
          hostDeviceId: 'dev-1',
          event: { type: 'ui_data_changed', keys: ['metrics.json'], at: '2026-12-16T09:00:00.000Z' },
        })
      }
    })
    await waitFor(() => expect(dataPush).toHaveBeenCalledWith('metrics.json', expect.objectContaining({ content: '{"v":2}' })))
    unsub()

    // 监听 ui_pages_changed 仅重编译受影响的已挂载页
    const beforeCalls = readPageBundle.mock.calls.length
    act(() => {
      for (const listener of listeners) {
        listener({
          type: 'bot-event',
          botId: 'bot:host-1',
          hostDeviceId: 'dev-1',
          event: { type: 'ui_pages_changed', rev: 'r2', changedPageIds: ['p3'] },
        })
      }
    })
    await waitFor(() => expect(readPageBundle.mock.calls.length).toBeGreaterThan(beforeCalls))
    expect(readPageBundle).toHaveBeenLastCalledWith('bot:host-1', 'p3')
  })

  it('保持沙箱与 CSP 零放宽，PDF 资产在右侧遮罩免确认预览并释放 Blob URL，SVG 降级安全下载', async () => {
    expect(BOT_PAGE_IFRAME_SANDBOX).toBe('allow-scripts allow-forms allow-modals')
    expect(BOT_PAGE_SANDBOX_CSP).toContain("default-src 'none'")
    expect(BOT_PAGE_SANDBOX_CSP).toContain("connect-src 'none'")

    const createObjectURL = vi.fn((_obj: Blob | MediaSource) => 'blob:mock-pdf-1')
    const revokeObjectURL = vi.fn()
    const origCreate = URL.createObjectURL
    const origRevoke = URL.revokeObjectURL
    URL.createObjectURL = createObjectURL
    URL.revokeObjectURL = revokeObjectURL

    const scopedHost = document.createElement('div')
    scopedHost.setAttribute('data-testid', 'bot-preview-overlay-host')
    document.body.appendChild(scopedHost)

    try {
      const bundle = makeBundle({
        files: [
          {
            path: 'index.html',
            mimeType: 'text/html',
            encoding: 'utf8',
            content: '<!DOCTYPE html><html><head></head><body><a href="./handbook.pdf">手册</a></body></html>',
            sizeBytes: 86,
          },
          {
            path: 'handbook.pdf',
            mimeType: 'application/pdf',
            encoding: 'base64',
            content: btoa('%PDF-1.4\n%%EOF'),
            sizeBytes: 14,
          },
          {
            path: 'xss.svg',
            mimeType: 'image/svg+xml',
            encoding: 'utf8',
            content: '<svg onload="alert(1)"/>',
            sizeBytes: 24,
          },
        ],
      })

      render(
        <PreviewOverlayScopeProvider container={scopedHost}>
          <BotPageSandbox
            bundle={bundle}
            hostState={makeHostState()}
            readData={vi.fn()}
            listProjectFiles={vi.fn()}
            readProjectFile={vi.fn()}
            onPrefillChat={vi.fn()}
            onOpenTab={vi.fn()}
            onOpenTask={vi.fn()}
            onRunFlow={vi.fn()}
          />
        </PreviewOverlayScopeProvider>,
      )

      const iframe = screen.getByTitle('系统大盘') as HTMLIFrameElement
      const srcDoc = iframe.getAttribute('srcdoc') ?? ''
      expect(srcDoc).toContain('openAsset')
      expect(srcDoc).toContain('downloadAsset')
      expect(srcDoc).toContain("el.closest('a[href]')")
      const token = /const TOKEN = "([0-9a-f]+)"/.exec(srcDoc)![1]!
      const fakeWin = { postMessage: vi.fn() } as unknown as Window
      Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin })

      // 触发 PDF 预览：免弹窗确认，挂载到右侧 scopedHost
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: fakeWin,
            data: {
              type: 'starhive:rpc',
              channelToken: token,
              reqId: 'pdf_1',
              method: 'ui.openAsset',
              params: { path: './handbook.pdf', mode: 'preview' },
            },
          }),
        )
      })

      const overlay = await screen.findByTestId('bot-asset-preview-overlay')
      expect(scopedHost.contains(overlay)).toBe(true)
      expect(overlay.getAttribute('data-scoped')).toBe('true')
      expect(overlay.getAttribute('data-overlay-layer')).toBe('true')
      expect(screen.getByTestId('bot-asset-preview-filename')).toHaveTextContent('handbook.pdf')
      expect(screen.getByTestId('bot-asset-preview-pdf-frame').getAttribute('src')).toBe('blob:mock-pdf-1')
      // 未弹出确认对话框
      expect(screen.queryByRole('button', { name: '确认打开' })).toBeNull()

      // 关闭遮罩后自动释放 Blob URL
      fireEvent.click(screen.getByTestId('bot-asset-preview-close'))
      expect(screen.queryByTestId('bot-asset-preview-overlay')).toBeNull()
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-pdf-1')

      // SVG 预览强制降级为安全下载（不打开内联预览遮罩）
      const createdBlobs: Blob[] = []
      createObjectURL.mockImplementation((obj: Blob | MediaSource) => {
        if (obj instanceof Blob) createdBlobs.push(obj)
        return 'blob:mock-dl-svg'
      })
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: fakeWin,
            data: {
              type: 'starhive:rpc',
              channelToken: token,
              reqId: 'svg_1',
              method: 'ui.openAsset',
              params: { path: './xss.svg', mode: 'preview' },
            },
          }),
        )
      })
      await waitFor(() => expect(createdBlobs).toHaveLength(1))
      expect(createdBlobs[0]?.type).toBe('application/octet-stream')
      expect(screen.queryByTestId('bot-asset-preview-overlay')).toBeNull()
    } finally {
      scopedHost.remove()
      URL.createObjectURL = origCreate
      URL.revokeObjectURL = origRevoke
    }
  })

  it('Android 端 ui.openAsset 优先走原生 openLocalFile，无阅读器时自动降级 saveLocalFile 并提示，download 直接落盘', async () => {
    const openLocalFile = vi.fn(
      async (): Promise<NativeOpenLocalFileResult> => ({ opened: true, filename: 'handbook.pdf' }),
    )
    const saveLocalFile = vi.fn(
      async (): Promise<NativeSaveLocalFileResult> => ({
        saved: true,
        filename: 'handbook.pdf',
        location: 'Downloads/Starhive',
      }),
    )
    const origAndroid = window.__STARHIVE_ANDROID__
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(),
      scanQrCode: vi.fn(),
      probeTailnet: vi.fn(),
      openExternal: vi.fn(),
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
      openLocalFile,
      saveLocalFile,
    }

    try {
      const pdfBase64 = btoa('%PDF-1.4\n%%EOF')
      const bundle = makeBundle({
        files: [
          {
            path: 'index.html',
            mimeType: 'text/html',
            encoding: 'utf8',
            content: '<!DOCTYPE html><html><head></head><body><a href="./handbook.pdf">手册</a></body></html>',
            sizeBytes: 86,
          },
          {
            path: 'handbook.pdf',
            mimeType: 'application/pdf',
            encoding: 'base64',
            content: pdfBase64,
            sizeBytes: 14,
          },
        ],
      })

      render(
        <BotPageSandbox
          bundle={bundle}
          hostState={makeHostState()}
          readData={vi.fn()}
          listProjectFiles={vi.fn()}
          readProjectFile={vi.fn()}
          onPrefillChat={vi.fn()}
          onOpenTab={vi.fn()}
          onOpenTask={vi.fn()}
          onRunFlow={vi.fn()}
        />,
      )

      const iframe = screen.getByTitle('系统大盘') as HTMLIFrameElement
      const srcDoc = iframe.getAttribute('srcdoc') ?? ''
      const token = /const TOKEN = "([0-9a-f]+)"/.exec(srcDoc)![1]!
      const fakeWin = { postMessage: vi.fn() } as unknown as Window
      Object.defineProperty(iframe, 'contentWindow', { configurable: true, value: fakeWin })

      // 1. preview -> 优先调用原生 openLocalFile，不弹出 Web 遮罩
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: fakeWin,
            data: {
              type: 'starhive:rpc',
              channelToken: token,
              reqId: 'android_open_1',
              method: 'ui.openAsset',
              params: { path: './handbook.pdf', mode: 'preview' },
            },
          }),
        )
      })
      await waitFor(() => expect(openLocalFile).toHaveBeenCalledTimes(1))
      expect(openLocalFile).toHaveBeenCalledWith({
        base64: pdfBase64,
        filename: 'handbook.pdf',
        mimeType: 'application/pdf',
      })
      expect(screen.queryByTestId('bot-asset-preview-overlay')).toBeNull()

      // 2. 无阅读器 (no_handler) -> 自动降级调用 saveLocalFile 并展示提示
      openLocalFile.mockResolvedValueOnce({ opened: false, reason: 'no_handler' })
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: fakeWin,
            data: {
              type: 'starhive:rpc',
              channelToken: token,
              reqId: 'android_open_2',
              method: 'ui.openAsset',
              params: { path: './handbook.pdf', mode: 'preview' },
            },
          }),
        )
      })
      await waitFor(() => expect(saveLocalFile).toHaveBeenCalledTimes(1))
      expect(await screen.findByTestId('bot-page-asset-notice')).toHaveTextContent('未检测到可用的阅读器应用')

      // 3. download -> 直接调用原生 saveLocalFile
      act(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            source: fakeWin,
            data: {
              type: 'starhive:rpc',
              channelToken: token,
              reqId: 'android_dl_1',
              method: 'ui.openAsset',
              params: { path: './handbook.pdf', mode: 'download', filename: 'custom.pdf' },
            },
          }),
        )
      })
      await waitFor(() => expect(saveLocalFile).toHaveBeenCalledTimes(2))
      expect(saveLocalFile).toHaveBeenLastCalledWith({
        base64: pdfBase64,
        filename: 'custom.pdf',
        mimeType: 'application/pdf',
      })
    } finally {
      window.__STARHIVE_ANDROID__ = origAndroid
    }
  })
})
