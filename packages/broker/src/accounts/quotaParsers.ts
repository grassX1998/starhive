import type { AccountQuotaSnapshot, QuotaWindow, QuotaWindowScope } from '@starhive/protocol'

import { isNoProxyMatch, readEnvValue } from '../shared/httpProxy.js'
import { redactAccountSecrets } from './tokenCodec.js'

const AGY_BLOCKED_RE =
  /validation_required|verify your account|account verification required|needs verification|complete verification/i
const RATE_LIMIT_TEXT_RE = /\b429\b|rate[ _-]?limit|too many requests|resource_exhausted/i
const AUTH_ERROR_TEXT_RE =
  /\b401\b|unauthorized|unauthenticated|invalid_grant|saved token invalid:|token has been (?:expired|revoked)/i

export interface ParsedAgyUsageResult {
  snapshot: AccountQuotaSnapshot
  rateLimited: boolean
  authFailed: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, Math.round(value)))
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim())
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const asNum = Number(trimmed)
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e12 ? Math.floor(asNum) : Math.floor(asNum * 1000)
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return undefined
}

/** 解析 HTTP `Retry-After` 头（支持秒数与 HTTP-date），返回距今毫秒数。 */
export function parseRetryAfterMs(headerValue: string | undefined, nowMs: number): number | null {
  if (headerValue === undefined) return null
  const trimmed = headerValue.trim()
  if (trimmed.length === 0) return null
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const targetMs = Date.parse(trimmed)
  return Number.isFinite(targetMs) ? Math.max(0, Math.round(targetMs - nowMs)) : null
}

/** 从合并后的环境变量按目标 URL 解析出站代理地址（遵循 NO_PROXY）。 */
export function resolveProxyUrlFromEnv(
  targetUrl: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  let parsed: URL
  try {
    parsed = new URL(targetUrl)
  } catch {
    return undefined
  }
  const noProxy = readEnvValue(env, 'NO_PROXY', 'no_proxy')
  if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  if (parsed.protocol === 'https:') {
    return readEnvValue(env, 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy')
  }
  return readEnvValue(env, 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy')
}

function formatCodexWindowMeta(
  slot: 'primary' | 'secondary',
  windowMinutes: number | undefined,
): { key: string; label: string } {
  if (windowMinutes !== undefined) {
    if (windowMinutes >= 6 * 1440 && windowMinutes <= 8 * 1440) {
      return { key: 'weekly', label: '周额度' }
    }
    if (windowMinutes >= 1440) {
      const days = Math.round(windowMinutes / 1440)
      return { key: `${days}d`, label: `${days}天` }
    }
    if (windowMinutes >= 60 && windowMinutes % 60 === 0) {
      const hours = Math.round(windowMinutes / 60)
      return { key: `${hours}h`, label: `${hours}h` }
    }
    return { key: `${windowMinutes}m`, label: `${windowMinutes}m` }
  }
  return slot === 'primary' ? { key: '5h', label: '5h' } : { key: 'weekly', label: '周额度' }
}

function parseCodexWindow(
  raw: unknown,
  slot: 'primary' | 'secondary',
  checkedAtMs: number,
): QuotaWindow | null {
  if (!isRecord(raw)) return null
  const usedRaw = finiteNumber(raw.used_percent ?? raw.usedPercent)
  if (usedRaw === undefined) return null
  const windowSeconds = finiteNumber(raw.limit_window_seconds ?? raw.limitWindowSeconds)
  const windowMinutesRaw = finiteNumber(
    raw.window_minutes ?? raw.windowMinutes ?? raw.windowDurationMins,
  )
  const windowMinutes =
    windowMinutesRaw !== undefined && windowMinutesRaw > 0
      ? Math.round(windowMinutesRaw)
      : windowSeconds !== undefined && windowSeconds > 0
        ? Math.max(1, Math.round(windowSeconds / 60))
        : undefined
  const resetAfterSeconds = finiteNumber(raw.reset_after_seconds ?? raw.resetAfterSeconds)
  const resetsAtMs =
    parseTimestampMs(raw.reset_at ?? raw.resetsAt ?? raw.resets_at ?? raw.resetsAtMs) ??
    (resetAfterSeconds !== undefined && resetAfterSeconds > 0
      ? Math.floor(checkedAtMs + resetAfterSeconds * 1000)
      : undefined)
  const meta = formatCodexWindowMeta(slot, windowMinutes)
  return {
    key: meta.key,
    label: meta.label,
    usedPercent: clampPercent(usedRaw),
    ...(windowMinutes !== undefined ? { windowMinutes } : {}),
    ...(resetsAtMs !== undefined && resetsAtMs > 0 ? { resetsAtMs } : {}),
  }
}

function summarizeCodexCredits(rawCredits: unknown): string | undefined {
  if (!isRecord(rawCredits)) return undefined
  if (rawCredits.unlimited === true) return 'credits: unlimited'
  const balance =
    typeof rawCredits.balance === 'string' || typeof rawCredits.balance === 'number'
      ? String(rawCredits.balance).trim()
      : undefined
  if (rawCredits.has_credits === true || rawCredits.hasCredits === true) {
    return balance !== undefined && balance.length > 0 ? `credits: ${balance}` : 'credits: available'
  }
  return undefined
}

/** 解析 ChatGPT `wham/usage` 响应体为归一化 `AccountQuotaSnapshot`。 */
export function parseCodexWhamUsagePayload(
  raw: unknown,
  checkedAtMs: number,
): AccountQuotaSnapshot | null {
  if (!isRecord(raw)) return null
  const rateLimit = isRecord(raw.rate_limit)
    ? raw.rate_limit
    : isRecord(raw.rateLimit)
      ? raw.rateLimit
      : null
  const windows: QuotaWindow[] = []
  if (rateLimit !== null) {
    const primary = parseCodexWindow(
      rateLimit.primary_window ?? rateLimit.primaryWindow,
      'primary',
      checkedAtMs,
    )
    const secondary = parseCodexWindow(
      rateLimit.secondary_window ?? rateLimit.secondaryWindow,
      'secondary',
      checkedAtMs,
    )
    if (primary !== null) windows.push(primary)
    if (secondary !== null) {
      windows.push(
        secondary.key !== primary?.key ? secondary : { ...secondary, key: `${secondary.key}:2` },
      )
    }
  }
  if (windows.length === 0 && rateLimit === null) return null
  const plan =
    typeof raw.plan_type === 'string' && raw.plan_type.trim().length > 0
      ? raw.plan_type.trim().slice(0, 64)
      : typeof raw.planType === 'string' && raw.planType.trim().length > 0
        ? raw.planType.trim().slice(0, 64)
        : undefined
  const detail = summarizeCodexCredits(raw.credits)
  return {
    state: 'ok',
    ...(plan !== undefined ? { plan } : {}),
    windows,
    ...(detail !== undefined ? { detail } : {}),
    checkedAtMs,
  }
}

/** 解析 `codex app-server` `account/rateLimits/read` 返回体为归一化 `AccountQuotaSnapshot`。 */
export function parseCodexAppServerRateLimits(
  raw: unknown,
  checkedAtMs: number,
): AccountQuotaSnapshot | null {
  if (!isRecord(raw)) return null
  const root = isRecord(raw.rateLimits)
    ? raw.rateLimits
    : isRecord(raw.rate_limits)
      ? raw.rate_limits
      : raw
  const windows: QuotaWindow[] = []
  const primary = parseCodexWindow(
    root.primary ?? root.primary_window ?? root.primaryWindow,
    'primary',
    checkedAtMs,
  )
  const secondary = parseCodexWindow(
    root.secondary ?? root.secondary_window ?? root.secondaryWindow,
    'secondary',
    checkedAtMs,
  )
  if (primary !== null) windows.push(primary)
  if (secondary !== null) {
    windows.push(
      secondary.key !== primary?.key ? secondary : { ...secondary, key: `${secondary.key}:2` },
    )
  }
  if (windows.length === 0) return null
  const planRaw = root.planType ?? root.plan_type ?? raw.planType ?? raw.plan_type
  const plan =
    typeof planRaw === 'string' && planRaw.trim().length > 0
      ? planRaw.trim().slice(0, 64)
      : undefined
  const detail = summarizeCodexCredits(root.credits ?? raw.credits)
  return {
    state: 'ok',
    ...(plan !== undefined ? { plan } : {}),
    windows,
    ...(detail !== undefined ? { detail } : {}),
    checkedAtMs,
  }
}

function classifyAgyScope(hint: string): QuotaWindowScope {
  return hint.toLowerCase().includes('gemini') ? 'gemini' : '3p'
}

function extractLastJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim()
  if (trimmed.length === 0) return null
  const lines = trimmed.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? ''
    if (!line.startsWith('{') || !line.endsWith('}')) continue
    try {
      const parsed: unknown = JSON.parse(line)
      if (isRecord(parsed)) return parsed
    } catch {
      // continue scanning upwards
    }
  }
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function unwrapAgyUsageContainer(root: Record<string, unknown>): Record<string, unknown> {
  for (const field of ['response', 'result', 'output', 'text']) {
    const val = root[field]
    if (isRecord(val) && (Array.isArray(val.groups) || Array.isArray(val.buckets))) return val
    if (typeof val === 'string' && val.includes('{')) {
      const nested = extractLastJsonObject(val)
      if (nested !== null && (Array.isArray(nested.groups) || Array.isArray(nested.buckets))) {
        return nested
      }
    }
  }
  return root
}

/** 解析 `agy -p /usage --output-format json` 输出：归一化提取 `gemini` 与 `3p` 窗口，识别 `validation_required`。 */
export function parseAgyUsageOutput(
  stdout: string,
  stderr: string,
  checkedAtMs: number,
): ParsedAgyUsageResult {
  const combined = `${stdout}\n${stderr}`
  if (AGY_BLOCKED_RE.test(combined)) {
    return {
      snapshot: {
        state: 'blocked',
        windows: [],
        detail: 'Google 账号触发风控验证（validation_required），请按官方提示完成账号验证',
        checkedAtMs,
      },
      rateLimited: false,
      authFailed: false,
    }
  }

  const rootObj = extractLastJsonObject(stdout)
  if (rootObj !== null) {
    const container = unwrapAgyUsageContainer(rootObj)
    const entries: Array<{
      scope: QuotaWindowScope
      usedPercent: number
      resetsAtMs?: number
      windowMinutes?: number
    }> = []

    const pushBucket = (bucket: unknown, groupHint: string): void => {
      if (!isRecord(bucket)) return
      const modelHint = [
        groupHint,
        typeof bucket.modelId === 'string' ? bucket.modelId : '',
        typeof bucket.model_id === 'string' ? bucket.model_id : '',
        typeof bucket.model === 'string' ? bucket.model : '',
        typeof bucket.label === 'string' ? bucket.label : '',
        typeof bucket.name === 'string' ? bucket.name : '',
        typeof bucket.id === 'string' ? bucket.id : '',
      ]
        .filter(Boolean)
        .join(' ')
      const remainingFraction = finiteNumber(bucket.remainingFraction ?? bucket.remaining_fraction)
      const usedPctDirect = finiteNumber(bucket.usedPercent ?? bucket.used_percent)
      const usedPercent =
        remainingFraction !== undefined
          ? clampPercent((1 - remainingFraction) * 100)
          : usedPctDirect !== undefined
            ? clampPercent(usedPctDirect)
            : undefined
      if (usedPercent === undefined) return
      const resetsAtMs = parseTimestampMs(
        bucket.resetTime ?? bucket.reset_time ?? bucket.resetsAt ?? bucket.resets_at,
      )
      const windowMinutesRaw = finiteNumber(bucket.windowMinutes ?? bucket.window_minutes)
      const windowSeconds = finiteNumber(bucket.windowSeconds ?? bucket.window_seconds)
      const windowMinutes =
        windowMinutesRaw !== undefined && windowMinutesRaw > 0
          ? Math.round(windowMinutesRaw)
          : windowSeconds !== undefined && windowSeconds > 0
            ? Math.max(1, Math.round(windowSeconds / 60))
            : 300
      entries.push({
        scope: classifyAgyScope(modelHint),
        usedPercent,
        ...(resetsAtMs !== undefined ? { resetsAtMs } : {}),
        windowMinutes,
      })
    }

    if (Array.isArray(container.groups)) {
      for (const group of container.groups) {
        if (!isRecord(group)) continue
        const groupHint = [
          typeof group.id === 'string' ? group.id : '',
          typeof group.name === 'string' ? group.name : '',
          typeof group.label === 'string' ? group.label : '',
          typeof group.scope === 'string' ? group.scope : '',
        ]
          .filter(Boolean)
          .join(' ')
        if (Array.isArray(group.buckets)) {
          for (const bucket of group.buckets) pushBucket(bucket, groupHint)
        } else {
          pushBucket(group, groupHint)
        }
      }
    }
    if (Array.isArray(container.buckets)) {
      for (const bucket of container.buckets) pushBucket(bucket, '')
    }

    if (entries.length > 0) {
      const byScope = new Map<QuotaWindowScope, (typeof entries)[number]>()
      for (const entry of entries) {
        const prev = byScope.get(entry.scope)
        if (
          prev === undefined ||
          entry.usedPercent > prev.usedPercent ||
          (entry.usedPercent === prev.usedPercent &&
            (entry.resetsAtMs ?? 0) > (prev.resetsAtMs ?? 0))
        ) {
          byScope.set(entry.scope, entry)
        }
      }
      const windows: QuotaWindow[] = []
      for (const scope of ['gemini', '3p'] as const) {
        const chosen = byScope.get(scope)
        if (chosen === undefined) continue
        windows.push({
          key: `5h:${scope}`,
          label: scope === 'gemini' ? 'Gemini' : '3P',
          scope,
          usedPercent: chosen.usedPercent,
          ...(chosen.windowMinutes !== undefined ? { windowMinutes: chosen.windowMinutes } : {}),
          ...(chosen.resetsAtMs !== undefined ? { resetsAtMs: chosen.resetsAtMs } : {}),
        })
      }
      const planRaw = container.plan ?? container.tier ?? container.userTier ?? rootObj.plan
      const plan =
        typeof planRaw === 'string' && planRaw.trim().length > 0
          ? planRaw.trim().slice(0, 64)
          : undefined
      return {
        snapshot: { state: 'ok', ...(plan !== undefined ? { plan } : {}), windows, checkedAtMs },
        rateLimited: false,
        authFailed: false,
      }
    }
  }

  const authFailed = AUTH_ERROR_TEXT_RE.test(combined)
  const rateLimited = !authFailed && RATE_LIMIT_TEXT_RE.test(combined)
  const detail = redactAccountSecrets(
    (stderr.trim() || stdout.trim() || '无法解析 agy /usage 输出').slice(0, 260),
  )
  return {
    snapshot: { state: 'unavailable', windows: [], detail, checkedAtMs },
    rateLimited,
    authFailed,
  }
}
