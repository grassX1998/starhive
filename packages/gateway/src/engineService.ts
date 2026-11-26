import {
  ENGINE_LOCK,
  engineStatusOf,
  isSystemEngine,
  MANAGED_ENGINES,
  normalizePlatform,
  projectEngineStatusMapWithoutSystemEngines,
  protocolError,
  type AgentConfigSystemEngineUpdateItem,
  type AgentConfigSystemEngineUpdateResponse,
  type DeviceEnginesProbeAuthResponse,
  type DeviceEnginesResponse,
  type EngineEnsureResponse,
  type EngineInstallPolicy,
  type EngineLockEntry,
  type EngineName,
  type EnginePlatform,
  type EngineStatusMap,
  type EngineSystemUpdateResponse,
  type EngineVersionTargetMap,
  type ManagedEngine,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import type { Store } from './store.js'
import type { UiHub } from './uiHub.js'
import { asProtocolError, type Logger } from './types.js'

export interface EngineServiceDeps {
  store: Store
  brokerHub: BrokerHub
  uiHub: () => UiHub | undefined
  logger: Logger
  getEngineVersions?: () => EngineVersionTargetMap | undefined
}

function missingEngines(): EngineStatusMap {
  return {
    claude: { status: 'missing' },
    codex: { status: 'missing' },
    opencode: { status: 'missing' },
  }
}

/**
 * 引擎安装策略与状态（M4；只管托管引擎，系统引擎 agy 只透传状态）：
 * - hello/heartbeat/engines.status 的状态由 BrokerHub 持久化到 devices.engines。
 * - 策略 auto|manual|off 按设备持久化（devices.engine_policy），默认 auto。
 * - auto 且设备上线时，对 activeVersion ≠ ENGINE_LOCK 版本且不在安装中的引擎下发
 *   `engines.ensure{engine, version}`；同一目标在途请求合并。
 * - ensure 的 ACK / REST 响应只表示「已受理」，可用性以 engines.status 的 ready 为准。
 */
export class EngineService {
  private readonly deps: EngineServiceDeps
  private readonly pending = new Map<string, Promise<EngineEnsureResponse>>()
  private readonly pendingSystem = new Map<string, Promise<EngineSystemUpdateResponse>>()

  constructor(deps: EngineServiceDeps) {
    this.deps = deps
  }

  getResponse(deviceId: string): DeviceEnginesResponse {
    return {
      policy: this.deps.store.getEnginePolicy(deviceId),
      engines: this.currentEngines(deviceId),
    }
  }

  setPolicy(deviceId: string, policy: EngineInstallPolicy): { policy: EngineInstallPolicy } {
    this.deps.store.setEnginePolicy(deviceId, policy)
    if (policy === 'auto') this.autoEnsure(deviceId)
    return { policy }
  }

  private targetLockFor(
    engine: ManagedEngine,
    platform: EnginePlatform,
  ): { lock: EngineLockEntry; custom: boolean } {
    const customEntry = this.deps.getEngineVersions?.()?.[engine]?.entries[platform]
    if (customEntry !== undefined) return { lock: customEntry, custom: true }
    return { lock: ENGINE_LOCK[engine][platform], custom: false }
  }

  /** 手动安装/重试：ACK 只表示已受理；同一目标在途请求合并。 */
  ensure(deviceId: string, engine: ManagedEngine): Promise<EngineEnsureResponse> {
    const row = this.deps.store.getDevice(deviceId)
    if (row === undefined) {
      return Promise.reject(protocolError('NOT_FOUND', `unknown device ${deviceId}`))
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      return Promise.reject(protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`))
    }
    if (!this.deps.brokerHub.hasFeature(deviceId, 'engines.v1')) {
      return Promise.reject(
        protocolError('UNSUPPORTED_BY_DEVICE', `device ${deviceId} did not negotiate engines.v1`),
      )
    }
    const platform = normalizePlatform(row.os, row.arch)
    if (platform === undefined) {
      return Promise.reject(
        protocolError('BAD_REQUEST', `device ${deviceId} platform ${row.os}/${row.arch} has no engine lock`),
      )
    }
    const { lock, custom } = this.targetLockFor(engine, platform)
    if (custom && !this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v3')) {
      return Promise.reject(
        protocolError(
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
    const request = this.deps.brokerHub
      .request(deviceId, 'engines.ensure', body)
      .then(() => ({ engine, version }))
      .finally(() => {
        this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  /** 向全部在线且支持的目标设备派发目标版本升级。 */
  ensureAllOnline(
    enginesFilter: readonly ManagedEngine[] = MANAGED_ENGINES,
  ): Array<{ deviceId: string; engine: ManagedEngine; version: string }> {
    const dispatched: Array<{ deviceId: string; engine: ManagedEngine; version: string }> = []
    for (const row of this.deps.store.listDevices()) {
      if (!this.deps.brokerHub.isOnline(row.id)) continue
      if (!this.deps.brokerHub.hasFeature(row.id, 'engines.v1')) continue
      if (this.deps.store.getEnginePolicy(row.id) === 'off') continue
      const platform = normalizePlatform(row.os, row.arch)
      if (platform === undefined) continue
      const engines = row.engines ?? missingEngines()
      for (const engine of enginesFilter) {
        const { lock, custom } = this.targetLockFor(engine, platform)
        if (custom && !this.deps.brokerHub.hasFeature(row.id, 'agentConfig.v3')) continue
        const status = engines[engine]
        if (status.activeVersion === lock.version || status.targetVersion === lock.version) continue
        dispatched.push({ deviceId: row.id, engine, version: lock.version })
        void this.ensure(row.id, engine).catch(error => {
          this.deps.logger.warn(
            `engines.ensure(${engine}) for ${row.id} failed: ${asProtocolError(error).message}`,
          )
        })
      }
    }
    return dispatched
  }

  /** 向单个在线设备触发引擎原生自更新（claude / codex / opencode / agy 统一支持）；在途请求合并。 */
  updateSystem(deviceId: string, engine: EngineName): Promise<EngineSystemUpdateResponse> {
    if (this.deps.store.getDevice(deviceId) === undefined) {
      return Promise.reject(protocolError('NOT_FOUND', `unknown device ${deviceId}`))
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      return Promise.reject(protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`))
    }
    if (!this.deps.brokerHub.hasFeature(deviceId, 'engines.v1')) {
      return Promise.reject(
        protocolError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate engines.v1`,
        ),
      )
    }
    if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(deviceId)) {
      return Promise.reject(
        protocolError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate engines.v2`,
        ),
      )
    }
    const key = `${deviceId}\u0000${engine}`
    const existing = this.pendingSystem.get(key)
    if (existing !== undefined) return existing

    const request = this.deps.brokerHub
      .request(deviceId, 'engines.updateSystem', { engine })
      .then(() => ({ engine, accepted: true as const }))
      .finally(() => {
        this.pendingSystem.delete(key)
      })
    this.pendingSystem.set(key, request)
    return request
  }

  /** 向全部在线且已安装指定引擎的设备派发原生自更新。 */
  async updateSystemAllOnline(
    engine: EngineName,
  ): Promise<AgentConfigSystemEngineUpdateResponse> {
    const dispatched: string[] = []
    const tasks: Array<Promise<AgentConfigSystemEngineUpdateItem>> = []

    for (const row of this.deps.store.listDevices()) {
      if (!this.deps.brokerHub.isOnline(row.id)) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: row.hostname,
            status: 'skipped',
            reason: '设备离线',
          }),
        )
        continue
      }
      if (!this.deps.brokerHub.hasFeature(row.id, 'engines.v1')) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: row.hostname,
            status: 'skipped',
            reason: '设备端版本较旧，不支持远程更新',
          }),
        )
        continue
      }
      if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(row.id)) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: row.hostname,
            status: 'skipped',
            reason: '设备端版本较旧，不支持远程更新',
          }),
        )
        continue
      }
      const status = engineStatusOf(row.engines ?? missingEngines(), engine)
      if (status === undefined || status.status === 'missing') {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: row.hostname,
            status: 'skipped',
            reason: `未安装 ${engine}`,
          }),
        )
        continue
      }
      tasks.push(
        this.updateSystem(row.id, engine)
          .then((): AgentConfigSystemEngineUpdateItem => {
            dispatched.push(row.id)
            return {
              deviceId: row.id,
              hostname: row.hostname,
              status: 'accepted',
            }
          })
          .catch((error: unknown): AgentConfigSystemEngineUpdateItem => {
            const msg = asProtocolError(error).message
            const reason = msg.length > 500 ? `${msg.slice(0, 499)}…` : msg
            this.deps.logger.warn(`engines.updateSystem(${engine}) for ${row.id} failed: ${reason}`)
            return {
              deviceId: row.id,
              hostname: row.hostname,
              status: 'failed',
              reason,
            }
          }),
      )
    }

    const results = await Promise.all(tasks)
    return { engine, dispatched, results }
  }

  /** 立即触发设备官方订阅登录态探测，并持久化与广播结果。 */
  async probeAuth(deviceId: string): Promise<DeviceEnginesProbeAuthResponse> {
    if (this.deps.store.getDevice(deviceId) === undefined) {
      throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    if (!this.deps.brokerHub.hasFeature(deviceId, 'engines.v1')) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} did not negotiate engines.v1`,
      )
    }
    const response = await this.deps.brokerHub.request(deviceId, 'engines.probeAuth', {})
    const engines = this.deps.brokerHub.hasEnginesV2(deviceId)
      ? response.engines
      : projectEngineStatusMapWithoutSystemEngines(response.engines)
    this.deps.store.setDeviceEngines(deviceId, engines)
    this.deps.uiHub()?.enginesStatus(deviceId, engines)
    return { engines }
  }

  /** 设备上线（hello 完成）：四引擎已统一为本机系统 CLI，上线不再自动下发 npm 锁表安装。 */
  onHello(_deviceId: string): void {
    // 系统引擎由设备本机安装与探测，按需通过 engines.updateSystem 或 EngineAutoUpdater 升级。
  }

  /** hello/heartbeat/engines.status 更新了持久化状态。 */
  onEnginesUpdated(deviceId: string, gen: number): void {
    void gen
    if (this.deps.store.getDevice(deviceId) === undefined) return
    this.deps.uiHub()?.enginesStatus(deviceId, this.currentEngines(deviceId))
  }

  private currentEngines(deviceId: string): EngineStatusMap {
    const row = this.deps.store.getDevice(deviceId)
    return row?.engines === null || row?.engines === undefined
      ? missingEngines()
      : structuredClone(row.engines)
  }

  private autoEnsure(deviceId: string): void {
    const row = this.deps.store.getDevice(deviceId)
    if (row === undefined) return
    if (this.deps.store.getEnginePolicy(deviceId) !== 'auto') return
    if (!this.deps.brokerHub.isOnline(deviceId)) return
    if (!this.deps.brokerHub.hasFeature(deviceId, 'engines.v1')) return
    const platform = normalizePlatform(row.os, row.arch)
    if (platform === undefined) return

    const engines = row.engines ?? missingEngines()
    // 系统引擎（agy）由设备自管，不进锁表、不自动安装（A1）。
    for (const engine of MANAGED_ENGINES) {
      const { lock, custom } = this.targetLockFor(engine, platform)
      if (custom && !this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v3')) continue
      const status = engines[engine]
      if (status.status === 'installing' || status.status === 'failed') continue
      if (status.activeVersion === lock.version) continue
      // 已计划安装到锁定版本（或在途合并）时不重复下发。
      if (status.targetVersion === lock.version) continue
      void this.ensure(deviceId, engine).catch(error => {
        this.deps.logger.warn(
          `engines.ensure(${engine}) for ${deviceId} failed: ${asProtocolError(error).message}`,
        )
      })
    }
  }
}
