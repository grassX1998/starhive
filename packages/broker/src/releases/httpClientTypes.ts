import {
  isNoProxyMatch,
  isSupportedProxyProtocol,
  readEnvValue,
} from '../shared/httpProxy.js'
import {
  captureLoginShellProxyEnv,
  detectSystemProxy,
  hasAnyProxyEnv,
  resolveSystemProxyForUrl,
} from '../shared/systemProxy.js'

export type ProxyRouteSource = 'source_config' | 'env' | 'shell_env' | 'system' | 'direct'

export interface ResolvedProxyRoute {
  source: ProxyRouteSource
  proxyUrl?: string
}

export interface BrokerReleaseHttpRequest {
  url: string
  headers?: Record<string, string>
  /** 请求总超时毫秒数（含建连、重定向与完整响应体下载，默认 30s）。 */
  timeoutMs?: number
  /** 响应流无数据流动时的空闲超时毫秒数（缺省回退 timeoutMs；大包下载可设短空闲超时 + 长总超时）。 */
  idleTimeoutMs?: number
  maxBytes?: number
  /** 显式出口代理地址（支持 http/https/socks5/socks5h）；省略时回退 env → 登录 shell → OS 系统代理。 */
  proxyUrl?: string
  proxyEnv?: Readonly<Record<string, string | undefined>>
  /**
   * 显式 proxyUrl 建连失败（例如集群共享出口代理仅放行部分节点 ACL）时，
   * 是否自动降级回退到本机环境/系统代理或直连（默认 true）。
   */
  fallbackOnProxyError?: boolean
  /** 进程 env 无代理时是否探测 OS 系统代理与登录 shell 代理（默认仅在未显式传入 proxyEnv 时开启）。 */
  useSystemProxy?: boolean
  /** 幂等 GET 的瞬态错误最大重试次数（默认 0，不重试）。 */
  maxRetries?: number
  /** 首次重试等待毫秒数，后续按指数退避（默认 800ms）。 */
  retryDelayMs?: number
}

export interface BrokerReleaseHttpResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
  route: ResolvedProxyRoute
}

export interface BrokerReleaseHttpErrorOptions {
  route: ResolvedProxyRoute
  timedOut?: boolean
  timeoutMs?: number
  code?: string
  proxyErrorMessage?: string
  failedProxyUrl?: string
  cause?: unknown
}

export class BrokerReleaseHttpError extends Error {
  readonly route: ResolvedProxyRoute
  readonly timedOut: boolean
  readonly timeoutMs?: number
  readonly code?: string
  readonly proxyErrorMessage?: string
  readonly failedProxyUrl?: string

  constructor(message: string, options: BrokerReleaseHttpErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'BrokerReleaseHttpError'
    this.route = options.route
    this.timedOut = options.timedOut === true
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs
    if (options.code !== undefined) this.code = options.code
    if (options.proxyErrorMessage !== undefined) this.proxyErrorMessage = options.proxyErrorMessage
    if (options.failedProxyUrl !== undefined) this.failedProxyUrl = options.failedProxyUrl
  }
}

export function redactSecretText(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      out = out.split(secret).join('***')
    }
  }
  return out
}

export function redactProxyPassword(proxyUrl: string | undefined): string | undefined {
  if (proxyUrl === undefined || proxyUrl.trim() === '') return undefined
  try {
    const parsed = new URL(proxyUrl)
    return parsed.password !== '' ? decodeURIComponent(parsed.password) : undefined
  } catch {
    return undefined
  }
}

const DEFAULT_TRUSTED_GITHUB_TOKEN_ORIGINS = new Set([
  'https://api.github.com',
  'https://github.com',
  'https://uploads.github.com',
])

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase()
  return lower === '127.0.0.1' || lower === 'localhost' || lower === '[::1]' || lower === '::1'
}

/**
 * 判定直连更新下载目标 URL 是否允许附带 GitHub Bearer Token：
 * - 生产默认严格要求 `https:` 协议；
 * - 目标 origin 必须匹配已配置的 HTTPS `apiBaseUrl` origin，或（未自定义 GHE 时）匹配默认 GitHub HTTPS origin；
 * - 仅当测试显式开启 `allowLoopbackHttp: true` 且配置了同源回环 `apiBaseUrl` 时才放行 `http://127.0.0.1` 等本地回环地址。
 */
export function isTrustedDirectReleaseTokenUrl(
  targetUrl: string,
  configuredApiBaseUrl?: string,
  options?: { allowLoopbackHttp?: boolean },
): boolean {
  let target: URL
  try {
    target = new URL(targetUrl)
  } catch {
    return false
  }
  const allowLoopback = options?.allowLoopbackHttp === true
  if (target.protocol !== 'https:') {
    if (!allowLoopback || target.protocol !== 'http:' || !isLoopbackHost(target.hostname)) {
      return false
    }
  }
  const trimmedApiBase = configuredApiBaseUrl?.trim()
  if (trimmedApiBase !== undefined && trimmedApiBase !== '') {
    try {
      const configured = new URL(trimmedApiBase)
      if (configured.protocol === 'https:') {
        if (target.origin === configured.origin) return true
        return (
          configured.origin === 'https://api.github.com' &&
          DEFAULT_TRUSTED_GITHUB_TOKEN_ORIGINS.has(target.origin)
        )
      }
      if (
        allowLoopback &&
        configured.protocol === 'http:' &&
        isLoopbackHost(configured.hostname) &&
        target.origin === configured.origin
      ) {
        return true
      }
      return false
    } catch {
      return false
    }
  }
  return target.protocol === 'https:' && DEFAULT_TRUSTED_GITHUB_TOKEN_ORIGINS.has(target.origin)
}

export function hasProxyCredentials(proxyUrl: string | undefined): boolean {
  if (proxyUrl === undefined || proxyUrl.trim() === '') return false
  try {
    const parsed = new URL(proxyUrl)
    return parsed.username !== '' || parsed.password !== ''
  } catch {
    return false
  }
}

/** 将代理 URL 中的密码/用户名凭据脱敏为合法 proxyUrl（用于 NS2 公共配置与 API 展示）。 */
export function redactProxyUrl(proxyUrl: string | undefined): string | undefined {
  if (proxyUrl === undefined) return undefined
  const trimmed = proxyUrl.trim()
  if (trimmed === '') return undefined
  try {
    const parsed = new URL(trimmed)
    if (parsed.username === '' && parsed.password === '') return trimmed
    if (parsed.password !== '') {
      parsed.password = '***'
    } else {
      parsed.username = '***'
    }
    const serialized = parsed.toString()
    if (parsed.pathname === '/' && parsed.search === '' && parsed.hash === '' && !trimmed.endsWith('/')) {
      return serialized.slice(0, -1)
    }
    return serialized
  } catch {
    return trimmed
  }
}

export function resolveNextReleaseProxyUrl(
  patchProxyUrl: string | undefined,
  currentProxyUrl: string | undefined,
): { nextProxyUrl?: string; changed: boolean } {
  if (patchProxyUrl === '') return { changed: true }
  if (patchProxyUrl === undefined) {
    return {
      ...(currentProxyUrl !== undefined ? { nextProxyUrl: currentProxyUrl } : {}),
      changed: false,
    }
  }
  if (
    currentProxyUrl !== undefined &&
    hasProxyCredentials(currentProxyUrl) &&
    patchProxyUrl === redactProxyUrl(currentProxyUrl)
  ) {
    return { nextProxyUrl: currentProxyUrl, changed: false }
  }
  return { nextProxyUrl: patchProxyUrl, changed: patchProxyUrl !== currentProxyUrl }
}

function readProxyFromEnvMap(
  parsedTarget: URL,
  proxyEnv: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  const noProxy = readEnvValue(proxyEnv, 'no_proxy', 'NO_PROXY')
  if (isNoProxyMatch(parsedTarget.hostname, noProxy)) return undefined
  const envUrl =
    parsedTarget.protocol === 'https:'
      ? readEnvValue(
          proxyEnv,
          'https_proxy',
          'HTTPS_PROXY',
          'all_proxy',
          'ALL_PROXY',
          'http_proxy',
          'HTTP_PROXY',
        )
      : readEnvValue(proxyEnv, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
  if (envUrl === undefined) return undefined
  try {
    const parsedProxy = new URL(envUrl)
    if (isSupportedProxyProtocol(parsedProxy.protocol) && parsedProxy.hostname !== '') {
      return envUrl
    }
  } catch {
    // 忽略格式非法的环境变量代理
  }
  return undefined
}

export function resolveBrokerReleaseProxy(
  targetUrl: string,
  explicitProxyUrl: string | undefined,
  proxyEnv: Readonly<Record<string, string | undefined>> | undefined = process.env,
): string | undefined {
  const parsed = new URL(targetUrl)
  if (explicitProxyUrl !== undefined && explicitProxyUrl.trim() !== '') {
    const candidate = explicitProxyUrl.trim()
    const parsedProxy = new URL(candidate)
    if (!isSupportedProxyProtocol(parsedProxy.protocol)) {
      throw new Error(`unsupported proxy protocol: ${parsedProxy.protocol}`)
    }
    return candidate
  }
  return readProxyFromEnvMap(parsed, proxyEnv)
}

export async function resolveBrokerReleaseProxyRoute(
  targetUrl: string,
  explicitProxyUrl: string | undefined,
  options?: {
    proxyEnv?: Readonly<Record<string, string | undefined>>
    useSystemProxy?: boolean
  },
): Promise<ResolvedProxyRoute> {
  const parsed = new URL(targetUrl)
  if (explicitProxyUrl !== undefined && explicitProxyUrl.trim() !== '') {
    const candidate = explicitProxyUrl.trim()
    const parsedProxy = new URL(candidate)
    if (!isSupportedProxyProtocol(parsedProxy.protocol)) {
      throw new Error(`unsupported proxy protocol: ${parsedProxy.protocol}`)
    }
    return { source: 'source_config', proxyUrl: candidate }
  }

  const effectiveEnv = options?.proxyEnv ?? process.env
  const fromEnv = readProxyFromEnvMap(parsed, effectiveEnv)
  if (fromEnv !== undefined) {
    return { source: 'env', proxyUrl: fromEnv }
  }

  const shouldProbeSystem = options?.useSystemProxy ?? options?.proxyEnv === undefined
  if (shouldProbeSystem) {
    const sysProxy = await detectSystemProxy()
    const fromSystem = resolveSystemProxyForUrl(targetUrl, sysProxy)
    if (fromSystem !== undefined) {
      return { source: 'system', proxyUrl: fromSystem }
    }
    if (!hasAnyProxyEnv(effectiveEnv)) {
      const shellEnv = await captureLoginShellProxyEnv()
      const fromShell = readProxyFromEnvMap(parsed, shellEnv)
      if (fromShell !== undefined) {
        return { source: 'shell_env', proxyUrl: fromShell }
      }
    }
  }

  return { source: 'direct' }
}
