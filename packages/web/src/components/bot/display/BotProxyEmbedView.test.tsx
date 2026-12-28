// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import type { BotUiPageDefinition } from '@starhive/protocol'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BotProxyEmbedView } from './BotProxyEmbedView'

const PAGE_DEF: BotUiPageDefinition = {
  id: 'dsh-web',
  title: 'DSH Web',
  icon: '🤖',
  kind: 'proxy-embed',
  proxyTargets: ['dsh-mba-m4', 'dsh-grass-fam'],
  entry: 'index.html',
  order: 0,
  pinned: true,
}

describe('BotProxyEmbedView', () => {
  const fetchMock = vi.fn<typeof fetch>()

  beforeEach(() => {
    window.localStorage.clear()
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    delete window.__STARHIVE_DESKTOP__
    delete window.__STARHIVE_ANDROID__
    cleanup()
    vi.unstubAllGlobals()
  })

  it('lists matching proxy targets, probes health, switches instances and submits one-shot launch token without persisting it', async () => {
    fetchMock.mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [
              { id: 'dsh-grass-fam', label: 'GRASS-FAM', kind: 'dsh', mountPath: '/proxy/dsh-grass-fam/' },
              { id: 'dsh-mba-m4', label: 'mba-m4', kind: 'dsh', mountPath: '/proxy/dsh-mba-m4/' },
              { id: 'ignored-target', label: 'Other', kind: 'generic', mountPath: '/proxy/ignored-target/' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/dsh-mba-m4/health') {
        return new Response(
          JSON.stringify({
            id: 'dsh-mba-m4',
            online: true,
            statusCode: 401,
            authRequired: true,
            latencyMs: 12,
            checkedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/dsh-grass-fam/health') {
        return new Response(
          JSON.stringify({
            id: 'dsh-grass-fam',
            online: true,
            statusCode: 200,
            authRequired: false,
            latencyMs: 28,
            checkedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    render(<BotProxyEmbedView botId="bot:test" page={PAGE_DEF} />)

    const select = await screen.findByTestId('proxy-embed-target-select')
    await waitFor(() => {
      expect((select as HTMLSelectElement).value).toBe('dsh-mba-m4')
    })
    // 仅展示 page.proxyTargets 交集且按声明顺序排列
    const options = Array.from((select as HTMLSelectElement).options).map(o => o.value)
    expect(options).toEqual(['dsh-mba-m4', 'dsh-grass-fam'])

    const iframe = await screen.findByTestId('proxy-embed-iframe')
    expect(iframe.getAttribute('src')).toBe('/proxy/dsh-mba-m4/')
    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-health-badge')).toHaveTextContent('在线（需授权 · 12ms）')
    })

    // 提交一次性 Token 授权
    fireEvent.click(screen.getByTestId('proxy-embed-token-btn'))
    const input = await screen.findByTestId('proxy-embed-token-input')
    fireEvent.change(input, { target: { value: 'secret-launch-token-999' } })
    fireEvent.click(screen.getByTestId('proxy-embed-token-submit'))

    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-iframe').getAttribute('src')).toBe(
        '/proxy/dsh-mba-m4/?token=secret-launch-token-999',
      )
    })
    // 绝不将 token 持久化到 localStorage
    expect(JSON.stringify(window.localStorage)).not.toContain('secret-launch-token-999')

    // 切换实例到 GRASS-FAM
    fireEvent.change(select, { target: { value: 'dsh-grass-fam' } })
    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-iframe').getAttribute('src')).toBe('/proxy/dsh-grass-fam/')
      expect(screen.getByTestId('proxy-embed-health-badge')).toHaveTextContent('在线 · 28ms')
    })
    expect(window.localStorage.getItem('starhive.proxyEmbed.lastTarget.bot:test.dsh-web')).toBe('dsh-grass-fam')
  })

  it('shows empty state when no server proxy target matches and offline card when target is unreachable', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ targets: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )

    const { unmount } = render(<BotProxyEmbedView botId="bot:empty" page={PAGE_DEF} />)
    expect(await screen.findByTestId('proxy-embed-empty')).toBeInTheDocument()
    unmount()

    fetchMock.mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [{ id: 'dsh-mba-m4', label: 'mba-m4', kind: 'dsh', mountPath: '/proxy/dsh-mba-m4/' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(
        JSON.stringify({
          id: 'dsh-mba-m4',
          online: false,
          latencyMs: 2000,
          checkedAt: new Date().toISOString(),
          error: 'connection refused',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    render(<BotProxyEmbedView botId="bot:offline" page={PAGE_DEF} />)
    expect(await screen.findByTestId('proxy-embed-offline')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-embed-health-badge')).toHaveTextContent('离线')
  })

  it('uses desktop proxyOrigin for iframe, token auth, openExternal and re-probes health after auth load', async () => {
    let resolveBackendInfo!: (info: {
      platform: string
      arch: string
      version: string
      isPackaged: boolean
      wsBaseUrl: string | null
      proxyOrigin: string | null
      mode: 'attached'
      localBrokerAvailable: boolean
    }) => void
    const openExternalMock = vi.fn().mockResolvedValue(true)
    window.__STARHIVE_DESKTOP__ = {
      platform: 'darwin',
      arch: 'arm64',
      getBackendInfo: () => new Promise(resolve => { resolveBackendInfo = resolve }),
      openExternal: openExternalMock,
      probeLocalBroker: vi.fn().mockResolvedValue({ available: true, brokerRoot: '/tmp' }),
      attachLocalBroker: vi.fn().mockResolvedValue({ ok: true }),
      restartHost: vi.fn().mockResolvedValue({ ok: true }),
      checkForUpdates: vi.fn().mockResolvedValue({ status: 'idle' }),
      installUpdate: vi.fn().mockResolvedValue(undefined),
    }

    let healthCalls = 0
    fetchMock.mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [{ id: 'dsh-mba-m4', label: 'mba-m4', kind: 'dsh', mountPath: '/proxy/dsh-mba-m4/' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/dsh-mba-m4/health') {
        healthCalls += 1
        return new Response(
          JSON.stringify({
            id: 'dsh-mba-m4',
            online: true,
            statusCode: healthCalls >= 2 ? 200 : 401,
            authRequired: healthCalls < 2,
            latencyMs: 5,
            checkedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    render(<BotProxyEmbedView botId="bot:desktop" page={PAGE_DEF} />)

    // 隧道未就绪前展示加载态，绝不发出相对路径 /proxy/... 的无效 iframe 请求
    expect(await screen.findByTestId('proxy-embed-tunnel-loading')).toBeInTheDocument()
    expect(screen.queryByTestId('proxy-embed-iframe')).toBeNull()

    // 解析出桌面端回环隧道 proxyOrigin
    resolveBackendInfo({
      platform: 'darwin',
      arch: 'arm64',
      version: '0.150.0',
      isPackaged: true,
      wsBaseUrl: 'ws://127.0.0.1:43210',
      proxyOrigin: 'http://127.0.0.1:43210',
      mode: 'attached',
      localBrokerAvailable: true,
    })

    const iframe = await screen.findByTestId('proxy-embed-iframe')
    expect(iframe.getAttribute('src')).toBe('http://127.0.0.1:43210/proxy/dsh-mba-m4/')

    // 未授权态右上角按钮高亮提示
    await waitFor(() => {
      const tokenBtn = screen.getByTestId('proxy-embed-token-btn')
      expect(tokenBtn).toHaveAttribute('data-auth-required', 'true')
      expect(tokenBtn).toHaveTextContent('需 Token 授权')
    })

    // 「新标签页打开」在桌面端调用 openExternal 指向完整隧道 URL
    fireEvent.click(screen.getByTestId('proxy-embed-open-tab-btn'))
    expect(openExternalMock).toHaveBeenCalledWith('http://127.0.0.1:43210/proxy/dsh-mba-m4/')

    // 提交 Token 后 iframe 指向带 token 的隧道 URL，iframe 加载完成后自动重探活变绿
    fireEvent.click(screen.getByTestId('proxy-embed-token-btn'))
    fireEvent.change(await screen.findByTestId('proxy-embed-token-input'), { target: { value: 'tok-desktop-1' } })
    fireEvent.click(screen.getByTestId('proxy-embed-token-submit'))

    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-iframe').getAttribute('src')).toBe(
        'http://127.0.0.1:43210/proxy/dsh-mba-m4/?token=tok-desktop-1',
      )
    })
    fireEvent.load(screen.getByTestId('proxy-embed-iframe'))
    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-health-badge')).toHaveTextContent('在线 · 5ms')
      expect(screen.getByTestId('proxy-embed-token-btn')).not.toHaveAttribute('data-auth-required')
    })
  })

  it('shows auto-auth green status and only highlights manual token fallback when degraded to 401', async () => {
    fetchMock.mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [
              { id: 'dsh-mba-m4', label: 'mba-m4', kind: 'dsh', mountPath: '/proxy/dsh-mba-m4/', autoAuth: true },
              { id: 'dsh-grass-fam', label: 'GRASS-FAM', kind: 'dsh', mountPath: '/proxy/dsh-grass-fam/', autoAuth: true },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/dsh-mba-m4/health') {
        return new Response(
          JSON.stringify({
            id: 'dsh-mba-m4',
            online: true,
            statusCode: 200,
            authRequired: false,
            latencyMs: 9,
            checkedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/dsh-grass-fam/health') {
        return new Response(
          JSON.stringify({
            id: 'dsh-grass-fam',
            online: true,
            statusCode: 401,
            authRequired: true,
            latencyMs: 18,
            checkedAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    render(<BotProxyEmbedView botId="bot:auto" page={PAGE_DEF} />)

    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-health-badge')).toHaveTextContent('在线（自动免密 · 9ms）')
    })
    const tokenBtn = screen.getByTestId('proxy-embed-token-btn')
    expect(tokenBtn).toHaveAttribute('data-auto-auth', 'true')
    expect(tokenBtn).not.toHaveAttribute('data-auth-required')
    expect(tokenBtn).toHaveTextContent('Token 授权')

    // 切到降级 401 的实例：高亮突出手工 Token 兜底入口
    fireEvent.change(screen.getByTestId('proxy-embed-target-select'), { target: { value: 'dsh-grass-fam' } })
    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-health-badge')).toHaveTextContent('在线（需授权 · 18ms）')
      expect(screen.getByTestId('proxy-embed-token-btn')).toHaveAttribute('data-auth-required', 'true')
      expect(screen.getByTestId('proxy-embed-token-btn')).toHaveTextContent('需 Token 授权')
    })

    // Android 宿主下「新标签页打开」应通过 clientBridge 透传至 __STARHIVE_ANDROID__.openExternal
    const androidOpenExternal = vi.fn().mockResolvedValue(true)
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn().mockResolvedValue({ version: '0.1.0', wsBaseUrl: null, mode: 'paired' }),
      scanQrCode: vi.fn().mockResolvedValue(null),
      probeTailnet: vi.fn().mockResolvedValue({ checked: true, reachable: true }),
      openExternal: androidOpenExternal,
      checkForUpdates: vi.fn().mockResolvedValue({ status: 'idle' }),
      installUpdate: vi.fn().mockResolvedValue(undefined),
    }
    fireEvent.click(screen.getByTestId('proxy-embed-open-tab-btn'))
    expect(androidOpenExternal).toHaveBeenCalledWith('/proxy/dsh-grass-fam/')
  })
})
