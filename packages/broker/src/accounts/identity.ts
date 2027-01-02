import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

export interface ExtractedAccountIdentity {
  accountEmail?: string
  identityFingerprint?: string
}

export interface ExtractedCodexIdentity extends ExtractedAccountIdentity {
  accountId?: string
  sub?: string
}

export interface ExtractedAgyIdentity extends ExtractedAccountIdentity {
  projectId?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyTrimmed(value: unknown, maxLen = 200): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : undefined
}

function sha256Hex16(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16)
}

function decodeJwtPayload(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null
  const parts = token.split('.')
  if (parts.length < 2 || parts[1] === undefined || parts[1].length === 0) return null
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

/** Codex 去重指纹：`sha256("codex:" + JSON.stringify([account_id, sub])).slice(0, 16)`。 */
export function computeCodexIdentityFingerprint(
  accountId: string | undefined,
  sub: string | undefined,
): string | undefined {
  const normalizedAccountId = nonEmptyTrimmed(accountId, 200) ?? ''
  const normalizedSub = nonEmptyTrimmed(sub, 200) ?? ''
  if (normalizedAccountId.length === 0 && normalizedSub.length === 0) return undefined
  return sha256Hex16(`codex:${JSON.stringify([normalizedAccountId, normalizedSub])}`)
}

/** Agy 去重指纹：`sha256("agy:" + email.toLowerCase() + ":" + projectId).slice(0, 16)`。 */
export function computeAgyIdentityFingerprint(
  email: string | undefined,
  projectId?: string,
): string | undefined {
  const normalizedEmail = nonEmptyTrimmed(email, 200)?.toLowerCase() ?? ''
  if (normalizedEmail.length === 0) return undefined
  const normalizedProject = nonEmptyTrimmed(projectId, 200) ?? ''
  return sha256Hex16(`agy:${normalizedEmail}:${normalizedProject}`)
}

/** 从 Codex `auth.json` 对象中提取脱敏邮箱与跨机去重指纹（绝不输出 token）。 */
export function extractCodexIdentityFromAuthObject(auth: unknown): ExtractedCodexIdentity {
  if (!isRecord(auth) || !isRecord(auth.tokens)) return {}
  const tokens = auth.tokens
  const jwt = decodeJwtPayload(tokens.id_token)
  const openaiAuth =
    jwt !== null && isRecord(jwt['https://api.openai.com/auth'])
      ? jwt['https://api.openai.com/auth']
      : null
  const accountId =
    nonEmptyTrimmed(tokens.account_id, 200) ??
    nonEmptyTrimmed(openaiAuth?.chatgpt_account_id, 200)
  const sub = nonEmptyTrimmed(jwt?.sub, 200)
  const accountEmail = nonEmptyTrimmed(jwt?.email, 200)
  const identityFingerprint = computeCodexIdentityFingerprint(accountId, sub)
  return {
    ...(accountEmail !== undefined ? { accountEmail } : {}),
    ...(identityFingerprint !== undefined ? { identityFingerprint } : {}),
    ...(accountId !== undefined ? { accountId } : {}),
    ...(sub !== undefined ? { sub } : {}),
  }
}

/** 从 Agy `antigravity-oauth-token` / `oauth_creds.json` 提取脱敏邮箱与跨机去重指纹（绝不输出 token）。 */
export function extractAgyIdentityFromTokenObject(
  tokenObj: unknown,
  fallbackEmail?: string,
): ExtractedAgyIdentity {
  const record = isRecord(tokenObj) ? tokenObj : null
  const nestedToken = record !== null && isRecord(record.token) ? record.token : null
  const idJwt =
    decodeJwtPayload(record?.id_token) ?? decodeJwtPayload(nestedToken?.id_token)
  const accountEmail =
    nonEmptyTrimmed(record?.id_token_email, 200) ??
    nonEmptyTrimmed(record?.email, 200) ??
    nonEmptyTrimmed(nestedToken?.id_token_email, 200) ??
    nonEmptyTrimmed(idJwt?.email, 200) ??
    nonEmptyTrimmed(fallbackEmail, 200)
  const projectId =
    nonEmptyTrimmed(record?.project_id, 200) ??
    nonEmptyTrimmed(record?.projectId, 200) ??
    nonEmptyTrimmed(record?.cloudaicompanion_project, 200) ??
    nonEmptyTrimmed(nestedToken?.project_id, 200)
  const identityFingerprint = computeAgyIdentityFingerprint(accountEmail, projectId)
  return {
    ...(accountEmail !== undefined ? { accountEmail } : {}),
    ...(identityFingerprint !== undefined ? { identityFingerprint } : {}),
    ...(projectId !== undefined ? { projectId } : {}),
  }
}

export function hasCodexSubscriptionTokens(auth: Record<string, unknown> | null): boolean {
  if (auth === null || !isRecord(auth.tokens)) return false
  const t = auth.tokens
  return (
    (typeof t.access_token === 'string' && t.access_token.length > 0) ||
    (typeof t.refresh_token === 'string' && t.refresh_token.length > 0) ||
    (typeof t.id_token === 'string' && t.id_token.length > 0)
  )
}

export async function readJsonObjectDirect(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}
