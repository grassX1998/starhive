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

export interface ReleaseSyncHttpRateLimit {
  limit?: number
  remaining?: number
  resetEpochSec?: number
}

export interface ReleaseSyncHttpStatusDetail {
  authenticated?: boolean
  tokenSource?: 'release' | 'scm' | 'none'
  rateLimit?: ReleaseSyncHttpRateLimit
  apiMessage?: string
  now?: Date
  token?: string
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

function formatResetClock(resetDate: Date, now: Date): string {
  const sameDay =
    resetDate.getFullYear() === now.getFullYear() &&
    resetDate.getMonth() === now.getMonth() &&
    resetDate.getDate() === now.getDate()
  const hm = `${pad2(resetDate.getHours())}:${pad2(resetDate.getMinutes())}`
  if (sameDay) return hm
  return `${pad2(resetDate.getMonth() + 1)}-${pad2(resetDate.getDate())} ${hm}`
}

function formatRateLimitDetails(rateLimit: ReleaseSyncHttpRateLimit | undefined, now: Date): string {
  if (rateLimit === undefined) return ''
  const parts: string[] = []
  if (rateLimit.remaining !== undefined && rateLimit.limit !== undefined) {
    parts.push(`配额 ${String(rateLimit.remaining)}/${String(rateLimit.limit)}`)
  } else if (rateLimit.limit !== undefined) {
    parts.push(`配额上限 ${String(rateLimit.limit)}`)
  }
  if (rateLimit.resetEpochSec !== undefined && rateLimit.resetEpochSec > 0) {
    const resetMs = rateLimit.resetEpochSec * 1000
    const resetDate = new Date(resetMs)
    const clock = formatResetClock(resetDate, now)
    const diffMs = resetMs - now.getTime()
    if (diffMs > 0) {
      const waitMin = Math.max(1, Math.ceil(diffMs / 60_000))
      parts.push(`预计约 ${String(waitMin)} 分钟后重置（${clock}）`)
    } else {
      parts.push(`重置时间 ${clock}`)
    }
  }
  return parts.length > 0 ? `，${parts.join('，')}` : ''
}

function isRateLimitResponse(status: number, detail?: ReleaseSyncHttpStatusDetail): boolean {
  if (status === 429) return true
  if (status !== 403 || detail === undefined) return false
  if (detail.rateLimit?.remaining === 0) return true
  if (detail.apiMessage !== undefined && /rate limit/i.test(detail.apiMessage)) return true
  return false
}

/** 脱敏 GitHub API 响应体中的 message 文本，确保不泄露令牌或代理凭据。 */
export function sanitizeReleaseApiMessage(
  apiMessage: string | undefined,
  token?: string,
): string | undefined {
  if (apiMessage === undefined) return undefined
  const cleaned = redactSecretText(apiMessage.trim(), [token])
  return cleaned !== '' ? cleaned : undefined
}

/** 构造非 2xx 同步响应的结构化告警日志上下文（不含明文令牌与代理凭据）。 */
export function buildReleaseSyncHttpWarnContext(input: {
  status: number
  repo: string
  apiBaseUrl: string
  authSource: 'release' | 'scm' | 'none'
  route?: ResolvedProxyRoute
  rateLimit?: ReleaseSyncHttpRateLimit
  apiMessage?: string
  token?: string
}): Record<string, unknown> {
  const apiMessage = sanitizeReleaseApiMessage(input.apiMessage, input.token)
  return {
    status: input.status,
    repo: input.repo,
    apiBaseUrl: input.apiBaseUrl,
    authSource: input.authSource,
    ...(input.route !== undefined ? { route: describeReleaseProxyRoute(input.route) } : {}),
    ...(input.rateLimit !== undefined ? { rateLimit: input.rateLimit } : {}),
    ...(apiMessage !== undefined ? { apiMessage } : {}),
  }
}

/** 统一生成非 2xx 同步响应的中文 UI 告警与结构化日志上下文（严格脱敏，绝不含明文 Token）。 */
export function diagnoseReleaseSyncHttpFailure(input: {
  status: number
  repo: string
  apiBaseUrl: string
  authSource: 'release' | 'scm' | 'none'
  route?: ResolvedProxyRoute
  rateLimit?: ReleaseSyncHttpRateLimit
  apiMessage?: string
  now?: Date
  token?: string
}): { message: string; warnContext: Record<string, unknown> } {
  const message = formatReleaseSyncHttpStatusError(input.status, input.route, {
    authenticated: input.authSource !== 'none',
    tokenSource: input.authSource,
    ...(input.rateLimit !== undefined ? { rateLimit: input.rateLimit } : {}),
    ...(input.apiMessage !== undefined ? { apiMessage: input.apiMessage } : {}),
    ...(input.now !== undefined ? { now: input.now } : {}),
    ...(input.token !== undefined ? { token: input.token } : {}),
  })
  const warnContext = buildReleaseSyncHttpWarnContext(input)
  return { message, warnContext }
}

/** 将非 2xx HTTP 状态码格式化为中文同步错误文案（区分匿名限流、已鉴权限流与令牌无效/权限不足）。 */
export function formatReleaseSyncHttpStatusError(
  status: number,
  route?: ResolvedProxyRoute,
  detail?: ReleaseSyncHttpStatusDetail,
): string {
  const routeSuffix =
    route === undefined
      ? ''
      : route.source === 'direct' || route.proxyUrl === undefined
        ? '（当前为直连）'
        : `（当前经${describeReleaseProxyRoute(route)}）`
  const apiMsg = sanitizeReleaseApiMessage(detail?.apiMessage, detail?.token)
  const apiMsgSuffix = apiMsg !== undefined ? `：${apiMsg}` : ''
  const now = detail?.now ?? new Date()
  const authenticated =
    detail?.authenticated ?? (detail?.tokenSource === 'release' || detail?.tokenSource === 'scm')

  if (isRateLimitResponse(status, detail)) {
    const rlSuffix = formatRateLimitDetails(detail?.rateLimit, now)
    if (!authenticated) {
      return `GitHub API 匿名请求触发限流（HTTP ${String(status)}${rlSuffix}），请在发布源「配置」填写 GitHub Token 或在「远端代码库」绑定 GitHub 账号以提升配额${routeSuffix}`
    }
    return `GitHub API 已鉴权请求触发限流（HTTP ${String(status)}${rlSuffix}），请等待配额重置后重试${routeSuffix}`
  }

  if (status === 401) {
    if (detail === undefined) {
      return `GitHub 发布源访问被拒绝（HTTP 401，可能触发限流或访问令牌无效）${routeSuffix}`
    }
    return `GitHub 访问令牌无效或已过期（HTTP 401${apiMsgSuffix}），请检查发布源或远端代码库绑定的 GitHub Token${routeSuffix}`
  }

  if (status === 403) {
    if (detail === undefined) {
      return `GitHub 发布源访问被拒绝（HTTP 403，可能触发限流或访问令牌无效）${routeSuffix}`
    }
    if (authenticated) {
      return `GitHub 访问令牌无效或权限不足（HTTP 403${apiMsgSuffix}），请检查 Token 是否有效且具备目标仓库读取权限${routeSuffix}`
    }
    return `GitHub 发布源访问被拒绝（HTTP 403${apiMsgSuffix}，若为私有仓库或受限出口请配置 GitHub Token）${routeSuffix}`
  }

  if (status === 404) {
    return `未找到目标 GitHub 仓库或发布列表（HTTP 404）${routeSuffix}`
  }
  return `GitHub 发布源返回异常状态码 HTTP ${String(status)}${apiMsg !== undefined ? `（${apiMsg}）` : ''}${routeSuffix}`
}
