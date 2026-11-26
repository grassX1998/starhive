import {
  AGENT_PLUGINS,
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

import { asProtocolError, type Clock, type Logger } from './types.js'

const DEFAULT_CHECK_INTERVAL_MIN = 360
const MIN_CHECK_INTERVAL_MIN = 15
const DEFAULT_INITIAL_DELAY_MS = 60_000

export interface EngineAutoUpdaterDeps {
  getConfig: () => AgentConfig
  /** 兼容保留（旧测试可选注入）。 */
  checkEngineUpdates?: () => Promise<EngineVersionsCheckResponse>
  /** 兼容保留（旧测试可选注入）。 */
  updateEngineVersions?: (req: EngineVersionsPutRequest) => Promise<EngineVersionsPutResponse>
  updateSystemAllOnline: (engine: EngineName) => Promise<AgentConfigSystemEngineUpdateResponse>
  clock: Clock
  logger: Logger
  /** 测试可关闭自动定时器。 */
  autoStart?: boolean
  initialDelayMs?: number
}

/**
 * 统一系统引擎自动热更新编排器：
 * - 四引擎（claude / codex / opencode / agy）均统一走设备端原生自更新（`engines.updateSystem`）；
 * - 按 `config.engineAutoUpdate` 的全局默认开关与按插件独立覆盖开关决定是否自动升级；
 * - 按周期冷却防抖向在线且已安装对应引擎的设备派发自更新，不中断进行中的对话。
 */
export class EngineAutoUpdater {
  private readonly deps: EngineAutoUpdaterDeps
  private readonly items = new Map<EngineName, EngineAutoUpdateItem>()
  private readonly lastSystemUpdateAt = new Map<EngineName, number>()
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

  /** 手动立即执行一轮系统自更新检查与派发（可限定单个引擎）。 */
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

      const cooldownMs = this.intervalMs()
      for (const plugin of targets) {
        const engine = plugin.id
        const enabled = isEngineAutoUpdateEnabled(config, engine)
        const lastRun = this.lastSystemUpdateAt.get(engine)
        if (!options.manual && lastRun !== undefined && nowMs - lastRun < cooldownMs) {
          this.items.set(engine, {
            engine,
            effectiveEnabled: enabled,
            status: 'skipped',
            reason: '本周期内已触发过系统引擎自更新',
            updatedAt: checkedAt,
          })
          continue
        }
        try {
          const res = await this.deps.updateSystemAllOnline(engine)
          this.lastSystemUpdateAt.set(engine, nowMs)
          const failedCount = res.results.filter(item => item.status === 'failed').length
          this.deps.logger.info(
            `system engine auto-update: ${engine} (dispatched=${res.dispatched.length}, failed=${failedCount})`,
          )
          this.items.set(engine, {
            engine,
            effectiveEnabled: enabled,
            status:
              res.dispatched.length > 0
                ? 'updated'
                : failedCount > 0
                  ? 'failed'
                  : 'up-to-date',
            dispatchedDevices: res.dispatched.length,
            ...(failedCount > 0
              ? { reason: `${failedCount} 台设备触发自更新失败` }
              : res.dispatched.length === 0
                ? { reason: '暂无可更新的在线已安装设备' }
                : {}),
            updatedAt: checkedAt,
          })
        } catch (error) {
          this.items.set(engine, {
            engine,
            effectiveEnabled: enabled,
            status: 'failed',
            reason: asProtocolError(error).message.slice(0, 500),
            updatedAt: checkedAt,
          })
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
