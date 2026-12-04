import { request as httpRequest } from 'node:http'

import { connectPinnedLoopbackTls } from './localBrokerProbe.js'
import type { DesktopBackendTarget } from './types.js'

export const UPDATER_SESSION_PARTITION = 'starhive-updater'

export type DesktopUpdateRouteKind = 'source_config' | 'system' | 'env' | 'direct'

export interface DesktopUpdateRouteInfo {
  kind: DesktopUpdateRouteKind
  /** 不含认证信息的展示用代理标签（如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:7891`）。 */
  proxyLabel?: string
}

export interface UpdaterPartitionSession {
  setProxy(config: {
    mode?: 'direct' | 'auto_detect' | 'pac_script' | 'fixed_servers' | 'system'
    proxyRules?: string
    proxyBypassRules?: string
  }): Promise<void>
  resolveProxy(url: string): Promise<string>
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
}

export interface DesktopUpdateFetchOptions {
  /** 返回隔离的更新专用 Electron Session（`session.fromPartition('starhive-updater')`）。 */
  getUpdaterSession: () => UpdaterPartitionSession | null
  /** 兜底 fetch 实现（通常为主进程 `net.fetch`）。 */
  fallbackFetch: typeof fetch
  /** 读取当前激活后端目标，用于同步「GitHub 发布源」配置的出口代理。 */
  getBackendTarget?: () => DesktopBackendTarget | null
  /** 测试可注入自定义发布源代理读取器。 */
  readReleaseSourceProxy?: () => Promise<string | undefined>
  /** 测试可注入环境变量。 */
  env?: Readonly<Record<string, string | undefined>>
}

export interface DesktopUpdateFetchController {
  fetchImpl: typeof fetch
  getLastRoute(): DesktopUpdateRouteInfo
  describeRoute(): string
}

/** 将代理 URL 格式化为不含凭据的安全展示标签。 */
export function formatDesktopProxyLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const host = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname
    const portPart = parsed.port !== '' ? `:${parsed.port}` : ''
    return `${parsed.protocol}//${host}${portPart}`
  } catch {
    return '已配置代理'
  }
}

/** 将支持协议的代理 URL 转为 Chromium `proxyRules` 字符串。 */
export function toChromiumProxyRules(proxyUrl: string): string | null {
  try {
    const parsed = new URL(proxyUrl.trim())
    if (parsed.hostname === '') return null
    const host = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const port = parsed.port !== '' ? parsed.port : parsed.protocol === 'https:' ? '443' : '80'
      const scheme = parsed.protocol === 'https:' ? 'https' : 'http'
      return `${scheme}://${host}:${port}`
    }
    if (parsed.protocol === 'socks5:' || parsed.protocol === 'socks5h:') {
      const port = parsed.port !== '' ? parsed.port : '1080'
      return `socks5://${host}:${port}`
    }
    return null
  } catch {
    return null
  }
}

/** 解析 Chromium `session.resolveProxy(url)` 返回值（如 `PROXY 127.0.0.1:7890; DIRECT`）。 */
export function parseChromiumResolvedProxy(raw: string): DesktopUpdateRouteInfo {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toUpperCase() === 'DIRECT') {
    return { kind: 'direct' }
  }
  const firstRule = trimmed.split(';')[0]?.trim() ?? ''
  if (firstRule === '' || firstRule.toUpperCase() === 'DIRECT') {
    return { kind: 'direct' }
  }
  const parts = firstRule.split(/\s+/)
  const directive = (parts[0] ?? '').toUpperCase()
  const hostPort = parts[1] ?? ''
  if (hostPort === '') {
    return { kind: 'system', proxyLabel: firstRule }
  }
  if (directive === 'SOCKS5' || directive === 'SOCKS4' || directive === 'SOCKS') {
    return { kind: 'system', proxyLabel: `socks5://${hostPort}` }
  }
  if (directive === 'HTTPS') {
    return { kind: 'system', proxyLabel: `https://${hostPort}` }
  }
  if (directive === 'PROXY' || directive === 'HTTP') {
    return { kind: 'system', proxyLabel: `http://${hostPort}` }
  }
  return { kind: 'system', proxyLabel: firstRule }
}

function readEnvProxyForDesktop(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  for (const key of [
    'https_proxy',
    'HTTPS_PROXY',
    'all_proxy',
    'ALL_PROXY',
    'http_proxy',
    'HTTP_PROXY',
  ]) {
    const val = env[key]?.trim()
    if (val && toChromiumProxyRules(val) !== null) return val
  }
  return undefined
}

/** 将桌面更新实际出网方式描述为面向用户的中文标签。 */
export function describeDesktopUpdateRoute(route: DesktopUpdateRouteInfo): string {
  if (route.kind === 'direct' || route.proxyLabel === undefined) {
    return '直连'
  }
  switch (route.kind) {
    case 'source_config':
      return `发布源代理 ${route.proxyLabel}`
    case 'system':
      return `系统代理 ${route.proxyLabel}`
    case 'env':
      return `环境代理 ${route.proxyLabel}`
  }
}

/**
 * 从当前挂载/连接的本机后端读取「GitHub 发布源」已配置的出口代理 `proxyUrl`：
 * - 仅走本机 127.0.0.1 受控后端（兼容 HTTP 内置 host 与 SPKI 钉扎 HTTPS 本机 broker）；
 * - 2.5s 超时，任何失败均返回 `undefined`，绝不阻塞桌面端更新检查。
 */
export async function readReleaseSourceProxyFromBackend(
  getTarget: () => DesktopBackendTarget | null,
  timeoutMs = 2_500,
): Promise<string | undefined> {
  const target = getTarget()
  if (target === null) return undefined

  let verifiedSocket: Awaited<ReturnType<typeof connectPinnedLoopbackTls>> | undefined
  if (target.backendProtocol === 'https:') {
    try {
      verifiedSocket = await connectPinnedLoopbackTls(target.port, target.serverPin ?? '')
    } catch {
      return undefined
    }
  }

  return new Promise<string | undefined>(resolveProxy => {
    let settled = false
    const finish = (value: string | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (verifiedSocket !== undefined && !verifiedSocket.destroyed) verifiedSocket.destroy()
      resolveProxy(value)
    }

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: target.port,
        method: 'GET',
        path: '/api/releases/github',
        ...(verifiedSocket !== undefined ? { createConnection: () => verifiedSocket } : {}),
        headers: {
          host: `127.0.0.1:${target.port}`,
          origin: target.origin,
          cookie: target.cookieHeader,
          accept: 'application/json',
          ...(verifiedSocket !== undefined ? { connection: 'close' } : {}),
        },
        timeout: timeoutMs,
      },
      res => {
        if ((res.statusCode ?? 0) !== 200) {
          res.resume()
          finish(undefined)
          return
        }
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (c: Buffer) => {
          total += c.byteLength
          if (total <= 1024 * 1024) chunks.push(c)
        })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              source?: { proxyUrl?: unknown }
            }
            const raw = parsed?.source?.proxyUrl
            if (typeof raw === 'string' && raw.trim() !== '' && toChromiumProxyRules(raw) !== null) {
              finish(raw.trim())
              return
            }
          } catch {
            // ignore parse error
          }
          finish(undefined)
        })
        res.on('error', () => finish(undefined))
      },
    )
    const timer = setTimeout(() => {
      req.destroy()
      finish(undefined)
    }, timeoutMs)
    timer.unref?.()
    req.on('timeout', () => {
      req.destroy()
      finish(undefined)
    })
    req.on('error', () => finish(undefined))
    req.end()
  })
}

/**
 * 构造桌面端更新专用 `fetch` 控制器：
 * - 在隔离的 `starhive-updater` Electron Session partition 上应用代理，绝不污染主窗口 `defaultSession`；
 * - 代理优先级：GitHub 发布源 `proxyUrl` → OS 系统代理 → 进程代理环境变量 → 直连；
 * - 同步追踪每次请求的实际出网方式，供错误提示展示清晰的中文诊断信息。
 */
export function createDesktopUpdateFetch(
  options: DesktopUpdateFetchOptions,
): DesktopUpdateFetchController {
  const env = options.env ?? process.env
  let lastRoute: DesktopUpdateRouteInfo = { kind: 'direct' }
  let appliedProxyKey = ''

  const readSourceProxy = async (): Promise<string | undefined> => {
    if (options.readReleaseSourceProxy !== undefined) {
      return options.readReleaseSourceProxy().catch(() => undefined)
    }
    if (options.getBackendTarget !== undefined) {
      return readReleaseSourceProxyFromBackend(options.getBackendTarget).catch(() => undefined)
    }
    return undefined
  }

  const configureSessionForRequest = async (
    targetUrl: string,
    updaterSession: UpdaterPartitionSession,
  ): Promise<DesktopUpdateRouteInfo> => {
    const sourceProxy = await readSourceProxy()
    if (sourceProxy !== undefined) {
      const rules = toChromiumProxyRules(sourceProxy)
      if (rules !== null) {
        const key = `fixed:${rules}`
        if (appliedProxyKey !== key) {
          await updaterSession.setProxy({
            mode: 'fixed_servers',
            proxyRules: rules,
            proxyBypassRules: '<local>',
          })
          appliedProxyKey = key
        }
        return {
          kind: 'source_config',
          proxyLabel: formatDesktopProxyLabel(sourceProxy),
        }
      }
    }

    if (appliedProxyKey !== 'system') {
      await updaterSession.setProxy({ mode: 'system' })
      appliedProxyKey = 'system'
    }
    const resolvedSystem = await updaterSession
      .resolveProxy(targetUrl)
      .then(parseChromiumResolvedProxy)
      .catch((): DesktopUpdateRouteInfo => ({ kind: 'direct' }))
    if (resolvedSystem.kind !== 'direct') {
      return resolvedSystem
    }

    const envProxy = readEnvProxyForDesktop(env)
    if (envProxy !== undefined) {
      const rules = toChromiumProxyRules(envProxy)
      if (rules !== null) {
        const key = `fixed:${rules}`
        if (appliedProxyKey !== key) {
          await updaterSession.setProxy({
            mode: 'fixed_servers',
            proxyRules: rules,
            proxyBypassRules: '<local>',
          })
          appliedProxyKey = key
        }
        return {
          kind: 'env',
          proxyLabel: formatDesktopProxyLabel(envProxy),
        }
      }
    }

    return { kind: 'direct' }
  }

  const fetchImpl: typeof fetch = async (input, init) => {
    const urlStr =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const updaterSession = options.getUpdaterSession()
    if (updaterSession !== null) {
      let configuredRoute: DesktopUpdateRouteInfo = { kind: 'direct' }
      try {
        configuredRoute = await configureSessionForRequest(urlStr, updaterSession)
        lastRoute = configuredRoute
      } catch {
        // 若 partition proxy 配置异常，回退默认 fetch，不阻断更新
        return options.fallbackFetch(urlStr, init)
      }
      if (typeof updaterSession.fetch === 'function') {
        try {
          return await updaterSession.fetch(urlStr, init)
        } catch (primaryErr) {
          // 显式发布源代理连接失败时（且非调用方主动中止），尝试回退到系统代理/直连一次。
          const aborted = init?.signal?.aborted === true
          if (configuredRoute.kind === 'source_config' && !aborted) {
            try {
              await updaterSession.setProxy({ mode: 'system' })
              appliedProxyKey = 'system'
              const fallbackRoute = await updaterSession
                .resolveProxy(urlStr)
                .then(parseChromiumResolvedProxy)
                .catch((): DesktopUpdateRouteInfo => ({ kind: 'direct' }))
              lastRoute = fallbackRoute
              return await updaterSession.fetch(urlStr, init)
            } catch (fallbackErr) {
              const pMsg = primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
              const fMsg = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)
              throw new Error(
                `发布源代理 ${configuredRoute.proxyLabel ?? ''} 连接失败（${pMsg}），回退${describeDesktopUpdateRoute(lastRoute)}后仍失败（${fMsg}）`,
              )
            }
          }
          throw primaryErr
        }
      }
    } else {
      const envProxy = readEnvProxyForDesktop(env)
      lastRoute =
        envProxy !== undefined
          ? { kind: 'env', proxyLabel: formatDesktopProxyLabel(envProxy) }
          : { kind: 'direct' }
    }
    return options.fallbackFetch(urlStr, init)
  }

  return {
    fetchImpl,
    getLastRoute: () => ({ ...lastRoute }),
    describeRoute: () => describeDesktopUpdateRoute(lastRoute),
  }
}
