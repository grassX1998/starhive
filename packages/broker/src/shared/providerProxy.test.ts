import { describe, expect, it } from 'vitest'

import { classifyAdapterError } from '../chat/adapters/shared/errors.js'
import {
  applyProviderProxyEnv,
  isPrivateOrLocalHost,
  noProxyEntryMatchesHost,
  overlayLiveProviderProxy,
  resolveProviderProxyTarget,
} from './providerProxy.js'

describe('providerProxy', () => {
  it('accurately identifies private, local, ZeroTier, Tailnet, and public hosts', () => {
    expect(isPrivateOrLocalHost('localhost')).toBe(true)
    expect(isPrivateOrLocalHost('127.0.0.1')).toBe(true)
    expect(isPrivateOrLocalHost('::1')).toBe(true)
    expect(isPrivateOrLocalHost('[::1]')).toBe(true)
    expect(isPrivateOrLocalHost('10.0.0.40')).toBe(true)
    expect(isPrivateOrLocalHost('172.16.0.4')).toBe(true)
    expect(isPrivateOrLocalHost('172.31.255.1')).toBe(true) // privacy-allow
    expect(isPrivateOrLocalHost('192.168.1.50')).toBe(true)
    expect(isPrivateOrLocalHost('100.64.0.2')).toBe(true)
    expect(isPrivateOrLocalHost('100.127.255.254')).toBe(true)
    expect(isPrivateOrLocalHost('169.254.1.2')).toBe(true)
    expect(isPrivateOrLocalHost('gateway.internal')).toBe(true)
    expect(isPrivateOrLocalHost('macbook.local')).toBe(true)
    expect(isPrivateOrLocalHost('magpie')).toBe(true)

    expect(isPrivateOrLocalHost('api.openai.com')).toBe(false)
    expect(isPrivateOrLocalHost('api.anthropic.com')).toBe(false)
    expect(isPrivateOrLocalHost('192.0.2.10')).toBe(false)
    expect(isPrivateOrLocalHost('172.32.0.1')).toBe(false) // privacy-allow
    expect(isPrivateOrLocalHost('100.128.0.1')).toBe(false) // privacy-allow
  })

  it('matches NO_PROXY entries including exact host, suffix, wildcard, and IPv4 CIDR', () => {
    expect(noProxyEntryMatchesHost('*', 'api.openai.com')).toBe(true)
    expect(noProxyEntryMatchesHost('10.0.0.0/24', '10.0.0.40')).toBe(true)
    expect(noProxyEntryMatchesHost('10.0.0.0/24', '10.0.1.40')).toBe(false) // privacy-allow
    expect(noProxyEntryMatchesHost('.example.com', 'api.example.com')).toBe(true)
    expect(noProxyEntryMatchesHost('10.0.0.40', '10.0.0.40')).toBe(true)
  })

  it('resolves proxy targets across auto, direct, and proxy modes', () => {
    const env = { http_proxy: 'http://127.0.0.1:7890', https_proxy: 'http://127.0.0.1:7890' }

    // auto: private host bypasses proxy; public host uses device proxy
    expect(
      resolveProviderProxyTarget({ targetUrl: 'http://10.0.0.40:3425/v1/responses', env }),
    ).toEqual({ bypassProxy: true })
    expect(
      resolveProviderProxyTarget({ targetUrl: 'https://api.openai.com/v1/responses', env }),
    ).toEqual({ bypassProxy: false, proxyUrl: 'http://127.0.0.1:7890' })

    // direct: even public host bypasses proxy
    expect(
      resolveProviderProxyTarget({
        targetUrl: 'https://api.openai.com/v1/responses',
        proxyMode: 'direct',
        env,
      }),
    ).toEqual({ bypassProxy: true })

    // proxy: explicit proxyUrl wins even for private host
    expect(
      resolveProviderProxyTarget({
        targetUrl: 'http://10.0.0.40:3425/v1/responses',
        proxyMode: 'proxy',
        proxyUrl: 'http://100.64.0.2:10808',
        env: { ...env, NO_PROXY: '10.0.0.0/24' },
      }),
    ).toEqual({ bypassProxy: false, proxyUrl: 'http://100.64.0.2:10808' })

    // proxy without proxyUrl and without env proxy reports actionable error
    const missing = resolveProviderProxyTarget({
      targetUrl: 'https://api.openai.com/v1/responses',
      proxyMode: 'proxy',
      env: {},
    })
    expect(missing.error).toContain('http_proxy')
  })

  it('auto mode injects exact private provider host into NO_PROXY while preserving HTTP_PROXY for agent tools', () => {
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
    }
    applyProviderProxyEnv(env, {
      providerBaseUrl: 'http://10.0.0.40:3425',
      proxyMode: 'auto',
    })
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY?.split(',')).toContain('10.0.0.40')
    expect(env.no_proxy?.split(',')).toContain('10.0.0.40')
    expect(env.NO_PROXY?.split(',')).toContain('localhost')
  })

  it('proxy mode with explicit proxyUrl overrides HTTP(S)_PROXY and removes matching CIDR from NO_PROXY', () => {
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: 'http://127.0.0.1:7890',
      ALL_PROXY: 'socks5://127.0.0.1:7891',
      NO_PROXY: 'localhost,127.0.0.1,10.0.0.0/24,.hive.internal',
    }
    applyProviderProxyEnv(env, {
      providerBaseUrl: 'http://10.0.0.40:3425',
      proxyMode: 'proxy',
      proxyUrl: 'http://100.64.0.2:10808',
    })
    expect(env.HTTP_PROXY).toBe('http://100.64.0.2:10808')
    expect(env.HTTPS_PROXY).toBe('http://100.64.0.2:10808')
    expect(env.http_proxy).toBe('http://100.64.0.2:10808')
    expect(env.https_proxy).toBe('http://100.64.0.2:10808')
    expect(env.ALL_PROXY).toBeUndefined()
    expect(env.NO_PROXY?.split(',')).not.toContain('10.0.0.0/24')
    expect(env.NO_PROXY?.split(',')).toContain('localhost')
    expect(env.NO_PROXY?.split(',')).toContain('.hive.internal')
  })

  it('fills missing proxy vars from fallbackProxyEnv without overwriting explicit env', () => {
    const env: NodeJS.ProcessEnv = {
      https_proxy: 'http://explicit:8080',
    }
    applyProviderProxyEnv(env, {
      providerBaseUrl: 'https://api.openai.com',
      fallbackProxyEnv: {
        http_proxy: 'http://shell:7890',
        https_proxy: 'http://shell:7890',
      },
    })
    expect(env.https_proxy).toBe('http://explicit:8080')
    expect(env.http_proxy).toBe('http://shell:7890')
    expect(env.HTTP_PROXY).toBe('http://shell:7890')
  })

  it('strips blank uppercase proxy vars so lowercase proxy/no_proxy are not shadowed', () => {
    const env: NodeJS.ProcessEnv = {
      HTTP_PROXY: '   ',
      http_proxy: 'http://127.0.0.1:7890',
      NO_PROXY: '',
      no_proxy: '.corp.internal',
    }
    applyProviderProxyEnv(env, {
      providerBaseUrl: 'http://10.0.0.40:3425',
      proxyMode: 'auto',
    })
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(env.http_proxy).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY?.split(',')).toContain('10.0.0.40')
    expect(env.NO_PROXY?.split(',')).toContain('.corp.internal')
    expect(env.no_proxy).toBe(env.NO_PROXY)
  })

  it('overlayLiveProviderProxy overlays live proxyMode and proxyUrl onto pinned rev provider', () => {
    const pinned = {
      id: 'magpie',
      name: 'magpie',
      baseUrl: 'http://10.0.0.40:3425',
      keySecret: { secretId: 'magpie-key' },
    }
    const overlaid = overlayLiveProviderProxy(pinned, {
      deviceId: 'dev-1',
      rev: 26,
      updatedAt: '2026-12-03T07:00:00Z',
      model: {
        name: 'magpie',
        baseUrl: 'http://10.0.0.40:3425',
        keySecret: { secretId: 'magpie-key' },
        defaultModels: {},
      },
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'http://10.0.0.40:3425',
          keySecret: { secretId: 'magpie-key' },
          proxyMode: 'proxy',
          proxyUrl: 'http://100.64.0.2:10808',
        },
      ],
      instructions: { text: '' },
      skills: [],
      mcp: [],
      agents: [],
      engines: {
        claude: { enabled: true },
        codex: { enabled: true },
        opencode: { enabled: true },
      },
    })
    expect(overlaid).toEqual({
      proxyMode: 'proxy',
      proxyUrl: 'http://100.64.0.2:10808',
    })
  })

  it('classifies HTTP 503/502/504/429 upstream errors as network instead of engine crash', () => {
    expect(
      classifyAdapterError(
        'unexpected status 503 Service Unavailable: Unknown error, url: http://10.0.0.40:3425/v1/responses',
      ),
    ).toBe('network')
    expect(classifyAdapterError('HTTP 502 Bad Gateway')).toBe('network')
    expect(classifyAdapterError('HTTP 429 Too Many Requests: rate limit exceeded')).toBe('network')
    expect(classifyAdapterError('401 Unauthorized: invalid api key')).toBe('auth')
  })
})
