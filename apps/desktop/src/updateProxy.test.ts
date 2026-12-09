import { describe, expect, it, vi } from 'vitest'

import { resolveBackendProxyTimeoutMs } from './protocolHandler.js'
import {
  createDesktopUpdateFetch,
  parseChromiumResolvedProxy,
  toChromiumProxyRules,
  type UpdaterPartitionSession,
} from './updateProxy.js'
import { fetchWithTimeoutAndRetry, formatDesktopNetworkError } from './updateUtils.js'

describe('desktop updateProxy, retry & timeout diagnostics', () => {
  it('converts http/https/socks5 proxy URLs into Chromium proxyRules', () => {
    expect(toChromiumProxyRules('http://127.0.0.1:7890')).toBe('http://127.0.0.1:7890')
    expect(toChromiumProxyRules('https://user:pass@proxy.example:8443')).toBe(
      'https://proxy.example:8443',
    )
    expect(toChromiumProxyRules('socks5://127.0.0.1:7891')).toBe('socks5://127.0.0.1:7891')
    expect(toChromiumProxyRules('socks5h://127.0.0.1:1080')).toBe('socks5://127.0.0.1:1080')
    expect(toChromiumProxyRules('ftp://127.0.0.1:21')).toBeNull()
  })

  it('parses Chromium resolveProxy responses into user-facing route labels', () => {
    expect(parseChromiumResolvedProxy('DIRECT')).toEqual({ kind: 'direct' })
    expect(parseChromiumResolvedProxy('PROXY 127.0.0.1:7890; DIRECT')).toEqual({
      kind: 'system',
      proxyLabel: 'http://127.0.0.1:7890',
    })
    expect(parseChromiumResolvedProxy('SOCKS5 127.0.0.1:7891')).toEqual({
      kind: 'system',
      proxyLabel: 'socks5://127.0.0.1:7891',
    })
  })

  it('applies release source proxy to isolated updater partition and reports route label', async () => {
    const setProxyCalls: Array<Record<string, unknown>> = []
    const partitionFetch = vi.fn(async () => new Response('ok', { status: 200 }))
    const fakeSession: UpdaterPartitionSession = {
      setProxy: async cfg => {
        setProxyCalls.push(cfg)
      },
      resolveProxy: async () => 'DIRECT',
      fetch: partitionFetch as unknown as typeof fetch,
    }

    const ctrl = createDesktopUpdateFetch({
      getUpdaterSession: () => fakeSession,
      fallbackFetch: vi.fn() as unknown as typeof fetch,
      readReleaseSourceProxy: async () => 'socks5://alice:secret@127.0.0.1:7891',
      env: {},
    })

    const res = await ctrl.fetchImpl('https://github.com/grassX1998/starhive/releases/latest/download/latest-desktop-bundle.json')
    expect(res.status).toBe(200)
    expect(partitionFetch).toHaveBeenCalledTimes(1)
    expect(setProxyCalls[0]).toEqual({
      mode: 'fixed_servers',
      proxyRules: 'socks5://127.0.0.1:7891',
      proxyBypassRules: '<local>',
    })
    expect(ctrl.describeRoute()).toBe('发布源代理 socks5://127.0.0.1:7891')
  })

  it('follows system proxy when release source proxy is empty and falls back when source proxy fails', async () => {
    const setProxyCalls: Array<Record<string, unknown>> = []
    let attempt = 0
    const partitionFetch = vi.fn(async () => {
      attempt += 1
      if (attempt === 1) {
        throw new Error('net::ERR_PROXY_CONNECTION_FAILED')
      }
      return new Response('ok', { status: 200 })
    })
    const fakeSession: UpdaterPartitionSession = {
      setProxy: async cfg => {
        setProxyCalls.push(cfg)
      },
      resolveProxy: async () => 'PROXY 127.0.0.1:7890',
      fetch: partitionFetch as unknown as typeof fetch,
    }

    const ctrl = createDesktopUpdateFetch({
      getUpdaterSession: () => fakeSession,
      fallbackFetch: vi.fn() as unknown as typeof fetch,
      readReleaseSourceProxy: async () => 'http://127.0.0.1:9999',
      env: {},
    })

    const res = await ctrl.fetchImpl('https://github.com/grassX1998/starhive/releases/latest/download/latest-desktop-bundle.json')
    expect(res.status).toBe(200)
    expect(setProxyCalls).toEqual([
      { mode: 'fixed_servers', proxyRules: 'http://127.0.0.1:9999', proxyBypassRules: '<local>' },
      { mode: 'system' },
    ])
    expect(ctrl.describeRoute()).toBe('系统代理 http://127.0.0.1:7890')
  })

  it('retries transient errors with short backoff and formats Chinese timeout diagnostics with route', async () => {
    let calls = 0
    const flakyFetch = (async () => {
      calls += 1
      if (calls < 3) return new Response('bad gateway', { status: 502 })
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch

    const res = await fetchWithTimeoutAndRetry(
      flakyFetch,
      'https://github.com/example',
      {},
      1_000,
      '获取热更新清单',
      { maxRetries: 2, retryDelayMs: 10, describeRoute: () => '直连' },
    )
    expect(res.status).toBe(200)
    expect(calls).toBe(3)

    // 404 must not be retried
    let notFoundCalls = 0
    const notFoundFetch = (async () => {
      notFoundCalls += 1
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
    const res404 = await fetchWithTimeoutAndRetry(
      notFoundFetch,
      'https://github.com/missing',
      {},
      1_000,
      '获取热更新清单',
      { maxRetries: 2, retryDelayMs: 10 },
    )
    expect(res404.status).toBe(404)
    expect(notFoundCalls).toBe(1)

    // Timeout produces Chinese message with route hint
    const neverFetch = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch
    await expect(
      fetchWithTimeoutAndRetry(neverFetch, 'https://github.com/hang', {}, 30, '获取热更新清单', {
        maxRetries: 1,
        retryDelayMs: 10,
        describeRoute: () => '直连',
      }),
    ).rejects.toThrow('获取热更新清单请求超时（30ms，当前为直连；若需经代理访问请在「版本与更新 → 配置」中填写出口代理）')

    expect(
      formatDesktopNetworkError(
        new Error('net::ERR_PROXY_CONNECTION_FAILED'),
        '获取热更新清单',
        '发布源代理 http://127.0.0.1:7890',
      ),
    ).toBe('获取热更新清单代理连接失败（当前经发布源代理 http://127.0.0.1:7890，请检查出口代理状态）')
  })

  it('extends desktop API proxy timeout to 60s for slow upstream routes', () => {
    expect(resolveBackendProxyTimeoutMs('/api/releases/sync')).toBe(60_000)
    expect(resolveBackendProxyTimeoutMs('/api/agent-config/model-test')).toBe(60_000)
    expect(resolveBackendProxyTimeoutMs('/api/agent-config/skill-sources/s1/sync')).toBe(60_000)
    expect(resolveBackendProxyTimeoutMs('/api/devices')).toBe(30_000)
  })
})
