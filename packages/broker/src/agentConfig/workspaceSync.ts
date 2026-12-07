import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  collectAllAgentConfigSecretRefs,
  collectSecretRefs,
  MAX_AGENT_SKILL_FILE_BYTES,
  mergeSkillRepoSyncResult,
  recordSkillRepoSyncError,
  resolveAgentConfig,
  syncLegacyModelFromProviders,
  validateAgentConfig,
  type AgentConfig,
  type AgentConfigDeviceStatus,
  type AgentConfigFetchSkillBlobBody,
  type AgentConfigFetchSkillSourceBody,
  type AgentConfigFetchSkillSourceResponse,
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
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { AgentConfigManager } from './manager.js'
import {
  syncSkillRepoFromGit,
  type GitSkillRepoSyncInput,
  type GitSkillRepoSyncOutput,
} from './skillRepoSync.js'
import {
  buildReadOnlyFetchSource,
  collectConfigBlobSha256s,
  executeRemoteSkillSourceSync,
  shouldRunScheduledSkillSync,
  SkillFetchSessionStore,
  type SkillSourcePeerTransport,
} from './skillSyncRemote.js'

import {
  buildSkillSyncFailureResponse,
  buildSkillSyncSuccessResponse,
  buildStaleSkillSyncResponse,
  emptyWorkspaceAgentConfig,
  incompatibleWorkspaceAgentConfigError,
  isSkillSourceDueForAutoSync,
  preparePersistedWorkspaceAgentConfig,
  readStoredWorkspaceAgentConfig,
  reconcileSkillSourcesOnPut,
  redactSkillSyncErrorMessage,
  REMOTE_PRECONDITION_ERROR_CODES,
  type WorkspaceAgentConfigServiceOptions,
} from './workspaceSyncHelpers.js'

export { emptyWorkspaceAgentConfig, type WorkspaceAgentConfigServiceOptions }

export const WORKSPACE_AGENT_CONFIG_KEY = 'agent.config'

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
  private readonly onApplied: (() => void) | undefined
  private readonly skillRepoCacheRoot: string
  private readonly syncSkillRepo: (input: GitSkillRepoSyncInput) => Promise<GitSkillRepoSyncOutput>
  private readonly getPeerTransport: () => SkillSourcePeerTransport | null
  private readonly fetchSessions: SkillFetchSessionStore
  private readonly autoSyncPollMs: number
  private readonly logger: Logger
  private readonly now: () => Date
  private readonly inFlightSyncs = new Map<string, Promise<AgentConfigSkillSourceSyncResponse>>()
  private readonly sourceGenerations = new Map<string, number>()
  private readonly lastAttemptAtMs = new Map<string, number>()
  private readonly consecutiveFailures = new Map<string, number>()
  private applyChain: Promise<void> = Promise.resolve()
  private autoSyncTimer: ReturnType<typeof setInterval> | null = null
  private lastAppliedHash = ''

  constructor(options: WorkspaceAgentConfigServiceOptions) {
    this.workspace = options.workspace
    this.manager = options.agentConfigManager
    this.onApplied = options.onApplied
    this.skillRepoCacheRoot =
      options.skillRepoCacheRoot ?? join(tmpdir(), `starhive-skill-repos-${options.workspace.deviceId}`)
    this.syncSkillRepo = options.syncSkillRepo ?? syncSkillRepoFromGit
    this.getPeerTransport = options.getPeerTransport ?? (() => null)
    this.autoSyncPollMs = Math.max(1000, options.autoSyncPollMs ?? 60_000)
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
    this.fetchSessions = new SkillFetchSessionStore({ now: () => this.now().getTime() })
  }

  canWrite(): boolean {
    return this.workspace.isTrusted
  }

  get deviceId(): string {
    return this.workspace.deviceId
  }

  private assertCanWrite(): void {
    if (!this.workspace.isTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点非管理角色（untrusted），仅 Root / Trusted 管理节点有权限修改 Agent 配置与密钥',
      )
    }
  }

  private readStoredConfigState() {
    return readStoredWorkspaceAgentConfig(this.workspace.getConfig<unknown>(WORKSPACE_AGENT_CONFIG_KEY))
  }

  private incompatibleConfigError(detail: string): BrokerRequestError {
    return incompatibleWorkspaceAgentConfigError(detail)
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
    const ids = new Set<string>(collectAllAgentConfigSecretRefs(config))
    for (const key of this.workspace.store.listActiveNs2Keys()) {
      if (key.startsWith('secret:')) ids.add(key.slice('secret:'.length))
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
    const peerTransport = this.getPeerTransport()
    const ns4 = this.workspace.store.getSnapshot().ns4
    for (const member of this.workspace.listMembers()) {
      if (member.revoked) continue
      const isSelf = member.deviceId === this.workspace.deviceId
      let supportsV8: boolean | undefined
      if (isSelf) {
        supportsV8 = true
      } else if (peerTransport !== null && peerTransport.isOnline(member.deviceId)) {
        supportsV8 = peerTransport.hasFeature(member.deviceId, 'agentConfig.v8')
      } else {
        const features = ns4[member.deviceId]?.data.features
        if (features !== undefined) {
          supportsV8 = features.includes('agentConfig.v8')
        }
      }
      result[member.deviceId] = {
        ...(isSelf && localRev !== null && localRev > 0 ? { appliedRev: localRev } : {}),
        ...(supportsV8 !== undefined ? { supportsV6: supportsV8, supportsV8 } : {}),
      }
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

    const persistedValue = preparePersistedWorkspaceAgentConfig(nextConfig, state)
    const { delta } = this.workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, persistedValue, blobs)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace agentConfig local apply failed: ${String(error)}`)
    })

    reconcileSkillSourcesOnPut({
      prevSources: current.skillSources ?? [],
      nextSources: nextConfig.skillSources ?? [],
      sourceGenerations: this.sourceGenerations,
      lastAttemptAtMs: this.lastAttemptAtMs,
      consecutiveFailures: this.consecutiveFailures,
      inFlightSyncs: this.inFlightSyncs,
      cacheRoot: this.skillRepoCacheRoot,
      isStillAbsent: id => !(this.getConfig().skillSources ?? []).some(s => s.id === id),
      logger: this.logger,
    })

    return { ok: true, rev: nextRev, updatedAt }
  }

  /** 由领域编排服务原子更新 AgentConfig（校验、落盘 NS2、广播 Delta 并触发本机渲染）。 */
  async updateConfigAtomically(
    updater: (current: AgentConfig, updatedAt: string) => AgentConfig,
  ): Promise<{ rev: number; updatedAt: string; config: AgentConfig }> {
    this.assertCanWrite()
    const current = this.getConfig()
    const updatedAt = this.now().toISOString()
    const nextConfig = updater(current, updatedAt)
    const committed = await this.commitConfigUpdate(nextConfig)
    return { ...committed, config: nextConfig }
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

  /** 按当前 Workspace NS2 状态自动在本机解封密钥并渲染隔离 Agent 配置目录（串行化防竞态）。 */
  async applyLocal(): Promise<void> {
    if (this.manager === null) return
    const run = (): Promise<void> => this.runApplyLocalOnce()
    const next = this.applyChain.then(run, run)
    this.applyChain = next.then(() => undefined, () => undefined)
    return next
  }

  private async runApplyLocalOnce(): Promise<void> {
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

    const applied = await this.manager.apply({ deliveryId: randomUUID(), config: effective, secrets })
    if (!applied.ok) {
      this.logger.warn(`workspace agentConfig local apply failed: ${applied.error.message}`)
      return
    }
    this.lastAppliedHash = digest
    this.onApplied?.()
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

  /** 定时检查到期的 Skill 仓库源（供内部轮询与单测直接驱动；按确定性选主避免多节点重复拉取）。 */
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
    const onlinePeerIds = this.getPeerTransport()?.listOnlinePeerIds() ?? []
    for (const source of config.skillSources ?? []) {
      if (source.autoSyncIntervalMin === undefined) continue
      if (this.inFlightSyncs.has(source.id)) continue
      const shouldRun = shouldRunScheduledSkillSync({
        selfDeviceId: this.workspace.deviceId,
        getRoleOf: id => this.workspace.getRoleOf(id),
        isRevoked: id => this.workspace.isRevoked(id),
        onlinePeerIds,
        ...(source.syncDeviceId !== undefined ? { syncDeviceId: source.syncDeviceId } : {}),
      })
      if (!shouldRun) continue
      if (
        !isSkillSourceDueForAutoSync({
          source,
          nowMs,
          lastAttemptMs: this.lastAttemptAtMs.get(source.id) ?? 0,
          failures: this.consecutiveFailures.get(source.id) ?? 0,
        })
      ) {
        continue
      }
      await this.syncSkillSource(source.id).catch(error => {
        this.logger.warn(`auto sync skill source ${source.id} failed: ${String(error)}`)
      })
    }
  }

  /** 两段式代理拉取目标端（可由 untrusted 节点执行只读 Git 拉取并回传扫描结果与内容寻址 blobs）。 */
  async fetchSkillSourceReadOnly(
    body: AgentConfigFetchSkillSourceBody,
  ): Promise<AgentConfigFetchSkillSourceResponse> {
    const fetched = await this.syncSkillRepo({
      cacheRoot: this.skillRepoCacheRoot,
      source: buildReadOnlyFetchSource(body),
      ...(body.token !== undefined ? { token: body.token } : {}),
      logger: this.logger,
    })
    return this.fetchSessions.packResponse(fetched)
  }

  /** 分块读取两段式代理拉取暂存的大体积 blob。 */
  fetchSkillBlob(body: AgentConfigFetchSkillBlobBody): {
    data: string
    eof: boolean
    totalSize: number
  } {
    return this.fetchSessions.readChunk(body)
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
    const persistedValue = preparePersistedWorkspaceAgentConfig(normalized, state)
    const { delta } = this.workspace.store.putConfig(WORKSPACE_AGENT_CONFIG_KEY, persistedValue, blobs)
    await this.workspace.syncEngine.broadcastLocalDelta(delta)
    await this.applyLocal().catch(error => {
      this.logger.warn(`workspace agentConfig local apply failed: ${String(error)}`)
    })
    return { rev: normalized.rev, updatedAt: normalized.updatedAt }
  }

  private isStaleSkillSync(sourceId: string, startGen: number, latest: AgentConfig): boolean {
    if ((this.sourceGenerations.get(sourceId) ?? 0) !== startGen) return true
    return !(latest.skillSources ?? []).some(item => item.id === sourceId)
  }

  private async doSyncSkillSource(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse> {
    const startGen = this.sourceGenerations.get(sourceId) ?? 0
    const initial = this.getConfig()
    const source = (initial.skillSources ?? []).find(item => item.id === sourceId)
    if (source === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `未找到 Skill 仓库源：${sourceId}`)
    }
    const token =
      source.auth?.type === 'token'
        ? this.workspace.store.readSecret(source.auth.secret.secretId)
        : undefined
    const targetDeviceId = source.syncDeviceId
    const isRemote = targetDeviceId !== undefined && targetDeviceId !== this.workspace.deviceId
    const executedByDeviceId = isRemote ? targetDeviceId : this.workspace.deviceId
    const attemptDate = this.now()
    const syncedAt = attemptDate.toISOString()
    this.lastAttemptAtMs.set(sourceId, attemptDate.getTime())

    let fetched: GitSkillRepoSyncOutput
    if (isRemote) {
      try {
        // 跨节点前置校验（离线/已吊销/未升级 v6）直接抛错，严禁回退本地节点。
        const outcome = await executeRemoteSkillSourceSync({
          workspace: this.workspace,
          peerTransport: this.getPeerTransport(),
          source,
          targetDeviceId,
          ...(token !== undefined ? { token } : {}),
        })
        if (outcome.kind === 'delegated') {
          const latest = this.getConfig()
          if (this.isStaleSkillSync(sourceId, startGen, latest)) {
            return buildStaleSkillSyncResponse(sourceId, latest)
          }
          if (outcome.response.ok) this.consecutiveFailures.delete(sourceId)
          else this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
          return outcome.response
        }
        fetched = outcome.fetched
      } catch (error) {
        if (error instanceof BrokerRequestError && REMOTE_PRECONDITION_ERROR_CODES.has(error.code)) {
          throw error
        }
        const latest = this.getConfig()
        if (this.isStaleSkillSync(sourceId, startGen, latest)) {
          return buildStaleSkillSyncResponse(sourceId, latest)
        }
        this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
        const message = redactSkillSyncErrorMessage(error instanceof Error ? error.message : String(error), token)
        return await this.persistSyncFailure(latest, sourceId, message, syncedAt, executedByDeviceId)
      }
    } else {
      try {
        fetched = await this.syncSkillRepo({
          cacheRoot: this.skillRepoCacheRoot,
          source,
          ...(token !== undefined ? { token } : {}),
          logger: this.logger,
        })
      } catch (error) {
        const latest = this.getConfig()
        if (this.isStaleSkillSync(sourceId, startGen, latest)) {
          return buildStaleSkillSyncResponse(sourceId, latest)
        }
        this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
        const message = redactSkillSyncErrorMessage(error instanceof Error ? error.message : String(error), token)
        return await this.persistSyncFailure(latest, sourceId, message, syncedAt, executedByDeviceId)
      }
    }

    try {
      // 读取最新配置并先完成合并与 schema 校验，仅在校验通过且确实有变更时再落盘 blobs。
      const latest = this.getConfig()
      if (this.isStaleSkillSync(sourceId, startGen, latest)) {
        return buildStaleSkillSyncResponse(sourceId, latest)
      }
      const merged = mergeSkillRepoSyncResult(latest, sourceId, fetched.skills, {
        commit: fetched.commit,
        syncedAt,
        syncedByDeviceId: executedByDeviceId,
      })
      if (!merged.ok) {
        this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
        return await this.persistSyncFailure(
          latest,
          sourceId,
          redactSkillSyncErrorMessage(merged.error, token),
          syncedAt,
          executedByDeviceId,
        )
      }
      if (!merged.changed) {
        this.consecutiveFailures.delete(sourceId)
        return buildSkillSyncSuccessResponse({
          sourceId,
          rev: latest.rev,
          updatedAt: latest.updatedAt,
          changed: false,
          commit: fetched.commit,
          syncedByDeviceId: executedByDeviceId,
          added: merged.added,
          updated: merged.updated,
          removed: merged.removed,
          skillIds: merged.skillIds,
        })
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
      return buildSkillSyncSuccessResponse({
        sourceId,
        rev: committed.rev,
        updatedAt: committed.updatedAt,
        changed: true,
        commit: fetched.commit,
        syncedByDeviceId: executedByDeviceId,
        added: merged.added,
        updated: merged.updated,
        removed: merged.removed,
        skillIds: merged.skillIds,
      })
    } catch (error) {
      const latest = this.getConfig()
      if (this.isStaleSkillSync(sourceId, startGen, latest)) {
        return buildStaleSkillSyncResponse(sourceId, latest)
      }
      this.consecutiveFailures.set(sourceId, (this.consecutiveFailures.get(sourceId) ?? 0) + 1)
      const message = redactSkillSyncErrorMessage(error instanceof Error ? error.message : String(error), token)
      return await this.persistSyncFailure(latest, sourceId, message, syncedAt, executedByDeviceId)
    }
  }

  private async persistSyncFailure(
    latest: AgentConfig,
    sourceId: string,
    errorMessage: string,
    syncedAt: string,
    syncedByDeviceId?: string,
  ): Promise<AgentConfigSkillSourceSyncResponse> {
    const safeError = redactSkillSyncErrorMessage(errorMessage)
    const recorded = recordSkillRepoSyncError(latest, sourceId, safeError, syncedAt, syncedByDeviceId)
    let rev = latest.rev
    let updatedAt = latest.updatedAt
    if (recorded.changed) {
      const committed = await this.commitConfigUpdate({ ...recorded.nextConfig, rev: latest.rev + 1, updatedAt: syncedAt })
      rev = committed.rev
      updatedAt = committed.updatedAt
    }
    const source = (recorded.nextConfig.skillSources ?? []).find(item => item.id === sourceId)
    return buildSkillSyncFailureResponse({
      sourceId,
      rev,
      updatedAt,
      changed: recorded.changed,
      source,
      ...(syncedByDeviceId !== undefined ? { syncedByDeviceId } : {}),
      safeError,
    })
  }
}
