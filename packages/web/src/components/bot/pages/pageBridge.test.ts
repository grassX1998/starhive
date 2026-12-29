import { describe, expect, it, vi } from 'vitest'

import { BotRpcClient } from '../../../conn/botClient'
import type { ConnChannelHost } from '../../../conn/types'
import { BUILTIN_THEMES } from '../../../theme'
import {
  BOT_PAGE_INTERACTION_LIMIT,
  classifyAssetPreviewKind,
  createBotPageBridge,
  decodeBundleFileBytes,
  resolveBundleAssetFile,
  validateExternalHttpsUrl,
  type HostBridgeSnapshot,
  type PageBridgeHandlers,
} from './pageBridge'
import { extractPageBadgeValue } from './useBotUiPages'

function makeSnapshot(): HostBridgeSnapshot {
  return {
    botId: 'bot:starhive',
    botKind: 'starhive',
    botName: 'Starhive',
    pageId: 'ops',
    pageTitle: '运维面板',
    scheme: 'dark',
    themeId: 'starhive-dark',
    online: true,
    updatedAt: 1_700_000_000_000,
  }
}

function makeFakeIframe() {
  const posted: Array<{ data: Record<string, unknown>; targetOrigin: string }> = []
  const fakeWindow = {
    postMessage: (data: Record<string, unknown>, targetOrigin: string) => {
      posted.push({ data, targetOrigin })
    },
  } as unknown as Window
  const iframe = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement
  return { iframe, fakeWindow, posted }
}

function makeHandlers(overrides?: Partial<PageBridgeHandlers>): PageBridgeHandlers {
  return {
    getHostState: vi.fn(() => makeSnapshot()),
    readData: vi.fn(async key => ({
      key,
      ext: '.json' as const,
      content: '{"ok":true}',
      json: { ok: true },
      sizeBytes: 11,
      updatedAt: '2026-12-16T09:00:00.000Z',
    })),
    listProjectFiles: vi.fn(async (projectPath, dir) => ({
      projectPath,
      dir: dir ?? '',
      entries: [{ name: 'README.md', path: 'README.md', kind: 'file' as const, sizeBytes: 42 }],
      truncated: false,
    })),
    readProjectFile: vi.fn(async (projectPath, filePath) => ({
      projectPath,
      filePath,
      content: '# Hello',
      sizeBytes: 7,
      updatedAt: '2026-12-16T09:00:00.000Z',
    })),
    prefillChat: vi.fn(),
    openTab: vi.fn(),
    openTask: vi.fn(),
    confirmAction: vi.fn(async () => true),
    runFlow: vi.fn(async flowId => ({ flowId, started: true })),
    resolveFlowName: vi.fn(flowId => `Flow ${flowId}`),
    openExternal: vi.fn(),
    onReady: vi.fn(),
    onRuntimeError: vi.fn(),
    ...overrides,
  }
}

async function flushPromises(): Promise<void> {
  await Promise.resolve()
  await Promise.resolve()
}

describe('pageBridge', () => {
  it('严格校验 event.source 与 channelToken，丢弃伪造来源或错误令牌消息', async () => {
    const { iframe, fakeWindow, posted } = makeFakeIframe()
    const handlers = makeHandlers()
    const bridge = createBotPageBridge({
      getIframe: () => iframe,
      channelToken: 'tok_valid',
      pageId: 'ops',
      pageTitle: '运维面板',
      handlers,
    })

    // 错误 source
    window.dispatchEvent(
      new MessageEvent('message', {
        source: window,
        data: { type: 'starhive:ready', channelToken: 'tok_valid' },
      }),
    )
    // 错误 token
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakeWindow,
        data: { type: 'starhive:ready', channelToken: 'tok_wrong' },
      }),
    )
    expect(handlers.onReady).not.toHaveBeenCalled()

    // 合法 source + token
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakeWindow,
        data: { type: 'starhive:ready', channelToken: 'tok_valid' },
      }),
    )
    expect(handlers.onReady).toHaveBeenCalledTimes(1)

    // 推送主题与数据携带令牌
    bridge.pushTheme(BUILTIN_THEMES[0]!, 'light')
    bridge.pushHostState(makeSnapshot())
    bridge.pushDataChange('metrics.json', {
      key: 'metrics.json',
      ext: '.json',
      content: '{}',
      sizeBytes: 2,
      updatedAt: '2026-12-16T09:00:00.000Z',
    })
    expect(posted).toHaveLength(3)
    expect(posted.every(p => p.data.channelToken === 'tok_valid')).toBe(true)

    bridge.dispose()
  })

  it('支持 L1 host.getState、L2a data.read 与 L2b listProjectFiles / readProjectFile', async () => {
    const { iframe, fakeWindow, posted } = makeFakeIframe()
    const handlers = makeHandlers()
    const bridge = createBotPageBridge({
      getIframe: () => iframe,
      channelToken: 'tok_1',
      pageId: 'ops',
      pageTitle: '运维面板',
      handlers,
    })

    const sendRpc = (reqId: string, method: string, params?: Record<string, unknown>) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWindow,
          data: { type: 'starhive:rpc', channelToken: 'tok_1', reqId, method, params },
        }),
      )
    }

    sendRpc('r1', 'host.getState')
    sendRpc('r2', 'data.read', { key: 'stats.json' })
    sendRpc('r3', 'data.listProjectFiles', { projectPath: '/repo/demo', relDir: 'src' })
    sendRpc('r4', 'data.readProjectFile', { projectPath: '/repo/demo', relPath: 'README.md' })
    await flushPromises()

    expect(posted.find(p => p.data.reqId === 'r1')?.data.ok).toBe(true)
    expect(handlers.readData).toHaveBeenCalledWith('stats.json')
    expect(handlers.listProjectFiles).toHaveBeenCalledWith('/repo/demo', 'src')
    expect(handlers.readProjectFile).toHaveBeenCalledWith('/repo/demo', 'README.md')
    expect(posted.find(p => p.data.reqId === 'r4')?.data.result).toMatchObject({ content: '# Hello' })

    bridge.dispose()
  })

  it('4A 回流：prefillChat 仅预填；requestRunFlow 与 openExternal 强制走确认弹窗；拦截非 https 外链', async () => {
    const { iframe, fakeWindow, posted } = makeFakeIframe()
    const confirmAction = vi.fn(async () => false)
    const handlers = makeHandlers({ confirmAction })
    const bridge = createBotPageBridge({
      getIframe: () => iframe,
      channelToken: 'tok_4a',
      pageId: 'ops',
      pageTitle: '运维面板',
      handlers,
    })

    const sendRpc = (reqId: string, method: string, params?: Record<string, unknown>) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWindow,
          data: { type: 'starhive:rpc', channelToken: 'tok_4a', reqId, method, params },
        }),
      )
    }

    sendRpc('r1', 'ui.prefillChat', { text: '请帮我分析日志' })
    sendRpc('r2', 'ui.openTab', { tabId: 'overview' })
    sendRpc('r3', 'ui.openTask', { chatId: 'chat-99' })
    sendRpc('r4', 'ui.requestRunFlow', { flowId: 'flow-deploy' })
    sendRpc('r5', 'ui.openExternal', { url: 'javascript:alert(1)' })
    sendRpc('r6', 'ui.openExternal', { url: 'http://insecure.example' })
    sendRpc('r7', 'ui.openExternal', { url: 'https://example.com/docs' })
    await flushPromises()

    expect(handlers.prefillChat).toHaveBeenCalledWith('请帮我分析日志')
    expect(handlers.openTab).toHaveBeenCalledWith('overview')
    expect(handlers.openTask).toHaveBeenCalledWith('chat-99')
    // 取消确认时不执行 Flow 或外链
    expect(handlers.runFlow).not.toHaveBeenCalled()
    expect(handlers.openExternal).not.toHaveBeenCalled()
    expect(confirmAction).toHaveBeenCalledTimes(2)
    expect(posted.find(p => p.data.reqId === 'r4')?.data.result).toEqual({ executed: false, cancelled: true })
    expect(posted.find(p => p.data.reqId === 'r5')?.data.ok).toBe(false)
    expect(posted.find(p => p.data.reqId === 'r6')?.data.ok).toBe(false)
    expect(posted.find(p => p.data.reqId === 'r7')?.data.result).toEqual({ opened: false, cancelled: true })

    // 确认放行后执行 Flow 与 https 外链
    confirmAction.mockResolvedValue(true)
    sendRpc('r8', 'ui.requestRunFlow', { flowId: 'flow-deploy' })
    sendRpc('r9', 'ui.openExternal', { url: 'https://example.com/docs' })
    await flushPromises()

    expect(handlers.runFlow).toHaveBeenCalledWith('flow-deploy')
    expect(handlers.openExternal).toHaveBeenCalledWith('https://example.com/docs')
    expect(posted.find(p => p.data.reqId === 'r8')?.data.ok).toBe(true)
    expect(posted.find(p => p.data.reqId === 'r9')?.data.result).toEqual({ opened: true })

    bridge.dispose()
  })

  it('单页 10 req/10s 交互限频防止弹窗轰炸', async () => {
    const { iframe, fakeWindow, posted } = makeFakeIframe()
    let clock = 10_000
    const handlers = makeHandlers()
    const bridge = createBotPageBridge({
      getIframe: () => iframe,
      channelToken: 'tok_rl',
      pageId: 'ops',
      pageTitle: '运维面板',
      handlers,
      now: () => clock,
    })

    for (let i = 0; i < BOT_PAGE_INTERACTION_LIMIT + 1; i += 1) {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWindow,
          data: {
            type: 'starhive:rpc',
            channelToken: 'tok_rl',
            reqId: `rl_${i}`,
            method: 'ui.prefillChat',
            params: { text: `msg ${i}` },
          },
        }),
      )
    }
    await flushPromises()

    expect(posted.filter(p => p.data.ok === true)).toHaveLength(BOT_PAGE_INTERACTION_LIMIT)
    const blocked = posted.find(p => p.data.reqId === `rl_${BOT_PAGE_INTERACTION_LIMIT}`)
    expect(blocked?.data.ok).toBe(false)
    expect(String(blocked?.data.error)).toContain('过于频繁')

    // 超过 10s 窗口后恢复
    clock += 10_001
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakeWindow,
        data: {
          type: 'starhive:rpc',
          channelToken: 'tok_rl',
          reqId: 'rl_after',
          method: 'ui.prefillChat',
          params: { text: 'recovered' },
        },
      }),
    )
    await flushPromises()
    expect(posted.find(p => p.data.reqId === 'rl_after')?.data.ok).toBe(true)

    bridge.dispose()
  })

  it('validateExternalHttpsUrl 严格拒绝非 https 协议', () => {
    expect(validateExternalHttpsUrl('https://github.com/starhive')).toBe('https://github.com/starhive')
    expect(() => validateExternalHttpsUrl('http://github.com')).toThrow(/https:\/\//)
    expect(() => validateExternalHttpsUrl('javascript:void(0)')).toThrow(/https:\/\//)
    expect(() => validateExternalHttpsUrl('not-a-url')).toThrow(/格式无效/)
  })

  it('BotRpcClient.ui 正确映射全部 8 个 ui.* RPC 动作', async () => {
    const actions: string[] = []
    const request = vi.fn(async (_op: string, body: { action?: string }) => {
      if (body.action !== undefined) actions.push(body.action)
      return {}
    })
    const host: ConnChannelHost = {
      isOpen: () => true,
      connGen: () => 1,
      request: request as unknown as ConnChannelHost['request'],
      emit: vi.fn(),
    }
    const client = new BotRpcClient(host)

    await client.ui.listPages('bot:starhive')
    await client.ui.readPageBundle('bot:starhive', 'metrics')
    await client.ui.readData('bot:starhive', 'stats.json')
    await client.ui.listProjectFiles('bot:starhive', '/repo/a', 'src')
    await client.ui.readProjectFile('bot:starhive', '/repo/a', 'README.md')
    await client.ui.history('bot:starhive', 20)
    await client.ui.rollback('bot:starhive', { toLastKnownGood: true })
    await client.ui.deletePage('bot:starhive', 'metrics')

    expect(actions).toEqual([
      'ui.listPages',
      'ui.readPageBundle',
      'ui.readData',
      'ui.listProjectFiles',
      'ui.readProjectFile',
      'ui.history',
      'ui.rollback',
      'ui.deletePage',
    ])
  })

  it('BotRpcClient.ui.readData 本地补全缺失的 json（含 ~900 KB 转义 JSON）并兼容旧 Broker', async () => {
    const items = Array.from({ length: 15_500 }, (_, i) => ({
      id: i,
      note: `item-${i} "quote" \\slash\nnewline`,
    }))
    const largeContent = JSON.stringify({ count: items.length, items })
    expect(largeContent.length).toBeGreaterThan(850 * 1024)

    const legacyParsed = { count: 7, source: 'legacy' }
    const request = vi.fn(async (_op: string, body: { payload?: { key?: string } }) => {
      const key = body.payload?.key
      if (key === 'large.json') {
        return {
          key,
          ext: '.json',
          content: largeContent,
          sizeBytes: largeContent.length,
          updatedAt: '2026-12-26T00:00:00.000Z',
        }
      }
      if (key === 'legacy.json') {
        return {
          key,
          ext: '.json',
          content: JSON.stringify(legacyParsed),
          json: legacyParsed,
          sizeBytes: 30,
          updatedAt: '2026-12-26T00:00:00.000Z',
        }
      }
      return {
        key: key ?? 'note.md',
        ext: '.md',
        content: '42',
        sizeBytes: 2,
        updatedAt: '2026-12-26T00:00:00.000Z',
      }
    })
    const host: ConnChannelHost = {
      isOpen: () => true,
      connGen: () => 1,
      request: request as unknown as ConnChannelHost['request'],
      emit: vi.fn(),
    }
    const client = new BotRpcClient(host)

    const largeRes = await client.ui.readData('bot:starhive', 'large.json')
    expect(largeRes.content).toBe(largeContent)
    expect((largeRes.json as { count: number; items: unknown[] }).count).toBe(items.length)
    expect(extractPageBadgeValue(largeRes)).toBe(items.length)

    const legacyRes = await client.ui.readData('bot:starhive', 'legacy.json')
    expect(legacyRes.json).toBe(legacyParsed)

    const mdRes = await client.ui.readData('bot:starhive', 'note.md')
    expect(mdRes.json).toBeUndefined()
    expect(extractPageBadgeValue(mdRes)).toBe('42')
  })

  it('starhive:swipe 严格校验 source/token、状态机门禁、dx clamp、独立于 4A 限频且 dispose 自动 cancel', async () => {
    const { iframe, fakeWindow, posted } = makeFakeIframe()
    const onSwipe = vi.fn()
    const handlers = makeHandlers({ onSwipe })
    const bridge = createBotPageBridge({
      getIframe: () => iframe,
      channelToken: 'tok_sw',
      pageId: 'ops',
      pageTitle: '运维面板',
      handlers,
    })

    const sendSwipe = (data: Record<string, unknown>, source: Window = fakeWindow) => {
      window.dispatchEvent(new MessageEvent('message', { source, data }))
    }

    // 错误 source / 错误 token / 未 start 的孤立 move & end & cancel 一律丢弃
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'start' }, window)
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_bad', phase: 'start' })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'move', dx: 50 })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'end', dx: 120 })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'cancel' })
    expect(onSwipe).not.toHaveBeenCalled()

    // 正常 start -> move (含非法 dx 忽略 & 越界 clamp) -> end
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'start' })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'move', dx: Number.NaN })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'move', dx: Number.POSITIVE_INFINITY })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'move', dx: 9999 })
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'end', dx: 150 })
    expect(onSwipe.mock.calls).toEqual([
      [{ phase: 'start' }],
      [{ phase: 'move', dx: 2000 }],
      [{ phase: 'end', dx: 150 }],
    ])

    // 高频 25 次 swipe move 不消耗 4A 10 req/10s 交互配额
    onSwipe.mockClear()
    sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'start' })
    for (let i = 1; i <= 25; i += 1) {
      sendSwipe({ type: 'starhive:swipe', channelToken: 'tok_sw', phase: 'move', dx: i * 4 })
    }
    window.dispatchEvent(
      new MessageEvent('message', {
        source: fakeWindow,
        data: {
          type: 'starhive:rpc',
          channelToken: 'tok_sw',
          reqId: 'rpc_after_swipe',
          method: 'ui.prefillChat',
          params: { text: 'ok' },
        },
      }),
    )
    await flushPromises()
    expect(posted.find(p => p.data.reqId === 'rpc_after_swipe')?.data.ok).toBe(true)

    // 拖拽进行中 dispose 自动补发 cancel 防止宿主卡死
    bridge.dispose()
    expect(onSwipe).toHaveBeenLastCalledWith({ phase: 'cancel' })
  })

  it('ui.openAsset 严格校验 bundle 白名单、免弹窗确认、反 XSS 降级下载并受 4A 限频保护', async () => {
    const { iframe, fakeWindow, posted } = makeFakeIframe()
    const confirmAction = vi.fn(async () => true)
    const openAsset = vi.fn(req => ({
      opened: true,
      mode: req.mode,
      path: req.path,
      filename: req.filename,
    }))
    const bundle = {
      entry: 'pages/index.html',
      files: [
        { path: 'pages/index.html', mimeType: 'text/html;charset=utf-8', encoding: 'utf8' as const, content: '<h1>hi</h1>', sizeBytes: 11 },
        { path: 'pages/handbook.pdf', mimeType: 'application/pdf', encoding: 'base64' as const, content: btoa('%PDF-1.4'), sizeBytes: 8 },
        { path: 'pages/pic.png', mimeType: 'image/png', encoding: 'base64' as const, content: btoa('PNG'), sizeBytes: 3 },
        { path: 'pages/xss.svg', mimeType: 'image/svg+xml', encoding: 'utf8' as const, content: '<svg onload="alert(1)"/>', sizeBytes: 24 },
        { path: 'pages/evil.html', mimeType: 'text/html;charset=utf-8', encoding: 'utf8' as const, content: '<script>alert(1)</script>', sizeBytes: 25 },
        { path: 'pages/pack.zip', mimeType: 'application/zip', encoding: 'base64' as const, content: btoa('PK'), sizeBytes: 2 },
      ],
    }

    expect(classifyAssetPreviewKind(bundle.files[1]!)).toBe('pdf')
    expect(classifyAssetPreviewKind(bundle.files[2]!)).toBe('image')
    expect(classifyAssetPreviewKind(bundle.files[3]!)).toBe('download')
    expect(classifyAssetPreviewKind(bundle.files[4]!)).toBe('download')
    expect(classifyAssetPreviewKind(bundle.files[5]!)).toBe('download')
    expect(new TextDecoder().decode(decodeBundleFileBytes(bundle.files[1]!))).toBe('%PDF-1.4')
    expect(resolveBundleAssetFile(bundle, './handbook.pdf').path).toBe('pages/handbook.pdf')
    expect(() => resolveBundleAssetFile(bundle, '../../etc/passwd')).toThrow(/非法或超出/)
    expect(() => resolveBundleAssetFile(bundle, './missing.pdf')).toThrow(/不存在资源/)

    let clock = 50_000
    const bridge = createBotPageBridge({
      getIframe: () => iframe,
      channelToken: 'tok_asset',
      pageId: 'handbook',
      pageTitle: '手册',
      bundle,
      handlers: makeHandlers({ confirmAction, openAsset }),
      now: () => clock,
    })

    const sendAsset = (reqId: string, params: Record<string, unknown>) => {
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWindow,
          data: { type: 'starhive:rpc', channelToken: 'tok_asset', reqId, method: 'ui.openAsset', params },
        }),
      )
    }

    sendAsset('a1', { path: './handbook.pdf', mode: 'preview' })
    sendAsset('a2', { path: './xss.svg', mode: 'preview', filename: '../evil/xss.svg' })
    sendAsset('a3', { path: './evil.html', mode: 'preview' })
    sendAsset('a4', { path: '../../secret.pdf', mode: 'preview' })
    sendAsset('a5', { path: './not-found.pdf', mode: 'preview' })
    await flushPromises()

    // 免弹窗确认
    expect(confirmAction).not.toHaveBeenCalled()
    expect(posted.find(p => p.data.reqId === 'a1')?.data).toMatchObject({
      ok: true,
      result: { opened: true, mode: 'preview', path: 'pages/handbook.pdf', filename: 'handbook.pdf' },
    })
    // SVG / HTML 强制降级为 download 且文件名已清洗
    expect(posted.find(p => p.data.reqId === 'a2')?.data).toMatchObject({
      ok: true,
      result: { opened: true, mode: 'download', path: 'pages/xss.svg', filename: 'xss.svg' },
    })
    expect(posted.find(p => p.data.reqId === 'a3')?.data).toMatchObject({
      ok: true,
      result: { opened: true, mode: 'download', path: 'pages/evil.html', filename: 'evil.html' },
    })
    // 越界与不存在资源被拒
    expect(posted.find(p => p.data.reqId === 'a4')?.data.ok).toBe(false)
    expect(posted.find(p => p.data.reqId === 'a5')?.data.ok).toBe(false)

    // 4A 限频：已消费 5 次，再发 6 次则第 11 次被限频
    for (let i = 0; i < 6; i += 1) {
      sendAsset(`rl_${i}`, { path: './handbook.pdf', mode: 'preview' })
    }
    await flushPromises()
    expect(posted.find(p => p.data.reqId === 'rl_4')?.data.ok).toBe(true)
    expect(posted.find(p => p.data.reqId === 'rl_5')?.data.ok).toBe(false)
    expect(String(posted.find(p => p.data.reqId === 'rl_5')?.data.error)).toContain('过于频繁')

    bridge.dispose()
  })
})
