import {
  AGENT_PLUGINS,
  ENGINE_LOCK,
  isEngineAutoUpdateEnabled,
  type AgentConfig,
  type EngineAutoUpdateItem,
  type EngineAutoUpdateRunResponse,
  type EngineAutoUpdateStatusResponse,
  type EngineName,
  type EngineVersionsCheckResponse,
  type EngineVersionsPutRequest,
  type EngineVersionsPutResponse,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'

const DEFAULT_CHECK_INTERVAL_MIN = 360
const MIN_CHECK_INTERVAL_MIN = 15
const DEFAULT_INITIAL_DELAY_MS = 60_000
const FAILURE_BACKOFF_MINUTES = [15, 60, 360] as const

interface FailedVersionState {
  version: string
  attempts: number
  nextRetryAtMs: number
}

const CORE_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/i
const STANDARD_PRERELEASE_PATTERN = /^(alpha|beta|rc|pre|canary|dev)(?:[.-].*|\d.*)?$/i

function comparePrerelease(a: string, b: string): number {
  const pa = a.split(/[.-]/)
  const pb = b.split(/[.-]/)
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i += 1) {
    const sa = pa[i]
    const sb = pb[i]
    if (sa === undefined) return -1
    if (sb === undefined) return 1
    const na = /^\d+$/.test(sa) ? Number(sa) : undefined
    const nb = /^\d+$/.test(sb) ? Number(sb) : undefined
    if (na !== undefined && nb !== undefined) {
      if (na !== nb) return na > nb ? 1 : -1
      continue
    }
    if (na !== undefined) return -1
    if (nb !== undefined) return 1
    const cmp = sa.localeCompare(sb)
    if (cmp !== 0) return cmp
  }
  return 0
}

/** 比较两个 SemVer 版本号（>0 表示 a 新于 b，0 表示相等，<0 表示旧，null 表示无法判定）。 */
export function compareEngineVersions(a: string, b: string): number | null {
  if (a === b) return 0
  const ma = CORE_PATTERN.exec(a.trim())
  const mb = CORE_PATTERN.exec(b.trim())
  if (ma === null || mb === null) return null
  for (let i = 1; i <= 3; i += 1) {
    const na = Number(ma[i])
    const nb = Number(mb[i])
    if (na !== nb) return na > nb ? 1 : -1
  }
  const sa = ma[4]
  const sb = mb[4]
  const aPre = sa !== undefined && STANDARD_PRERELEASE_PATTERN.test(sa)
  const bPre = sb !== undefined && STANDARD_PRERELEASE_PATTERN.test(sb)
  if (sa === undefined && bPre) return 1
  if (sb === undefined && aPre) return -1
  if (aPre && bPre && sa !== undefined && sb !== undefined) {
    return comparePrerelease(sa, sb)
  }
  return null
}

function errorMessageOf(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message.trim()
  return String(error)
}

export interface ZeroHubEngineAutoUpdaterDeps {
  getConfig: () => AgentConfig
  canWrite: () => boolean
  checkEngineUpdates: () => Promise<EngineVersionsCheckResponse>
  updateEngineVersions: (req: EngineVersionsPutRequest) => Promise<EngineVersionsPutResponse>
  onUpdated?: (rev: number) => void
  clock?: () => number
  logger?: Logger
  /** 测试或纯客户端模式可关闭后台定时器。 */
  autoStart?: boolean
  initialDelayMs?: number
}

/**
 * Zero-Hub 统一四引擎自动热更新编排器：
 * - 按 `config.engineAutoUpdate` 的全局/按插件开关检查最新稳定版；
 * - 严格 SemVer 仅向上升级（绝不自动降级），写入 `config.engineVersions` 并自动下发在线设备；
 * - 同一 `(engine, version)` 失败自动记录跳过，防止定时轮询失败循环；
 * - 后台定时任务仅在管理角色（`canWrite() === true`）节点执行。
 */
export class ZeroHubEngineAutoUpdater {
  private readonly deps: ZeroHubEngineAutoUpdaterDeps
  private readonly clock: () => number
  private readonly logger: Logger
  private readonly items = new Map<EngineName, EngineAutoUpdateItem>()
  private readonly failedVersions = new Map<EngineName, FailedVersionState>()
  private running = false
  private closing = false
  private lastCheckedAt: string | undefined
  private nextCheckAtMs: number | undefined
  private timer: NodeJS.Timeout | undefined

  constructor(deps: ZeroHubEngineAutoUpdaterDeps) {
    this.deps = deps
    this.clock = deps.clock ?? Date.now
    this.logger = deps.logger ?? silentLogger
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
    if (!this.anyEnabled(config) || !this.deps.canWrite()) return
    const wait = delayMs ?? this.intervalMs()
    this.nextCheckAtMs = this.clock() + wait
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

  /** 配置变更后刷新有效开关并按需重排定时器。 */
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
    if (this.anyEnabled(config) && this.deps.canWrite()) {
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
      return prev === undefined
        ? { engine: plugin.id, effectiveEnabled: enabled, status: 'idle' }
        : { ...prev, effectiveEnabled: enabled }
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

  runNow(engine?: EngineName): Promise<EngineAutoUpdateRunResponse> {
    return this.runOnce({ manual: true, ...(engine !== undefined ? { engine } : {}) })
  }

  private async runOnce(options: {
    manual: boolean
    engine?: EngineName
  }): Promise<EngineAutoUpdateRunResponse> {
    const checkedAt = new Date(this.clock()).toISOString()
    if (this.running) {
      return { checkedAt, items: this.getStatus().items }
    }
    if (!options.manual && !this.deps.canWrite()) {
      return { checkedAt, items: this.getStatus().items }
    }
    this.running = true
    try {
      const config = this.deps.getConfig()
      const scope =
        options.engine !== undefined
          ? AGENT_PLUGINS.filter(plugin => plugin.id === options.engine)
          : [...AGENT_PLUGINS]

      const targets: typeof scope = []
      for (const plugin of scope) {
        const enabled = isEngineAutoUpdateEnabled(config, plugin.id)
        if (options.manual || enabled) {
          targets.push(plugin)
        } else {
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
          const reason = errorMessageOf(error).slice(0, 500)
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
              ENGINE_LOCK[engine]?.['linux-x64'].version ??
              'system'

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

            const cmp = compareEngineVersions(latest, configured)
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

            const failedState = this.failedVersions.get(engine)
            const nowMs = this.clock()
            if (
              !options.manual &&
              failedState !== undefined &&
              failedState.version === latest &&
              nowMs < failedState.nextRetryAtMs
            ) {
              const remainMin = Math.max(1, Math.ceil((failedState.nextRetryAtMs - nowMs) / 60_000))
              this.items.set(engine, {
                engine,
                effectiveEnabled: enabled,
                status: 'skipped',
                fromVersion: configured,
                toVersion: latest,
                reason: `版本 ${latest} 上次热更新失败，冷却退避中（约 ${remainMin} 分钟后重试）`,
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
              this.deps.onUpdated?.(applied.rev)
              this.logger.info(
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
              const reason = errorMessageOf(error).slice(0, 500)
              const prevFailed = this.failedVersions.get(engine)
              const attempts =
                prevFailed !== undefined && prevFailed.version === latest
                  ? prevFailed.attempts + 1
                  : 1
              const backoffMin =
                FAILURE_BACKOFF_MINUTES[
                  Math.min(attempts - 1, FAILURE_BACKOFF_MINUTES.length - 1)
                ] ?? 360
              this.failedVersions.set(engine, {
                version: latest,
                attempts,
                nextRetryAtMs: this.clock() + backoffMin * 60_000,
              })
              this.logger.warn(
                `engine auto hot-update failed for ${engine} -> ${latest} (attempt=${attempts}, backoff=${backoffMin}m): ${reason}`,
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
