// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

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

  it('supports grouped overview with batch health, generic queryAuth (?k=), de-hardcoded generic without auth, external-only fallback, Web same-origin notice and canWrite manage button', async () => {
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null)
    const ALL_PAGE: BotUiPageDefinition = {
      id: 'cluster-services',
      title: '集群服务',
      icon: '🌐',
      kind: 'proxy-embed',
      entry: 'index.html',
      order: 0,
      pinned: true,
    }

    fetchMock.mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [
              {
                id: 'magpie',
                label: 'Magpie 监控',
                kind: 'generic',
                mountPath: '/proxy/magpie/',
                group: '监控',
                icon: '📊',
                description: '内网监控面板',
                embedMode: 'iframe',
                queryAuth: { param: 'k', label: '访问密钥', placeholder: '输入 Magpie 密钥' },
                source: 'cluster',
                resolved: true,
              },
              {
                id: 'docs-static',
                label: '内部文档',
                kind: 'generic',
                mountPath: '/proxy/docs-static/',
                group: '文档',
                embedMode: 'iframe',
                source: 'local',
                resolved: true,
              },
              {
                id: 'spa-ext',
                label: '外跳控制台',
                kind: 'generic',
                mountPath: '/proxy/spa-ext/',
                group: '运维',
                description: '根路径写死资源的控制台',
                embedMode: 'external-only',
                directUrl: 'http://100.64.0.9:9090/',
                source: 'cluster',
                resolved: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/health') {
        return new Response(
          JSON.stringify({
            checkedAt: '2026-12-31T08:00:00.000Z',
            results: [
              { id: 'magpie', online: true, statusCode: 401, authRequired: true, latencyMs: 11, checkedAt: '2026-12-31T08:00:00.000Z' },
              { id: 'docs-static', online: true, statusCode: 200, authRequired: false, latencyMs: 6, checkedAt: '2026-12-31T08:00:00.000Z' },
              { id: 'spa-ext', online: true, statusCode: 200, authRequired: false, latencyMs: 15, checkedAt: '2026-12-31T08:00:00.000Z' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url.startsWith('/api/proxy/targets/') && url.endsWith('/health')) {
        const id = url.slice('/api/proxy/targets/'.length, -'/health'.length)
        return new Response(
          JSON.stringify({
            id,
            online: true,
            statusCode: id === 'magpie' ? 401 : 200,
            authRequired: id === 'magpie',
            latencyMs: 10,
            checkedAt: '2026-12-31T08:00:00.000Z',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    const { rerender } = render(<BotProxyEmbedView botId="bot:cluster" page={ALL_PAGE} canWrite={false} />)

    // Web 端同源信任提示可见，且 canWrite=false 时不展示管理按钮
    expect(await screen.findByTestId('proxy-embed-same-origin-notice')).toHaveTextContent('Web 端内嵌页与主站同源')
    expect(screen.queryByTestId('proxy-embed-manage-btn')).toBeNull()

    // 默认选中 magpie：通用 queryAuth 按钮按自定义 label 展示，提交 ?k= 后绝不落盘
    const authBtn = await screen.findByTestId('proxy-embed-token-btn')
    await waitFor(() => expect(authBtn).toHaveTextContent('需访问密钥'))
    fireEvent.click(authBtn)
    const input = await screen.findByTestId('proxy-embed-token-input')
    expect(input).toHaveAttribute('placeholder', '输入 Magpie 密钥')
    fireEvent.change(input, { target: { value: 'magpie-secret-42' } })
    fireEvent.click(screen.getByTestId('proxy-embed-token-submit'))
    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-iframe').getAttribute('src')).toBe('/proxy/magpie/?k=magpie-secret-42')
    })
    expect(JSON.stringify(window.localStorage)).not.toContain('magpie-secret-42')

    // 切到未配置 queryAuth 的 generic 服务：不展示授权按钮（去 dsh 硬编码）
    fireEvent.change(screen.getByTestId('proxy-embed-target-select'), { target: { value: 'docs-static' } })
    await waitFor(() => {
      expect(screen.getByTestId('proxy-embed-iframe').getAttribute('src')).toBe('/proxy/docs-static/')
      expect(screen.queryByTestId('proxy-embed-token-btn')).toBeNull()
    })

    // 切到 external-only 服务：绝不渲染 iframe，展示外跳卡片并可打开 directUrl
    fireEvent.change(screen.getByTestId('proxy-embed-target-select'), { target: { value: 'spa-ext' } })
    expect(await screen.findByTestId('proxy-embed-external-only')).toBeInTheDocument()
    expect(screen.queryByTestId('proxy-embed-iframe')).toBeNull()
    fireEvent.click(screen.getByTestId('proxy-embed-external-open-direct'))
    expect(openSpy).toHaveBeenCalledWith('http://100.64.0.9:9090/', '_blank', 'noopener,noreferrer')

    // 切到「服务总览」：展示批量健康统计、分组导航与卡片墙
    fireEvent.click(screen.getByTestId('proxy-embed-mode-overview'))
    expect(await screen.findByTestId('proxy-embed-overview')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-overview-stats')).toHaveTextContent('共 3 项')
    expect(screen.getByTestId('proxy-overview-section-监控')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-overview-section-文档')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-overview-section-运维')).toBeInTheDocument()

    // 按分组筛选只保留「监控」
    fireEvent.click(screen.getByTestId('proxy-overview-group-监控'))
    expect(screen.getByTestId('proxy-overview-card-magpie')).toBeInTheDocument()
    expect(screen.queryByTestId('proxy-overview-card-docs-static')).toBeNull()

    // canWrite=true 时显示「管理服务」入口
    rerender(<BotProxyEmbedView botId="bot:cluster" page={ALL_PAGE} canWrite />)
    expect(screen.getByTestId('proxy-embed-manage-btn')).toBeInTheDocument()
    openSpy.mockRestore()
  })

  it('keeps compact and narrow-viewport toolbar wrappable with shrinkable selects and swipe guard', async () => {
    fetchMock.mockImplementation(async input => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url === '/api/proxy/targets') {
        return new Response(
          JSON.stringify({
            targets: [
              {
                id: 'svc-long',
                label: '超长集群内部监控控制台实例-prod-east-01',
                kind: 'dsh',
                group: '生产监控集群分组',
                mountPath: '/proxy/svc-long/',
                resolved: true,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/health') {
        return new Response(
          JSON.stringify({
            checkedAt: '2026-12-31T08:00:00.000Z',
            results: [{ id: 'svc-long', online: true, statusCode: 200, latencyMs: 11, checkedAt: '2026-12-31T08:00:00.000Z' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      if (url === '/api/proxy/targets/svc-long/health') {
        return new Response(
          JSON.stringify({ id: 'svc-long', online: true, statusCode: 200, latencyMs: 11, checkedAt: '2026-12-31T08:00:00.000Z' }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response('{}', { status: 404 })
    })

    const COMPACT_PAGE: BotUiPageDefinition = {
      id: 'compact-services',
      title: '集群服务',
      icon: '🌐',
      kind: 'proxy-embed',
      entry: 'index.html',
      order: 0,
      pinned: true,
    }

    render(<BotProxyEmbedView botId="bot:compact" page={COMPACT_PAGE} canWrite compact />)

    const root = await screen.findByTestId('bot-proxy-embed-compact-services')
    expect(root).toHaveAttribute('data-compact', 'true')
    const toolbar = screen.getByTestId('proxy-embed-toolbar')
    expect(toolbar).toHaveAttribute('data-starhive-no-swipe', 'true')
    expect(toolbar).toHaveAttribute('data-swipe-ignore', 'true')
    expect(screen.getByTestId('proxy-embed-toolbar-left')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-embed-toolbar-right')).toBeInTheDocument()
    expect(await screen.findByTestId('proxy-embed-group-select')).toBeInTheDocument()
    expect(screen.getByTestId('proxy-embed-target-select')).toBeInTheDocument()

    // CSS 契约：紧凑模式与窄屏视口允许工具栏分组折行，且下拉框支持 min-width: 0 / max-width: 100% 自适应伸缩
    const cssPath = resolve(dirname(fileURLToPath(import.meta.url)), 'BotProxyEmbedView.module.css')
    const css = readFileSync(cssPath, 'utf8')
    expect(css).toMatch(/\.compact \.toolbarLeft,\s*\.compact \.toolbarRight\s*\{[^}]*flex-wrap:\s*wrap;/s)
    expect(css).not.toMatch(/\.compact \.toolbarLeft,\s*\.compact \.toolbarRight\s*\{[^}]*overflow-x:\s*auto;/s)
    expect(css).toMatch(/\.compact \.select\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s)
    expect(css).toMatch(/@media \(max-width: 640px\)\s*\{[\s\S]*\.select\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/s)
  })
})
