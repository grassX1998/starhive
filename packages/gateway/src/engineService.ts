import {
  ENGINE_LOCK,
  MANAGED_ENGINES,
  normalizePlatform,
  protocolError,
  type DeviceEnginesResponse,
  type EngineInstallPolicy,
  type ManagedEngine,
  type EngineStatusMap,
  type EngineEnsureResponse,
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
    const version = ENGINE_LOCK[engine][platform].version
    const key = `${deviceId}\u0000${engine}\u0000${version}`
    const existing = this.pending.get(key)
    if (existing !== undefined) return existing

    const request = this.deps.brokerHub
      .request(deviceId, 'engines.ensure', { engine, version })
      .then(() => ({ engine, version }))
      .finally(() => {
        this.pending.delete(key)
      })
    this.pending.set(key, request)
    return request
  }

  /** 设备上线（hello 完成）。 */
  onHello(deviceId: string): void {
    this.autoEnsure(deviceId)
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
      const lock = ENGINE_LOCK[engine][platform]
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
