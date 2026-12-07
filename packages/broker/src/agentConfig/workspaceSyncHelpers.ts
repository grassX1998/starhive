import { rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  mergePreservedAgentConfigUnknownFields,
  parseStoredAgentConfig,
  type AgentConfig,
  type AgentConfigSkillSourceSyncResponse,
  type SkillRepoSource,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { safeName } from '../shared/naming.js'
import { redactSecrets, redactUrlCredentials } from '../shared/redact.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { AgentConfigManager } from './manager.js'
import {
  skillRepoCacheDirName,
  type GitSkillRepoSyncInput,
  type GitSkillRepoSyncOutput,
} from './skillRepoSync.js'
import type { SkillSourcePeerTransport } from './skillSyncRemote.js'

export const REMOTE_PRECONDITION_ERROR_CODES = new Set([
  'BROKER_DISCONNECTED',
  'CONFLICT',
  'UNSUPPORTED_BY_DEVICE',
  'UNAUTHORIZED',
  'NOT_FOUND',
])

export interface WorkspaceAgentConfigServiceOptions {
  workspace: WorkspaceRuntime
  agentConfigManager: AgentConfigManager | null
  /** Git Skill 仓库本地浅克隆缓存目录（默认 `<root>/state/skill-repos`）。 */
  skillRepoCacheRoot?: string
  /** 可选注入：自定义 Git Skill 同步执行器（测试用）。 */
  syncSkillRepo?: (input: GitSkillRepoSyncInput) => Promise<GitSkillRepoSyncOutput>
  /** 可选注入：跨节点 Skill 仓库同步与在线节点探测传输层。 */
  getPeerTransport?: () => SkillSourcePeerTransport | null
  /** 自动同步轮询检查周期（毫秒，默认 60s）。 */
  autoSyncPollMs?: number
  /** 本地 apply 成功后回调（通知 ChatManager 刷新运行时或按需热重启空闲 host）。 */
  onApplied?: () => void
  logger?: Logger
  now?: () => Date
}

const EMPTY_UPDATED_AT = '1970-01-01T00:00:00.000Z'

export type StoredWorkspaceAgentConfigState =
  | { kind: 'empty'; config: AgentConfig }
  | { kind: 'ok'; config: AgentConfig; raw: unknown; hasUnknownFields: boolean }
  | { kind: 'incompatible'; error: string }

export function emptyWorkspaceAgentConfig(): AgentConfig {
  return {
    rev: 0,
    updatedAt: EMPTY_UPDATED_AT,
    model: {
      name: 'Default',
      baseUrl: 'https://api.anthropic.com',
      keySecret: { secretId: 'model' },
      defaultModels: {},
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
  }
}

export function readStoredWorkspaceAgentConfig(raw: unknown): StoredWorkspaceAgentConfigState {
  if (raw === undefined) return { kind: 'empty', config: emptyWorkspaceAgentConfig() }
  const parsed = parseStoredAgentConfig(raw)
  if (!parsed.ok) return { kind: 'incompatible', error: parsed.error }
  return {
    kind: 'ok',
    config: parsed.config,
    raw,
    hasUnknownFields: parsed.hasUnknownFields,
  }
}

export function incompatibleWorkspaceAgentConfigError(detail: string): BrokerRequestError {
  return new BrokerRequestError(
    'PROTOCOL_UNSUPPORTED',
    `当前节点版本过旧，无法解析工作区中的 Agent 配置（${detail}），已阻断写入以防覆盖，请先升级本节点`,
  )
}

export function preparePersistedWorkspaceAgentConfig(
  nextConfig: AgentConfig,
  state: StoredWorkspaceAgentConfigState,
): AgentConfig | Record<string, unknown> {
  return state.kind === 'ok' && state.hasUnknownFields
    ? mergePreservedAgentConfigUnknownFields(nextConfig, state.raw)
    : nextConfig
}

export function redactSkillSyncErrorMessage(message: string, token?: string): string {
  const withoutSecrets = token !== undefined ? redactSecrets(message, [token]) : message
  return redactUrlCredentials(withoutSecrets).slice(0, 2000)
}

export function isSkillSourceDefinitionChanged(
  prev: SkillRepoSource,
  next: SkillRepoSource,
): boolean {
  return prev.url !== next.url || prev.ref !== next.ref || prev.subdir !== next.subdir
}

export function buildStaleSkillSyncResponse(
  sourceId: string,
  latest: AgentConfig,
): AgentConfigSkillSourceSyncResponse {
  return {
    sourceId,
    ok: false,
    rev: latest.rev,
    updatedAt: latest.updatedAt,
    changed: false,
    added: 0,
    updated: 0,
    removed: 0,
    total: 0,
    skillIds: [],
    error: 'Skill 仓库源已变更或已删除，已丢弃过期同步结果',
  }
}

export function buildSkillSyncSuccessResponse(input: {
  sourceId: string
  rev: number
  updatedAt: string
  changed: boolean
  commit: string
  syncedByDeviceId: string
  added: number
  updated: number
  removed: number
  skillIds: string[]
}): AgentConfigSkillSourceSyncResponse {
  return {
    sourceId: input.sourceId,
    ok: true,
    rev: input.rev,
    updatedAt: input.updatedAt,
    changed: input.changed,
    commit: input.commit,
    syncedByDeviceId: input.syncedByDeviceId,
    added: input.added,
    updated: input.updated,
    removed: input.removed,
    total: input.skillIds.length,
    skillIds: input.skillIds,
  }
}

export function buildSkillSyncFailureResponse(input: {
  sourceId: string
  rev: number
  updatedAt: string
  changed: boolean
  source: SkillRepoSource | undefined
  syncedByDeviceId?: string
  safeError: string
}): AgentConfigSkillSourceSyncResponse {
  return {
    sourceId: input.sourceId,
    ok: false,
    rev: input.rev,
    updatedAt: input.updatedAt,
    changed: input.changed,
    ...(input.source?.lastSync?.commit !== undefined ? { commit: input.source.lastSync.commit } : {}),
    ...(input.syncedByDeviceId !== undefined ? { syncedByDeviceId: input.syncedByDeviceId } : {}),
    added: 0,
    updated: 0,
    removed: 0,
    total: input.source?.lastSync?.skillIds.length ?? 0,
    skillIds: input.source?.lastSync?.skillIds ?? [],
    error: input.safeError,
  }
}

export function isSkillSourceDueForAutoSync(input: {
  source: SkillRepoSource
  nowMs: number
  lastAttemptMs: number
  failures: number
}): boolean {
  if (input.source.autoSyncIntervalMin === undefined) return false
  const parsedLastSync =
    input.source.lastSync?.syncedAt !== undefined ? Date.parse(input.source.lastSync.syncedAt) : 0
  const lastSyncedAt = Number.isFinite(parsedLastSync) ? parsedLastSync : 0
  const lastAt = Math.max(lastSyncedAt, input.lastAttemptMs)
  const baseIntervalMs = input.source.autoSyncIntervalMin * 60_000
  const maxBackoffMs = 24 * 60 * 60_000
  const intervalMs =
    input.failures > 0
      ? Math.min(baseIntervalMs * 2 ** Math.min(input.failures, 6), maxBackoffMs)
      : baseIntervalMs
  return lastAt <= 0 || input.nowMs - lastAt >= intervalMs
}

export function reconcileSkillSourcesOnPut(options: {
  prevSources: readonly SkillRepoSource[]
  nextSources: readonly SkillRepoSource[]
  sourceGenerations: Map<string, number>
  lastAttemptAtMs: Map<string, number>
  consecutiveFailures: Map<string, number>
  inFlightSyncs: ReadonlyMap<string, Promise<unknown>>
  cacheRoot: string
  isStillAbsent: (sourceId: string) => boolean
  logger: Logger
}): void {
  const nextSourcesById = new Map(options.nextSources.map(item => [item.id, item]))
  for (const prevSource of options.prevSources) {
    const nextSource = nextSourcesById.get(prevSource.id)
    if (nextSource !== undefined) {
      if (isSkillSourceDefinitionChanged(prevSource, nextSource)) {
        options.sourceGenerations.set(
          prevSource.id,
          (options.sourceGenerations.get(prevSource.id) ?? 0) + 1,
        )
      }
      continue
    }
    options.sourceGenerations.set(
      prevSource.id,
      (options.sourceGenerations.get(prevSource.id) ?? 0) + 1,
    )
    options.lastAttemptAtMs.delete(prevSource.id)
    options.consecutiveFailures.delete(prevSource.id)
    scheduleRemovedSkillSourceCacheCleanup({
      cacheRoot: options.cacheRoot,
      sourceId: prevSource.id,
      inFlight: options.inFlightSyncs.get(prevSource.id),
      isStillAbsent: () => options.isStillAbsent(prevSource.id),
      logger: options.logger,
    })
  }
}

export function scheduleRemovedSkillSourceCacheCleanup(options: {
  cacheRoot: string
  sourceId: string
  inFlight: Promise<unknown> | undefined
  isStillAbsent: () => boolean
  logger: Logger
}): void {
  const run = async (): Promise<void> => {
    if (options.inFlight !== undefined) {
      await options.inFlight.catch(() => undefined)
    }
    if (!options.isStillAbsent()) return
    const cacheDirs = new Set([
      join(options.cacheRoot, skillRepoCacheDirName(options.sourceId)),
      join(options.cacheRoot, safeName(options.sourceId)),
    ])
    for (const dir of cacheDirs) {
      await rm(dir, { recursive: true, force: true }).catch(error => {
        options.logger.warn(`cleanup skill repo cache ${options.sourceId} failed: ${String(error)}`)
      })
    }
  }
  void run()
}
