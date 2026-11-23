import type { Logger } from '../log.js'
import type { TmuxManager } from '../tmux.js'

export interface TmuxProbeDeps {
  tmux: TmuxManager
  logger: Logger
  managed: boolean
  minDelayMs: number
  maxDelayMs: number
  isStopping: () => boolean
}

/**
 * 托管模式探测：tmux server 当前是否存活。server 不在时按 1s→30s 退避重试，
 * 恢复后记一条 info，后续操作正常。探测命令带 -N，绝不自行拉起 server。
 */
export class TmuxProbe {
  private timer: NodeJS.Timeout | null = null
  private delayMs: number
  private unavailableWarned = false

  constructor(private readonly deps: TmuxProbeDeps) {
    this.delayMs = deps.minDelayMs
  }

  async probe(): Promise<void> {
    if (!this.deps.managed || this.deps.isStopping()) return
    let alive: boolean
    try {
      alive = await this.deps.tmux.hasServer()
    } catch (error) {
      this.deps.logger.warn(`tmux server probe failed: ${(error as Error).message}`)
      this.schedule()
      return
    }
    if (this.deps.isStopping()) return

    if (!alive) {
      if (!this.unavailableWarned) {
        this.deps.logger.warn('tmux server is not running; waiting for systemd to restore it')
        this.unavailableWarned = true
      }
      this.schedule()
      return
    }

    if (this.unavailableWarned) {
      this.deps.logger.info('tmux server recovered')
    }
    this.unavailableWarned = false
    this.delayMs = this.deps.minDelayMs
  }

  schedule(): void {
    if (!this.deps.managed || this.deps.isStopping() || this.timer !== null) return
    const delay = this.delayMs
    this.delayMs = Math.min(this.deps.maxDelayMs, Math.max(this.deps.minDelayMs, delay * 2))
    this.timer = setTimeout(() => {
      this.timer = null
      void this.probe()
    }, delay)
    this.timer.unref?.()
  }

  clear(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
