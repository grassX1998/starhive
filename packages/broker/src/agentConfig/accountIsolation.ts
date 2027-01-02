import { resolve as resolvePath } from 'node:path'

import type {
  ChatEngine,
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
  resolveHostAccountCredentialLocation,
} from '../accounts/store.js'
import type { SelectedSubscriptionAccountRuntime } from '../accounts/clusterState.js'
import { redactAccountSecrets } from '../accounts/tokenCodec.js'
import { AGY_GEMINI_DIR_ENV } from '../chat/adapters/agy/diagnostics.js'
import type { EngineRuntimePin, EngineRuntimeUnavailable } from '../chat/contracts.js'
import { AGY_FORCE_FILE_STORAGE_ENV } from '../shared/agyAuth.js'
import {
  hasAgyCredentialsInGeminiDir,
  isExistingDirectory,
  isRegularNonEmptyFile,
  materializeCodexAccountHome,
} from './accountIsolationFs.js'

export { materializeCodexAccountHome }

export type SubscriptionAccountSelector = (input: {
  engine: SubscriptionAccountEngine
  preferredAccountId?: string
  accountPinned?: boolean
  excludeAccountIds?: readonly string[]
}) => Promise<SelectedSubscriptionAccountRuntime>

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
  selectAccount?: SubscriptionAccountSelector
}): Promise<
  | { ok: true; value: ResolvedAgyAccountIsolation }
  | { ok: false; unavailable: EngineRuntimeUnavailable }
> {
  const { root, home, config, pin, resolveBorrowedAccount, selectAccount } = input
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

  if (selectAccount !== undefined && (config?.accounts?.length ?? 0) > 0) {
    const selected = await selectAccount({
      engine: 'agy',
      ...(pin?.accountId !== undefined ? { preferredAccountId: pin.accountId } : {}),
      ...(pin?.accountPinned === true ? { accountPinned: true } : {}),
      ...(pin?.excludeAccountIds !== undefined ? { excludeAccountIds: pin.excludeAccountIds } : {}),
    })
    if (selected.ok) {
      return {
        ok: true,
        value: {
          accountId: selected.accountId,
          ...(selected.agyGeminiDir !== undefined ? { agyGeminiDir: selected.agyGeminiDir } : {}),
          ...(selected.accountLeaseExpiresAtMs !== undefined
            ? { accountLeaseExpiresAtMs: selected.accountLeaseExpiresAtMs }
            : {}),
          ...(selected.accountIsBorrowed === true ? { accountIsBorrowed: true } : {}),
        },
      }
    }
    if (selected.noConfiguredAccounts) return { ok: true, value: {} }
    return { ok: false, unavailable: { reason: 'no-config', message: selected.reason } }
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
  selectAccount?: SubscriptionAccountSelector
}): Promise<
  | { ok: true; value: ResolvedCodexAccountIsolation }
  | { ok: false; unavailable: EngineRuntimeUnavailable }
> {
  const { root, home, config, revDir, baseConfigDir, pin, resolveBorrowedAccount, selectAccount } = input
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

  if (selectAccount !== undefined && (config.accounts?.length ?? 0) > 0) {
    const selected = await selectAccount({
      engine: 'codex',
      ...(pin?.accountId !== undefined ? { preferredAccountId: pin.accountId } : {}),
      ...(pin?.accountPinned === true ? { accountPinned: true } : {}),
      ...(pin?.excludeAccountIds !== undefined ? { excludeAccountIds: pin.excludeAccountIds } : {}),
    })
    if (selected.ok) {
      if (selected.codexAuthJsonPath === undefined) {
        return { ok: false, unavailable: { reason: 'no-config', message: `无法解析 Codex 账号 ${selected.accountId} 凭据` } }
      }
      const codexHomeDir = await materializeCodexAccountHome({
        revDir,
        baseConfigDir,
        accountId: selected.accountId,
        authJsonPath: selected.codexAuthJsonPath,
      })
      return {
        ok: true,
        value: {
          accountId: selected.accountId,
          codexHomeDir,
          ...(selected.accountLeaseExpiresAtMs !== undefined
            ? { accountLeaseExpiresAtMs: selected.accountLeaseExpiresAtMs }
            : {}),
          ...(selected.accountIsBorrowed === true ? { accountIsBorrowed: true } : {}),
        },
      }
    }
    if (selected.noConfiguredAccounts) return { ok: true, value: {} }
    return { ok: false, unavailable: { reason: 'no-config', message: selected.reason } }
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

/**
 * 为 tmux TUI 会话（`resolveTuiEnv`）自动调度最优订阅账号并注入隔离环境变量：
 * - `agy`：`ANTIGRAVITY_GEMINI_DIR` + `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`；
 * - `codex`（订阅模式）：独立 `CODEX_HOME`。
 */
export async function resolveScheduledTuiAccountEnv(input: {
  engine: ChatEngine
  root: string
  home: string | undefined
  config: EffectiveAgentConfig | null
  revDir: string | null
  baseConfigDir: string | null
  codexSubscriptionMode: boolean
  resolveBorrowedAccount?: BorrowedAccountResolver
  selectAccount?: SubscriptionAccountSelector
}): Promise<Record<string, string>> {
  if (input.config === null) return {}
  if (input.engine === 'agy') {
    const res = await resolveAgyAccountIsolation({
      root: input.root,
      home: input.home,
      config: input.config,
      ...(input.resolveBorrowedAccount !== undefined
        ? { resolveBorrowedAccount: input.resolveBorrowedAccount }
        : {}),
      ...(input.selectAccount !== undefined ? { selectAccount: input.selectAccount } : {}),
    })
    if (res.ok && res.value.agyGeminiDir !== undefined) {
      return {
        [AGY_GEMINI_DIR_ENV]: res.value.agyGeminiDir,
        [AGY_FORCE_FILE_STORAGE_ENV]: '1',
      }
    }
    return {}
  }
  if (
    input.engine === 'codex' &&
    input.codexSubscriptionMode &&
    input.revDir !== null &&
    input.baseConfigDir !== null
  ) {
    const res = await resolveCodexAccountIsolation({
      root: input.root,
      home: input.home,
      config: input.config,
      revDir: input.revDir,
      baseConfigDir: input.baseConfigDir,
      ...(input.resolveBorrowedAccount !== undefined
        ? { resolveBorrowedAccount: input.resolveBorrowedAccount }
        : {}),
      ...(input.selectAccount !== undefined ? { selectAccount: input.selectAccount } : {}),
    })
    if (res.ok && res.value.codexHomeDir !== undefined) {
      return { CODEX_HOME: res.value.codexHomeDir }
    }
  }
  return {}
}
