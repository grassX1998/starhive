import { chmod, copyFile, cp, lstat, readdir, readlink, stat, symlink, unlink } from 'node:fs/promises'
import { join, resolve as resolvePath } from 'node:path'

import type {
  EffectiveAgentConfig,
  SubscriptionAccountConfig,
  SubscriptionAccountEngine,
} from '@starhive/protocol'

import {
  AccountStoreError,
  accountAgyGeminiDir,
  accountCodexAuthPath,
  accountCodexDir,
  assertValidAccountId,
  ensurePrivateDirNoFollow,
  resolveHostAccountCredentialLocation,
} from '../accounts/store.js'
import { redactAccountSecrets } from '../accounts/tokenCodec.js'
import type { EngineRuntimePin, EngineRuntimeUnavailable } from '../chat/contracts.js'

export interface BorrowedAccountRuntimePin {
  accountId: string
  agyGeminiDir?: string
  codexAuthJsonPath?: string
  accountLeaseExpiresAtMs: number
  accountIsBorrowed: true
}

export type BorrowedAccountResolver = (input: {
  engine: SubscriptionAccountEngine
  accountId?: string
  accounts?: readonly SubscriptionAccountConfig[]
}) => Promise<BorrowedAccountRuntimePin | null>

export interface ResolvedAgyAccountIsolation {
  accountId?: string
  agyGeminiDir?: string
  accountLeaseExpiresAtMs?: number
  accountIsBorrowed?: boolean
}

export interface ResolvedCodexAccountIsolation {
  accountId?: string
  codexHomeDir?: string
  accountLeaseExpiresAtMs?: number
  accountIsBorrowed?: boolean
}

async function isRegularNonEmptyFile(filePath: string): Promise<boolean> {
  const st = await stat(filePath).catch(() => null)
  return st !== null && st.isFile() && st.size > 0
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  const st = await stat(dirPath).catch(() => null)
  return st !== null && st.isDirectory()
}

async function hasAgyCredentialsInGeminiDir(geminiDir: string): Promise<boolean> {
  for (const candidate of [
    join(geminiDir, 'antigravity-cli', 'antigravity-oauth-token'),
    join(geminiDir, 'oauth_creds.json'),
    join(geminiDir, 'google_accounts.json'),
  ]) {
    if (await isRegularNonEmptyFile(candidate)) return true
  }
  return false
}

function findAccount(
  config: EffectiveAgentConfig | null,
  accountId: string,
): SubscriptionAccountConfig | undefined {
  return config?.accounts?.find(item => item.id === accountId)
}

function leaseMetaFromPin(pin: EngineRuntimePin | undefined): {
  accountLeaseExpiresAtMs?: number
  accountIsBorrowed?: boolean
} {
  return {
    ...(pin?.accountLeaseExpiresAtMs !== undefined
      ? { accountLeaseExpiresAtMs: pin.accountLeaseExpiresAtMs }
      : {}),
    ...(pin?.accountIsBorrowed !== undefined ? { accountIsBorrowed: pin.accountIsBorrowed } : {}),
  }
}

/**
 * 解析 agy 本次会话应使用的隔离 `--gemini-dir` 目录：
 * - 显式指定 `pin.agyGeminiDir` 或 `pin.accountId` 时严格校验并隔离；
 * - 未指定且 `config.accounts` 无本机已就绪账号时，返回空对象以保持存量 `~/.gemini` 隐式兼容。
 */
export async function resolveAgyAccountIsolation(input: {
  root: string
  home: string | undefined
  config: EffectiveAgentConfig | null
  pin?: EngineRuntimePin
  resolveBorrowedAccount?: BorrowedAccountResolver
}): Promise<
  | { ok: true; value: ResolvedAgyAccountIsolation }
  | { ok: false; unavailable: EngineRuntimeUnavailable }
> {
  const { root, home, config, pin, resolveBorrowedAccount } = input
  if (pin?.agyGeminiDir !== undefined && pin.agyGeminiDir.trim().length > 0) {
    let validId: string | undefined
    if (pin.accountId !== undefined) {
      try {
        validId = assertValidAccountId(pin.accountId)
      } catch (error) {
        return { ok: false, unavailable: { reason: 'no-config', message: (error as Error).message } }
      }
    }
    return {
      ok: true,
      value: {
        ...(validId !== undefined ? { accountId: validId } : {}),
        agyGeminiDir: resolvePath(pin.agyGeminiDir),
        ...leaseMetaFromPin(pin),
      },
    }
  }

  if (pin?.accountId !== undefined) {
    let validId: string
    try {
      validId = assertValidAccountId(pin.accountId)
    } catch (error) {
      return { ok: false, unavailable: { reason: 'no-config', message: (error as Error).message } }
    }
    const account = findAccount(config, validId)
    if (account !== undefined) {
      if (account.engine !== 'agy') {
        return {
          ok: false,
          unavailable: { reason: 'no-config', message: `账号 ${validId} 不属于 Antigravity` },
        }
      }
      if (!account.enabled) {
        return {
          ok: false,
          unavailable: { reason: 'no-config', message: `Antigravity 账号 ${validId} 已停用` },
        }
      }
      if (config !== null && account.hostDeviceId !== config.deviceId) {
        if (resolveBorrowedAccount === undefined) {
          return {
            ok: false,
            unavailable: { reason: 'no-config', message: `跨机租借服务未就绪，无法使用账号 ${validId}` },
          }
        }
        try {
          const borrowed = await resolveBorrowedAccount({
            engine: 'agy',
            accountId: validId,
            ...(config.accounts !== undefined ? { accounts: config.accounts } : {}),
          })
          if (borrowed === null || borrowed.agyGeminiDir === undefined) {
            return {
              ok: false,
              unavailable: { reason: 'no-config', message: `无法从宿主机借用 Antigravity 账号 ${validId}` },
            }
          }
          return {
            ok: true,
            value: {
              accountId: borrowed.accountId,
              agyGeminiDir: borrowed.agyGeminiDir,
              accountLeaseExpiresAtMs: borrowed.accountLeaseExpiresAtMs,
              accountIsBorrowed: true,
            },
          }
        } catch (error) {
          return {
            ok: false,
            unavailable: {
              reason: 'no-config',
              message: redactAccountSecrets((error as Error).message),
            },
          }
        }
      }
      const loc = resolveHostAccountCredentialLocation(root, home, account)
      if (loc === null || loc.engine !== 'agy') {
        return {
          ok: false,
          unavailable: { reason: 'no-config', message: `无法解析 Antigravity 账号 ${validId} 的凭据目录` },
        }
      }
      return {
        ok: true,
        value: { accountId: validId, agyGeminiDir: loc.geminiDir, ...leaseMetaFromPin(pin) },
      }
    }
    const managedGeminiDir = accountAgyGeminiDir(root, validId)
    if (await isExistingDirectory(managedGeminiDir)) {
      return {
        ok: true,
        value: { accountId: validId, agyGeminiDir: managedGeminiDir, ...leaseMetaFromPin(pin) },
      }
    }
    return {
      ok: false,
      unavailable: { reason: 'no-config', message: `未找到 Antigravity 订阅账号 ${validId}` },
    }
  }

  const localAccounts = (config?.accounts ?? []).filter(
    item => item.engine === 'agy' && item.enabled && item.hostDeviceId === config?.deviceId,
  )
  for (const account of localAccounts) {
    const loc = resolveHostAccountCredentialLocation(root, home, account)
    if (loc === null || loc.engine !== 'agy') continue
    if (await hasAgyCredentialsInGeminiDir(loc.geminiDir)) {
      return { ok: true, value: { accountId: account.id, agyGeminiDir: loc.geminiDir } }
    }
  }
  if (resolveBorrowedAccount !== undefined && (config?.accounts?.length ?? 0) > 0) {
    try {
      const borrowed = await resolveBorrowedAccount({
        engine: 'agy',
        ...(config?.accounts !== undefined ? { accounts: config.accounts } : {}),
      })
      if (borrowed !== null && borrowed.agyGeminiDir !== undefined) {
        return {
          ok: true,
          value: {
            accountId: borrowed.accountId,
            agyGeminiDir: borrowed.agyGeminiDir,
            accountLeaseExpiresAtMs: borrowed.accountLeaseExpiresAtMs,
            accountIsBorrowed: true,
          },
        }
      }
    } catch (error) {
      return {
        ok: false,
        unavailable: {
          reason: 'no-config',
          message: redactAccountSecrets((error as Error).message),
        },
      }
    }
  }
  return { ok: true, value: {} }
}

async function ensureLinkedEntry(
  sourcePath: string,
  linkPath: string,
  isDirectory: boolean,
): Promise<void> {
  const existing = await lstat(linkPath).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath).catch(() => null)
      if (currentTarget === sourcePath) return
      await unlink(linkPath).catch(() => undefined)
    } else {
      return
    }
  }
  try {
    await symlink(sourcePath, linkPath, isDirectory && process.platform === 'win32' ? 'junction' : undefined)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    if (isDirectory) {
      await cp(sourcePath, linkPath, { recursive: true, force: true })
    } else {
      await copyFile(sourcePath, linkPath)
    }
  }
}

async function syncAccountAuthLink(authJsonPath: string, linkPath: string): Promise<void> {
  const hasSource = await isRegularNonEmptyFile(authJsonPath)
  const existing = await lstat(linkPath).catch(err => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw err
  })
  if (!hasSource) {
    if (existing?.isSymbolicLink()) {
      await unlink(linkPath).catch(() => undefined)
    }
    return
  }
  if (existing !== null) {
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath).catch(() => null)
      if (currentTarget === authJsonPath) return
      await unlink(linkPath).catch(() => undefined)
    } else if (existing.isFile()) {
      await unlink(linkPath).catch(() => undefined)
    }
  }
  try {
    await symlink(authJsonPath, linkPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
    await copyFile(authJsonPath, linkPath)
    await chmod(linkPath, 0o600).catch(() => undefined)
  }
}

/**
 * 按 `(configRev, accountId)` 物化独立的 `CODEX_HOME`（`<rev>/codex-homes/<accountId>/`）：
 * - 软链共享的 `config.toml`、`instructions.md`、`.agents`、`model-catalog.json`（跳过 `auth.json`）；
 * - 独立软链该账号对应的 `auth.json`，保证多账号并发互不污染。
 */
export async function materializeCodexAccountHome(input: {
  revDir: string
  baseConfigDir: string
  accountId: string
  authJsonPath: string
}): Promise<string> {
  const validId = assertValidAccountId(input.accountId)
  const codexHomesRoot = join(resolvePath(input.revDir), 'codex-homes')
  const targetHome = join(codexHomesRoot, validId)
  await ensurePrivateDirNoFollow(codexHomesRoot, targetHome)

  const entries = await readdir(input.baseConfigDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.name === 'auth.json') continue
    const src = join(input.baseConfigDir, entry.name)
    const dst = join(targetHome, entry.name)
    const isDir = entry.isDirectory()
    if (!isDir && !entry.isFile() && !entry.isSymbolicLink()) continue
    await ensureLinkedEntry(src, dst, isDir)
  }

  await syncAccountAuthLink(resolvePath(input.authJsonPath), join(targetHome, 'auth.json'))
  return targetHome
}

/**
 * 解析 codex 订阅模式下本次会话应使用的独立 `CODEX_HOME`：
 * - 显式指定 `pin.accountId` 时按 `(configRev, accountId)` 物化独立目录；
 * - 未指定且 `config.accounts` 无本机已就绪账号时，返回空对象以保持存量 `~/.codex` 隐式兼容。
 */
export async function resolveCodexAccountIsolation(input: {
  root: string
  home: string | undefined
  config: EffectiveAgentConfig
  revDir: string
  baseConfigDir: string
  pin?: EngineRuntimePin
  resolveBorrowedAccount?: BorrowedAccountResolver
}): Promise<
  | { ok: true; value: ResolvedCodexAccountIsolation }
  | { ok: false; unavailable: EngineRuntimeUnavailable }
> {
  const { root, home, config, revDir, baseConfigDir, pin, resolveBorrowedAccount } = input
  if (pin?.codexAuthJsonPath !== undefined && pin.codexAuthJsonPath.trim().length > 0) {
    if (pin.accountId === undefined) {
      return {
        ok: false,
        unavailable: { reason: 'no-config', message: 'codexAuthJsonPath 需要同时指定 accountId' },
      }
    }
    try {
      const validId = assertValidAccountId(pin.accountId)
      const codexHomeDir = await materializeCodexAccountHome({
        revDir,
        baseConfigDir,
        accountId: validId,
        authJsonPath: pin.codexAuthJsonPath,
      })
      return {
        ok: true,
        value: { accountId: validId, codexHomeDir, ...leaseMetaFromPin(pin) },
      }
    } catch (error) {
      return { ok: false, unavailable: { reason: 'no-config', message: (error as Error).message } }
    }
  }

  if (pin?.accountId !== undefined) {
    let validId: string
    try {
      validId = assertValidAccountId(pin.accountId)
    } catch (error) {
      return { ok: false, unavailable: { reason: 'no-config', message: (error as Error).message } }
    }
    const account = findAccount(config, validId)
    let authJsonPath: string | undefined
    if (account !== undefined) {
      if (account.engine !== 'codex') {
        return {
          ok: false,
          unavailable: { reason: 'no-config', message: `账号 ${validId} 不属于 Codex` },
        }
      }
      if (!account.enabled) {
        return {
          ok: false,
          unavailable: { reason: 'no-config', message: `Codex 账号 ${validId} 已停用` },
        }
      }
      if (account.hostDeviceId !== config.deviceId) {
        if (resolveBorrowedAccount === undefined) {
          return {
            ok: false,
            unavailable: { reason: 'no-config', message: `跨机租借服务未就绪，无法使用账号 ${validId}` },
          }
        }
        try {
          const borrowed = await resolveBorrowedAccount({
            engine: 'codex',
            accountId: validId,
            ...(config.accounts !== undefined ? { accounts: config.accounts } : {}),
          })
          if (borrowed === null || borrowed.codexAuthJsonPath === undefined) {
            return {
              ok: false,
              unavailable: { reason: 'no-config', message: `无法从宿主机借用 Codex 账号 ${validId}` },
            }
          }
          const codexHomeDir = await materializeCodexAccountHome({
            revDir,
            baseConfigDir,
            accountId: borrowed.accountId,
            authJsonPath: borrowed.codexAuthJsonPath,
          })
          return {
            ok: true,
            value: {
              accountId: borrowed.accountId,
              codexHomeDir,
              accountLeaseExpiresAtMs: borrowed.accountLeaseExpiresAtMs,
              accountIsBorrowed: true,
            },
          }
        } catch (error) {
          return {
            ok: false,
            unavailable: {
              reason: 'no-config',
              message: redactAccountSecrets((error as Error).message),
            },
          }
        }
      }
      const loc = resolveHostAccountCredentialLocation(root, home, account)
      if (loc === null || loc.engine !== 'codex') {
        return {
          ok: false,
          unavailable: { reason: 'no-config', message: `无法解析 Codex 账号 ${validId} 的凭据路径` },
        }
      }
      authJsonPath = loc.authJsonPath
    } else if (await isExistingDirectory(accountCodexDir(root, validId))) {
      authJsonPath = accountCodexAuthPath(root, validId)
    } else {
      return {
        ok: false,
        unavailable: { reason: 'no-config', message: `未找到 Codex 订阅账号 ${validId}` },
      }
    }
    try {
      const codexHomeDir = await materializeCodexAccountHome({
        revDir,
        baseConfigDir,
        accountId: validId,
        authJsonPath,
      })
      return {
        ok: true,
        value: { accountId: validId, codexHomeDir, ...leaseMetaFromPin(pin) },
      }
    } catch (error) {
      const msg = error instanceof AccountStoreError ? error.message : (error as Error).message
      return { ok: false, unavailable: { reason: 'no-config', message: msg } }
    }
  }

  const localAccounts = (config.accounts ?? []).filter(
    item => item.engine === 'codex' && item.enabled && item.hostDeviceId === config.deviceId,
  )
  for (const account of localAccounts) {
    const loc = resolveHostAccountCredentialLocation(root, home, account)
    if (loc === null || loc.engine !== 'codex') continue
    if (await isRegularNonEmptyFile(loc.authJsonPath)) {
      const codexHomeDir = await materializeCodexAccountHome({
        revDir,
        baseConfigDir,
        accountId: account.id,
        authJsonPath: loc.authJsonPath,
      })
      return { ok: true, value: { accountId: account.id, codexHomeDir } }
    }
  }
  if (resolveBorrowedAccount !== undefined && (config.accounts?.length ?? 0) > 0) {
    try {
      const borrowed = await resolveBorrowedAccount({
        engine: 'codex',
        ...(config.accounts !== undefined ? { accounts: config.accounts } : {}),
      })
      if (borrowed !== null && borrowed.codexAuthJsonPath !== undefined) {
        const codexHomeDir = await materializeCodexAccountHome({
          revDir,
          baseConfigDir,
          accountId: borrowed.accountId,
          authJsonPath: borrowed.codexAuthJsonPath,
        })
        return {
          ok: true,
          value: {
            accountId: borrowed.accountId,
            codexHomeDir,
            accountLeaseExpiresAtMs: borrowed.accountLeaseExpiresAtMs,
            accountIsBorrowed: true,
          },
        }
      }
    } catch (error) {
      return {
        ok: false,
        unavailable: {
          reason: 'no-config',
          message: redactAccountSecrets((error as Error).message),
        },
      }
    }
  }
  return { ok: true, value: {} }
}
