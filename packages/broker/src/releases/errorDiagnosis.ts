import { formatProxyLabelForDisplay } from '../shared/httpProxy.js'
import {
  BrokerReleaseHttpError,
  redactProxyPassword,
  redactSecretText,
  type ResolvedProxyRoute,
} from './httpClientTypes.js'

export interface ReleaseSyncErrorContext {
  token?: string
  configuredProxyUrl?: string
  timeoutMs?: number
}

/** 将出网方式描述为面向用户的中文标签（绝不含代理认证凭据）。 */
export function describeReleaseProxyRoute(route: ResolvedProxyRoute): string {
  if (route.source === 'direct' || route.proxyUrl === undefined) {
    return '直连'
  }
  const label = formatProxyLabelForDisplay(route.proxyUrl)
  switch (route.source) {
    case 'source_config':
      return `发布源代理 ${label}`
    case 'system':
      return `系统代理 ${label}`
    case 'shell_env':
      return `环境代理 ${label}`
    case 'env':
      return `环境代理 ${label}`
  }
}

function translateNetworkReason(rawMessage: string, code?: string): string {
  const lower = rawMessage.toLowerCase()
  if (code === 'ENOTFOUND' || lower.includes('enotfound')) return 'DNS 域名解析失败'
  if (code === 'ECONNREFUSED' || lower.includes('econnrefused')) return '目标或代理端口拒绝连接'
  if (code === 'ECONNRESET' || lower.includes('econnreset')) return '连接被对端重置'
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '网络不可达'
  if (lower.includes('certificate') || lower.includes('unable to verify') || lower.includes('self signed')) {
    return `TLS 证书校验失败（${rawMessage}）`
  }
  if (lower.includes('socks5') && lower.includes('authentication')) {
    return 'SOCKS5 代理鉴权失败'
  }
  if (lower.includes('connect failed with status 407')) {
    return '代理鉴权失败（HTTP 407）'
  }
  if (lower.includes('timeout') || lower.includes('timed out')) {
    return '连接超时'
  }
  return rawMessage
}

/**
 * 将 GitHub 发布源同步过程中的超时/网络/代理错误统一格式化为中文诊断信息，
 * 并附带当前实际出网方式（发布源代理 / 系统代理 / 环境代理 / 直连），同时严格脱敏凭据。
 */
export function formatReleaseSyncError(error: unknown, ctx: ReleaseSyncErrorContext = {}): string {
  const secrets = [
    ctx.token,
    redactProxyPassword(ctx.configuredProxyUrl),
    redactProxyPassword(process.env.https_proxy),
    redactProxyPassword(process.env.HTTPS_PROXY),
    redactProxyPassword(process.env.http_proxy),
    redactProxyPassword(process.env.HTTP_PROXY),
    redactProxyPassword(process.env.all_proxy),
    redactProxyPassword(process.env.ALL_PROXY),
  ]
  const sanitize = (text: string): string => redactSecretText(text, secrets)

  if (error instanceof BrokerReleaseHttpError) {
    const routeText = describeReleaseProxyRoute(error.route)
    const ms = error.timeoutMs ?? ctx.timeoutMs
    const msText = ms !== undefined ? `${String(ms)}ms` : '超时'

    if (error.failedProxyUrl !== undefined && error.proxyErrorMessage !== undefined) {
      const failedProxyLabel = formatProxyLabelForDisplay(error.failedProxyUrl)
      const proxyReason = sanitize(translateNetworkReason(error.proxyErrorMessage))
      if (error.timedOut) {
        return `发布源代理 ${failedProxyLabel} 连接失败（${proxyReason}），回退${routeText}后仍请求超时（${msText}）`
      }
      const fallbackReason = sanitize(translateNetworkReason(error.message, error.code))
      return `发布源代理 ${failedProxyLabel} 连接失败（${proxyReason}），回退${routeText}后失败（${fallbackReason}）`
    }

    if (error.timedOut) {
      if (error.route.source === 'direct') {
        return `请求 GitHub 发布源超时（${msText}，当前为直连；若需经代理访问请在「配置」中填写出口代理）`
      }
      return `经${routeText}请求 GitHub 发布源超时（${msText}）`
    }

    const reason = sanitize(translateNetworkReason(error.message, error.code))
    return `经${routeText}请求 GitHub 发布源失败：${reason}`
  }

  const rawMsg = error instanceof Error ? error.message : String(error)
  const sanitized = sanitize(rawMsg)
  const isAbortTimeout =
    (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) ||
    /timed out|timeout/i.test(sanitized)

  if (isAbortTimeout) {
    const ms = ctx.timeoutMs
    const routeHint =
      ctx.configuredProxyUrl !== undefined && ctx.configuredProxyUrl.trim() !== ''
        ? `当前经发布源代理 ${formatProxyLabelForDisplay(ctx.configuredProxyUrl)}`
        : '当前为直连；若需经代理访问请在「配置」中填写出口代理'
    return `请求 GitHub 发布源超时（${ms !== undefined ? `${String(ms)}ms，` : ''}${routeHint}）`
  }

  return `请求 GitHub 发布源失败：${translateNetworkReason(sanitized)}`
}

/** 将非 2xx HTTP 状态码格式化为中文同步错误文案。 */
export function formatReleaseSyncHttpStatusError(
  status: number,
  route?: ResolvedProxyRoute,
): string {
  const routeSuffix =
    route === undefined
      ? ''
      : route.source === 'direct' || route.proxyUrl === undefined
        ? '（当前为直连）'
        : `（当前经${describeReleaseProxyRoute(route)}）`
  if (status === 401 || status === 403) {
    return `GitHub 发布源访问被拒绝（HTTP ${String(status)}，可能触发限流或访问令牌无效）${routeSuffix}`
  }
  if (status === 404) {
    return `未找到目标 GitHub 仓库或发布列表（HTTP 404）${routeSuffix}`
  }
  return `GitHub 发布源返回异常状态码 HTTP ${String(status)}${routeSuffix}`
}
