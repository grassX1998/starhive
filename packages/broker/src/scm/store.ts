import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import type {
  NodeDeliveryDefaults,
  ProjectScmConfig,
  ScmAccountPutBody,
  ScmAccountSummary,
  ScmProvider,
  ScmProxyMode,
} from '@starhive/protocol'

import { ScmError } from './errors.js'
import { defaultApiBaseUrl, normalizeScmHost } from '../git/remoteUrl.js'

interface StoredAccount {
  accountId: string
  provider: ScmProvider
  name: string
  host: string
  apiBaseUrl: string
  username?: string
  proxyMode: ScmProxyMode
  updatedAt: string
}

interface StoredSecretEntry {
  token: string
  updatedAt: string
}

export interface ScmAccountWithSecret {
  account: ScmAccountSummary
  token: string
}

interface StoredProjectScmConfig extends ProjectScmConfig {
  /** 内部标记：用户是否在已检测到远端仓库时显式保存过 ciMonitorEnabled。 */
  ciMonitorExplicit?: boolean
}

type LegacyDeliveryDefaults = NodeDeliveryDefaults & {
  deliveryPromptEnabled?: unknown
  /** 3 天滚动升级窗口（2026-12-31 移除 Blast Radius 体量门禁后可删）。 */
  maxAutoMergeFiles?: unknown
  maxAutoMergeDiffLines?: unknown
}

function sanitizeDeliveryDefaults(
  raw: LegacyDeliveryDefaults | undefined,
): NodeDeliveryDefaults | undefined {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined
  const {
    deliveryPromptEnabled: _legacy,
    maxAutoMergeFiles: _legacyMaxFiles,
    maxAutoMergeDiffLines: _legacyMaxDiffLines,
    ...rest
  } = raw
  return Object.keys(rest).length > 0 ? rest : undefined
}

function stripStoredProjectConfig(
  raw: StoredProjectScmConfig,
  hasRemotes?: boolean,
): ProjectScmConfig {
  const { ciMonitorExplicit, deliveryDefaults, ...rest } = raw
  const cleanDelivery = sanitizeDeliveryDefaults(
    deliveryDefaults as LegacyDeliveryDefaults | undefined,
  )
  const base: ProjectScmConfig = {
    ...rest,
    ...(cleanDelivery !== undefined ? { deliveryDefaults: cleanDelivery } : {}),
  }
  if (hasRemotes === true && base.ciMonitorEnabled === false && ciMonitorExplicit !== true) {
    return { ...base, ciMonitorEnabled: true }
  }
  return base
}

export interface ScmStore {
  listAccounts(): Promise<ScmAccountSummary[]>
  putAccount(input: ScmAccountPutBody): Promise<ScmAccountSummary>
  updateUsername(accountId: string, username: string | undefined): Promise<void>
  deleteAccount(accountId: string): Promise<void>
  getAccountWithSecret(accountId: string): Promise<ScmAccountWithSecret | null>
  findAccountByHost(host: string, provider?: ScmProvider): Promise<ScmAccountWithSecret | null>
  getProjectConfig(
    projectPath: string,
    opts?: { hasRemotes?: boolean },
  ): Promise<ProjectScmConfig | null>
  putProjectConfig(
    projectPath: string,
    config: ProjectScmConfig,
    opts?: { hasRemotes?: boolean },
  ): Promise<ProjectScmConfig>
  getNodeDeliveryDefaults(): Promise<NodeDeliveryDefaults | null>
  putNodeDeliveryDefaults(
    defaults: NodeDeliveryDefaults | undefined,
  ): Promise<NodeDeliveryDefaults | null>
}

export function formatTokenHint(token: string | undefined): string | undefined {
  if (token === undefined || token.length === 0) return undefined
  if (token.length >= 8) return `••••${token.slice(-4)}`
  return '••••'
}

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf8')
    return JSON.parse(raw) as T
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback
    return fallback
  }
}

async function writeAtomicPrivateJson(filePath: string, data: unknown): Promise<void> {
  const dir = resolve(filePath, '..')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  const payload = JSON.stringify(data, null, 2) + '\n'
  await writeFile(tmp, payload, { encoding: 'utf8', mode: 0o600 })
  await chmod(tmp, 0o600)
  await rename(tmp, filePath)
  await chmod(filePath, 0o600)
}

function toSummary(
  stored: StoredAccount,
  secret: StoredSecretEntry | undefined,
): ScmAccountSummary {
  const token = secret?.token
  const hint = formatTokenHint(token)
  return {
    accountId: stored.accountId,
    provider: stored.provider,
    name: stored.name,
    host: stored.host,
    apiBaseUrl: stored.apiBaseUrl,
    ...(stored.username !== undefined ? { username: stored.username } : {}),
    tokenSet: token !== undefined && token.length > 0,
    ...(hint !== undefined ? { tokenHint: hint } : {}),
    proxyMode: stored.proxyMode,
    updatedAt: stored.updatedAt,
  }
}

export function createScmStore(root: string, now: () => Date = () => new Date()): ScmStore {
  const stateDir = join(root, 'state')
  const accountsFile = join(stateDir, 'scm-accounts.json')
  const secretsFile = join(stateDir, 'scm-secrets.json')
  const projectsFile = join(stateDir, 'scm-projects.json')
  const nodeDeliveryFile = join(stateDir, 'scm-node-delivery.json')

  let tail: Promise<void> = Promise.resolve()

  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn)
    tail = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function readAllAccounts(): Promise<{
    accounts: StoredAccount[]
    secrets: Record<string, StoredSecretEntry>
  }> {
    const accountsDoc = await readJsonFile<{ accounts?: StoredAccount[] }>(accountsFile, {})
    const secretsDoc = await readJsonFile<{ secrets?: Record<string, StoredSecretEntry> }>(
      secretsFile,
      {},
    )
    return {
      accounts: Array.isArray(accountsDoc.accounts) ? accountsDoc.accounts : [],
      secrets:
        secretsDoc.secrets !== undefined &&
        secretsDoc.secrets !== null &&
        typeof secretsDoc.secrets === 'object'
          ? secretsDoc.secrets
          : {},
    }
  }

  async function listAccounts(): Promise<ScmAccountSummary[]> {
    return serialized(async () => {
      const { accounts, secrets } = await readAllAccounts()
      return accounts.map(acc => toSummary(acc, secrets[acc.accountId]))
    })
  }

  async function putAccount(input: ScmAccountPutBody): Promise<ScmAccountSummary> {
    return serialized(async () => {
      const { accounts, secrets } = await readAllAccounts()
      const stamp = now().toISOString()
      const host = normalizeScmHost(input.host)
      if (host.length === 0) {
        throw new ScmError('BAD_REQUEST', 'host 不能为空')
      }
      const apiBaseUrl = input.apiBaseUrl ?? defaultApiBaseUrl(input.provider, host)
      const incomingToken = input.token?.trim()

      let accountId = input.accountId
      let existingIdx = -1
      if (accountId !== undefined) {
        existingIdx = accounts.findIndex(item => item.accountId === accountId)
        if (existingIdx < 0) {
          throw new ScmError('NOT_FOUND', `未找到账号：${accountId}`)
        }
      } else {
        if (incomingToken === undefined || incomingToken.length === 0) {
          throw new ScmError('BAD_REQUEST', '新增远端账号必须提供访问令牌（Token）')
        }
        accountId = `scm_${randomBytes(6).toString('hex')}`
      }

      const existingAccount = existingIdx >= 0 ? accounts[existingIdx] : undefined
      const existingSecret = secrets[accountId]
      const nextSecretToken =
        incomingToken !== undefined && incomingToken.length > 0
          ? incomingToken
          : existingSecret?.token
      if (nextSecretToken === undefined || nextSecretToken.length === 0) {
        throw new ScmError('BAD_REQUEST', '未找到原有密钥，请填写访问令牌（Token）')
      }

      const nextStored: StoredAccount = {
        accountId,
        provider: input.provider,
        name: input.name.trim(),
        host,
        apiBaseUrl,
        ...(existingAccount?.username !== undefined &&
        (incomingToken === undefined || incomingToken.length === 0)
          ? { username: existingAccount.username }
          : {}),
        proxyMode: input.proxyMode ?? existingAccount?.proxyMode ?? 'auto',
        updatedAt: stamp,
      }

      const nextAccounts = [...accounts]
      if (existingIdx >= 0) nextAccounts[existingIdx] = nextStored
      else nextAccounts.push(nextStored)

      const nextSecrets: Record<string, StoredSecretEntry> = { ...secrets }
      if (incomingToken !== undefined && incomingToken.length > 0) {
        nextSecrets[accountId] = { token: incomingToken, updatedAt: stamp }
        await writeAtomicPrivateJson(secretsFile, { secrets: nextSecrets })
      } else if (existingSecret !== undefined) {
        // 确保 secrets 文件始终保持 0600
        await writeAtomicPrivateJson(secretsFile, { secrets: nextSecrets })
      }
      await writeAtomicPrivateJson(accountsFile, { accounts: nextAccounts })

      return toSummary(nextStored, nextSecrets[accountId])
    })
  }

  async function updateUsername(accountId: string, username: string | undefined): Promise<void> {
    await serialized(async () => {
      const { accounts } = await readAllAccounts()
      const idx = accounts.findIndex(item => item.accountId === accountId)
      if (idx < 0) return
      const current = accounts[idx]!
      if (current.username === username) return
      const nextAccounts = [...accounts]
      const updated: StoredAccount = {
        ...current,
        updatedAt: now().toISOString(),
      }
      if (username === undefined) delete updated.username
      else updated.username = username
      nextAccounts[idx] = updated
      await writeAtomicPrivateJson(accountsFile, { accounts: nextAccounts })
    })
  }

  async function deleteAccount(accountId: string): Promise<void> {
    await serialized(async () => {
      const { accounts, secrets } = await readAllAccounts()
      const nextAccounts = accounts.filter(item => item.accountId !== accountId)
      const nextSecrets = { ...secrets }
      delete nextSecrets[accountId]
      await writeAtomicPrivateJson(secretsFile, { secrets: nextSecrets })
      await writeAtomicPrivateJson(accountsFile, { accounts: nextAccounts })
    })
  }

  async function getAccountWithSecret(accountId: string): Promise<ScmAccountWithSecret | null> {
    return serialized(async () => {
      const { accounts, secrets } = await readAllAccounts()
      const stored = accounts.find(item => item.accountId === accountId)
      if (stored === undefined) return null
      const secret = secrets[accountId]
      if (secret === undefined || secret.token.length === 0) return null
      return { account: toSummary(stored, secret), token: secret.token }
    })
  }

  async function findAccountByHost(
    rawHost: string,
    provider?: ScmProvider,
  ): Promise<ScmAccountWithSecret | null> {
    const targetHost = normalizeScmHost(rawHost).split(':')[0] ?? ''
    if (targetHost.length === 0) return null
    return serialized(async () => {
      const { accounts, secrets } = await readAllAccounts()
      for (const stored of accounts) {
        if (provider !== undefined && stored.provider !== provider) continue
        const accHostname = normalizeScmHost(stored.host).split(':')[0] ?? ''
        if (accHostname !== targetHost) continue
        const secret = secrets[stored.accountId]
        if (secret === undefined || secret.token.length === 0) continue
        return { account: toSummary(stored, secret), token: secret.token }
      }
      return null
    })
  }

  async function getProjectConfig(
    projectPath: string,
    opts?: { hasRemotes?: boolean },
  ): Promise<ProjectScmConfig | null> {
    const key = resolve(projectPath)
    return serialized(async () => {
      const doc = await readJsonFile<{ projects?: Record<string, StoredProjectScmConfig> }>(
        projectsFile,
        {},
      )
      const raw = doc.projects?.[key]
      return raw === undefined ? null : stripStoredProjectConfig(raw, opts?.hasRemotes)
    })
  }

  async function putProjectConfig(
    projectPath: string,
    config: ProjectScmConfig,
    opts?: { hasRemotes?: boolean },
  ): Promise<ProjectScmConfig> {
    const key = resolve(projectPath)
    return serialized(async () => {
      const doc = await readJsonFile<{ projects?: Record<string, StoredProjectScmConfig> }>(
        projectsFile,
        {},
      )
      const existing = doc.projects?.[key]
      const hasRemotes = opts?.hasRemotes
      const ciMonitorExplicit =
        hasRemotes === true ? true : hasRemotes === false ? (existing?.ciMonitorExplicit ?? false) : true
      const ciMonitorEnabled =
        hasRemotes === false && existing?.ciMonitorExplicit !== true
          ? true
          : config.ciMonitorEnabled
      const stored: StoredProjectScmConfig = {
        remoteName: config.remoteName,
        ...(config.accountId !== undefined ? { accountId: config.accountId } : {}),
        ...(config.preferHttpsWithToken !== undefined
          ? { preferHttpsWithToken: config.preferHttpsWithToken }
          : {}),
        ...(config.defaultBranch !== undefined ? { defaultBranch: config.defaultBranch } : {}),
        ...(config.worktreeInclude !== undefined
          ? { worktreeInclude: config.worktreeInclude }
          : {}),
        ...(config.setupCommand !== undefined ? { setupCommand: config.setupCommand } : {}),
        ...(config.defaultTaskMode !== undefined
          ? { defaultTaskMode: config.defaultTaskMode }
          : {}),
        ...(config.symlinkIgnoredDeps !== undefined
          ? { symlinkIgnoredDeps: config.symlinkIgnoredDeps }
          : {}),
        ...(config.autoApplyCopy !== undefined ? { autoApplyCopy: config.autoApplyCopy } : {}),
        ...(config.eventAutonomy !== undefined ? { eventAutonomy: config.eventAutonomy } : {}),
        ciMonitorEnabled,
        ciMonitorExplicit,
        ...(config.deliveryDefaults !== undefined
          ? { deliveryDefaults: config.deliveryDefaults }
          : {}),
      }
      const nextProjects: Record<string, StoredProjectScmConfig> = {
        ...(doc.projects ?? {}),
        [key]: stored,
      }
      await writeAtomicPrivateJson(projectsFile, { projects: nextProjects })
      return stripStoredProjectConfig(stored, hasRemotes)
    })
  }

  async function getNodeDeliveryDefaults(): Promise<NodeDeliveryDefaults | null> {
    return serialized(async () => {
      const doc = await readJsonFile<{ deliveryDefaults?: NodeDeliveryDefaults }>(
        nodeDeliveryFile,
        {},
      )
      return sanitizeDeliveryDefaults(doc.deliveryDefaults) ?? null
    })
  }

  async function putNodeDeliveryDefaults(
    defaults: NodeDeliveryDefaults | undefined,
  ): Promise<NodeDeliveryDefaults | null> {
    return serialized(async () => {
      const cleaned = sanitizeDeliveryDefaults(defaults)
      await writeAtomicPrivateJson(
        nodeDeliveryFile,
        cleaned !== undefined ? { deliveryDefaults: cleaned } : {},
      )
      return cleaned ?? null
    })
  }

  return {
    listAccounts,
    putAccount,
    updateUsername,
    deleteAccount,
    getAccountWithSecret,
    findAccountByHost,
    getProjectConfig,
    putProjectConfig,
    getNodeDeliveryDefaults,
    putNodeDeliveryDefaults,
  }
}
