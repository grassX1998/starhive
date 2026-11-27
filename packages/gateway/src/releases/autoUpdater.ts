import {
  normalizePlatform,
  type ArtifactKind,
  type AutoUpdatePolicyState,
  type UpdateAvailable,
  type UpdateRecord,
} from '@starhive/protocol'

import type { BrokerHub } from '../brokerHub.js'
import { effectiveDeviceHostname, type Store } from '../store.js'
import type { Logger } from '../types.js'
import { hostArtifactPlatform, ReleasesError } from './paths.js'
import { compareArtifactVersions } from './versionCompare.js'

const GATEWAY_AUTO_UPDATE_KEY = 'gateway_auto_update'
const SKIPPED_TERMINAL_STATUSES = new Set(['failed', 'rolled_back', 'halted'])

export interface AutoUpdateReleasesClient {
  isMaintenance(): boolean
  getUpdateAvailable(
    kind: ArtifactKind,
    currentVersion: string,
    platform: string | undefined,
  ): UpdateAvailable | undefined
  requestUpdate(target: string, version: string): Promise<UpdateRecord>
}

export interface AutoUpdateOrchestratorDeps {
  store: Store
  brokerHub: BrokerHub
  releases: AutoUpdateReleasesClient
  getGatewayVersion: () => string
  logger: Logger
}

/**
 * Hub 与每台设备的独立自动更新编排器：
 * - Hub 自身（`target='gateway'`）与每台设备（`target=deviceId`）各自独立开关，默认关闭；
 * - 严格遵守「先 Hub 后 Broker」：若 Hub 开启自动更新且存在待升级版本，优先完成 Hub 自升级，
 *   期间不再派发新的 Broker 自动更新；
 * - 防失败循环：同一 `(target, version)` 若最近一次更新终态为 `failed`/`rolled_back`/`halted`，
 *   自动跳过，直到有更新版本或管理员手动触发。
 */
export class AutoUpdateOrchestrator {
  private readonly deps: AutoUpdateOrchestratorDeps
  private closing = false
  private running = false
  private rerunRequested = false

  constructor(deps: AutoUpdateOrchestratorDeps) {
    this.deps = deps
  }

  isGatewayAutoUpdateEnabled(): boolean {
    return this.deps.store.getGatewaySetting(GATEWAY_AUTO_UPDATE_KEY) === '1'
  }

  isDeviceAutoUpdateEnabled(deviceId: string): boolean {
    return this.deps.store.getDeviceAutoUpdate(deviceId)
  }

  getPolicyState(): AutoUpdatePolicyState {
    const devices: Record<string, boolean> = {}
    for (const device of this.deps.store.listDevices()) {
      devices[device.id] = device.autoUpdate
    }
    return {
      gateway: this.isGatewayAutoUpdateEnabled(),
      devices,
    }
  }

  setTargetAutoUpdate(target: string, enabled: boolean): AutoUpdatePolicyState {
    if (target === 'gateway') {
      this.deps.store.setGatewaySetting(GATEWAY_AUTO_UPDATE_KEY, enabled ? '1' : '0')
    } else {
      const updated = this.deps.store.setDeviceAutoUpdate(target, enabled)
      if (!updated) {
        throw new ReleasesError('NOT_FOUND', `unknown device ${target}`)
      }
    }
    if (enabled) {
      this.scheduleEvaluate(`enabled:${target}`)
    }
    return this.getPolicyState()
  }

  scheduleEvaluate(reason: string): void {
    if (this.closing) return
    void this.evaluate(reason).catch(error => {
      this.deps.logger.warn(`auto-update evaluation (${reason}) failed: ${String(error)}`)
    })
  }

  private shouldSkipVersion(target: string, currentVersion: string, candidateVersion: string): boolean {
    const versionCmp = compareArtifactVersions(candidateVersion, currentVersion)
    // 自动更新绝不自动降级到 SemVer 明确更旧的版本（手动更新仍允许回退）。
    if (versionCmp !== null && versionCmp <= 0) return true
    const latest = this.deps.store.findLatestUpdateForVersion(target, candidateVersion)
    if (latest === undefined) return false
    return SKIPPED_TERMINAL_STATUSES.has(latest.status)
  }

  async evaluate(reason: string): Promise<void> {
    if (this.closing) return
    if (this.running) {
      this.rerunRequested = true
      return
    }
    this.running = true
    try {
      do {
        this.rerunRequested = false
        await this.evaluateOnce(reason)
      } while (this.rerunRequested && !this.closing)
    } finally {
      this.running = false
    }
  }

  private async evaluateOnce(reason: string): Promise<void> {
    if (this.closing || this.deps.releases.isMaintenance()) return

    // gateway 正在升级时，一切 broker 更新都必须等待。
    if (this.deps.store.findActiveGatewayUpdate() !== undefined) return

    // 1. 优先评估 Hub 自身自动更新。
    if (this.isGatewayAutoUpdateEnabled()) {
      const currentGwVersion = this.deps.getGatewayVersion()
      const available = this.deps.releases.getUpdateAvailable(
        'gateway',
        currentGwVersion,
        hostArtifactPlatform(),
      )
      if (available !== undefined && !this.shouldSkipVersion('gateway', currentGwVersion, available.version)) {
        // 若有在途 broker 升级，先让它完成，同时不再发起新的 broker 自动升级，避免饿死 Hub 升级。
        if (this.deps.store.findActiveBrokerUpdate() !== undefined) {
          this.deps.logger.info(
            `auto-update (${reason}): deferring gateway -> ${available.version} until active broker update finishes`,
          )
          return
        }
        try {
          this.deps.logger.info(`auto-update (${reason}): starting gateway -> ${available.version}`)
          await this.deps.releases.requestUpdate('gateway', available.version)
        } catch (error) {
          this.deps.logger.warn(
            `auto-update (${reason}): gateway -> ${available.version} failed to start: ${String(error)}`,
          )
        }
        return
      }
    }

    // 2. 评估已开启自动更新且在线的设备 Broker。
    for (const device of this.deps.store.listDevices()) {
      if (this.closing || this.deps.releases.isMaintenance()) return
      if (!device.autoUpdate) continue
      if (!this.deps.brokerHub.isOnline(device.id)) continue
      if (this.deps.store.findActiveUpdate(device.id) !== undefined) continue

      const platform = normalizePlatform(device.os, device.arch)
      const available = this.deps.releases.getUpdateAvailable('broker', device.version, platform)
      if (available === undefined) continue
      if (this.shouldSkipVersion(device.id, device.version, available.version)) continue

      try {
        this.deps.logger.info(
          `auto-update (${reason}): starting broker ${device.id} (${effectiveDeviceHostname(device)}) -> ${available.version}`,
        )
        await this.deps.releases.requestUpdate(device.id, available.version)
      } catch (error) {
        this.deps.logger.warn(
          `auto-update (${reason}): broker ${device.id} -> ${available.version} failed to start: ${String(error)}`,
        )
      }
    }
  }

  close(): void {
    this.closing = true
  }
}
