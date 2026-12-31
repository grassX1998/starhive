import { existsSync } from 'node:fs'

import type { ChatToolDetail, ChatToolStatus } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import { stringField } from '../shared/parse.js'
import {
  evaluateChildTranscriptTerminal,
  isCompletedSubagentState,
  isFailedSubagentState,
  isTerminatedSubagentState,
  readAgySubagentDescriptorsSync,
  readChildTranscriptTailAsync,
  readChildTranscriptTailSync,
  readChildTranscriptTitleAsync,
  readChildTranscriptTitleSync,
  readSingleSubagentDescriptorSync,
  scanChildTranscriptStepsAsync,
} from './subagentDisk.js'
import {
  applySubagentMetadataBackfill,
  buildSubagentToolCallEvent,
  createSyntheticSubagentRecord,
  DEFAULT_ACTIVE_CHILD_TOOL_STALE_MS,
  DEFAULT_DESCRIPTOR_IDLE_GRACE_MS,
  DEFAULT_STALE_RUNNING_TIMEOUT_MS,
  DEFAULT_SUBAGENT_POLL_MS,
  DEFAULT_UNBOUND_TIMEOUT_MS,
  DESCRIPTOR_FRESH_WINDOW_MS,
  inheritSyntheticSubagentState,
  isPlaceholderSubagentRole,
  matchDescriptorsForUnbound,
  matchUnboundSubagentRecord,
  mergeSubagentSpawnMetadata,
  parseAgyChildToolCallId,
  pruneAndCheckActiveChildTools,
  type AgySubagentEmitCallbacks,
  type AgySubagentRecord,
  type AgySubagentTrackerOptions,
} from './subagentHelpers.js'

export {
  enrichAgySubagentEvents,
  readAgySubagentDescriptorsSync,
  type AgySubagentDescriptor,
  type EnrichAgySubagentOptions,
} from './subagentDisk.js'
export {
  parseAgyChildToolCallId,
  type AgySubagentEmitCallbacks,
  type AgySubagentRecord,
  type AgySubagentTrackerOptions,
} from './subagentHelpers.js'

/**
 * 跟踪 Antigravity 异步子代理（`invoke_subagent`）的绑定关系、子工具隔离与真实完成状态：
 * - `invoke_subagent` 在 ACP 中启动成功即返回 `completed`，但子代理仍在后台运行；
 * - 通过 `<parentBrainDir>/.system_generated/subagents/*.json` 与 `<childConvId>:` 工具前缀绑定 `childRef`；
 * - 异步尾部窗口轮询子代理元数据与 `<childBrainDir>/.system_generated/logs/transcript.jsonl` 判定真实完成/终止。
 */
export class AgySubagentTracker {
  private readonly byToolId = new Map<string, AgySubagentRecord>()
  private readonly toolIdByChildId = new Map<string, string>()
  private readonly preExistingChildIds = new Set<string>()
  private readonly activeChildTools = new Map<string, Map<string, number>>()
  private readonly pollIntervalMs: number
  private readonly activeChildToolStaleMs: number
  private readonly unboundTimeoutMs: number
  private readonly descriptorIdleGraceMs: number
  private readonly staleRunningTimeoutMs: number
  private readonly now: () => number
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollCallbacks: AgySubagentEmitCallbacks | null = null
  private polling = false

  constructor(options: number | AgySubagentTrackerOptions = DEFAULT_SUBAGENT_POLL_MS) {
    const cfg = typeof options === 'number' ? { pollIntervalMs: options } : options
    this.pollIntervalMs = cfg.pollIntervalMs ?? DEFAULT_SUBAGENT_POLL_MS
    this.activeChildToolStaleMs = cfg.activeChildToolStaleMs ?? DEFAULT_ACTIVE_CHILD_TOOL_STALE_MS
    this.unboundTimeoutMs = cfg.unboundTimeoutMs ?? DEFAULT_UNBOUND_TIMEOUT_MS
    this.descriptorIdleGraceMs = cfg.descriptorIdleGraceMs ?? DEFAULT_DESCRIPTOR_IDLE_GRACE_MS
    this.staleRunningTimeoutMs = cfg.staleRunningTimeoutMs ?? DEFAULT_STALE_RUNNING_TIMEOUT_MS
    this.now = cfg.now ?? (() => Date.now())
  }

  isTracked(toolId: string): boolean {
    return this.byToolId.has(toolId)
  }

  isLaunchCompleted(toolId: string): boolean {
    return this.byToolId.get(toolId)?.launchCompleted === true
  }

  /**
   * 在会话初始化/恢复拿到 `sessionId` 时记录磁盘上已有的子代理 ID：
   * 避免后续新调用同 `role` 的 `invoke_subagent` 错绑到重启前已完成的历史子代理。
   */
  seedExistingSubagents(parentSessionId: string | undefined): void {
    for (const desc of readAgySubagentDescriptorsSync(parentSessionId)) {
      if (!this.toolIdByChildId.has(desc.conversationId)) {
        this.preExistingChildIds.add(desc.conversationId)
      }
    }
  }

  registerSpawn(
    input: {
      toolId: string
      name: string
      role: string
      typeName?: string
      summary: string
      detail?: ChatToolDetail
      input?: string
      childRef?: string
      startedAt: number
    },
    cb: AgySubagentEmitCallbacks,
  ): { record: AgySubagentRecord; metadataChanged: boolean } {
    const existing = this.byToolId.get(input.toolId)
    let metadataChanged = false
    const nowMs = this.now()
    const record: AgySubagentRecord = existing ?? {
      toolId: input.toolId,
      name: input.name,
      role: input.role,
      ...(input.typeName !== undefined ? { typeName: input.typeName } : {}),
      summary: input.summary,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.input !== undefined ? { input: input.input } : {}),
      startedAt: input.startedAt,
      lastActivatedAt: nowMs,
      lastProgressAt: nowMs,
      status: 'running',
    }
    if (existing !== undefined) {
      metadataChanged = mergeSubagentSpawnMetadata(record, input)
    }
    if (input.childRef !== undefined && record.childRef === undefined) {
      this.bindChild(record, input.childRef, cb)
      metadataChanged = true
    }
    this.byToolId.set(input.toolId, record)
    this.pollCallbacks = cb
    if (record.childRef === undefined && record.status === 'running') {
      this.syncBindingsFromDisk(cb.sessionId)
    }
    return { record, metadataChanged }
  }

  /**
   * 当 ACP 返回 `invoke_subagent` `completed` 时决定是否保持 `running` 并启动后台轮询。
   * 返回 `true` 表示由 tracker 接管生命周期（已发出或将发出 `tool_call` 事件），调用方不再立刻标为 `succeeded`。
   */
  handleLaunchCompleted(
    toolId: string,
    extractedChildRef: string | undefined,
    cb: AgySubagentEmitCallbacks,
    forceEmit = false,
  ): boolean {
    const record = this.byToolId.get(toolId)
    if (record === undefined) return false
    record.launchCompleted = true
    if (record.status !== 'running') return true
    this.pollCallbacks = cb
    const prevChildRef = record.childRef
    if (extractedChildRef !== undefined) this.bindChild(record, extractedChildRef, cb)
    if (record.childRef === undefined) this.syncBindingsFromDisk(cb.sessionId)

    const parentBrainDir = resolveAgyBrainDir(cb.sessionId)
    const hasDiskContext =
      record.childRef !== undefined || (parentBrainDir !== undefined && existsSync(parentBrainDir))
    if (!hasDiskContext) {
      // 隔离单测等无磁盘 brain 目录且无 childRef 的模拟环境：回退由调用方直接标记完成。
      this.byToolId.delete(toolId)
      return false
    }

    if (forceEmit || (record.childRef !== undefined && record.childRef !== prevChildRef)) {
      this.emitRecord(record, cb)
    }
    this.ensurePolling()
    return true
  }

  /** `invoke_subagent` 自身启动失败时移除并释放绑定。 */
  handleLaunchFailed(toolId: string): void {
    const record = this.byToolId.get(toolId)
    if (record === undefined) return
    record.status = 'failed'
    if (record.childRef !== undefined) this.activeChildTools.delete(record.childRef)
    this.maybeStopPolling()
  }

  /** 将 `<childConvId>:<toolId>` 解析为父 `invoke_subagent` 或活跃 `run_workflow` 的 `toolId`。 */
  resolveParentToolId(
    childConvId: string,
    cb: AgySubagentEmitCallbacks,
    options: {
      childStatus?: ChatToolStatus
      activeWorkflow?: { toolId: string; startedAt: number }
      onAttachWorkflowChild?: (workflowToolId: string, childConvId: string) => void
    } = {},
  ): string {
    this.pollCallbacks = cb
    const isRunningChildTool =
      options.childStatus === undefined ||
      options.childStatus === 'running' ||
      options.childStatus === 'started'
    let toolId = this.toolIdByChildId.get(childConvId)
    if (toolId === undefined) {
      this.syncBindingsFromDisk(cb.sessionId)
      toolId = this.toolIdByChildId.get(childConvId)
    }
    if (toolId !== undefined) {
      const record = this.byToolId.get(toolId)
      if (record !== undefined && record.status !== 'running' && isRunningChildTool) {
        this.reactivateRecord(record, cb)
      }
      return toolId
    }

    // 读取 descriptor：无 descriptor 且存在活跃 run_workflow（且无更晚启动的未绑定 invoke_subagent）时，归属该 workflow 卡片（分叉 1A）。
    const desc = readSingleSubagentDescriptorSync(cb.sessionId, childConvId)
    const unbound = [...this.byToolId.values()].filter(
      item => item.status === 'running' && item.childRef === undefined,
    )
    if (
      desc === undefined &&
      options.activeWorkflow !== undefined &&
      !unbound.some(item => item.startedAt >= options.activeWorkflow!.startedAt)
    ) {
      options.onAttachWorkflowChild?.(options.activeWorkflow.toolId, childConvId)
      return options.activeWorkflow.toolId
    }
    const matched = matchUnboundSubagentRecord(unbound, desc)
    if (matched !== undefined) {
      this.bindChild(matched, childConvId, cb)
      this.emitRecord(matched, cb)
      this.ensurePolling()
      return matched.toolId
    }

    // 恢复会话或无活跃 run_workflow 的孤立子会话：优先从 descriptor 或子会话首行 prompt 提取命名后合成独立父卡。
    const fallbackTitle = desc?.role !== undefined ? undefined : readChildTranscriptTitleSync(childConvId)
    const record = createSyntheticSubagentRecord(childConvId, desc, this.now(), undefined, fallbackTitle)
    this.byToolId.set(record.toolId, record)
    this.bindChild(record, childConvId, cb)
    this.emitRecord(record, cb)
    this.ensurePolling()
    return record.toolId
  }

  /** 父会话通过 `manage_subagents(kill / kill_all)` 主动终止子代理时，立即结算对应 running 记录。 */
  settleKilledSubagents(target: 'all' | readonly string[], cb: AgySubagentEmitCallbacks): number {
    this.pollCallbacks = cb
    const targets = target === 'all' ? null : new Set(target)
    let settled = 0
    for (const record of this.byToolId.values()) {
      if (record.status !== 'running') continue
      if (targets !== null && (record.childRef === undefined || !targets.has(record.childRef))) continue
      this.finishRecord(record, 'cancelled', '子代理已终止', cb)
      settled += 1
    }
    return settled
  }

  /** 父会话通过 `send_message` 再次唤醒已完成子代理时，把父卡状态切回 `running`。 */
  noteMessageToChild(childConvId: string, cb: AgySubagentEmitCallbacks): void {
    this.pollCallbacks = cb
    const toolId = this.toolIdByChildId.get(childConvId)
    if (toolId !== undefined) {
      const record = this.byToolId.get(toolId)
      if (record === undefined || record.status === 'running') return
      this.reactivateRecord(record, cb)
      return
    }
    const desc = readSingleSubagentDescriptorSync(cb.sessionId, childConvId)
    if (desc === undefined) return
    const tail = readChildTranscriptTailSync(childConvId)
    const record = createSyntheticSubagentRecord(childConvId, desc, this.now(), tail)
    this.byToolId.set(record.toolId, record)
    this.bindChild(record, childConvId, cb)
    this.emitRecord(record, cb)
    this.ensurePolling()
  }

  noteChildToolStatus(childConvId: string, toolCallId: string, status: ChatToolStatus): void {
    const nowMs = this.now()
    const isRunning = status === 'running' || status === 'started'
    const parentToolId = this.toolIdByChildId.get(childConvId)
    if (parentToolId !== undefined) {
      const parentRecord = this.byToolId.get(parentToolId)
      if (parentRecord !== undefined && parentRecord.status === 'running') {
        parentRecord.lastProgressAt = nowMs
      }
    }
    let activeMap = this.activeChildTools.get(childConvId)
    if (isRunning) {
      if (activeMap === undefined) {
        activeMap = new Map()
        this.activeChildTools.set(childConvId, activeMap)
      }
      activeMap.set(toolCallId, nowMs)
      return
    }
    if (activeMap !== undefined) {
      activeMap.delete(toolCallId)
      if (activeMap.size === 0) this.activeChildTools.delete(childConvId)
    }
  }

  hasActiveChildTools(childId: string): boolean {
    return this.hasFreshActiveChildTools(childId, this.now())
  }

  /** 供单测与定时轮询共用的单次状态巡检。 */
  async pollOnce(): Promise<void> {
    if (this.polling) return
    const cb = this.pollCallbacks
    if (cb === null) {
      this.stopPolling()
      return
    }
    this.polling = true
    try {
      this.syncBindingsFromDisk(cb.sessionId)
      const running = [...this.byToolId.values()].filter(record => record.status === 'running')
      if (running.length === 0) {
        this.stopPolling()
        return
      }
      const nowMs = this.now()
      const descriptors = new Map(
        readAgySubagentDescriptorsSync(cb.sessionId).map(item => [item.conversationId, item]),
      )
      for (const record of running) {
        if (record.childRef === undefined) {
          if (nowMs - record.lastActivatedAt >= this.unboundTimeoutMs) {
            this.finishRecord(record, 'failed', '子代理启动超时，未检测到子会话', cb)
          }
          continue
        }
        const desc = descriptors.get(record.childRef)
        const fallbackTitle =
          desc?.role === undefined && isPlaceholderSubagentRole(record.role)
            ? await readChildTranscriptTitleAsync(record.childRef)
            : undefined
        const metadataBackfilled = applySubagentMetadataBackfill(record, desc, fallbackTitle)
        if (desc !== undefined && isFailedSubagentState(desc.state)) {
          await this.refreshChildStepCount(record)
          this.finishRecord(record, 'failed', '子代理执行失败', cb)
          continue
        }
        if (desc !== undefined && isTerminatedSubagentState(desc.state)) {
          await this.finishTerminatedRecord(record, cb)
          continue
        }
        const emittedInCheck = await this.checkChildTranscript(record, cb, nowMs, metadataBackfilled)
        if (record.status !== 'running') continue
        if (this.hasFreshActiveChildTools(record.childRef, nowMs)) {
          if (metadataBackfilled && !emittedInCheck) this.emitRecord(record, cb)
          continue
        }
        if (
          desc !== undefined &&
          isCompletedSubagentState(desc.state) &&
          (desc.mtimeMs >= record.lastActivatedAt - DESCRIPTOR_FRESH_WINDOW_MS ||
            nowMs - record.lastActivatedAt >= this.descriptorIdleGraceMs)
        ) {
          this.finishRecord(record, 'succeeded', undefined, cb)
          continue
        }
        if (nowMs - record.lastProgressAt >= this.staleRunningTimeoutMs) {
          this.finishRecord(record, 'failed', '子代理长时间无进展，已超时收敛', cb)
          continue
        }
        if (metadataBackfilled && !emittedInCheck) this.emitRecord(record, cb)
      }
      this.maybeStopPolling()
    } finally {
      this.polling = false
    }
  }

  /** 手动停止单个运行中的追踪子代理（发终态 tool_call 并清理轮询）。 */
  stopTracked(
    req: { toolId: string; childRef?: string },
    cb?: AgySubagentEmitCallbacks,
  ): boolean {
    const emitCb = cb ?? this.pollCallbacks
    const direct = this.byToolId.get(req.toolId)
    const byRefId = req.childRef !== undefined ? this.toolIdByChildId.get(req.childRef) : undefined
    const target = direct ?? (byRefId !== undefined ? this.byToolId.get(byRefId) : undefined)
    if (target === undefined || target.status !== 'running') return false
    if (emitCb !== null) {
      this.finishRecord(target, 'failed', '子代理已停止', emitCb)
    } else {
      target.status = 'failed'
      if (target.childRef !== undefined) this.activeChildTools.delete(target.childRef)
      this.maybeStopPolling()
    }
    return true
  }

  /** 引擎进程退出时把所有仍在运行中的子代理统一收尾为 `failed` 并停止轮询。 */
  failAllRunning(
    redact: (text: string) => string,
    redactDetail: (detail: ChatToolDetail) => ChatToolDetail,
    emit: (event: AdapterEvent) => void,
  ): void {
    this.stopPolling()
    const nowMs = this.now()
    for (const record of this.byToolId.values()) {
      if (record.status !== 'running') continue
      record.status = 'failed'
      emit(
        buildSubagentToolCallEvent(
          record,
          { redact, redactDetail },
          {
            output: '引擎已退出，任务未完成',
            durationMs: Math.max(0, nowMs - record.startedAt),
            includeInput: false,
          },
        ),
      )
    }
    this.byToolId.clear()
    this.toolIdByChildId.clear()
    this.preExistingChildIds.clear()
    this.activeChildTools.clear()
    this.pollCallbacks = null
  }

  dispose(): void {
    this.stopPolling()
  }

  private hasFreshActiveChildTools(childId: string, nowMs: number): boolean {
    return pruneAndCheckActiveChildTools(this.activeChildTools, childId, nowMs, this.activeChildToolStaleMs)
  }

  private bindChild(record: AgySubagentRecord, childConvId: string, cb?: AgySubagentEmitCallbacks): void {
    const prevToolId = this.toolIdByChildId.get(childConvId)
    if (prevToolId !== undefined && prevToolId !== record.toolId) {
      const prevRecord = this.byToolId.get(prevToolId)
      if (prevRecord?.synthetic === true) {
        inheritSyntheticSubagentState(record, prevRecord)
        this.byToolId.delete(prevToolId)
        if (prevRecord.status === 'running') {
          prevRecord.status = 'cancelled'
          const emitCb = cb ?? this.pollCallbacks
          if (emitCb !== null) {
            emitCb.emit(
              buildSubagentToolCallEvent(prevRecord, emitCb, {
                output: '已合并至主派发记录',
                durationMs: Math.max(0, this.now() - prevRecord.startedAt),
                includeInput: false,
              }),
            )
          }
        }
      }
    }
    record.childRef = childConvId
    record.lastProgressAt = this.now()
    this.toolIdByChildId.set(childConvId, record.toolId)
    this.preExistingChildIds.delete(childConvId)
  }

  private syncBindingsFromDisk(parentSessionId: string | undefined): void {
    const unbound = [...this.byToolId.values()].filter(
      record => record.status === 'running' && record.childRef === undefined,
    )
    if (unbound.length === 0) return
    const descriptors = readAgySubagentDescriptorsSync(parentSessionId).filter(
      desc => !this.toolIdByChildId.has(desc.conversationId) && !this.preExistingChildIds.has(desc.conversationId),
    )
    if (descriptors.length === 0) return
    for (const { record, desc } of matchDescriptorsForUnbound(unbound, descriptors)) {
      this.bindChild(record, desc.conversationId)
      if (this.pollCallbacks !== null) this.emitRecord(record, this.pollCallbacks)
    }
  }

  private async refreshChildStepCount(record: AgySubagentRecord): Promise<boolean> {
    const childId = record.childRef
    if (childId === undefined) return false
    const scanRes = await scanChildTranscriptStepsAsync(childId, {
      ...(record.stepScanOffset !== undefined ? { offset: record.stepScanOffset } : {}),
      ...(record.stepScanMtimeMs !== undefined ? { knownMtimeMs: record.stepScanMtimeMs } : {}),
      ...(record.stepScanSize !== undefined ? { knownSize: record.stepScanSize } : {}),
    })
    if (scanRes.kind !== 'read') return false
    const prevSteps = record.stepCount ?? 0
    const nextSteps = scanRes.reset ? scanRes.deltaSteps : prevSteps + scanRes.deltaSteps
    record.stepScanOffset = scanRes.nextOffset
    record.stepScanMtimeMs = scanRes.mtimeMs
    record.stepScanSize = scanRes.size
    if (nextSteps > 0 || scanRes.reset) record.stepCount = nextSteps
    return nextSteps !== prevSteps
  }

  private async checkChildTranscript(
    record: AgySubagentRecord,
    cb: AgySubagentEmitCallbacks,
    nowMs: number,
    forceEmitProgress = false,
  ): Promise<boolean> {
    const childId = record.childRef
    if (childId === undefined) return false
    const stepsChanged = await this.refreshChildStepCount(record)
    if (stepsChanged) record.lastProgressAt = nowMs
    const shouldEmitProgress = stepsChanged || forceEmitProgress
    const emitProgress = (): boolean => {
      if (!shouldEmitProgress) return false
      this.emitRecord(record, cb)
      return true
    }
    if (this.hasFreshActiveChildTools(childId, nowMs)) return emitProgress()

    const readRes = await readChildTranscriptTailAsync(childId, {
      ...(record.lastTranscriptMtimeMs !== undefined ? { knownMtimeMs: record.lastTranscriptMtimeMs } : {}),
      ...(record.lastTranscriptSize !== undefined ? { knownSize: record.lastTranscriptSize } : {}),
    })
    if (readRes.kind !== 'read') return emitProgress()

    const tail = readRes.tail
    // 解析不到完整行时严禁写入 mtime/size 缓存，避免截断或半行导致后续永久 unchanged 跳过。
    if (tail === undefined) return emitProgress()
    record.lastTranscriptMtimeMs = readRes.mtimeMs
    record.lastTranscriptSize = readRes.size
    record.lastProgressAt = nowMs

    if (
      record.completedAtFileSize !== undefined &&
      tail.fileSize <= record.completedAtFileSize &&
      (record.completedAtLineRaw === undefined || tail.lastLineRaw === record.completedAtLineRaw)
    ) {
      return emitProgress()
    }

    const terminal = evaluateChildTranscriptTerminal(tail)
    if (terminal !== undefined) {
      record.completedAtFileSize = tail.fileSize
      record.completedAtLineRaw = tail.lastLineRaw
      this.finishRecord(record, terminal.status, terminal.output, cb)
      return true
    }
    return emitProgress()
  }

  private reactivateRecord(record: AgySubagentRecord, cb: AgySubagentEmitCallbacks): void {
    const nowMs = this.now()
    record.status = 'running'
    record.lastActivatedAt = nowMs
    record.lastProgressAt = nowMs
    record.lastTranscriptMtimeMs = undefined
    record.lastTranscriptSize = undefined
    if (record.completedAtFileSize === undefined && record.childRef !== undefined) {
      const tail = readChildTranscriptTailSync(record.childRef)
      if (tail !== undefined) {
        record.completedAtFileSize = tail.fileSize
        record.completedAtLineRaw = tail.lastLineRaw
      }
    }
    this.emitRecord(record, cb)
    this.ensurePolling()
  }

  private async finishTerminatedRecord(
    record: AgySubagentRecord,
    cb: AgySubagentEmitCallbacks,
  ): Promise<void> {
    await this.refreshChildStepCount(record)
    const tailRes = record.childRef !== undefined ? await readChildTranscriptTailAsync(record.childRef) : undefined
    const tail = tailRes?.kind === 'read' ? tailRes.tail : undefined
    const terminal = tail !== undefined ? evaluateChildTranscriptTerminal(tail) : undefined
    if (terminal?.status === 'failed') {
      this.finishRecord(record, 'failed', terminal.output ?? '子代理执行失败', cb)
    } else {
      this.finishRecord(record, 'cancelled', tail !== undefined ? stringField(tail.last.content) : undefined, cb)
    }
  }

  private finishRecord(
    record: AgySubagentRecord,
    status: 'succeeded' | 'failed' | 'cancelled',
    output: string | undefined,
    cb: AgySubagentEmitCallbacks,
  ): void {
    record.status = status
    if (record.childRef !== undefined) {
      this.activeChildTools.delete(record.childRef)
    }
    cb.emit(
      buildSubagentToolCallEvent(record, cb, {
        ...(output !== undefined ? { output } : {}),
        durationMs: Math.max(0, this.now() - record.startedAt),
      }),
    )
    this.maybeStopPolling()
  }

  private emitRecord(record: AgySubagentRecord, cb: AgySubagentEmitCallbacks): void {
    cb.emit(buildSubagentToolCallEvent(record, cb))
  }

  private ensurePolling(): void {
    if (this.pollTimer !== null) return
    this.pollTimer = setInterval(() => void this.pollOnce(), this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  private maybeStopPolling(): void {
    if (![...this.byToolId.values()].some(record => record.status === 'running')) this.stopPolling()
  }

  private stopPolling(): void {
    if (this.pollTimer === null) return
    clearInterval(this.pollTimer)
    this.pollTimer = null
  }
}
