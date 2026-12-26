import {
  DEFAULT_ENGINE_INSTALL_POLICY,
  ENGINE_NAMES,
  engineInstallPolicySchema,
  engineStatusOf,
  getEngineLockEntry,
  isEnginePlatform,
  isManagedEngine,
  isSystemEngine,
  isSystemEngineEnabled,
  normalizePlatform,
  resolveAgentConfig,
  resolveEngineAutoUpdateDistTag,
  type AgentConfig,
  type AgentConfigSystemEngineUpdateItem,
  type AgentConfigSystemEngineUpdateResponse,
  type DeviceEnginesResponse,
  type EngineEnsureResponse,
  type EngineInstallPolicy,
  type EngineLockEntry,
  type EngineName,
  type EngineNpmDistTag,
  type EnginePlatform,
  type EnginePolicyUpdateResponse,
  type EngineStatusMap,
  type EngineSystemUpdateResponse,
  type EngineVersionTargetMap,
  type EngineVersionsCheckResponse,
  type EngineVersionsPutRequest,
  type EngineVersionsPutResponse,
} from '@starhive/protocol'
import type { PeerRouter } from '@starhive/web-server'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { createEngineRegistry, type EngineRegistryService } from './registry.js'

/** Zero-Hub Workspace NS2 中按设备持久化引擎安装策略的配置键前缀。 */
export const DEVICE_ENGINE_POLICY_PREFIX = 'device.enginePolicy.'

export function deviceEnginePolicyConfigKey(deviceId: string): string {
  return `${DEVICE_ENGINE_POLICY_PREFIX}${deviceId}`
}

function missingEngines(): EngineStatusMap {
  return {
    claude: { status: 'missing' },
    codex: { status: 'missing' },
    opencode: { status: 'missing' },
    agy: { status: 'missing' },
    dsh: { status: 'missing' },
    omo: { status: 'missing' },
  }
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message.trim()
  return String(error)
}

export interface AgentConfigStoreAdapter {
  getConfig(): AgentConfig
  updateConfigAtomically(
    updater: (current: AgentConfig, updatedAt: string) => AgentConfig,
  ): Promise<{ rev: number; updatedAt: string; config: AgentConfig }>
}

export interface ZeroHubEngineOrchestratorOptions {
  workspace: WorkspaceRuntime
  router: PeerRouter
  agentConfig?: AgentConfigStoreAdapter | null
  registry?: EngineRegistryService
  getProxyUrl?: () => string | undefined
  logger?: Logger
}

/**
 * Zero-Hub 统一四引擎安装策略与跨节点版本编排器（claude / codex / opencode / agy）：
 * - 设备级安装策略持久化于 Workspace NS2 `device.enginePolicy.<deviceId>`（默认 `auto`）；
 * - 自定义目标版本锁表读取与写入均经 `AgentConfig.engineVersions`（NS2 `agent.config`）；
 * - `ensure` / `updateSystem` / `updateSystemAllOnline` 通过 `PeerRouter` 直连本机或远端节点 RPC；
 * - 同一 `(deviceId, engine, version)` 在途安装请求自动合并去重。
 */
export class ZeroHubEngineOrchestrator {
  private readonly workspace: WorkspaceRuntime
  private readonly router: PeerRouter
  private readonly agentConfig: AgentConfigStoreAdapter | null
  private readonly registry: EngineRegistryService
  private readonly logger: Logger
  private readonly pending = new Map<string, Promise<EngineEnsureResponse>>()
  private readonly pendingSystem = new Map<string, Promise<EngineSystemUpdateResponse>>()

  constructor(options: ZeroHubEngineOrchestratorOptions) {
    this.workspace = options.workspace
    this.router = options.router
    this.agentConfig = options.agentConfig ?? null
    this.registry =
      options.registry ??
      createEngineRegistry({
        ...(options.getProxyUrl !== undefined ? { getProxyUrl: options.getProxyUrl } : {}),
      })
    this.logger = options.logger ?? silentLogger
  }

  private assertCanWrite(actionLabel: string): void {
    if (!this.workspace.canWrite) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        `当前节点不是活跃入域成员，无权${actionLabel}`,
      )
    }
  }

  private currentConfig(): AgentConfig | undefined {
    return this.agentConfig?.getConfig()
  }

  private currentEngineVersions(): EngineVersionTargetMap | undefined {
    return this.currentConfig()?.engineVersions
  }

  private isEngineEnabledForDevice(deviceId: string, engine: EngineName): boolean {
    const config = this.currentConfig()
    if (config === undefined) return true
    const effective = resolveAgentConfig(config, deviceId)
    if (isManagedEngine(engine)) {
      return effective.engines[engine]?.enabled ?? true
    }
    return isSystemEngineEnabled(effective, engine)
  }

  private targetLockFor(
    engine: EngineName,
    platform: EnginePlatform,
  ): { lock: EngineLockEntry; custom: boolean } | undefined {
    const customEntry = this.currentEngineVersions()?.[engine]?.entries[platform]
    if (customEntry !== undefined) return { lock: customEntry, custom: true }
    const builtin = getEngineLockEntry(engine, platform)
    return builtin !== undefined ? { lock: builtin, custom: false } : undefined
  }

  getDevicePolicy(deviceId: string): EngineInstallPolicy {
    const raw = this.workspace.getConfig<unknown>(deviceEnginePolicyConfigKey(deviceId))
    const parsed = engineInstallPolicySchema.safeParse(raw)
    return parsed.success ? parsed.data : DEFAULT_ENGINE_INSTALL_POLICY
  }

  getDeviceEngines(deviceId: string): DeviceEnginesResponse {
    const summary = this.router.getSummary(deviceId)
    if (summary === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    return {
      policy: this.getDevicePolicy(deviceId),
      engines:
        summary.engines === undefined ? missingEngines() : structuredClone(summary.engines),
    }
  }

  async setDevicePolicy(
    deviceId: string,
    policy: EngineInstallPolicy,
  ): Promise<EnginePolicyUpdateResponse> {
    this.assertCanWrite('修改设备引擎安装策略')
    if (this.router.getSummary(deviceId) === undefined) {
      throw new BrokerRequestError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    await this.workspace.putConfig(deviceEnginePolicyConfigKey(deviceId), policy)
    if (policy === 'auto') {
      this.autoEnsure(deviceId)
    }
    return { policy }
  }

  /** 向目标设备下发引擎安装/同步；同一 `(deviceId, engine, version)` 在途请求自动合并。 */
  ensure(deviceId: string, engine: EngineName): Promise<EngineEnsureResponse> {
    try {
      this.assertCanWrite('下发安装或同步 Agent 引擎')
    } catch (error) {
      return Promise.reject(error)
    }
    const summary = this.router.getSummary(deviceId)
    if (summary === undefined) {
      return Promise.reject(new BrokerRequestError('NOT_FOUND', `unknown device ${deviceId}`))
    }
    if (!this.router.isOnline(deviceId)) {
      return Promise.reject(
        new BrokerRequestError('BROKER_DISCONNECTED', `device ${deviceId} is offline`),
      )
    }
    if (!this.router.hasFeature(deviceId, 'engines.v1')) {
      return Promise.reject(
        new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate engines.v1`,
        ),
      )
    }
    if (isSystemEngine(engine) && !this.router.hasEnginesV2(deviceId)) {
      return Promise.reject(
        new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate engines.v2`,
        ),
      )
    }
    const platform = normalizePlatform(summary.os, summary.arch)
    const target = isEnginePlatform(platform) ? this.targetLockFor(engine, platform) : undefined
    if (target === undefined) {
      return Promise.reject(
        new BrokerRequestError(
          'BAD_REQUEST',
          `device ${deviceId} platform ${summary.os}/${summary.arch} has no engine lock`,
        ),
      )
    }
    const { lock, custom } = target
    if (custom && !this.router.hasFeature(deviceId, 'agentConfig.v3')) {
      return Promise.reject(
        new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate agentConfig.v3 for custom engine versions`,
        ),
      )
    }

    const version = lock.version
    const key = `${deviceId}\u0000${engine}\u0000${version}`
    const existing = this.pending.get(key)
    if (existing !== undefined) return existing

    const body = custom ? { engine, version, lockEntry: lock } : { engine, version }
    const request = this.router
      .request(deviceId, 'engines.ensure', body)
      .then(() => ({ engine, version }))
      .finally(() => {
        this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  /** 向单个在线设备触发系统引擎自更新；同一 `(deviceId, engine)` 在途请求自动合并。 */
  updateSystem(deviceId: string, engine: EngineName): Promise<EngineSystemUpdateResponse> {
    try {
      this.assertCanWrite('触发系统引擎更新')
    } catch (error) {
      return Promise.reject(error)
    }
    if (this.router.getSummary(deviceId) === undefined) {
      return Promise.reject(new BrokerRequestError('NOT_FOUND', `unknown device ${deviceId}`))
    }
    if (!this.router.isOnline(deviceId)) {
      return Promise.reject(
        new BrokerRequestError('BROKER_DISCONNECTED', `device ${deviceId} is offline`),
      )
    }
    if (!this.router.hasFeature(deviceId, 'engines.v1')) {
      return Promise.reject(
        new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate engines.v1`,
        ),
      )
    }
    if (isSystemEngine(engine) && !this.router.hasEnginesV2(deviceId)) {
      return Promise.reject(
        new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate engines.v2`,
        ),
      )
    }

    const key = `${deviceId}\u0000${engine}`
    const existing = this.pendingSystem.get(key)
    if (existing !== undefined) return existing

    const request = this.router
      .request(deviceId, 'engines.updateSystem', { engine })
      .then(() => ({ engine, accepted: true as const }))
      .finally(() => {
        this.pendingSystem.delete(key)
      })
    this.pendingSystem.set(key, request)
    return request
  }

  /** 批量同步全部在线设备的指定引擎至目标版本（跳过离线、策略 off、已停用、不支持与已对齐设备）。 */
  async updateSystemAllOnline(
    engine: EngineName,
  ): Promise<AgentConfigSystemEngineUpdateResponse> {
    this.assertCanWrite('批量下发 Agent 引擎安装/同步')
    const dispatched: string[] = []
    const tasks: Array<Promise<AgentConfigSystemEngineUpdateItem>> = []

    for (const summary of this.router.listSummaries()) {
      const deviceId = summary.deviceId
      const displayName = summary.hostname
      if (!this.router.isOnline(deviceId)) {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: '设备离线',
          }),
        )
        continue
      }
      if (!this.router.hasFeature(deviceId, 'engines.v1')) {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: '设备端版本较旧，不支持托管安装',
          }),
        )
        continue
      }
      if (isSystemEngine(engine) && !this.router.hasEnginesV2(deviceId)) {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: '设备端版本较旧，不支持此引擎托管安装',
          }),
        )
        continue
      }
      if (this.getDevicePolicy(deviceId) === 'off') {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: '设备已关闭自动/批量下发',
          }),
        )
        continue
      }
      if (!this.isEngineEnabledForDevice(deviceId, engine)) {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: '该设备已停用此 Agent',
          }),
        )
        continue
      }
      const platform = normalizePlatform(summary.os, summary.arch)
      const target = isEnginePlatform(platform) ? this.targetLockFor(engine, platform) : undefined
      if (target === undefined) {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: `不支持的设备平台 ${summary.os}/${summary.arch}`,
          }),
        )
        continue
      }
      const { lock } = target
      const status = engineStatusOf(summary.engines ?? missingEngines(), engine)
      if (status?.status === 'ready' && status.activeVersion === lock.version) {
        tasks.push(
          Promise.resolve({
            deviceId,
            hostname: displayName,
            status: 'skipped',
            reason: `已是目标版本 v${lock.version}`,
          }),
        )
        continue
      }
      tasks.push(
        this.ensure(deviceId, engine)
          .then((): AgentConfigSystemEngineUpdateItem => {
            dispatched.push(deviceId)
            return {
              deviceId,
              hostname: displayName,
              status: 'accepted',
            }
          })
          .catch((error: unknown): AgentConfigSystemEngineUpdateItem => {
            const msg = errorMessageOf(error)
            const reason = msg.length > 500 ? `${msg.slice(0, 499)}…` : msg
            return {
              deviceId,
              hostname: displayName,
              status: 'failed',
              reason,
            }
          }),
      )
    }

    const results = await Promise.all(tasks)
    return { engine, dispatched, results }
  }

  /** 向全部在线且策略非 off 的目标设备异步派发目标版本安装/同步。 */
  ensureAllOnline(
    enginesFilter: readonly EngineName[] = ENGINE_NAMES,
  ): Array<{ deviceId: string; engine: EngineName; version: string }> {
    if (!this.workspace.canWrite) return []
    const dispatched: Array<{ deviceId: string; engine: EngineName; version: string }> = []
    for (const summary of this.router.listSummaries()) {
      const deviceId = summary.deviceId
      if (!this.router.isOnline(deviceId)) continue
      if (!this.router.hasFeature(deviceId, 'engines.v1')) continue
      if (this.getDevicePolicy(deviceId) === 'off') continue
      const platform = normalizePlatform(summary.os, summary.arch)
      if (!isEnginePlatform(platform)) continue
      const engines = summary.engines ?? missingEngines()
      for (const engine of enginesFilter) {
        if (isSystemEngine(engine) && !this.router.hasEnginesV2(deviceId)) continue
        if (!this.isEngineEnabledForDevice(deviceId, engine)) continue
        const target = this.targetLockFor(engine, platform)
        if (target === undefined) continue
        const { lock, custom } = target
        if (custom && !this.router.hasFeature(deviceId, 'agentConfig.v3')) continue
        const status = engineStatusOf(engines, engine)
        if (status?.activeVersion === lock.version || status?.targetVersion === lock.version) {
          continue
        }
        dispatched.push({ deviceId, engine, version: lock.version })
        void this.ensure(deviceId, engine).catch(error => {
          this.logger.warn(
            `engines.ensure(${engine}) for ${deviceId} failed: ${errorMessageOf(error)}`,
          )
        })
      }
    }
    return dispatched
  }

  /** 设备上线或策略切换为 auto 时，为缺失/未对齐且未停用、不在安装/失败态的引擎自动下发安装。 */
  autoEnsure(deviceId: string): void {
    if (!this.workspace.canWrite) return
    const summary = this.router.getSummary(deviceId)
    if (summary === undefined) return
    if (this.getDevicePolicy(deviceId) !== 'auto') return
    if (!this.router.isOnline(deviceId)) return
    if (!this.router.hasFeature(deviceId, 'engines.v1')) return
    const platform = normalizePlatform(summary.os, summary.arch)
    if (!isEnginePlatform(platform)) return

    const engines = summary.engines ?? missingEngines()
    for (const engine of ENGINE_NAMES) {
      if (isSystemEngine(engine) && !this.router.hasEnginesV2(deviceId)) continue
      if (!this.isEngineEnabledForDevice(deviceId, engine)) continue
      const target = this.targetLockFor(engine, platform)
      if (target === undefined) continue
      const { lock, custom } = target
      if (custom && !this.router.hasFeature(deviceId, 'agentConfig.v3')) continue
      const status = engineStatusOf(engines, engine)
      if (status?.status === 'installing' || status?.status === 'failed') continue
      if (status?.activeVersion === lock.version || status?.targetVersion === lock.version) continue
      void this.ensure(deviceId, engine).catch(error => {
        this.logger.warn(
          `engines.ensure(${engine}) for ${deviceId} failed: ${errorMessageOf(error)}`,
        )
      })
    }
  }

  autoEnsureAllOnline(): void {
    if (!this.workspace.canWrite) return
    for (const summary of this.router.listSummaries()) {
      if (this.router.isOnline(summary.deviceId)) {
        this.autoEnsure(summary.deviceId)
      }
    }
  }

  checkEngineUpdates(): Promise<EngineVersionsCheckResponse> {
    const config = this.currentConfig()
    const distTags: Partial<Record<EngineName, EngineNpmDistTag>> = {}
    if (config !== undefined) {
      for (const engine of ENGINE_NAMES) {
        const tag = resolveEngineAutoUpdateDistTag(config, engine)
        if (tag !== undefined) distTags[engine] = tag
      }
    }
    return this.registry.checkLatestVersions(this.currentEngineVersions(), distTags)
  }

  async updateEngineVersions(
    request: EngineVersionsPutRequest,
  ): Promise<EngineVersionsPutResponse> {
    this.assertCanWrite('修改 Agent 引擎目标版本')
    if (this.agentConfig === null) {
      throw new BrokerRequestError(
        'UNSUPPORTED_BY_DEVICE',
        'agentConfig service is unavailable on this node',
      )
    }

    const current = this.agentConfig.getConfig()
    const nextVersions: EngineVersionTargetMap = { ...(current.engineVersions ?? {}) }
    const changedEngines: EngineName[] = []

    for (const engine of ENGINE_NAMES) {
      const target = request.targets[engine]
      if (target === undefined) continue
      changedEngines.push(engine)
      if (target === null) {
        delete nextVersions[engine]
        continue
      }
      try {
        nextVersions[engine] = await this.registry.resolveEngineVersionTarget(engine, target)
      } catch (error) {
        throw new BrokerRequestError('BAD_REQUEST', errorMessageOf(error))
      }
    }

    const hasCustom = Object.keys(nextVersions).length > 0
    const committed = await this.agentConfig.updateConfigAtomically((latest, updatedAt) => {
      const next: AgentConfig = {
        ...latest,
        rev: latest.rev + 1,
        updatedAt,
        ...(hasCustom ? { engineVersions: nextVersions } : {}),
      }
      if (!hasCustom) delete next.engineVersions
      return next
    })

    const dispatched =
      request.applyOnline !== false && changedEngines.length > 0
        ? this.ensureAllOnline(changedEngines)
        : []

    return {
      rev: committed.rev,
      updatedAt: committed.updatedAt,
      ...(hasCustom ? { engineVersions: nextVersions } : {}),
      dispatched,
    }
  }
}
