import type { BrokerEvtBody, TaskRemoteStatus } from '@starhive/protocol'

import { loadChatState, readChatMeta } from '../chat/log.js'
import type { HostControlEvent } from './eventBus.js'
import { DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'

const MAX_REMOTE_SIGNATURE_ENTRIES = 1_000

export interface TaskBridgeEventDeps {
  brokerRoot: string
  isIgnoredChat?: (chatId: string) => boolean
  now: () => Date
}

/** 追踪任务活跃决策与远端状态指纹，并将 Chat/Remote 事件翻译为单机 HostControlEvent。 */
export class TaskBridgeEventTranslator {
  private readonly lastRemoteSignature = new Map<string, string>()
  private readonly activeDecisionRequests = new Map<string, Set<string>>()

  constructor(private readonly deps: TaskBridgeEventDeps) {}

  markDecisionPending(chatId: string, requestId: string): void {
    let set = this.activeDecisionRequests.get(chatId)
    if (set === undefined) {
      set = new Set<string>()
      this.activeDecisionRequests.set(chatId, set)
    }
    set.add(requestId)
  }

  clearDecisionPending(chatId: string, requestId?: string): void {
    if (requestId === undefined) {
      this.activeDecisionRequests.delete(chatId)
      return
    }
    const set = this.activeDecisionRequests.get(chatId)
    if (set === undefined) return
    set.delete(requestId)
    if (set.size === 0) this.activeDecisionRequests.delete(chatId)
  }

  clearTask(chatId: string): void {
    this.lastRemoteSignature.delete(chatId)
    this.clearDecisionPending(chatId)
  }

  /** 将 ChatManager 实时流事件翻译为单机 HostControlEvent（全量覆盖 task.completed）。 */
  async translateChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<HostControlEvent | null> {
    if (body.subscriptionId !== undefined) return null
    if (this.deps.isIgnoredChat?.(body.chatId) === true) return null

    const ev = body.event
    if (ev.type === 'question_res' || ev.type === 'approval_res') {
      this.clearDecisionPending(body.chatId, ev.requestId)
      return null
    }
    if (
      ev.type !== 'turn_state' &&
      ev.type !== 'error' &&
      ev.type !== 'question_req' &&
      ev.type !== 'approval_req'
    ) {
      return null
    }
    if (ev.type === 'turn_state' && ev.state !== 'idle' && ev.state !== 'interrupted') {
      return null
    }
    const meta = await readChatMeta(this.deps.brokerRoot, body.chatId).catch(() => null)
    if (meta === null || meta.archived === true) return null
    const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)
    const title = meta.title ?? meta.chatId
    const branch = meta.worktree?.branch
    const at = this.deps.now().toISOString()
    const base = {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      taskTitle: title,
      ...(branch !== undefined ? { branch } : {}),
      at,
    }

    if (ev.type === 'question_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      const qText = ev.questions[0]?.question ?? '子任务提出了一个问题'
      const multiSuffix = ev.questions.length > 1 ? `（共 ${ev.questions.length} 题）` : ''
      return {
        ...base,
        source: 'task.decision_needed',
        summary: `任务「${title}」(${meta.chatId}) 需要你决策${multiSuffix}：${qText.slice(0, 240)}`,
        dedupeKey: `q:${meta.chatId}:${ev.requestId}`,
      }
    }
    if (ev.type === 'approval_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      return {
        ...base,
        source: 'task.decision_needed',
        summary: `任务「${title}」(${meta.chatId}) 等待审批：${ev.tool} ${ev.summary ?? ''}`.slice(0, 300),
        dedupeKey: `ap:${meta.chatId}:${ev.requestId}`,
      }
    }
    if (ev.type === 'error') {
      return {
        ...base,
        source: 'task.error',
        summary: `任务「${title}」(${meta.chatId}) 发生错误：${ev.message.slice(0, 240)}`,
        dedupeKey: `err:${meta.chatId}:${body.seq}`,
      }
    }
    if (ev.state === 'idle') {
      if (this.activeDecisionRequests.has(body.chatId)) return null
      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      if (loaded !== null && (loaded.state.questions.size > 0 || loaded.state.pending.size > 0)) {
        return null
      }
    }
    const stateDesc =
      ev.state === 'idle'
        ? ev.reason === undefined
          ? '已完成本轮执行'
          : `已进入空闲（${ev.reason}）`
        : `已中断（${ev.reason ?? 'interrupted'}）`
    return {
      ...base,
      source: 'task.completed',
      summary: `任务「${title}」(${meta.chatId}) ${stateDesc}`,
      dedupeKey: `end:${meta.chatId}:${body.seq}`,
    }
  }

  /** 将远端 PR/CI/Autopilot 状态变化翻译为高信号单机事件（带状态指纹去重）。 */
  async translateRemoteStatus(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<HostControlEvent | null> {
    if (this.deps.isIgnoredChat?.(chatId) === true) return null
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true) {
      this.lastRemoteSignature.delete(chatId)
      return null
    }
    const prState = status.pr?.state ?? 'none'
    const ciState = status.ci?.state ?? 'none'
    const deliveryPhase = status.delivery?.phase ?? 'none'
    const signature = `${prState}|${ciState}|${deliveryPhase}`
    if (this.lastRemoteSignature.get(chatId) === signature) return null
    this.lastRemoteSignature.delete(chatId)
    this.lastRemoteSignature.set(chatId, signature)
    if (this.lastRemoteSignature.size > MAX_REMOTE_SIGNATURE_ENTRIES) {
      const oldestKey = this.lastRemoteSignature.keys().next().value
      if (oldestKey !== undefined) this.lastRemoteSignature.delete(oldestKey)
    }

    const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)
    const title = meta.title ?? meta.chatId
    const branch = meta.worktree?.branch
    const at = this.deps.now().toISOString()
    const base = {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      taskTitle: title,
      ...(branch !== undefined ? { branch } : {}),
      at,
    }

    if (prState === 'merged') {
      return {
        ...base,
        source: 'task.pr_merged',
        summary: `任务「${title}」(${chatId}) PR#${status.pr?.number ?? '?'} 已合并，可按规则安全归档回收 Worktree`,
        dedupeKey: `merged:${chatId}`,
      }
    }
    if (deliveryPhase === 'paused') {
      const reason = status.delivery?.pausedReason ?? '需要人工介入'
      return {
        ...base,
        source: 'task.delivery_paused',
        summary: `任务「${title}」(${chatId}) 自动交付已暂停：${reason}`,
        dedupeKey: `paused:${chatId}:${reason}`,
      }
    }
    if (ciState === 'failed') {
      return {
        ...base,
        source: 'task.ci_failed',
        summary: `任务「${title}」(${chatId}) PR#${status.pr?.number ?? '?'} CI 检查失败`,
        dedupeKey: `ci_fail:${chatId}:${status.headSha ?? status.syncedAt}`,
      }
    }
    return null
  }
}
