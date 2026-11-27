import {
  AGENT_PLUGINS,
  ENGINE_LOCK,
  isEngineAutoUpdateEnabled,
  type AgentConfig,
  type AgentConfigSystemEngineUpdateResponse,
  type EngineAutoUpdateItem,
  type EngineAutoUpdateRunResponse,
  type EngineAutoUpdateStatusResponse,
  type EngineName,
  type EngineVersionsCheckResponse,
  type EngineVersionsPutRequest,
  type EngineVersionsPutResponse,
} from '@starhive/protocol'

import { compareArtifactVersions } from './releases/versionCompare.js'
import { asProtocolError, type Clock, type Logger } from './types.js'

const DEFAULT_CHECK_INTERVAL_MIN = 360
const MIN_CHECK_INTERVAL_MIN = 15
const DEFAULT_INITIAL_DELAY_MS = 60_000

export interface EngineAutoUpdaterDeps {
  getConfig: () => AgentConfig
  checkEngineUpdates: () => Promise<EngineVersionsCheckResponse>
  updateEngineVersions: (req: EngineVersionsPutRequest) => Promise<EngineVersionsPutResponse>
  /** 兼容保留（不再用于原生系统自更新）。 */
  updateSystemAllOnline?: (engine: EngineName) => Promise<AgentConfigSystemEngineUpdateResponse>
  clock: Clock
  logger: Logger
  /** 测试可关闭自动定时器。 */
  autoStart?: boolean
  initialDelayMs?: number
}

/**
 * 统一四引擎自动热更新编排器（claude / codex / opencode / agy）：
 * - 按 `config.engineAutoUpdate` 的全局默认开关与按插件独立覆盖开关决定是否自动升级；
 * - 查各引擎官方源最新稳定版（npm registry / Antigravity manifest）→ 严格 SemVer 仅向上升级（绝不自动降级）→
 *   解析三平台 sha512 锁表并写入 `config.engineVersions` → 自动下发 `engines.ensure` 到在线设备
 *   （新对话平滑生效，进行中对话受 retain 保护不中断）；
 * - 防失败循环：同一 `(engine, version)` 升级失败后自动记录跳过，直到出现更高版本或管理员手动触发。
 */
export class EngineAutoUpdater {
  private readonly deps: EngineAutoUpdaterDeps
  private readonly items = new Map<EngineName, EngineAutoUpdateItem>()
  private readonly failedVersions = new Map<EngineName, string>()
  private running = false
  private closing = false
  private lastCheckedAt: string | undefined
  private nextCheckAtMs: number | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(deps: EngineAutoUpdaterDeps) {
    this.deps = deps
    const config = this.deps.getConfig()
    for (const plugin of AGENT_PLUGINS) {
      this.items.set(plugin.id, {
        engine: plugin.id,
        effectiveEnabled: isEngineAutoUpdateEnabled(config, plugin.id),
        status: 'idle',
      })
    }
    if (deps.autoStart !== false) {
      this.scheduleNext(deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS)
    }
  }

  private intervalMs(): number {
    const minutes = Math.max(
      MIN_CHECK_INTERVAL_MIN,
      this.deps.getConfig().engineAutoUpdate?.checkIntervalMin ?? DEFAULT_CHECK_INTERVAL_MIN,
    )
    return minutes * 60_000
  }

  private anyEnabled(config: AgentConfig): boolean {
    return AGENT_PLUGINS.some(plugin => isEngineAutoUpdateEnabled(config, plugin.id))
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
    this.nextCheckAtMs = undefined
  }

  private scheduleNext(delayMs?: number): void {
    this.clearTimer()
    if (this.closing) return
    const config = this.deps.getConfig()
    if (!this.anyEnabled(config)) return
    const wait = delayMs ?? this.intervalMs()
    this.nextCheckAtMs = this.deps.clock() + wait
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.nextCheckAtMs = undefined
      if (this.closing) return
      void this.runOnce({ manual: false }).finally(() => {
        if (!this.closing) this.scheduleNext()
      })
    }, wait)
    this.timer.unref()
  }

  /** 配置保存后调用：刷新有效开关并按需重排定时器。 */
  onConfigChanged(): void {
    const config = this.deps.getConfig()
    for (const plugin of AGENT_PLUGINS) {
      const enabled = isEngineAutoUpdateEnabled(config, plugin.id)
      const prev = this.items.get(plugin.id)
      this.items.set(plugin.id, {
        ...(prev ?? { engine: plugin.id, status: 'idle' as const }),
        effectiveEnabled: enabled,
      })
    }
    if (this.deps.autoStart === false) return
    if (this.anyEnabled(config)) {
      if (this.timer === undefined) this.scheduleNext(5_000)
    } else {
      this.clearTimer()
    }
  }

  getStatus(): EngineAutoUpdateStatusResponse {
    const config = this.deps.getConfig()
    const list: EngineAutoUpdateItem[] = AGENT_PLUGINS.map(plugin => {
      const enabled = isEngineAutoUpdateEnabled(config, plugin.id)
      const prev = this.items.get(plugin.id)
      return {
        ...(prev ?? { engine: plugin.id, status: 'idle' as const }),
        effectiveEnabled: enabled,
      }
    })
    return {
      running: this.running,
      ...(this.lastCheckedAt !== undefined ? { lastCheckedAt: this.lastCheckedAt } : {}),
      ...(this.nextCheckAtMs !== undefined
        ? { nextCheckAt: new Date(this.nextCheckAtMs).toISOString() }
        : {}),
      items: list,
    }
  }

  /** 手动立即执行一轮版本检查与热更新下发（可限定单个引擎）。 */
  async runNow(engineFilter?: EngineName): Promise<EngineAutoUpdateRunResponse> {
    return this.runOnce({ manual: true, ...(engineFilter !== undefined ? { engineFilter } : {}) })
  }

  private async runOnce(options: {
    manual: boolean
    engineFilter?: EngineName
  }): Promise<EngineAutoUpdateRunResponse> {
    const nowMs = this.deps.clock()
    const checkedAt = new Date(nowMs).toISOString()
    if (this.running) {
      return { checkedAt, items: this.getStatus().items }
    }
    this.running = true
    try {
      const config = this.deps.getConfig()
      const targets = AGENT_PLUGINS.filter(plugin => {
        if (options.engineFilter !== undefined && plugin.id !== options.engineFilter) return false
        return options.manual
          ? options.engineFilter !== undefined || isEngineAutoUpdateEnabled(config, plugin.id)
          : isEngineAutoUpdateEnabled(config, plugin.id)
      })

      for (const plugin of AGENT_PLUGINS) {
        if (options.engineFilter !== undefined && plugin.id !== options.engineFilter) continue
        const enabled = isEngineAutoUpdateEnabled(config, plugin.id)
        if (!targets.some(target => target.id === plugin.id)) {
          this.items.set(plugin.id, {
            engine: plugin.id,
            effectiveEnabled: enabled,
            status: 'skipped',
            reason: '未开启自动热更新',
            updatedAt: checkedAt,
          })
        }
      }

      if (targets.length > 0) {
        let checkRes: EngineVersionsCheckResponse | undefined
        try {
          checkRes = await this.deps.checkEngineUpdates()
        } catch (error) {
          const reason = asProtocolError(error).message.slice(0, 500)
          for (const plugin of targets) {
            this.items.set(plugin.id, {
              engine: plugin.id,
              effectiveEnabled: isEngineAutoUpdateEnabled(config, plugin.id),
              status: 'failed',
              reason: `检查最新版本失败：${reason}`,
              updatedAt: checkedAt,
            })
          }
        }

        if (checkRes !== undefined) {
          const checkByEngine = new Map(checkRes.engines.map(item => [item.engine, item]))
          for (const plugin of targets) {
            const engine = plugin.id
            const enabled = isEngineAutoUpdateEnabled(config, engine)
            const checkItem = checkByEngine.get(engine)
            const configured =
              checkItem?.configuredVersion ??
              config.engineVersions?.[engine]?.version ??
              ENGINE_LOCK[engine]['linux-x64'].version

            if (checkItem?.error !== undefined) {
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'failed',
                fromVersion: configured,
                reason: checkItem.error.slice(0, 500),
                updatedAt: checkedAt,
              })
              continue
            }

            const latest = checkItem?.latestVersion
            if (latest === undefined || latest === configured) {
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'up-to-date',
                fromVersion: configured,
                toVersion: configured,
                updatedAt: checkedAt,
              })
              continue
            }

            const cmp = compareArtifactVersions(latest, configured)
            if (cmp !== null && cmp <= 0) {
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'up-to-date',
                fromVersion: configured,
                toVersion: configured,
                reason: `当前版本 ${configured} 已不低于最新版本 ${latest}`,
                updatedAt: checkedAt,
              })
              continue
            }

            if (!options.manual && this.failedVersions.get(engine) === latest) {
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'skipped',
                fromVersion: configured,
                toVersion: latest,
                reason: `版本 ${latest} 上次热更新失败，已自动跳过防循环`,
                updatedAt: checkedAt,
              })
              continue
            }

            try {
              const applied = await this.deps.updateEngineVersions({
                targets: { [engine]: latest },
                applyOnline: true,
              })
              this.failedVersions.delete(engine)
              this.deps.logger.info(
                `engine auto hot-update: ${engine} ${configured} -> ${latest} (dispatched=${applied.dispatched.length})`,
              )
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'updated',
                fromVersion: configured,
                toVersion: latest,
                dispatchedDevices: applied.dispatched.length,
                updatedAt: checkedAt,
              })
            } catch (error) {
              const reason = asProtocolError(error).message.slice(0, 500)
              this.failedVersions.set(engine, latest)
              this.deps.logger.warn(
                `engine auto hot-update failed for ${engine} -> ${latest}: ${reason}`,
              )
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'failed',
                fromVersion: configured,
                toVersion: latest,
                reason,
                updatedAt: checkedAt,
              })
            }
          }
        }
      }

      this.lastCheckedAt = checkedAt
      return {
        checkedAt,
        items: this.getStatus().items,
      }
    } finally {
      this.running = false
    }
  }

  close(): void {
    this.closing = true
    this.clearTimer()
  }
}
