import {
  effectiveProvidersOf,
  type EffectiveAgentConfig,
  type ProviderConfig,
  type ProviderProxyMode,
} from '@starhive/protocol'

import {
  formatProxyLabelForDisplay,
  isSupportedProxyProtocol,
  readEnvValue,
} from './httpProxy.js'

const LOOPBACK_NO_PROXY = ['127.0.0.1', 'localhost', '::1'] as const

const PROXY_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['http_proxy', 'HTTP_PROXY'],
  ['https_proxy', 'HTTPS_PROXY'],
  ['all_proxy', 'ALL_PROXY'],
  ['no_proxy', 'NO_PROXY'],
]

const INTERNAL_HOST_SUFFIXES = ['.local', '.internal', '.lan', '.home.arpa', '.localhost'] as const

function parseIpv4(host: string): number | null {
  const parts = host.split('.')
  if (parts.length !== 4) return null
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const octet = Number(part)
    if (octet < 0 || octet > 255) return null
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

function normalizeHostname(raw: string): string {
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * 判断主机名是否属于本地/内网/Tailnet/ZeroTier 等私网目标：
 * - loopback（localhost、127.0.0.0/8、::1）
 * - RFC1918 私网（10.0.0.0/8、172.16.0.0/12、192.168.0.0/16）
 * - CGNAT / Tailnet（100.64.0.0/10）与链路本地（169.254.0.0/16、fe80::/10、fc00::/7）
 * - 单标签主机名与常见内网后缀（.local / .internal / .lan / .home.arpa / .localhost）
 */
export function isPrivateOrLocalHost(rawHostname: string): boolean {
  const host = normalizeHostname(rawHostname)
  if (host.length === 0) return false
  if (host === 'localhost' || host === '::1' || host === '::' || host === '0.0.0.0') return true

  const ipv4 = parseIpv4(host)
  if (ipv4 !== null) {
    const a = (ipv4 >>> 24) & 0xff
    const b = (ipv4 >>> 16) & 0xff
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
    if (a === 169 && b === 254) return true
    return false
  }

  if (host.includes(':')) {
    if (host.startsWith('::ffff:')) {
      return isPrivateOrLocalHost(host.slice(7))
    }
    if (host.startsWith('fc') || host.startsWith('fd')) return true
    if (/^fe[89ab][0-9a-f]:/i.test(host)) return true
    return false
  }

  if (!host.includes('.')) return true
  return INTERNAL_HOST_SUFFIXES.some(suffix => host.endsWith(suffix))
}

function ipv4MatchesCidr(ipv4: number, cidr: string): boolean {
  const slash = cidr.indexOf('/')
  if (slash <= 0) return false
  const baseIp = parseIpv4(cidr.slice(0, slash))
  const prefix = Number(cidr.slice(slash + 1))
  if (baseIp === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false
  if (prefix === 0) return true
  const mask = (0xffffffff << (32 - prefix)) >>> 0
  return (ipv4 & mask) === (baseIp & mask)
}

/** 判断单条 NO_PROXY 规则是否命中指定主机名（支持 *、精确主机、域名后缀与 IPv4 CIDR）。 */
export function noProxyEntryMatchesHost(rawEntry: string, rawHostname: string): boolean {
  const entry = rawEntry.trim().toLowerCase()
  const host = normalizeHostname(rawHostname)
  if (entry.length === 0 || host.length === 0) return false
  if (entry === '*') return true

  const hostIpv4 = parseIpv4(host)
  if (entry.includes('/') && hostIpv4 !== null) {
    return ipv4MatchesCidr(hostIpv4, entry)
  }

  const entryHost = normalizeHostname(
    entry.startsWith('[') ? entry.replace(/\]:\d+$/, ']') : (entry.split(':')[0] ?? entry),
  ).replace(/^\*\./, '.')
  if (entryHost.startsWith('.')) {
    return host === entryHost.slice(1) || host.endsWith(entryHost)
  }
  return host === entryHost || host.endsWith(`.${entryHost}`)
}

export function isHostInNoProxy(hostname: string, noProxyRaw: string | undefined): boolean {
  if (noProxyRaw === undefined || noProxyRaw.trim() === '') return false
  return noProxyRaw
    .split(',')
    .some(entry => noProxyEntryMatchesHost(entry, hostname))
}

function splitNoProxy(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return []
  return raw
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)
}

function uniqueEntries(entries: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of entries) {
    const key = item.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

function extractHostname(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined || rawUrl.trim() === '') return undefined
  try {
    const parsed = new URL(rawUrl)
    const host = normalizeHostname(parsed.hostname)
    return host.length > 0 ? host : undefined
  } catch {
    return undefined
  }
}

export interface ResolveProviderProxyInput {
  targetUrl: string
  proxyMode?: ProviderProxyMode
  proxyUrl?: string
  env?: Readonly<Record<string, string | undefined>>
}

export interface ResolvedProviderProxyTarget {
  bypassProxy: boolean
  proxyUrl?: string
  error?: string
}

function validateResolvedProxyUrl(candidate: string): ResolvedProviderProxyTarget {
  try {
    const parsed = new URL(candidate)
    if (!isSupportedProxyProtocol(parsed.protocol)) {
      return {
        bypassProxy: false,
        error: `不支持的代理协议（${formatProxyLabelForDisplay(candidate)}），仅支持 http / https / socks5 / socks5h`,
      }
    }
    return { bypassProxy: false, proxyUrl: candidate }
  } catch {
    return {
      bypassProxy: false,
      error: `无效的代理地址（${formatProxyLabelForDisplay(candidate)}）`,
    }
  }
}

/**
 * 解析访问指定 Provider URL 时应采用的代理目标（用于连通性测试与服务端直连请求）：
 * - direct：强制直连，不经代理；
 * - auto（默认）：私网/本地地址自动直连，公网地址遵循环境变量代理与 NO_PROXY；
 * - proxy：优先使用 Provider 指定的 proxyUrl，未填则回退设备环境变量代理（不命中 NO_PROXY）。
 */
export function resolveProviderProxyTarget(
  input: ResolveProviderProxyInput,
): ResolvedProviderProxyTarget {
  let parsed: URL
  try {
    parsed = new URL(input.targetUrl)
  } catch {
    return { bypassProxy: false, error: '无效的目标服务地址' }
  }
  const hostname = normalizeHostname(parsed.hostname)
  const mode: ProviderProxyMode = input.proxyMode ?? 'auto'
  const explicitProxy = input.proxyUrl?.trim()

  if (mode === 'direct') {
    return { bypassProxy: true }
  }

  if (mode === 'proxy') {
    if (explicitProxy !== undefined && explicitProxy.length > 0) {
      return validateResolvedProxyUrl(explicitProxy)
    }
    const envProxy =
      parsed.protocol === 'https:'
        ? readEnvValue(
            input.env,
            'https_proxy',
            'HTTPS_PROXY',
            'all_proxy',
            'ALL_PROXY',
            'http_proxy',
            'HTTP_PROXY',
          )
        : readEnvValue(input.env, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
    if (envProxy === undefined) {
      return {
        bypassProxy: false,
        error: '代理模式已设置为走代理，但未填写代理地址且设备上未检测到 http_proxy / https_proxy',
      }
    }
    return validateResolvedProxyUrl(envProxy)
  }

  // auto 模式：内网 / ZeroTier / Tailnet / 本地地址自动直连，避免被系统代理误拦返回 503。
  if (isPrivateOrLocalHost(hostname)) {
    return { bypassProxy: true }
  }
  const noProxy = readEnvValue(input.env, 'no_proxy', 'NO_PROXY')
  if (isHostInNoProxy(hostname, noProxy)) {
    return { bypassProxy: true }
  }
  const envProxy =
    parsed.protocol === 'https:'
      ? readEnvValue(
          input.env,
          'https_proxy',
          'HTTPS_PROXY',
          'all_proxy',
          'ALL_PROXY',
          'http_proxy',
          'HTTP_PROXY',
        )
      : readEnvValue(input.env, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
  return envProxy !== undefined
    ? validateResolvedProxyUrl(envProxy)
    : { bypassProxy: true }
}

export interface ApplyProviderProxyEnvInput {
  providerBaseUrl?: string | undefined
  proxyMode?: ProviderProxyMode | undefined
  providerProxyMode?: ProviderProxyMode | undefined
  proxyUrl?: string | undefined
  providerProxyUrl?: string | undefined
  fallbackProxyEnv?: Readonly<Record<string, string | undefined>> | undefined
  extraNoProxyEntries?: readonly string[] | undefined
}

/**
 * 为已绑定旧 configRev 的对话叠加最新配置中的 Provider 网络代理设置（proxyMode / proxyUrl），
 * 类似实时密钥，使既有对话在用户调整代理策略后可直接生效，无需新建会话。
 */
export function overlayLiveProviderProxy(
  pinnedProvider: ProviderConfig,
  currentConfig: EffectiveAgentConfig | null,
): { proxyMode?: ProviderProxyMode; proxyUrl?: string } {
  let effective = pinnedProvider
  if (currentConfig !== null) {
    const liveProviders = effectiveProvidersOf({
      model: currentConfig.model ?? {
        name: '未配置',
        baseUrl: 'https://unused.invalid',
        keySecret: { secretId: 'unused' },
        defaultModels: {},
      },
      ...(currentConfig.providers !== undefined ? { providers: currentConfig.providers } : {}),
      ...(currentConfig.engineAuth !== undefined ? { engineAuth: currentConfig.engineAuth } : {}),
    })
    const matched = liveProviders.find(item => item.id === pinnedProvider.id)
    if (matched !== undefined) effective = matched
  }
  return {
    ...(effective.proxyMode !== undefined ? { proxyMode: effective.proxyMode } : {}),
    ...(effective.proxyUrl !== undefined ? { proxyUrl: effective.proxyUrl } : {}),
  }
}

/**
 * 为引擎子进程环境（Codex / OpenCode / DSH / OmO）统一注入 Provider 代理策略：
 * - 先清理空字符串代理键，避免空的大写 HTTP_PROXY / NO_PROXY 遮蔽非空小写变量（如 Rust hyper-util）；
 * - 补齐缺失的 shell 代理环境变量（不覆盖已显式设置的项）；
 * - direct 或 auto+私网目标：将精确主机名加入 NO_PROXY / no_proxy，既绕过 env 代理也绕过 macOS 系统代理，
 *   同时不删除代理变量，确保引擎内工具（curl/git/npm/联网搜索）仍可正常使用设备代理；
 * - proxy：若配置了专用 proxyUrl 则覆写 HTTP(S)_PROXY，并从 NO_PROXY 中移除命中该目标的条目（保留回环直连）。
 */
export function applyProviderProxyEnv(
  env: NodeJS.ProcessEnv,
  input: ApplyProviderProxyEnvInput,
): void {
  for (const [lower, upper] of PROXY_PAIRS) {
    if (env[lower] !== undefined && env[lower].trim().length === 0) delete env[lower]
    if (env[upper] !== undefined && env[upper].trim().length === 0) delete env[upper]
  }
  if (input.fallbackProxyEnv !== undefined) {
    for (const [lower, upper] of PROXY_PAIRS) {
      const hasExisting =
        (env[lower]?.trim().length ?? 0) > 0 || (env[upper]?.trim().length ?? 0) > 0
      if (hasExisting) continue
      const fallback = readEnvValue(input.fallbackProxyEnv, lower, upper)
      if (fallback !== undefined) {
        env[lower] = fallback
        env[upper] = fallback
      }
    }
  }

  const providerHost = extractHostname(input.providerBaseUrl)
  const mode: ProviderProxyMode = input.proxyMode ?? input.providerProxyMode ?? 'auto'
  const existingNoProxy = uniqueEntries([
    ...splitNoProxy(env.NO_PROXY),
    ...splitNoProxy(env.no_proxy),
    ...(input.extraNoProxyEntries ?? []),
  ])

  const shouldBypassProvider =
    providerHost !== undefined &&
    (mode === 'direct' || (mode === 'auto' && isPrivateOrLocalHost(providerHost)))

  if (shouldBypassProvider) {
    const merged = uniqueEntries([...LOOPBACK_NO_PROXY, ...existingNoProxy, providerHost]).join(',')
    env.NO_PROXY = merged
    env.no_proxy = merged
    return
  }

  if (mode === 'proxy') {
    const explicitProxy = (input.proxyUrl ?? input.providerProxyUrl)?.trim()
    if (explicitProxy !== undefined && explicitProxy.length > 0) {
      env.HTTP_PROXY = explicitProxy
      env.HTTPS_PROXY = explicitProxy
      env.http_proxy = explicitProxy
      env.https_proxy = explicitProxy
      // 清除可能抢占优先级的 ALL_PROXY（如 socks5），保证走指定的 HTTP(S) 代理。
      delete env.ALL_PROXY
      delete env.all_proxy
    }
    const filtered =
      providerHost !== undefined
        ? existingNoProxy.filter(entry => !noProxyEntryMatchesHost(entry, providerHost))
        : existingNoProxy
    const nextNoProxy = uniqueEntries([...LOOPBACK_NO_PROXY, ...filtered]).join(',')
    env.NO_PROXY = nextNoProxy
    env.no_proxy = nextNoProxy
    return
  }

  if (existingNoProxy.length > 0) {
    const merged = uniqueEntries([...LOOPBACK_NO_PROXY, ...existingNoProxy]).join(',')
    env.NO_PROXY = merged
    env.no_proxy = merged
  }
}
