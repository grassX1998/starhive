import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { StoredReleaseSource } from './githubApi.js'

export type ReleaseAuthTokenSource = 'release' | 'scm' | 'none'

export interface ResolvedReleaseAuth {
  token?: string
  tokenSource: ReleaseAuthTokenSource
}

interface ScmAccountEntry {
  accountId?: unknown
  provider?: unknown
  apiBaseUrl?: unknown
  updatedAt?: unknown
}

interface ScmSecretEntry {
  token?: unknown
}

/** 规范化 GitHub API 基址（统一协议/主机名小写并去除末尾斜杠），用于同源匹配。 */
export function normalizeReleaseApiBaseUrl(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    const pathname = parsed.pathname.replace(/\/+$/, '')
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}`
  } catch {
    return trimmed.replace(/\/+$/, '').toLowerCase()
  }
}

/**
 * 从当前 Workspace 本地 SCM 凭据存储（`<root>/state/scm-accounts.json` 与 `scm-secrets.json`）
 * 按匹配的 `apiBaseUrl` 查找可用的 GitHub 访问令牌。
 */
export function findMatchingScmGitHubToken(root: string, apiBaseUrl: string): string | undefined {
  const targetBase = normalizeReleaseApiBaseUrl(apiBaseUrl)
  if (targetBase === '') return undefined

  const accountsPath = join(root, 'state', 'scm-accounts.json')
  const secretsPath = join(root, 'state', 'scm-secrets.json')
  if (!existsSync(accountsPath) || !existsSync(secretsPath)) return undefined

  let accounts: ScmAccountEntry[]
  let secrets: Record<string, ScmSecretEntry>
  try {
    const rawAccounts = JSON.parse(readFileSync(accountsPath, 'utf8')) as { accounts?: unknown }
    const rawSecrets = JSON.parse(readFileSync(secretsPath, 'utf8')) as { secrets?: unknown }
    if (!Array.isArray(rawAccounts.accounts)) return undefined
    if (
      rawSecrets.secrets === undefined ||
      rawSecrets.secrets === null ||
      typeof rawSecrets.secrets !== 'object'
    ) {
      return undefined
    }
    accounts = rawAccounts.accounts as ScmAccountEntry[]
    secrets = rawSecrets.secrets as Record<string, ScmSecretEntry>
  } catch {
    return undefined
  }

  let bestToken: string | undefined
  let bestUpdatedAt = ''
  for (const acc of accounts) {
    if (acc?.provider !== 'github') continue
    if (typeof acc.accountId !== 'string' || typeof acc.apiBaseUrl !== 'string') continue
    if (normalizeReleaseApiBaseUrl(acc.apiBaseUrl) !== targetBase) continue
    const secret = secrets[acc.accountId]
    const token = typeof secret?.token === 'string' ? secret.token.trim() : ''
    if (token === '') continue
    const updatedAt = typeof acc.updatedAt === 'string' ? acc.updatedAt : ''
    if (bestToken === undefined || updatedAt > bestUpdatedAt) {
      bestToken = token
      bestUpdatedAt = updatedAt
    }
  }
  return bestToken
}

/**
 * 解析当前发布源实际使用的 GitHub 令牌：
 * 1. 优先使用显式配置的 `release.github_token`；
 * 2. 未配置时按同源 `apiBaseUrl` 自动回退复用本地已绑定的 SCM GitHub 账号令牌；
 * 3. 均不存在时走匿名请求。
 */
export function resolveReleaseAuth(root: string, src: StoredReleaseSource): ResolvedReleaseAuth {
  const explicit = src.token?.trim()
  if (explicit !== undefined && explicit !== '') {
    return { token: explicit, tokenSource: 'release' }
  }
  const scmToken = findMatchingScmGitHubToken(root, src.apiBaseUrl)
  if (scmToken !== undefined) {
    return { token: scmToken, tokenSource: 'scm' }
  }
  return { tokenSource: 'none' }
}
