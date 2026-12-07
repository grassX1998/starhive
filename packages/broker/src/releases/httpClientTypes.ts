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
  timeoutMs?: number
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
