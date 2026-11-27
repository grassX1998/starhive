import {
  ENGINE_LOCK,
  ENGINE_NAMES,
  engineStatusOf,
  isSystemEngine,
  normalizePlatform,
  projectEngineStatusMapWithoutSystemEngines,
  protocolError,
  type AgentConfigSystemEngineUpdateItem,
  type AgentConfigSystemEngineUpdateResponse,
  type DeviceEngineLoginCancelResponse,
  type DeviceEngineLoginPollResponse,
  type DeviceEngineLoginStartResponse,
  type DeviceEngineLoginSubmitResponse,
  type DeviceEnginesProbeAuthResponse,
  type DeviceEnginesResponse,
  type EngineEnsureResponse,
  type EngineInstallPolicy,
  type EngineLockEntry,
  type EngineLoginMethod,
  type EngineName,
  type EnginePlatform,
  type EngineStatusMap,
  type EngineSystemUpdateResponse,
  type EngineVersionTargetMap,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import { effectiveDeviceHostname, type Store } from './store.js'
import type { UiHub } from './uiHub.js'
import { asProtocolError, type Logger } from './types.js'

export interface EngineServiceDeps {
  store: Store
  brokerHub: BrokerHub
  uiHub: () => UiHub | undefined
  logger: Logger
  getEngineVersions?: () => EngineVersionTargetMap | undefined
  /** 判断某引擎在该设备上是否启用；仅在上线自动下发（autoEnsure）时跳过明确停用的引擎。 */
  isEngineEnabled?: (deviceId: string, engine: EngineName) => boolean
}

function missingEngines(): EngineStatusMap {
  return {
    claude: { status: 'missing' },
    codex: { status: 'missing' },
    opencode: { status: 'missing' },
    agy: { status: 'missing' },
  }
}

/**
 * 统一四引擎安装策略与版本下发服务（claude / codex / opencode / agy）：
 * - hello / heartbeat / engines.status 的状态由 BrokerHub 持久化到 devices.engines。
 * - 策略 auto | manual | off 按设备持久化（devices.engine_policy），默认 auto。
 * - auto 且设备上线时，对 activeVersion ≠ 目标版本（含 missing）且未停用、不在安装中的引擎
 *   自动下发 `engines.ensure{engine, version, lockEntry?}`；同一目标在途请求合并。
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
    engine: EngineName,
    platform: EnginePlatform,
  ): { lock: EngineLockEntry; custom: boolean } {
    const customEntry = this.deps.getEngineVersions?.()?.[engine]?.entries[platform]
    if (customEntry !== undefined) return { lock: customEntry, custom: true }
    return { lock: ENGINE_LOCK[engine][platform], custom: false }
  }

  /** 手动安装 / 同步 / 重试：ACK 只表示已受理；同一目标在途请求合并。 */
  ensure(deviceId: string, engine: EngineName): Promise<EngineEnsureResponse> {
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
    if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(deviceId)) {
      return Promise.reject(
        protocolError('UNSUPPORTED_BY_DEVICE', `device ${deviceId} did not negotiate engines.v2`),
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

  /** 向全部在线且支持的目标设备派发目标版本安装/同步（跳过策略为 off 的设备）。 */
  ensureAllOnline(
    enginesFilter: readonly EngineName[] = ENGINE_NAMES,
  ): Array<{ deviceId: string; engine: EngineName; version: string }> {
    const dispatched: Array<{ deviceId: string; engine: EngineName; version: string }> = []
    for (const row of this.deps.store.listDevices()) {
      if (!this.deps.brokerHub.isOnline(row.id)) continue
      if (!this.deps.brokerHub.hasFeature(row.id, 'engines.v1')) continue
      if (this.deps.store.getEnginePolicy(row.id) === 'off') continue
      const platform = normalizePlatform(row.os, row.arch)
      if (platform === undefined) continue
      const engines = row.engines ?? missingEngines()
      for (const engine of enginesFilter) {
        if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(row.id)) continue
        if (this.deps.isEngineEnabled?.(row.id, engine) === false) continue
        const { lock, custom } = this.targetLockFor(engine, platform)
        if (custom && !this.deps.brokerHub.hasFeature(row.id, 'agentConfig.v3')) continue
        const status = engineStatusOf(engines, engine)
        if (status?.activeVersion === lock.version || status?.targetVersion === lock.version) continue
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

  /**
   * 兼容保留：向单个在线设备触发引擎更新；
   * 在统一托管架构下优先走 `ensure`，保留 `engines.updateSystem` 兼容旧版请求。
   */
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

  /**
   * 同步全部在线设备的指定引擎至目标版本（含未安装设备自动补齐安装，跳过策略为 off 的设备）。
   */
  async updateSystemAllOnline(
    engine: EngineName,
  ): Promise<AgentConfigSystemEngineUpdateResponse> {
    const dispatched: string[] = []
    const tasks: Array<Promise<AgentConfigSystemEngineUpdateItem>> = []

    for (const row of this.deps.store.listDevices()) {
      const displayName = effectiveDeviceHostname(row)
      if (!this.deps.brokerHub.isOnline(row.id)) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: displayName,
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
            hostname: displayName,
            status: 'skipped',
            reason: '设备端版本较旧，不支持托管安装',
          }),
        )
        continue
      }
      if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(row.id)) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: displayName,
            status: 'skipped',
            reason: '设备端版本较旧，不支持此引擎托管安装',
          }),
        )
        continue
      }
      if (this.deps.store.getEnginePolicy(row.id) === 'off') {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: displayName,
            status: 'skipped',
            reason: '设备已关闭自动/批量下发',
          }),
        )
        continue
      }
      if (this.deps.isEngineEnabled?.(row.id, engine) === false) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: row.hostname,
            status: 'skipped',
            reason: '该设备已停用此 Agent',
          }),
        )
        continue
      }
      const platform = normalizePlatform(row.os, row.arch)
      if (platform === undefined) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: displayName,
            status: 'skipped',
            reason: `不支持的设备平台 ${row.os}/${row.arch}`,
          }),
        )
        continue
      }
      const { lock } = this.targetLockFor(engine, platform)
      const status = engineStatusOf(row.engines ?? missingEngines(), engine)
      if (status?.status === 'ready' && status.activeVersion === lock.version) {
        tasks.push(
          Promise.resolve({
            deviceId: row.id,
            hostname: displayName,
            status: 'skipped',
            reason: `已是目标版本 v${lock.version}`,
          }),
        )
        continue
      }
      tasks.push(
        this.ensure(row.id, engine)
          .then((): AgentConfigSystemEngineUpdateItem => {
            dispatched.push(row.id)
            return {
              deviceId: row.id,
              hostname: displayName,
              status: 'accepted',
            }
          })
          .catch((error: unknown): AgentConfigSystemEngineUpdateItem => {
            const msg = asProtocolError(error).message
            const reason = msg.length > 500 ? `${msg.slice(0, 499)}…` : msg
            this.deps.logger.warn(`engines.ensure(${engine}) for ${row.id} failed: ${reason}`)
            return {
              deviceId: row.id,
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

  /** 启动目标设备指定引擎的托管网页登录。 */
  async startLogin(
    deviceId: string,
    engine: EngineName,
    method?: EngineLoginMethod,
  ): Promise<DeviceEngineLoginStartResponse> {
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
    if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(deviceId)) {
      throw protocolError(
        'UNSUPPORTED_BY_DEVICE',
        `device ${deviceId} did not negotiate engines.v2`,
      )
    }
    return this.deps.brokerHub.request(deviceId, 'engines.loginStart', {
      engine,
      ...(method !== undefined ? { method } : {}),
    })
  }

  /** 轮询托管网页登录状态；成功返回 engines 时顺带持久化与广播。 */
  async pollLogin(deviceId: string, sessionId: string): Promise<DeviceEngineLoginPollResponse> {
    if (this.deps.store.getDevice(deviceId) === undefined) {
      throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    const response = await this.deps.brokerHub.request(deviceId, 'engines.loginPoll', { sessionId })
    if (response.engines !== undefined) {
      const engines = this.deps.brokerHub.hasEnginesV2(deviceId)
        ? response.engines
        : projectEngineStatusMapWithoutSystemEngines(response.engines)
      this.deps.store.setDeviceEngines(deviceId, engines)
      this.deps.uiHub()?.enginesStatus(deviceId, engines)
      return { session: response.session, engines }
    }
    return response
  }

  /** 向托管网页登录会话提交浏览器授权码或回调链接。 */
  async submitLogin(
    deviceId: string,
    sessionId: string,
    input: string,
  ): Promise<DeviceEngineLoginSubmitResponse> {
    if (this.deps.store.getDevice(deviceId) === undefined) {
      throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    return this.deps.brokerHub.request(deviceId, 'engines.loginSubmit', { sessionId, input })
  }

  /** 取消托管网页登录会话。 */
  async cancelLogin(deviceId: string, sessionId: string): Promise<DeviceEngineLoginCancelResponse> {
    if (this.deps.store.getDevice(deviceId) === undefined) {
      throw protocolError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    await this.deps.brokerHub.request(deviceId, 'engines.loginCancel', { sessionId })
    return { ok: true }
  }

  /** 设备上线（hello 完成）：按设备策略自动下发缺失或版本未对齐的已启用引擎。 */
  onHello(deviceId: string): void {
    this.autoEnsure(deviceId)
  }

  /** 配置保存后调用：为策略为 auto 的在线设备补齐新启用的缺失引擎。 */
  autoEnsureAllOnline(): void {
    for (const row of this.deps.store.listDevices()) {
      if (this.deps.brokerHub.isOnline(row.id)) {
        this.autoEnsure(row.id)
      }
    }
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
    for (const engine of ENGINE_NAMES) {
      if (isSystemEngine(engine) && !this.deps.brokerHub.hasEnginesV2(deviceId)) continue
      if (this.deps.isEngineEnabled?.(deviceId, engine) === false) continue
      const { lock, custom } = this.targetLockFor(engine, platform)
      if (custom && !this.deps.brokerHub.hasFeature(deviceId, 'agentConfig.v3')) continue
      const status = engineStatusOf(engines, engine)
      if (status?.status === 'installing' || status?.status === 'failed') continue
      if (status?.activeVersion === lock.version) continue
      if (status?.targetVersion === lock.version) continue
      void this.ensure(deviceId, engine).catch(error => {
        this.deps.logger.warn(
          `engines.ensure(${engine}) for ${deviceId} failed: ${asProtocolError(error).message}`,
        )
      })
    }
  }
}
