import type { BrokerEvtBody, TaskRemoteStatus } from '@starhive/protocol'

import { loadChatState, readChatMeta, readMissionLedger } from '../chat/log.js'
import type { ChatMeta } from '../chat/storage/paths.js'
import { countRunningTasks } from '../chat/storage/state-reducer.js'
import { readTaskDeliveryState } from '../scm/deliveryStore.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import {
  isCiFailureHandledByAutopilot,
  isTaskAutoHandledByDeliveryOrCi,
} from './attentionGate.js'
import { isCronInspectTaskMeta } from './taskAutoRecycle.js'
import type { HostControlEvent } from './eventBus.js'
import { DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'

const MAX_REMOTE_SIGNATURE_ENTRIES = 1_000

/** 从任务元数据提取外部不可信污点来源（sourceTrust === 'untrusted' 或非空 taintSources）。 */
function extractMetaTaintSources(meta: Pick<ChatMeta, 'sourceTrust' | 'taintSources'>): string[] {
  const out: string[] = []
  if (meta.sourceTrust === 'untrusted') {
    out.push('source:untrusted')
  }
  if (meta.taintSources !== undefined) {
    for (const src of meta.taintSources) {
      const trimmed = src.trim()
      if (trimmed.length > 0 && !out.includes(trimmed)) out.push(trimmed)
    }
  }
  return out
}

export interface TaskBridgeEventDeps {
  brokerRoot: string
  isIgnoredChat?: (chatId: string) => boolean
  isHostAlive?: (chatId: string) => boolean
  now: () => Date
}

/** 追踪任务活跃决策与远端状态指纹，并将 Chat/Remote 事件翻译为单机 HostControlEvent。 */
export class TaskBridgeEventTranslator {
  private readonly lastRemoteEventSignature = new Map<string, string>()
  private readonly lastRemoteBoardSignature = new Map<string, string>()
  private readonly activeDecisionRequests = new Map<string, Set<string>>()

  constructor(private readonly deps: TaskBridgeEventDeps) {}

  private rememberSignature(map: Map<string, string>, chatId: string, signature: string): boolean {
    if (map.get(chatId) === signature) return false
    map.delete(chatId)
    map.set(chatId, signature)
    if (map.size > MAX_REMOTE_SIGNATURE_ENTRIES) {
      const oldestKey = map.keys().next().value
      if (oldestKey !== undefined) map.delete(oldestKey)
    }
    return true
  }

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
    this.lastRemoteEventSignature.delete(chatId)
    this.lastRemoteBoardSignature.delete(chatId)
    this.clearDecisionPending(chatId)
  }

  /** 将 ChatManager 实时流事件翻译为单机 HostControlEvent（全量覆盖 task.completed）。 */
  async translateChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<HostControlEvent | null> {
    if (body.subscriptionId !== undefined) return null
    if (this.deps.isIgnoredChat?.(body.chatId) === true) return null

    const ev = body.event
    if (
      ev.type === 'question_res' ||
      ev.type === 'approval_res' ||
      ev.type === 'workspace_promotion_res'
    ) {
      this.clearDecisionPending(body.chatId, ev.requestId)
      return null
    }
    if (ev.type === 'workspace_promoted') {
      this.clearDecisionPending(body.chatId)
      return null
    }
    const isTerminalToolCall =
      ev.type === 'tool_call' &&
      (ev.status === 'succeeded' || ev.status === 'failed' || ev.status === 'cancelled')
    if (
      ev.type !== 'turn_state' &&
      ev.type !== 'error' &&
      ev.type !== 'question_req' &&
      ev.type !== 'approval_req' &&
      ev.type !== 'workspace_promotion_req' &&
      !isTerminalToolCall
    ) {
      return null
    }
    if (ev.type === 'turn_state' && ev.state !== 'idle' && ev.state !== 'interrupted') {
      return null
    }
    const meta = await readChatMeta(this.deps.brokerRoot, body.chatId).catch(() => null)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined || meta.parentTask !== undefined) return null
    const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)
    const title = meta.title ?? meta.chatId
    const branch = meta.worktree?.branch
    const at = this.deps.now().toISOString()
    const metaTaints = extractMetaTaintSources(meta)
    const autoRepairFlowId =
      (meta.taskIntent ?? 'execute') === 'execute' ? meta.findingMeta?.sourceFlowId : undefined
    const base = {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      taskTitle: title,
      ...(branch !== undefined ? { branch } : {}),
      ...(meta.orchestrator !== undefined ? { orchestrator: meta.orchestrator } : {}),
      ...(meta.notifyOn !== undefined ? { notifyOn: meta.notifyOn } : {}),
      ...(autoRepairFlowId !== undefined ? { autoRepairFlowId } : {}),
      ...(autoRepairFlowId === undefined && isCronInspectTaskMeta(meta)
        ? { silentAutoArchive: true }
        : {}),
      ...(metaTaints.length > 0 ? { taintSources: metaTaints } : {}),
      ...(meta.autoEventChainDepth !== undefined && meta.autoEventChainDepth > 0
        ? { autoChainDepth: meta.autoEventChainDepth }
        : {}),
      at,
    }

    if (ev.type === 'question_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      const qText = ev.questions[0]?.question ?? '子任务提出了一个问题'
      const multiSuffix = ev.questions.length > 1 ? `（共 ${ev.questions.length} 题）` : ''
      return {
        ...base,
        source: 'task.decision_needed',
        requestId: ev.requestId,
        summary: `任务「${title}」(${meta.chatId}) 需要你决策${multiSuffix}：${qText.slice(0, 240)}`,
        dedupeKey: `q:${meta.chatId}:${ev.requestId}`,
      }
    }
    if (ev.type === 'approval_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      return {
        ...base,
        source: 'task.decision_needed',
        requestId: ev.requestId,
        summary: `任务「${title}」(${meta.chatId}) 等待审批：${ev.tool} ${ev.summary ?? ''}`.slice(0, 300),
        dedupeKey: `ap:${meta.chatId}:${ev.requestId}`,
      }
    }
    if (ev.type === 'workspace_promotion_req') {
      this.markDecisionPending(body.chatId, ev.requestId)
      const modeLabel =
        ev.targetMode === 'worktree'
          ? '隔离 Worktree'
          : ev.targetMode === 'copy'
            ? '副本工作区'
            : '原地可写'
      return {
        ...base,
        source: 'task.decision_needed',
        requestId: ev.requestId,
        summary: `任务「${title}」(${meta.chatId}) 申请晋升至${modeLabel}：${ev.reason.slice(0, 220)}`,
        dedupeKey: `prom:${meta.chatId}:${ev.requestId}`,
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
    let autoHandledByDeliveryOrCi = false
    const isIdleCompletion = (ev.type === 'turn_state' && ev.state === 'idle') || isTerminalToolCall
    if (isIdleCompletion) {
      if (this.activeDecisionRequests.has(body.chatId)) return null
      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      if (isTerminalToolCall && (loaded === null || loaded.state.turnState !== 'idle')) {
        return null
      }
      if (
        loaded !== null &&
        (loaded.state.questions.size > 0 ||
          loaded.state.pending.size > 0 ||
          loaded.state.promotions.size > 0)
      ) {
        return null
      }
      const hostAlive = this.deps.isHostAlive?.(body.chatId) ?? true
      if (loaded !== null && hostAlive) {
        const bg = countRunningTasks(loaded.state.runningTools, loaded.state.turnState)
        if (bg.runningSubagents > 0 || bg.runningBgTasks > 0) return null
      }
      // 0-Token AttentionGate：PR 自动合并/CI 运行中或 DeliveryAutopilot 自动处理中时仅标记供门控静默，
      // 不在翻译层直接截断，确保 Bot 显式注册的 task_event(on: ['completed']) Trigger 仍能稳定触发。
      const [remote, delivery] = await Promise.all([
        readTaskRemoteStatus(this.deps.brokerRoot, body.chatId).catch(() => null),
        readTaskDeliveryState(this.deps.brokerRoot, body.chatId).catch(() => null),
      ])
      autoHandledByDeliveryOrCi = isTaskAutoHandledByDeliveryOrCi(remote, delivery)
      // 0-Token 巡检任务静默：Cron plan/report_only 已有专属通知且宽限期后自动回收，正常 idle 完成不唤醒 LLM
      if (meta.notifyOn !== 'every_turn' && isCronInspectTaskMeta(meta) && remote?.pr === undefined) {
        const hasErrorEvent = loaded?.log.events.some(entry => entry.event.type === 'error') === true
        const hasAssistantReply = loaded?.state.messages.some(m => m.role === 'assistant') === true
        if (!hasErrorEvent || hasAssistantReply) {
          return null
        }
      }
      // 0-Token Mission 阶段静默：由 Broker MissionRunner 确定性推进的阶段子任务常规 idle 不唤醒 Bot LLM
      const parentMissionId = meta.orchestrator?.parentTaskId
      if (parentMissionId !== undefined) {
        const parentLedger = await readMissionLedger(this.deps.brokerRoot, parentMissionId).catch(
          () => null,
        )
        if (
          parentLedger !== null &&
          (parentLedger.phase === 'running' || parentLedger.phase === 'waiting_trigger')
        ) {
          return null
        }
      }
    }
    const stateDesc = isTerminalToolCall
      ? '后台子任务已全部完成'
      : ev.type === 'turn_state' && ev.state === 'idle'
        ? ev.reason === undefined
          ? '已完成本轮执行'
          : `已进入空闲（${ev.reason}）`
        : `已中断（${ev.type === 'turn_state' ? (ev.reason ?? 'interrupted') : 'interrupted'}）`
    return {
      ...base,
      source: 'task.completed',
      summary: `任务「${title}」(${meta.chatId}) ${stateDesc}`,
      dedupeKey: `end:${meta.chatId}:${body.seq}`,
      ...(autoHandledByDeliveryOrCi ? { autoHandledByDeliveryOrCi: true } : {}),
    }
  }

  /**
   * 检测远端 PR/CI/Delivery 状态变化：
   * - 任何影响状态板展示的字段变化（PR/Draft/CI/deliveryPhase/autoMerge）均返回 `boardChanged: true`，
   *   用于不经 LLM 实时推送 `state_board`；
   * - 仅对高信号异常/终态（PR 已合并、托管暂停、开放 PR 的 CI 失败）返回 `event` 以唤醒 Host Agent。
   */
  async inspectRemoteStatus(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<{ event: HostControlEvent | null; boardChanged: boolean; projectPath?: string }> {
    if (this.deps.isIgnoredChat?.(chatId) === true) return { event: null, boardChanged: false }
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined || meta.parentTask !== undefined) {
      this.lastRemoteEventSignature.delete(chatId)
      this.lastRemoteBoardSignature.delete(chatId)
      return { event: null, boardChanged: false }
    }
    const prNumber = status.pr?.number ?? 0
    const prState = status.pr?.state ?? 'none'
    const prDraft = status.pr?.draft === true ? '1' : '0'
    const ciState = status.pr !== undefined ? (status.ci?.state ?? 'none') : 'none'
    const deliveryPhase = status.delivery?.phase ?? 'none'
    const autoMerge =
      status.delivery !== undefined
        ? status.delivery.policy.autoMerge
          ? '1'
          : '0'
        : status.pr?.autoMergeEnabled === true
          ? '1'
          : '0'
    const boardSignature = `${prNumber}|${prState}|${prDraft}|${ciState}|${deliveryPhase}|${autoMerge}`
    const boardChanged = this.rememberSignature(
      this.lastRemoteBoardSignature,
      chatId,
      boardSignature,
    )

    const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)
    const pausedReason = status.delivery?.pausedReason ?? '需要人工介入'
    let eventSignature = 'none'
    if (prState === 'merged') {
      eventSignature = `merged|${prNumber}`
    } else if (deliveryPhase === 'paused') {
      eventSignature = `paused|${pausedReason}`
    } else if (
      prState === 'open' &&
      ciState === 'failed' &&
      !isCiFailureHandledByAutopilot(status.delivery)
    ) {
      eventSignature = `ci_failed|${prNumber}|${status.headSha ?? ''}`
    }
    const eventChanged = this.rememberSignature(
      this.lastRemoteEventSignature,
      chatId,
      eventSignature,
    )
    if (!eventChanged || eventSignature === 'none') {
      return { event: null, boardChanged, projectPath }
    }

    const title = meta.title ?? meta.chatId
    const branch = meta.worktree?.branch
    const at = this.deps.now().toISOString()
    const metaTaints = extractMetaTaintSources(meta)
    const autoRepairFlowId =
      (meta.taskIntent ?? 'execute') === 'execute' ? meta.findingMeta?.sourceFlowId : undefined
    const base = {
      scope: DEVICE_HOST_SCOPE,
      projectPath,
      chatId: meta.chatId,
      taskTitle: title,
      ...(branch !== undefined ? { branch } : {}),
      ...(meta.orchestrator !== undefined ? { orchestrator: meta.orchestrator } : {}),
      ...(meta.notifyOn !== undefined ? { notifyOn: meta.notifyOn } : {}),
      ...(autoRepairFlowId !== undefined ? { autoRepairFlowId } : {}),
      ...(autoRepairFlowId === undefined && isCronInspectTaskMeta(meta)
        ? { silentAutoArchive: true }
        : {}),
      ...(metaTaints.length > 0 ? { taintSources: metaTaints } : {}),
      ...(meta.autoEventChainDepth !== undefined && meta.autoEventChainDepth > 0
        ? { autoChainDepth: meta.autoEventChainDepth }
        : {}),
      at,
    }

    if (prState === 'merged') {
      const prLabel = `PR#${status.pr?.number ?? '?'}`
      return {
        event: {
          ...base,
          source: 'task.pr_merged',
          ...(status.pr?.number !== undefined ? { prNumber: status.pr.number } : {}),
          summary:
            autoRepairFlowId !== undefined
              ? `[自愈完成] 任务「${title}」(${chatId}) ${prLabel} 已自动合并（flow: ${autoRepairFlowId}），可按规则安全归档回收 Worktree`
              : `任务「${title}」(${chatId}) ${prLabel} 已合并，可按规则安全归档回收 Worktree`,
          dedupeKey: `merged:${chatId}`,
        },
        boardChanged,
        projectPath,
      }
    }
    if (deliveryPhase === 'paused') {
      return {
        event: {
          ...base,
          source: 'task.delivery_paused',
          summary: `任务「${title}」(${chatId}) 自动交付已暂停：${pausedReason}`,
          dedupeKey: `paused:${chatId}:${pausedReason}`,
        },
        boardChanged,
        projectPath,
      }
    }
    if (prState === 'open' && ciState === 'failed' && status.pr !== undefined) {
      const ciTaints = metaTaints.includes('ci_failed') ? metaTaints : [...metaTaints, 'ci_failed']
      return {
        event: {
          ...base,
          source: 'task.ci_failed',
          taintSources: ciTaints,
          summary: `任务「${title}」(${chatId}) PR#${status.pr.number} CI 检查失败`,
          dedupeKey: `ci_fail:${chatId}:${status.headSha ?? status.syncedAt}`,
        },
        boardChanged,
        projectPath,
      }
    }
    return { event: null, boardChanged, projectPath }
  }

  /** 将远端 PR/CI/Autopilot 状态变化翻译为高信号单机事件（带状态指纹去重）。 */
  async translateRemoteStatus(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<HostControlEvent | null> {
    const res = await this.inspectRemoteStatus(chatId, status)
    return res.event
  }
}
