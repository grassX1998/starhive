import type { ChatQuestion, ChatTodoItem, ChatToolDetail } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { isRecord, safeJson, stringField, truncate } from '../shared/parse.js'
import {
  buildAgyBgTaskRecord,
  classifyAgyBgTask,
  evaluateWorkflowChildrenTerminal,
  extractTopLevelSubagentRoleAndType,
  findLatestActiveWorkflow,
  formatAgyBgRunningOutput,
  hasAgyOneshotTimerFiredInTranscript,
  hasAgyWorkflowCompletedInTranscript,
  isAgyAsyncBgLaunch,
  isAgyPotentialCrossTurnBgTool,
  parseManageSubagentsKillAction,
  resolveControlToolBgSettlements,
  type AgyBgTaskRecord,
} from './bgTaskHelpers.js'
import {
  SUMMARY_LIMIT,
  extractAgySubagentRef,
  type ToolPresentation,
  type ToolState,
} from './helpers.js'
import {
  buildAgyQuestions,
  buildAgyToolState,
  diffOf,
  parseAgyPlanEntries,
  toolOutput,
  toolPresentation,
  toolStatus,
} from './protocol.js'
import { extractShortPromptTitle } from './subagentHelpers.js'
import {
  AgySubagentTracker,
  parseAgyChildToolCallId,
  type AgySubagentTrackerOptions,
} from './subagents.js'

export interface AgyToolUpdateCallbacks {
  sessionId: string | undefined
  redact: (text: string) => string
  redactDetail: (detail: ChatToolDetail) => ChatToolDetail
  onFirstSeen: () => void
  onTodo: (items: ChatTodoItem[]) => void
  onQuestion: (id: string, questions: ChatQuestion[]) => void
  emit: (event: AdapterEvent) => void
}

export interface AgyToolTrackerOptions extends AgySubagentTrackerOptions {
  oneshotTimerGraceMs?: number
  oneshotToolStaleGraceMs?: number
  now?: () => number
  checkOneshotTranscriptFired?: (
    sessionId: string | undefined,
    startedAt: number,
    expectedFireAt: number,
  ) => Promise<boolean>
  checkWorkflowTranscriptCompleted?: (
    sessionId: string | undefined,
    bgTaskId: string | undefined,
    startedAt: number,
  ) => Promise<'succeeded' | 'failed' | undefined>
}

export type AgyToolReconcileCallbacks = Pick<
  AgyToolUpdateCallbacks,
  'sessionId' | 'redact' | 'redactDetail' | 'emit'
>

export const AGY_ONESHOT_TIMER_GRACE_MS = 30_000
export const AGY_ONESHOT_TOOL_STALE_GRACE_MS = 120_000
const MAX_SAFE_TIMER_MS = 2_147_483_647

/** 跟踪 Antigravity ACP `tool_call` / `tool_call_update` 状态、子代理隔离与后台原语生命周期。 */
export class AgyToolTracker {
  private readonly tools = new Map<string, ToolState>()
  private readonly bgTasks = new Map<string, AgyBgTaskRecord>()
  private readonly workflowToolIdByChildId = new Map<string, string>()
  private readonly workflowChildren = new Map<string, Set<string>>()
  private readonly bgTimers = new Map<string, NodeJS.Timeout>()
  private readonly oneshotToolTimers = new Map<string, NodeJS.Timeout>()
  private readonly subagents: AgySubagentTracker
  private readonly oneshotTimerGraceMs: number
  private readonly oneshotToolStaleGraceMs: number
  private readonly now: () => number
  private readonly checkOneshotTranscriptFired: (
    sessionId: string | undefined,
    startedAt: number,
    expectedFireAt: number,
  ) => Promise<boolean>
  private readonly checkWorkflowTranscriptCompleted: (
    sessionId: string | undefined,
    bgTaskId: string | undefined,
    startedAt: number,
  ) => Promise<'succeeded' | 'failed' | undefined>

  constructor(options?: number | AgyToolTrackerOptions) {
    this.subagents = new AgySubagentTracker(options)
    const opts = typeof options === 'object' && options !== null ? options : undefined
    this.oneshotTimerGraceMs = Math.max(0, opts?.oneshotTimerGraceMs ?? AGY_ONESHOT_TIMER_GRACE_MS)
    this.oneshotToolStaleGraceMs = Math.max(0, opts?.oneshotToolStaleGraceMs ?? AGY_ONESHOT_TOOL_STALE_GRACE_MS)
    this.now = opts?.now ?? (() => Date.now())
    this.checkOneshotTranscriptFired = opts?.checkOneshotTranscriptFired ?? hasAgyOneshotTimerFiredInTranscript
    this.checkWorkflowTranscriptCompleted = opts?.checkWorkflowTranscriptCompleted ?? hasAgyWorkflowCompletedInTranscript
  }

  pathOf(toolCallId: string): string | undefined { return this.tools.get(toolCallId)?.path }
  isTrackedSubagent(toolId: string): boolean { return this.subagents.isTracked(toolId) }
  isTrackedBgTask(toolId: string): boolean { return this.bgTasks.has(toolId) }
  seedExistingSubagents(parentSessionId: string | undefined): void { this.subagents.seedExistingSubagents(parentSessionId) }
  pollSubagentsOnce(): Promise<void> { return this.subagents.pollOnce() }
  dispose(): void { this.clearAllTimers(); this.subagents.dispose() }

  hasActiveTopLevelTool(): boolean {
    for (const state of this.tools.values()) {
      if (state.parentId === undefined) return true
    }
    return false
  }

  /** 手动停止单个受跟踪的活跃子代理、后台原语或运行中顶层工具（用于 chat.stopTask 兜底解卡）。 */
  stopTrackedTask(
    req: { toolId: string; childRef?: string },
    cb: Pick<AgyToolUpdateCallbacks, 'sessionId' | 'redact' | 'redactDetail' | 'emit'>,
  ): boolean {
    if (this.subagents.stopTracked(req, cb)) {
      this.tools.delete(req.toolId)
      return true
    }
    const bg = this.bgTasks.get(req.toolId)
    if (bg !== undefined) {
      this.settleBgTask(bg, 'failed', '后台任务已停止', cb)
      return true
    }
    const active = this.tools.get(req.toolId)
    if (active !== undefined && active.parentId === undefined && active.reported === 'running') {
      this.clearOneshotToolTimer(req.toolId)
      this.tools.delete(req.toolId)
      this.emitSettledToolState(req.toolId, active, 'failed', '后台任务已停止', cb)
      return true
    }
    return false
  }

  /** Turn 结束时执行有界兜底自愈：仅收口普通同步残留工具与已超期一次性定时器，严禁误伤 daemon/cron/子代理/合法跨 turn 后台原语。 */
  reconcileOnTurnFinished(
    turnState: 'completed' | 'interrupted' | 'failed',
    cb: AgyToolReconcileCallbacks,
  ): void {
    const now = this.now()
    const terminalStatus = turnState === 'interrupted' ? 'cancelled' : 'failed'
    for (const [id, state] of [...this.tools.entries()]) {
      if (state.parentId !== undefined) continue
      if (this.subagents.isTracked(id)) continue
      if (isAgyPotentialCrossTurnBgTool(state)) {
        const { category, expectedFireAt } = classifyAgyBgTask(state)
        if (
          category === 'oneshot_timer' &&
          expectedFireAt !== undefined &&
          now >= expectedFireAt + this.oneshotToolStaleGraceMs
        ) {
          void this.checkAndSettleStaleOneshotTool(id, state, expectedFireAt, cb)
        }
        continue
      }
      this.clearOneshotToolTimer(id)
      this.tools.delete(id)
      if (state.reported !== 'running') continue
      this.emitSettledToolState(id, state, terminalStatus, '本轮已结束，未收到工具完成回执', cb)
    }
    this.reconcileExpiredOneshotTimers(cb)
    if (turnState === 'completed') {
      this.reconcileCompletedWorkflows(cb)
    }
  }

  /** 结算 `bgTasks` 中已超过 `expectedFireAt + oneshotTimerGraceMs` 的一次性定时器（不影响 cron/daemon 等其他类别）。 */
  reconcileExpiredOneshotTimers(cb: AgyToolReconcileCallbacks): number {
    const now = this.now()
    let settled = 0
    for (const record of [...this.bgTasks.values()]) {
      if (record.category !== 'oneshot_timer' || record.expectedFireAt === undefined) continue
      if (now < record.expectedFireAt + this.oneshotTimerGraceMs) continue
      this.settleBgTask(record, 'succeeded', '一次性定时任务已到期完成', cb)
      settled += 1
    }
    return settled
  }

  handleUpdate(update: Record<string, unknown>, cb: AgyToolUpdateCallbacks): void {
    const rawId = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (rawId.length === 0) return
    const id = rawId.slice(0, 128)
    const previous = this.tools.get(id)
    const status = toolStatus(update.status)
    const wasTrackedSubagent = this.subagents.isTracked(id)
    const childPrefix =
      previous?.childConvId !== undefined
        ? { childConvId: previous.childConvId }
        : parseAgyChildToolCallId(rawId, cb.sessionId)
    const activeWorkflow =
      childPrefix !== undefined
        ? findLatestActiveWorkflow(this.bgTasks.values(), this.tools.entries())
        : undefined
    const parentId =
      previous?.parentId ??
      (childPrefix !== undefined
        ? (this.workflowToolIdByChildId.get(childPrefix.childConvId) ??
          this.subagents.resolveParentToolId(childPrefix.childConvId, cb, {
            childStatus: status,
            ...(activeWorkflow !== undefined ? { activeWorkflow } : {}),
            onAttachWorkflowChild: (wfId, cid) => this.attachWorkflowChild(wfId, cid),
          }))
        : undefined)

    // 仅主会话工具首次出现时冲刷主思考块，避免子代理工具或已接管子代理的重复更新把主思考块切碎。
    if (previous === undefined && parentId === undefined && !wasTrackedSubagent) cb.onFirstSeen()

    const state = buildAgyToolState(update, previous)
    if (previous === undefined) state.startedAt = this.now()
    if (parentId !== undefined) state.parentId = parentId
    if (childPrefix !== undefined) state.childConvId = childPrefix.childConvId
    const rawInput = state.rawInput
    this.tools.set(id, state)

    // 仅主会话的 update_steps / ask_question 驱动父侧栏 PLAN 与问题卡。
    if (parentId === undefined) {
      if (state.name.toLowerCase() === 'update_steps' && Array.isArray(rawInput.steps)) {
        const items = parseAgyPlanEntries(rawInput.steps)
        if (items.length > 0) cb.onTodo(items)
      }
      if (state.name.toLowerCase() === 'ask_question') {
        const questions = buildAgyQuestions(rawInput)
        if (questions !== null) cb.onQuestion(id, questions)
        if (state.reported !== 'succeeded') {
          state.reported = 'succeeded'
          cb.emit({
            type: 'tool_call',
            id,
            name: truncate(state.name, 128),
            status: 'succeeded',
            summary: '等待用户回答问题',
            kind: 'question',
          })
        }
        this.tools.delete(id)
        return
      }
      if (!state.sentMessageToChild && state.name.toLowerCase() === 'send_message') {
        const recipient = stringField(rawInput.Recipient) ?? stringField(rawInput.recipient)
        if (recipient !== undefined) {
          state.sentMessageToChild = true
          this.subagents.noteMessageToChild(recipient, cb)
        }
      }
    }

    if (childPrefix !== undefined) {
      this.subagents.noteChildToolStatus(childPrefix.childConvId, id, status)
    }

    const content = Array.isArray(update.content) ? update.content.filter(isRecord) : []
    const diffs = content.filter(item => item.type === 'diff' && typeof item.path === 'string')
    const counts = diffs.map(item => diffOf(item))
    const presentation = toolPresentation(state, update.rawOutput, counts[0])
    const output = status === 'succeeded' || status === 'failed' ? toolOutput(update.rawOutput, content) : undefined
    const inputText = Object.keys(rawInput).length > 0 ? cb.redact(safeJson(rawInput)) : undefined
    const extractedChildRef =
      presentation.kind === 'task' ? extractAgySubagentRef(update.rawOutput, output) : undefined

    // 主会话的 invoke_subagent 是异步后台启动：ACP 返回 completed 仅代表启动成功，实际生命周期交由 AgySubagentTracker 跟踪。
    const isTopLevelSubagent =
      parentId === undefined &&
      (state.name === 'invoke_subagent' || presentation.kind === 'task')
    const sameReportedStatus = status === state.reported
    if (sameReportedStatus && !(isTopLevelSubagent && status === 'running')) return
    state.reported = status

    if (isTopLevelSubagent) {
      const { role, typeName } = extractTopLevelSubagentRoleAndType(
        rawInput,
        state.title,
        extractShortPromptTitle,
      )
      const spawnPayload = {
        toolId: id,
        name: state.name,
        role,
        ...(typeName !== undefined ? { typeName } : {}),
        summary: presentation.summary,
        ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
        ...(inputText !== undefined ? { input: inputText } : {}),
        ...(extractedChildRef !== undefined ? { childRef: extractedChildRef } : {}),
        startedAt: state.startedAt,
      }
      if (status === 'running') {
        const { record: tracked, metadataChanged } = this.subagents.registerSpawn(spawnPayload, cb)
        if (sameReportedStatus && !metadataChanged) return
        const childRef = tracked.childRef ?? extractedChildRef
        cb.emit({
          type: 'tool_call',
          id,
          name: truncate(state.name, 128),
          status: 'running',
          summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
          ...(inputText !== undefined ? { input: inputText } : {}),
          kind: 'task',
          ...(childRef !== undefined ? { childRef } : {}),
          ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
        })
        return
      }
      if (status === 'succeeded') {
        if (this.subagents.isLaunchCompleted(id)) {
          this.tools.delete(id)
          return
        }
        const isDirectCompleted = previous === undefined && !wasTrackedSubagent
        const { metadataChanged } = this.subagents.registerSpawn(spawnPayload, cb)
        if (this.subagents.handleLaunchCompleted(id, extractedChildRef, cb, metadataChanged || isDirectCompleted)) {
          this.tools.delete(id)
          return
        }
      } else {
        this.subagents.handleLaunchFailed(id)
      }
    }

    if (parentId === undefined && status === 'succeeded') {
      if (state.name.toLowerCase() === 'manage_subagents') {
        const killTarget = parseManageSubagentsKillAction(rawInput)
        if (killTarget !== undefined) this.subagents.settleKilledSubagents(killTarget, cb)
      }
      this.maybeSettleBgTasksFromControlTool(state, rawInput, update.rawOutput, output, cb)
      if (isAgyAsyncBgLaunch(state, update.rawOutput, output)) {
        this.clearOneshotToolTimer(id)
        this.registerBgTask(id, state, presentation, inputText, update.rawOutput, output, cb)
        this.tools.delete(id)
        return
      }
    }

    if (parentId === undefined && status === 'running') {
      const { category, expectedFireAt } = classifyAgyBgTask(state)
      if (category === 'oneshot_timer' && expectedFireAt !== undefined) {
        this.armOneshotToolTimer(id, state, expectedFireAt, cb)
      }
    }

    const durationMs =
      status === 'succeeded' || status === 'failed'
        ? Math.max(0, this.now() - state.startedAt)
        : undefined

    cb.emit({
      type: 'tool_call',
      id,
      name: truncate(state.name, 128),
      status,
      summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
      ...(inputText !== undefined ? { input: inputText } : {}),
      ...(output !== undefined && output.length > 0 ? { output: cb.redact(output) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(parentId !== undefined ? { parentId } : {}),
      ...(extractedChildRef !== undefined ? { childRef: extractedChildRef } : {}),
      ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    })
    // 仅主会话工具产出顶层 file_diff，避免子代理文件改动泄漏到主对话流底部。
    if (status === 'succeeded' && parentId === undefined) {
      for (const diff of counts) {
        cb.emit({ type: 'file_diff', path: diff.path, added: diff.added, removed: diff.removed, patch: diff.patch })
      }
    }
    if (status === 'succeeded' || status === 'failed') {
      this.clearOneshotToolTimer(id)
      this.tools.delete(id)
    }
  }

  private registerBgTask(
    toolId: string,
    state: ToolState,
    presentation: ToolPresentation,
    inputText: string | undefined,
    rawOutput: unknown,
    output: string | undefined,
    cb: AgyToolUpdateCallbacks,
  ): void {
    const record = buildAgyBgTaskRecord(toolId, state, presentation, inputText, rawOutput, output)
    this.bgTasks.set(toolId, record)
    if (record.category === 'oneshot_timer' && record.expectedFireAt !== undefined) {
      this.armOneshotBgTimer(record, cb)
    }
    cb.emit({
      type: 'tool_call',
      id: toolId,
      name: truncate(state.name, 128),
      status: 'running',
      summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
      ...(inputText !== undefined ? { input: inputText } : {}),
      output: cb.redact(formatAgyBgRunningOutput(output)),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
    })
  }

  private attachWorkflowChild(workflowToolId: string, childConvId: string): void {
    this.workflowToolIdByChildId.set(childConvId, workflowToolId)
    const children = this.workflowChildren.get(workflowToolId) ?? new Set<string>()
    children.add(childConvId)
    this.workflowChildren.set(workflowToolId, children)
  }

  private reconcileCompletedWorkflows(cb: AgyToolReconcileCallbacks): void {
    for (const record of [...this.bgTasks.values()]) {
      if (record.category !== 'workflow') continue
      const alreadySawTurnFinish = record.seenTurnFinish === true
      record.seenTurnFinish = true
      void this.checkAndSettleCompletedWorkflow(record, alreadySawTurnFinish, cb)
    }
  }

  private async checkAndSettleCompletedWorkflow(
    record: AgyBgTaskRecord,
    alreadySawTurnFinish: boolean,
    cb: AgyToolReconcileCallbacks,
  ): Promise<void> {
    const children = this.workflowChildren.get(record.toolId)
    if (children !== undefined && [...children].some(id => this.subagents.hasActiveChildTools(id))) return
    const transcriptOutcome = await this.checkWorkflowTranscriptCompleted(cb.sessionId, record.bgTaskId, record.startedAt).catch(() => undefined)
    const outcome =
      transcriptOutcome ??
      (alreadySawTurnFinish ? await evaluateWorkflowChildrenTerminal(children, id => this.subagents.hasActiveChildTools(id)) : undefined)
    if (outcome === undefined || this.bgTasks.get(record.toolId) !== record) return
    this.settleBgTask(record, outcome, outcome === 'failed' ? '后台工作流执行失败' : '后台工作流已完成', cb)
  }

  private maybeSettleBgTasksFromControlTool(
    state: ToolState,
    rawInput: Record<string, unknown>,
    rawOutput: unknown,
    output: string | undefined,
    cb: AgyToolUpdateCallbacks,
  ): void {
    if (this.bgTasks.size === 0) return
    const decisions = resolveControlToolBgSettlements(
      this.bgTasks.values(),
      state,
      rawInput,
      rawOutput,
      output,
    )
    for (const decision of decisions) {
      const record = this.bgTasks.get(decision.toolId)
      if (record !== undefined) this.settleBgTask(record, decision.status, decision.output, cb)
    }
  }

  private settleBgTask(
    record: AgyBgTaskRecord,
    status: 'succeeded' | 'failed' | 'cancelled',
    output: string | undefined,
    cb: Pick<AgyToolUpdateCallbacks, 'redact' | 'redactDetail' | 'emit'>,
  ): void {
    this.clearBgTimer(record.toolId)
    this.bgTasks.delete(record.toolId)
    cb.emit({
      type: 'tool_call',
      id: record.toolId,
      name: truncate(record.name, 128),
      status,
      summary: cb.redact(truncate(record.summary, SUMMARY_LIMIT)),
      ...(record.input !== undefined ? { input: record.input } : {}),
      ...(output !== undefined && output.length > 0 ? { output: cb.redact(output) } : {}),
      ...(record.kind !== undefined ? { kind: record.kind } : {}),
      ...(record.detail !== undefined ? { detail: cb.redactDetail(record.detail) } : {}),
      durationMs: Math.max(0, this.now() - record.startedAt),
    })
  }

  private armOneshotBgTimer(record: AgyBgTaskRecord, cb: AgyToolReconcileCallbacks): void {
    if (record.expectedFireAt === undefined) return
    this.clearBgTimer(record.toolId)
    const delayMs = Math.min(
      MAX_SAFE_TIMER_MS,
      Math.max(0, record.expectedFireAt + this.oneshotTimerGraceMs - this.now()),
    )
    const timer = setTimeout(() => {
      this.bgTimers.delete(record.toolId)
      const current = this.bgTasks.get(record.toolId)
      if (current === undefined || current.category !== 'oneshot_timer' || current.expectedFireAt === undefined) {
        return
      }
      if (this.now() < current.expectedFireAt + this.oneshotTimerGraceMs) {
        this.armOneshotBgTimer(current, cb)
        return
      }
      this.settleBgTask(current, 'succeeded', '一次性定时任务已到期完成', cb)
    }, delayMs)
    timer.unref?.()
    this.bgTimers.set(record.toolId, timer)
  }

  private armOneshotToolTimer(
    toolId: string,
    state: ToolState,
    expectedFireAt: number,
    cb: AgyToolReconcileCallbacks,
  ): void {
    if (this.oneshotToolTimers.has(toolId)) return
    const delayMs = Math.min(
      MAX_SAFE_TIMER_MS,
      Math.max(0, expectedFireAt + this.oneshotToolStaleGraceMs - this.now()),
    )
    const timer = setTimeout(() => {
      this.oneshotToolTimers.delete(toolId)
      const current = this.tools.get(toolId)
      if (current !== state || current.reported !== 'running') return
      if (this.now() < expectedFireAt + this.oneshotToolStaleGraceMs) {
        this.armOneshotToolTimer(toolId, current, expectedFireAt, cb)
        return
      }
      void this.checkAndSettleStaleOneshotTool(toolId, current, expectedFireAt, cb)
    }, delayMs)
    timer.unref?.()
    this.oneshotToolTimers.set(toolId, timer)
  }

  private async checkAndSettleStaleOneshotTool(
    toolId: string,
    state: ToolState,
    expectedFireAt: number,
    cb: AgyToolReconcileCallbacks,
  ): Promise<void> {
    const fired = await this.checkOneshotTranscriptFired(cb.sessionId, state.startedAt, expectedFireAt).catch(
      () => false,
    )
    if (!fired) return
    const current = this.tools.get(toolId)
    if (current !== state || current.reported !== 'running') return
    this.clearOneshotToolTimer(toolId)
    this.tools.delete(toolId)
    this.emitSettledToolState(toolId, current, 'succeeded', '一次性定时任务已到期完成', cb)
  }

  private emitSettledToolState(
    id: string,
    state: ToolState,
    status: 'succeeded' | 'failed' | 'cancelled',
    output: string,
    cb: Pick<AgyToolUpdateCallbacks, 'redact' | 'redactDetail' | 'emit'>,
  ): void {
    const presentation = toolPresentation(state, undefined, undefined)
    cb.emit({
      type: 'tool_call',
      id,
      name: truncate(state.name, 128),
      status,
      summary: cb.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
      output,
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(state.parentId !== undefined ? { parentId: state.parentId } : {}),
      ...(presentation.detail !== undefined ? { detail: cb.redactDetail(presentation.detail) } : {}),
      durationMs: Math.max(0, this.now() - state.startedAt),
    })
  }

  private clearBgTimer(toolId: string): void {
    const timer = this.bgTimers.get(toolId)
    if (timer !== undefined) { clearTimeout(timer); this.bgTimers.delete(toolId) }
  }

  private clearOneshotToolTimer(toolId: string): void {
    const timer = this.oneshotToolTimers.get(toolId)
    if (timer !== undefined) { clearTimeout(timer); this.oneshotToolTimers.delete(toolId) }
  }

  private clearAllTimers(): void {
    for (const timer of this.bgTimers.values()) clearTimeout(timer)
    this.bgTimers.clear()
    for (const timer of this.oneshotToolTimers.values()) clearTimeout(timer)
    this.oneshotToolTimers.clear()
  }

  failAllRunning(
    redact: (text: string) => string,
    redactDetail: (detail: ChatToolDetail) => ChatToolDetail,
    emit: (event: AdapterEvent) => void,
  ): void {
    this.clearAllTimers()
    const failedIds = new Set<string>()
    for (const [id, state] of this.tools) {
      if (state.reported !== 'running') continue
      failedIds.add(id)
      this.emitSettledToolState(id, state, 'failed', '引擎已退出，任务未完成', { redact, redactDetail, emit })
    }
    this.tools.clear()
    for (const record of [...this.bgTasks.values()]) {
      if (failedIds.has(record.toolId)) continue
      failedIds.add(record.toolId)
      this.settleBgTask(record, 'failed', '引擎已退出，任务未完成', { redact, redactDetail, emit })
    }
    this.bgTasks.clear()
    this.workflowToolIdByChildId.clear()
    this.workflowChildren.clear()
    this.subagents.failAllRunning(redact, redactDetail, event => {
      if (event.type === 'tool_call' && failedIds.has(event.id)) return
      emit(event)
    })
  }
}
