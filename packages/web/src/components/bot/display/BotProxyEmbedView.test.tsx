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
})
