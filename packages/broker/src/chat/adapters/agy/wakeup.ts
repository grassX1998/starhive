import type { ActiveTurn } from './helpers.js'
import { toolStatus } from './protocol.js'
import { parseAgyChildToolCallId } from './subagents.js'
import type { AgyToolTracker } from './tools.js'

/** 后台 Reactive Wakeup 合成 Turn 在无新输出且无活跃顶层工具后的默认静默收尾时间（毫秒）。 */
export const DEFAULT_WAKEUP_IDLE_MS = 1_500

export interface AgyWakeupHost {
  readonly tools: AgyToolTracker
  isClosed(): boolean
  isExitEmitted(): boolean
  getActiveTurn(): ActiveTurn | null
  setActiveTurn(turn: ActiveTurn | null): void
  nextTurnId(): string
  emitTurnStarted(turnId: string): void
  finishWakeupTurn(turn: ActiveTurn): void
}

/** 判定 ACP `tool_call` / `tool_call_update` 是否为主代理在后台唤醒后发起的顶层工具活动。 */
export function isTopLevelWakeupToolUpdate(
  update: Record<string, unknown>,
  sessionId: string | undefined,
  tools: AgyToolTracker,
): boolean {
  const rawId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
  if (rawId.length === 0) return false
  if (parseAgyChildToolCallId(rawId, sessionId) !== undefined) return false
  const id = rawId.slice(0, 128)
  if (tools.isTrackedSubagent(id) || tools.isTrackedBgTask(id)) return false
  if (update.sessionUpdate === 'tool_call') return true
  return toolStatus(update.status) === 'running'
}

/**
 * 管理 `agy` 后台 Reactive Wakeup 触发的合成 Turn 生命周期：
 * - 当 `active === null` 收到主代理推送的非空文本/思考/顶层工具时，自动开启合成 Turn（发出 `turn_started`）；
 * - 持续通过静默防抖定时器等待流式输出与顶层工具全部结束，然后正常补发 `assistant_message` 与 `turn_finished`；
 * - 若期间收到用户新 `send` / `steer` / `interrupt` / 进程退出，立即取消定时器并平滑收尾或移交。
 */
export class AgyWakeupController {
  private readonly idleMs: number
  private timer: NodeJS.Timeout | null = null

  constructor(idleMs = DEFAULT_WAKEUP_IDLE_MS) {
    this.idleMs = Math.max(10, idleMs)
  }

  clearTimer(): void {
    if (this.timer === null) return
    clearTimeout(this.timer)
    this.timer = null
  }

  ensureTurn(host: AgyWakeupHost): ActiveTurn | null {
    const existing = host.getActiveTurn()
    if (existing !== null) {
      if (existing.syntheticWakeup) this.scheduleSettle(host, existing)
      return existing
    }
    if (host.isClosed() || host.isExitEmitted()) return null
    const turnId = host.nextTurnId()
    const turn: ActiveTurn = {
      turnId,
      text: '',
      promptBlocks: [],
      hasToolActivity: false,
      promptGen: 1,
      autoRetryCount: 0,
      syntheticWakeup: true,
    }
    host.setActiveTurn(turn)
    host.emitTurnStarted(turnId)
    this.scheduleSettle(host, turn)
    return turn
  }

  touch(host: AgyWakeupHost): void {
    const active = host.getActiveTurn()
    if (active?.syntheticWakeup) this.scheduleSettle(host, active)
  }

  settleNow(host: AgyWakeupHost): void {
    const active = host.getActiveTurn()
    if (active === null || !active.syntheticWakeup) return
    this.clearTimer()
    host.finishWakeupTurn(active)
  }

  private scheduleSettle(host: AgyWakeupHost, turn: ActiveTurn): void {
    this.clearTimer()
    this.timer = setTimeout(() => {
      this.timer = null
      if (host.isClosed() || host.isExitEmitted()) return
      const current = host.getActiveTurn()
      if (current !== turn || !current.syntheticWakeup) return
      if (host.tools.hasActiveTopLevelTool()) return
      host.finishWakeupTurn(turn)
    }, this.idleMs)
    this.timer.unref?.()
  }
}
