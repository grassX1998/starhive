import { createHash } from 'node:crypto'

import { containsRefreshTokenField } from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'
import {
  extractAgyIdentityFromTokenObject,
  extractCodexIdentityFromAuthObject,
} from './identity.js'

/** Borrower 写入 Codex `auth.json` 的固定占位符，阻断借用端自发刷新上游 refresh_token。 */
export const CODEX_LENT_REFRESH_TOKEN_PLACEHOLDER = 'lent-by-starhive-host'

/** Agy 副本强制过期刷新所用的纪元时间字符串。 */
export const AGY_FORCE_EXPIRE_ISO = '1970-01-01T00:00:00Z'

const BEARER_TOKEN_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi
const JWT_TOKEN_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}\b/g
const GOOGLE_TOKEN_RE = /\b(?:ya29\.[A-Za-z0-9._-]{10,}|1\/\/[A-Za-z0-9._-]{10,})\b/g
const JSON_TOKEN_VALUE_RE = /("(?:access_token|refresh_token|id_token|token)"\s*:\s*")([^"]{6,})(")/gi

const PERMANENT_AGY_AUTH_RE =
  /saved token invalid:|invalid_grant|token has been expired or revoked|token has been revoked/i
const PERMANENT_CODEX_AUTH_RE =
  /refresh_token_expired|refresh_token_reused|invalid_grant|token revoked|token_revoked|\b401\b(?:\s*unauthorized)?|status(?:\s*code)?[:=\s]+401\b/i

export interface ParsedCodexAuth {
  accessToken: string
  refreshToken?: string
  idToken?: string
  accountId?: string
  expiresAtMs: number | null
  accountEmail?: string
  identityFingerprint?: string
}

export interface ParsedAgyToken {
  rawObject: Record<string, unknown>
  accessToken?: string
  hasRefreshToken: boolean
  expiresAtMs: number | null
  accountEmail?: string
  identityFingerprint?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function decodeJwtPayload(token: string | undefined): Record<string, unknown> | null {
  if (token === undefined) return null
  const parts = token.split('.')
  if (parts.length < 2 || parts[1] === undefined || parts[1].length === 0) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** 从 JWT `exp` 字段提取过期时间戳（epoch ms）；缺失或非法时返回 null。 */
export function extractJwtExpiryMs(token: string | undefined): number | null {
  const payload = decodeJwtPayload(token)
  const exp = payload?.exp
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp <= 0) return null
  return exp > 1e12 ? Math.floor(exp) : Math.floor(exp * 1000)
}

function parseFlexibleTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1000)
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return null
    const asNumber = Number(trimmed)
    if (Number.isFinite(asNumber) && asNumber > 0) {
      return asNumber > 1e12 ? Math.floor(asNumber) : Math.floor(asNumber * 1000)
    }
    const parsed = Date.parse(trimmed)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

/** 解析 Codex `auth.json` 内容（仅内存解析，严禁写入日志）。 */
export function parseCodexAuthJson(raw: string): ParsedCodexAuth | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.tokens)) return null
  const tokens = parsed.tokens
  const accessToken = nonEmptyString(tokens.access_token)
  if (accessToken === undefined) return null
  const refreshToken = nonEmptyString(tokens.refresh_token)
  const idToken = nonEmptyString(tokens.id_token)
  const identity = extractCodexIdentityFromAuthObject(parsed)
  const accountId = nonEmptyString(tokens.account_id) ?? identity.accountId
  const expiresAtMs = extractJwtExpiryMs(accessToken) ?? extractJwtExpiryMs(idToken)
  return {
    accessToken,
    ...(refreshToken !== undefined ? { refreshToken } : {}),
    ...(idToken !== undefined ? { idToken } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    expiresAtMs,
    ...(identity.accountEmail !== undefined ? { accountEmail: identity.accountEmail } : {}),
    ...(identity.identityFingerprint !== undefined
      ? { identityFingerprint: identity.identityFingerprint }
      : {}),
  }
}

/** 构造借用端落盘的 Codex `auth.json`（强制写入占位 `refresh_token` 防误刷）。 */
export function buildBorrowedCodexAuthJson(tokens: {
  access_token: string
  id_token?: string
  account_id?: string
}): string {
  const payload = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      access_token: tokens.access_token,
      ...(tokens.id_token !== undefined ? { id_token: tokens.id_token } : {}),
      ...(tokens.account_id !== undefined ? { account_id: tokens.account_id } : {}),
      refresh_token: CODEX_LENT_REFRESH_TOKEN_PLACEHOLDER,
    },
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

/** 解析 Agy `antigravity-oauth-token` JSON（兼容嵌套 `token` 与扁平结构）。 */
export function parseAgyTokenJson(raw: string): ParsedAgyToken | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed)) return null
  const nested = isRecord(parsed.token) ? parsed.token : null
  const accessToken =
    nonEmptyString(nested?.access_token) ?? nonEmptyString(parsed.access_token)
  const refreshToken =
    nonEmptyString(nested?.refresh_token) ??
    nonEmptyString(nested?.refreshToken) ??
    nonEmptyString(parsed.refresh_token) ??
    nonEmptyString(parsed.refreshToken)
  const expiresAtMs =
    parseFlexibleTimestampMs(nested?.expiry) ??
    parseFlexibleTimestampMs(nested?.expires_at) ??
    parseFlexibleTimestampMs(nested?.expiry_date) ??
    parseFlexibleTimestampMs(parsed.expiry) ??
    parseFlexibleTimestampMs(parsed.expires_at) ??
    parseFlexibleTimestampMs(parsed.expiry_date) ??
    extractJwtExpiryMs(accessToken)
  const identity = extractAgyIdentityFromTokenObject(parsed)
  return {
    rawObject: parsed,
    ...(accessToken !== undefined ? { accessToken } : {}),
    hasRefreshToken: refreshToken !== undefined,
    expiresAtMs,
    ...(identity.accountEmail !== undefined ? { accountEmail: identity.accountEmail } : {}),
    ...(identity.identityFingerprint !== undefined
      ? { identityFingerprint: identity.identityFingerprint }
      : {}),
  }
}

/** 生成用于 `.renewing` 临时目录的 Agy 副本：仅将 `expiry` 覆写为 `1970-01-01T00:00:00Z`。 */
export function createExpiredAgyTokenCopy(
  original: Record<string, unknown>,
): Record<string, unknown> {
  const cloned = structuredClone(original)
  if (isRecord(cloned.token)) {
    cloned.token = { ...cloned.token, expiry: AGY_FORCE_EXPIRE_ISO }
  } else {
    cloned.expiry = AGY_FORCE_EXPIRE_ISO
  }
  return cloned
}

/**
 * 将 `.renewing` 刷新后的 Agy Token 原子合并回正式对象：
 * - 保留原始 `project_id` / `user_tier` / 扩展字段；
 * - 若新副本未回填 `refresh_token`，保留宿主机原始 `refresh_token`。
 */
export function mergeAgyTokenJson(
  original: Record<string, unknown>,
  refreshed: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...structuredClone(original),
    ...structuredClone(refreshed),
  }
  if (isRecord(original.token) || isRecord(refreshed.token)) {
    const origToken = isRecord(original.token) ? original.token : {}
    const nextToken = isRecord(refreshed.token) ? refreshed.token : {}
    const combinedToken: Record<string, unknown> = {
      ...structuredClone(origToken),
      ...structuredClone(nextToken),
    }
    if (
      nonEmptyString(combinedToken.refresh_token) === undefined &&
      nonEmptyString(origToken.refresh_token) !== undefined
    ) {
      combinedToken.refresh_token = origToken.refresh_token
    }
    merged.token = combinedToken
  } else if (
    nonEmptyString(merged.refresh_token) === undefined &&
    nonEmptyString(original.refresh_token) !== undefined
  ) {
    merged.refresh_token = original.refresh_token
  }
  return merged
}

function stripRefreshKeysDeep(value: unknown, depth = 0): unknown {
  if (depth > 8 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(item => stripRefreshKeysDeep(item, depth + 1))
  }
  const out: Record<string, unknown> = {}
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const lower = key.toLowerCase()
    if (lower === 'refresh_token' || lower === 'refreshtoken') continue
    out[key] = stripRefreshKeysDeep(nested, depth + 1)
  }
  return out
}

/** 严格剥离 Agy Token 对象中所有层级的 `refresh_token` 字段并序列化为 JSON。 */
export function buildSanitizedAgyLendPayloadJson(tokenObj: Record<string, unknown>): string {
  const sanitized = stripRefreshKeysDeep(tokenObj)
  if (!isRecord(sanitized) || containsRefreshTokenField(sanitized)) {
    throw new Error('failed to strip refresh_token from agy payload')
  }
  return JSON.stringify(sanitized)
}

/** 识别 Agy 刷新永久失效特征（触发永久熔断，防无限重试）。 */
export function isPermanentAgyAuthError(text: string): boolean {
  return PERMANENT_AGY_AUTH_RE.test(text)
}

/** 识别 Codex 刷新永久失效特征（触发永久熔断，防无限重试）。 */
export function isPermanentCodexAuthError(text: string): boolean {
  return PERMANENT_CODEX_AUTH_RE.test(text)
}

/** 全链路账号错误与日志脱敏：剥离已知明文凭据以及常见 JWT / Bearer / Google OAuth 片段。 */
export function redactAccountSecrets(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  let out = redactSecrets(text, extraSecrets)
  out = out.replace(BEARER_TOKEN_RE, '$1[REDACTED]')
  out = out.replace(JWT_TOKEN_RE, '[REDACTED_JWT]')
  out = out.replace(GOOGLE_TOKEN_RE, '[REDACTED_OAUTH]')
  out = out.replace(JSON_TOKEN_VALUE_RE, '$1[REDACTED]$3')
  return out
}
