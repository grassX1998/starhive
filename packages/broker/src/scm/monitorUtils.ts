import type { TaskCiCheck, TaskRemoteStatus } from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'

export interface ScmPollResult {
  status: TaskRemoteStatus
  etag?: string
  etagSha?: string
  etagPipelineId?: number
  notModified?: boolean
  rateLimitedUntil?: string
}

export interface FailedCheckLogResult {
  name: string
  excerpt: string
  truncated: boolean
  url?: string
  /** 为 false 表示远端未提供真实日志（仅返回占位文案），不应用于重复失败指纹熔断。 */
  hasLog?: boolean
}

const MIN_RATE_LIMIT_MS = 30_000
const MAX_RATE_LIMIT_MS = 15 * 60_000
const MAX_LOG_EXCERPT_CHARS = 8192
export const MAX_CI_PAGINATION_PAGES = 10

export function computeRateLimitUntil(
  headers: Record<string, string>,
  status: number,
  nowMs: number,
  bodyText?: string,
): string | undefined {
  if (status !== 429 && status !== 403) return undefined
  if (status === 403) {
    const remaining = headers['x-ratelimit-remaining']
    const hasRetryAfter =
      headers['retry-after'] !== undefined && headers['retry-after'].trim().length > 0
    const isSecondaryMsg =
      bodyText !== undefined &&
      /secondary rate limit|rate limit exceeded|abuse detection/i.test(bodyText)
    if (remaining !== '0' && !hasRetryAfter && !isSecondaryMsg) return undefined
  }

  let waitMs = 60_000
  const retryAfter = headers['retry-after']
  if (retryAfter !== undefined) {
    const secs = Number.parseFloat(retryAfter)
    if (Number.isFinite(secs) && secs > 0) {
      waitMs = Math.round(secs * 1000)
    } else {
      const targetMs = Date.parse(retryAfter)
      if (Number.isFinite(targetMs)) waitMs = targetMs - nowMs
    }
  } else {
    const resetHeader = headers['x-ratelimit-reset'] ?? headers['ratelimit-reset']
    if (resetHeader !== undefined) {
      const epochSec = Number.parseInt(resetHeader, 10)
      if (Number.isFinite(epochSec) && epochSec > 0) {
        waitMs = epochSec * 1000 - nowMs
      }
    }
  }
  const bounded = Math.max(MIN_RATE_LIMIT_MS, Math.min(MAX_RATE_LIMIT_MS, waitMs))
  return new Date(nowMs + bounded).toISOString()
}

export function formatTailLogExcerpt(
  rawText: string,
  secrets: readonly string[],
): { excerpt: string; truncated: boolean } {
  const esc = String.fromCharCode(0x1b)
  const ansiRegex = new RegExp(`${esc}(?:\\[[0-9;?]*[ -/]*[@-~]|\\][^\\x07]*\\x07)`, 'g')
  const clean = redactSecrets(rawText.replace(ansiRegex, ''), secrets).trim()
  if (clean.length <= MAX_LOG_EXCERPT_CHARS) {
    return { excerpt: clean, truncated: false }
  }
  return {
    excerpt: clean.slice(-MAX_LOG_EXCERPT_CHARS),
    truncated: true,
  }
}

export function fallbackPollChecks(
  previousChecks: readonly TaskCiCheck[] | undefined,
): TaskCiCheck[] {
  return previousChecks !== undefined ? [...previousChecks] : []
}

/** 从 RFC 5988 Link 响应头解析 rel="next" 对应的页码。 */
export function parseNextPageFromLinkHeader(linkHeader: string | undefined): number | null {
  if (linkHeader === undefined || linkHeader.length === 0) return null
  for (const part of linkHeader.split(',')) {
    if (!/;\s*rel="?next"?/i.test(part)) continue
    const match = /<([^>]+)>/.exec(part)
    if (match === null) continue
    try {
      const url = new URL(match[1]!)
      const pageRaw = url.searchParams.get('page')
      if (pageRaw !== null) {
        const parsed = Number.parseInt(pageRaw, 10)
        if (Number.isInteger(parsed) && parsed > 1) return parsed
      }
    } catch {
      continue
    }
  }
  return null
}

/**
 * 将 GitLab/GitHub 返回的 ISO-8601 时间戳（可能含 `+08:00` 等时区偏移）统一规范化为
 * 协议 `timestampSchema` 要求的 UTC `Z` 格式；非法或空值返回 `undefined`。
 */
export function normalizeIsoUtcTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  const ms = Date.parse(trimmed)
  if (!Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}
