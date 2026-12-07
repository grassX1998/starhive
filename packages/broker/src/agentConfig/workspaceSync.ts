import { randomUUID } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  collectSecretRefs,
  collectSkillSourceSecretRefs,
  ENGINE_NAMES,
  MAX_AGENT_SKILL_FILE_BYTES,
  mergePreservedAgentConfigUnknownFields,
  mergeSkillRepoSyncResult,
  parseStoredAgentConfig,
  recordSkillRepoSyncError,
  resolveAgentConfig,
  syncLegacyModelFromProviders,
  validateAgentConfig,
  type AgentConfig,
  type AgentConfigDeviceStatus,
  type AgentConfigGetResponse,
  type AgentConfigPutRequest,
  type AgentConfigSecretDeleteResponse,
  type AgentConfigSecretPutResponse,
  type AgentConfigSecretStatus,
  type AgentConfigSkillFileUploadRequest,
  type AgentConfigSkillFileUploadResponse,
  type AgentConfigSkillSourceSyncResponse,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { safeName } from '../shared/naming.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { AgentConfigManager } from './manager.js'
import {
  skillRepoCacheDirName,
  syncSkillRepoFromGit,
  type GitSkillRepoSyncInput,
  type GitSkillRepoSyncOutput,
} from './skillRepoSync.js'

export const WORKSPACE_AGENT_CONFIG_KEY = 'agent.config'

const EMPTY_UPDATED_AT = '1970-01-01T00:00:00.000Z'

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

function collectConfigBlobSha256s(config: AgentConfig): string[] {
  const hashes = new Set<string>()
  const visitText = (text: unknown): void => {
    if (text !== null && typeof text === 'object' && 'blob' in text && typeof (text as { blob?: unknown }).blob === 'string') {
      hashes.add((text as { blob: string }).blob)
    }
  }
  visitText(config.instructions.text)
  for (const engine of ENGINE_NAMES) {
    visitText(config.instructions.byEngine?.[engine]?.append)
  }
  for (const skill of config.skills) {
    visitText(skill.body)
    for (const file of skill.files) {
      hashes.add(file.sha256)
    }
  }
  for (const agent of config.agents) {
    visitText(agent.prompt)
  }
  visitText(config.opencode?.omoSlim?.orchestratorAppend)
  for (const deviceMap of Object.values(config.deviceOverrides)) {
    for (const override of Object.values(deviceMap)) {
      if (override.fields === undefined) continue
      visitText(override.fields.text)
      visitText(override.fields.body)
      visitText(override.fields.prompt)
      if (Array.isArray(override.fields.files)) {
        for (const file of override.fields.files) {
          if (
            file !== null &&
            typeof file === 'object' &&
            'sha256' in file &&
            typeof (file as { sha256?: unknown }).sha256 === 'string'
          ) {
            hashes.add((file as { sha256: string }).sha256)
          }
        }
      }
    }
  }
  return [...hashes]
}

export interface WorkspaceAgentConfigServiceOptions {
  workspace: WorkspaceRuntime
  agentConfigManager: AgentConfigManager | null
  /** Git Skill 仓库本地浅克隆缓存目录（默认 `<root>/state/skill-repos`）。 */
  skillRepoCacheRoot?: string
  /** 可选注入：自定义 Git Skill 同步执行器（测试用）。 */
  syncSkillRepo?: (input: GitSkillRepoSyncInput) => Promise<GitSkillRepoSyncOutput>
  /** 自动同步轮询检查周期（毫秒，默认 60s）。 */
  autoSyncPollMs?: number
  logger?: Logger
  now?: () => Date
}

/**
 * Zero-Hub AgentConfig 与加密密钥同步服务：
 * - 将 `AgentConfig` 存放在 Workspace NS2 `agent.config`（Skill 附件与大文本复用内容寻址 `WorkspaceBlobStore`）；
 * - 将全部密钥以 `secret:<id>` 写入 NS2 单向密封信封（X25519 + AES-256-GCM 按设备封装）；
 * - 严格门控管理角色：只有 `root` / `trusted` 节点可执行任何修改，普通工作节点（`untrusted`）仅可读与自动应用；
 * - 节点收到 NS2 变更后自动本地解封并渲染隔离配置目录，完全脱离中心 Hub 推送。
 */
export class WorkspaceAgentConfigService {
  private readonly workspace: WorkspaceRuntime
  private readonly manager: AgentConfigManager | null
  private readonly skillRepoCacheRoot: string
  private readonly syncSkillRepo: (input: GitSkillRepoSyncInput) => Promise<GitSkillRepoSyncOutput>
  private readonly autoSyncPollMs: number
  private readonly logger: Logger
  private readonly now: () => Date
  private readonly inFlightSyncs = new Map<string, Promise<AgentConfigSkillSourceSyncResponse>>()
  private readonly lastAttemptAtMs = new Map<string, number>()
  private readonly consecutiveFailures = new Map<string, number>()
  private autoSyncTimer: ReturnType<typeof setInterval> | null = null
  private lastAppliedHash = ''

  constructor(options: WorkspaceAgentConfigServiceOptions) {
    this.workspace = options.workspace
    this.manager = options.agentConfigManager
    this.skillRepoCacheRoot =
      options.skillRepoCacheRoot ?? join(tmpdir(), `starhive-skill-repos-${options.workspace.deviceId}`)
    this.syncSkillRepo = options.syncSkillRepo ?? syncSkillRepoFromGit
    this.autoSyncPollMs = Math.max(1000, options.autoSyncPollMs ?? 60_000)
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
  }

  private assertCanWrite(): void {
    if (!this.workspace.isTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点非管理角色（untrusted），仅 Root / Trusted 管理节点有权限修改 Agent 配置与密钥',
      )
    }
  }

  private readStoredConfigState():
    | { kind: 'empty'; config: AgentConfig }
    | { kind: 'ok'; config: AgentConfig; raw: unknown; hasUnknownFields: boolean }
    | { kind: 'incompatible'; error: string } {
    const raw = this.workspace.getConfig<unknown>(WORKSPACE_AGENT_CONFIG_KEY)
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

  private incompatibleConfigError(detail: string): BrokerRequestError {
    return new BrokerRequestError(
      'PROTOCOL_UNSUPPORTED',
      `当前节点版本过旧，无法解析工作区中的 Agent 配置（${detail}），已阻断写入以防覆盖，请先升级本节点`,
    )
  }

  getConfig(): AgentConfig {
    const state = this.readStoredConfigState()
    if (state.kind === 'incompatible') {
      throw this.incompatibleConfigError(state.error)
    }
    return state.config
  }

  getSecrets(): Record<string, AgentConfigSecretStatus> {
    const config = this.getConfig()
    const ids = new Set<string>()
    for (const key of this.workspace.store.listActiveNs2Keys()) {
      if (key.startsWith('secret:')) ids.add(key.slice('secret:'.length))
    }
    for (const ref of collectSecretRefs(resolveAgentConfig(config, '__global__'))) ids.add(ref)
    for (const ref of collectSkillSourceSecretRefs(config)) ids.add(ref)
    for (const deviceId of Object.keys(config.deviceOverrides)) {
      for (const ref of collectSecretRefs(resolveAgentConfig(config, deviceId))) ids.add(ref)
    }
    const result: Record<string, AgentConfigSecretStatus> = {}
    for (const id of [...ids].sort()) {
      const entry = this.workspace.store.getNs2Entry(`secret:${id}`)
      const set = entry !== undefined && !entry.data.deleted
      result[id] = {
        set,
        ...(set && entry.data.hlc.pt > 0 ? { updatedAt: new Date(entry.data.hlc.pt).toISOString() } : {}),
      }
    }
    return result
  }

  getDeviceStatuses(): Record<string, AgentConfigDeviceStatus> {
    const result: Record<string, AgentConfigDeviceStatus> = {}
    const localRev = this.manager?.currentRev() ?? null
    for (const member of this.workspace.listMembers()) {
      if (member.revoked) continue
      result[member.deviceId] =
        member.deviceId === this.workspace.deviceId && localRev !== null && localRev > 0
          ? { appliedRev: localRev }
          : {}
    }
    return result
  }

  getResponse(): AgentConfigGetResponse {
    return {
      config: this.getConfig(),
      secrets: this.getSecrets(),
      devices: this.getDeviceStatuses(),
    }
  }

  async put(
    req: AgentConfigPutRequest,
  ): Promise<
    | { ok: true; rev: number; updatedAt: string }
    | { ok: false; conflict: true; rev: number }
  > {
    this.assertCanWrite()
    const state = this.readStoredConfigState()
    if (state.kind === 'incompatible') {
      throw this.incompatibleConfigError(state.error)
    }
    const current = state.config
    if (req.rev !== current.rev) {
      return { ok: false, conflict: true, rev: current.rev }
    }
    const normalized = syncLegacyModelFromProviders(req.config)
    const nextRev = current.rev + 1
    const updatedAt = this.now().toISOString()
    const nextConfig: AgentConfig = {
      ...normalized,
      rev: nextRev,
      updatedAt,
    }
    const validation = validateAgentConfig(nextConfig)
    if (!validation.ok) {
      const msg = validation.errors.map(e => `${e.path}: ${e.message}`).join('；')
      throw new BrokerRequestError('BAD_REQUEST', msg || 'invalid agent config')
    }

    const blobSha256s = collectConfigBlobSha256s(nextConfig)
    const blobs: Buffer[] = []
    for (const sha of blobSha256s) {
      const buf = this.workspace.store.blobs.get(sha)
      if (buf === undefined) {
        throw new BrokerRequestError('BAD_REQUEST', `missing skill/text blob: ${sha}`)
      }
      blobs.push(buf)
    }

    const persistedValue =
      state.kind === 'ok' && state.hasUnknownFields
        ? mergePreservedAgentConfigUnknownFields(nextConfig, state.raw)
        : nextConfig
    const { delta } = this.workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, persistedValue, blobs)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace agentConfig local apply failed: ${String(error)}`)
    })

    const nextSourceIds = new Set((nextConfig.skillSources ?? []).map(item => item.id))
    for (const prevSource of current.skillSources ?? []) {
      if (nextSourceIds.has(prevSource.id)) continue
      this.lastAttemptAtMs.delete(prevSource.id)
      this.consecutiveFailures.delete(prevSource.id)
      const cacheDirs = new Set([
        join(this.skillRepoCacheRoot, skillRepoCacheDirName(prevSource.id)),
        join(this.skillRepoCacheRoot, safeName(prevSource.id)),
      ])
      for (const dir of cacheDirs) {
        void rm(dir, { recursive: true, force: true }).catch(error => {
          this.logger.warn(`cleanup skill repo cache ${prevSource.id} failed: ${String(error)}`)
        })
      }
    }

    return { ok: true, rev: nextRev, updatedAt }
  }

  async setSecret(secretId: string, value: string): Promise<AgentConfigSecretPutResponse> {
    this.assertCanWrite()
    const cleanId = secretId.trim()
    if (cleanId === '') throw new BrokerRequestError('BAD_REQUEST', 'secretId is required')
    const { delta } = this.workspace.store.putSecret(cleanId, value)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace secret local apply failed: ${String(error)}`)
    })
    return { set: true, updatedAt: this.now().toISOString() }
  }

  async deleteSecret(secretId: string): Promise<AgentConfigSecretDeleteResponse> {
    this.assertCanWrite()
    const key = secretId.startsWith('secret:') ? secretId : `secret:${secretId}`
    const { delta } = this.workspace.store.deleteConfig(key)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace secret delete local apply failed: ${String(error)}`)
    })
    return { set: false }
  }

  uploadSkillFile(
    _skillId: string,
    body: AgentConfigSkillFileUploadRequest,
  ): AgentConfigSkillFileUploadResponse {
    this.assertCanWrite()
    const buf = Buffer.from(body.dataBase64, 'base64')
    if (buf.byteLength > MAX_AGENT_SKILL_FILE_BYTES) {
      throw new BrokerRequestError('BAD_REQUEST', 'skill attachment exceeds size limit')
    }
    const ref = this.workspace.store.blobs.put(buf)
    return {
      file: {
        path: body.relativePath,
        sha256: ref.sha256,
        size: ref.size,
        executable: body.executable === true,
      },
    }
  }

  /** 按当前 Workspace NS2 状态自动在本机解封密钥并渲染隔离 Agent 配置目录。 */
  async applyLocal(): Promise<void> {
    if (this.manager === null) return
    const state = this.readStoredConfigState()
    if (state.kind === 'incompatible') {
      this.logger.warn(
        `workspace agentConfig schema incompatible with current node (${state.error}); skipping local apply until upgraded`,
      )
      return
    }
    const config = state.config
    if (config.rev <= 0) return

    const effective = resolveAgentConfig(config, this.workspace.deviceId)
    const secrets: Record<string, string> = {}
    for (const secretId of collectSecretRefs(effective)) {
      const plain = this.workspace.store.readSecret(secretId)
      if (plain !== undefined) secrets[secretId] = plain
    }

    const digest = `${config.rev}:${Object.keys(secrets).sort().join(',')}:${this.workspace.store.getNs2BucketDigests().secret}`
    if (digest === this.lastAppliedHash) return

    await this.manager.apply({ deliveryId: randomUUID(), config: effective, secrets })
    this.lastAppliedHash = digest
  }

  /** 启动 Skill 仓库源定时轮询（仅 Root/Trusted 节点执行，unref 避免阻断进程退出）。 */
  startAutoSync(): void {
    if (this.autoSyncTimer !== null) return
    this.autoSyncTimer = setInterval(() => {
      void this.pollDueSkillSources()
    }, this.autoSyncPollMs)
    this.autoSyncTimer.unref()
  }

  stopAutoSync(): void {
    if (this.autoSyncTimer !== null) {
      clearInterval(this.autoSyncTimer)
      this.autoSyncTimer = null
    }
  }

  /** 定时检查到期的 Skill 仓库源（供内部轮询与单测直接驱动）。 */
  async pollDueSkillSources(): Promise<void> {
    if (!this.workspace.isTrusted) return
    const state = this.readStoredConfigState()
    if (state.kind === 'incompatible') {
      this.logger.warn(
        `workspace agentConfig schema incompatible with current node (${state.error}); skipping skill source auto-sync`,
      )
      return
    }
    const config = state.config
    const nowMs = this.now().getTime()
    const MAX_BACKOFF_MS = 24 * 60 * 60_000
    for (const source of config.skillSources ?? []) {
      if (source.autoSyncIntervalMin === undefined) continue
      if (this.inFlightSyncs.has(source.id)) continue
      const parsedLastSync =
        source.lastSync?.syncedAt !== undefined ? Date.parse(source.lastSync.syncedAt) : 0
      const lastSyncedAt = Number.isFinite(parsedLastSync) ? parsedLastSync : 0
      const lastAt = Math.max(lastSyncedAt, this.lastAttemptAtMs.get(source.id) ?? 0)
      const baseIntervalMs = source.autoSyncIntervalMin * 60_000
      const failures = this.consecutiveFailures.get(source.id) ?? 0
      const intervalMs =
        failures > 0
          ? Math.min(baseIntervalMs * 2 ** Math.min(failures, 6), MAX_BACKOFF_MS)
          : baseIntervalMs
      if (lastAt > 0 && nowMs - lastAt < intervalMs) continue
      await this.syncSkillSource(source.id).catch(error => {
        this.logger.warn(`auto sync skill source ${source.id} failed: ${String(error)}`)
      })
    }
  }

  /** 手动或定时同步指定 Git Skill 仓库源，同 sourceId 并发请求共享一次执行。 */
  syncSkillSource(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    this.assertCanWrite()
    const existing = this.inFlightSyncs.get(sourceId)
    if (existing !== undefined) return existing
    const task = this.doSyncSkillSource(sourceId).finally(() => {
      if (this.inFlightSyncs.get(sourceId) === task) {
        this.inFlightSyncs.delete(sourceId)
      }
    })
    this.inFlightSyncs.set(sourceId, task)
    return task
  }

  private async commitConfigUpdate(nextConfig: AgentConfig): Promise<{ rev: number; updatedAt: string }> {
    const state = this.readStoredConfigState()
    if (state.kind === 'incompatible') {
      throw this.incompatibleConfigError(state.error)
    }
    const normalized = syncLegacyModelFromProviders(nextConfig)
    const validation = validateAgentConfig(normalized)
    if (!validation.ok) {
      const msg = validation.errors.map(e => `${e.path}: ${e.message}`).join('；')
      throw new BrokerRequestError('BAD_REQUEST', msg || 'invalid agent config')
    }
    const blobSha256s = collectConfigBlobSha256s(normalized)
    const blobs: Buffer[] = []
    for (const sha of blobSha256s) {
      const buf = this.workspace.store.blobs.get(sha)
      if (buf === undefined) {
        throw new BrokerRequestError('BAD_REQUEST', `missing skill/text blob: ${sha}`)
      }
      blobs.push(buf)
    }
    const persistedValue =
      state.kind === 'ok' && state.hasUnknownFields
        ? mergePreservedAgentConfigUnknownFields(normalized, state.raw)
        : normalized
    const { delta } = this.workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, persistedValue, blobs)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace agentConfig local apply failed: ${String(error)}`)
    })
    return { rev: normalized.rev, updatedAt: normalized.updatedAt }
  }

  private async doSyncSkillSource(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    const initial = this.getConfig()
    const source = (initial.skillSources ?? []).find(item => item.id === sourceId)
    if (source === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到 Skill 仓库源：${sourceId}`)
    }
    const token =
      source.auth?.type === 'token'
        ? this.workspace.store.readSecret(source.auth.secret.secretId)
        : undefined
    const attemptDate = this.now()
    const syncedAt = attemptDate.toISOString()
    this.lastAttemptAtMs.set(sourceId, attemptDate.getTime())

    try {
      const fetched = await this.syncSkillRepo({
        cacheRoot: this.skillRepoCacheRoot,
        source,
        ...(token !== undefined ? { token } : {}),
        logger: this.logger,
      })
      // 读取最新配置并先完成合并与 schema 校验，仅在校验通过且确实有变更时再落盘 blobs。
      const latest = this.getConfig()
      const merged = mergeSkillRepoSyncResult(latest, sourceId, fetched.skills, {
        commit: fetched.commit,
        syncedAt,
      })
      if (!merged.ok) {
        this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
        return await this.persistSyncFailure(latest, sourceId, merged.error, syncedAt)
      }
      if (!merged.changed) {
        this.consecutiveFailures.delete(sourceId)
        return {
          sourceId,
          ok: true,
          rev: latest.rev,
          updatedAt: latest.updatedAt,
          changed: false,
          commit: fetched.commit,
          added: merged.added,
          updated: merged.updated,
          removed: merged.removed,
          total: merged.skillIds.length,
          skillIds: merged.skillIds,
        }
      }
      const nextRev = latest.rev + 1
      const candidate = syncLegacyModelFromProviders({
        ...merged.nextConfig,
        rev: nextRev,
        updatedAt: syncedAt,
      })
      const validation = validateAgentConfig(candidate)
      if (!validation.ok) {
        const msg = validation.errors.map(e => `${e.path}: ${e.message}`).join('；')
        throw new BrokerRequestError('BAD_REQUEST', msg || 'invalid agent config')
      }
      const referencedBlobs = new Set(collectConfigBlobSha256s(candidate))
      for (const [sha256, bytes] of fetched.blobs) {
        if (!referencedBlobs.has(sha256)) continue
        if (!this.workspace.store.blobs.has(sha256)) {
          this.workspace.store.blobs.putVerified(sha256, bytes)
        }
      }
      const committed = await this.commitConfigUpdate(candidate)
      this.consecutiveFailures.delete(sourceId)
      return {
        sourceId,
        ok: true,
        rev: committed.rev,
        updatedAt: committed.updatedAt,
        changed: true,
        commit: fetched.commit,
        added: merged.added,
        updated: merged.updated,
        removed: merged.removed,
        total: merged.skillIds.length,
        skillIds: merged.skillIds,
      }
    } catch (error) {
      this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
      const latest = this.getConfig()
      const message = error instanceof Error ? error.message : String(error)
      return await this.persistSyncFailure(latest, sourceId, message, syncedAt)
    }
  }

  private async persistSyncFailure(
    latest: AgentConfig,
    sourceId: string,
    errorMessage: string,
    syncedAt: string,
  ): Promise<AgentConfigSkillSourceSyncResponse> {
    const recorded = recordSkillRepoSyncError(latest, sourceId, errorMessage, syncedAt)
    let rev = latest.rev
    let updatedAt = latest.updatedAt
    if (recorded.changed) {
      const committed = await this.commitConfigUpdate({
        ...recorded.nextConfig,
        rev: latest.rev + 1,
        updatedAt: syncedAt,
      })
      rev = committed.rev
      updatedAt = committed.updatedAt
    }
    const source = (recorded.nextConfig.skillSources ?? []).find(item => item.id === sourceId)
    return {
      sourceId,
      ok: false,
      rev,
      updatedAt,
      changed: recorded.changed,
      ...(source?.lastSync?.commit !== undefined ? { commit: source.lastSync.commit } : {}),
      added: 0,
      updated: 0,
      removed: 0,
      total: source?.lastSync?.skillIds.length ?? 0,
      skillIds: source?.lastSync?.skillIds ?? [],
      error: errorMessage.slice(0, 2000),
    }
  }
}
