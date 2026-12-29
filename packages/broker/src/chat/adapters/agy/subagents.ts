import { existsSync } from 'node:fs'

import type { ChatToolDetail, ChatToolStatus } from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import { stringField } from '../shared/parse.js'
import {
  isCompletedSubagentState,
  isFailedSubagentState,
  isTerminatedSubagentState,
  readAgySubagentDescriptorsSync,
  readChildTranscriptTailAsync,
  readChildTranscriptTailSync,
  readSingleSubagentDescriptorSync,
  scanChildTranscriptStepsAsync,
} from './subagentDisk.js'
import {
  buildSubagentToolCallEvent,
  createSyntheticSubagentRecord,
  DEFAULT_ACTIVE_CHILD_TOOL_STALE_MS,
  DEFAULT_DESCRIPTOR_IDLE_GRACE_MS,
  DEFAULT_STALE_RUNNING_TIMEOUT_MS,
  DEFAULT_SUBAGENT_POLL_MS,
  DEFAULT_UNBOUND_TIMEOUT_MS,
  DESCRIPTOR_FRESH_WINDOW_MS,
  parseAgyChildToolCallId,
  pickClosestByTime,
  sameDetail,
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
      if (input.role.length > 0 && input.role !== record.role) {
        record.role = input.role
        metadataChanged = true
      }
      if (input.typeName !== undefined && input.typeName !== record.typeName) {
        record.typeName = input.typeName
        metadataChanged = true
      }
      if (input.summary !== record.summary) {
        record.summary = input.summary
        metadataChanged = true
      }
      if (input.detail !== undefined && !sameDetail(input.detail, record.detail)) {
        record.detail = input.detail
        metadataChanged = true
      }
      if (input.input !== undefined && input.input !== record.input) {
        record.input = input.input
        metadataChanged = true
      }
    }
    if (input.childRef !== undefined && record.childRef === undefined) {
      this.bindChild(record, input.childRef)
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
    if (extractedChildRef !== undefined) this.bindChild(record, extractedChildRef)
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

  /** 将 `<childConvId>:<toolId>` 解析为父 `invoke_subagent` 的 `toolId`（优先匹配未绑定 invoke_subagent，必要时合成父卡）。 */
  resolveParentToolId(childConvId: string, cb: AgySubagentEmitCallbacks): string {
    this.pollCallbacks = cb
    let toolId = this.toolIdByChildId.get(childConvId)
    if (toolId === undefined) {
      this.syncBindingsFromDisk(cb.sessionId)
      toolId = this.toolIdByChildId.get(childConvId)
    }
    if (toolId !== undefined) {
      const record = this.byToolId.get(toolId)
      if (record !== undefined && record.status !== 'running') {
        this.reactivateRecord(record, cb)
      }
      return toolId
    }

    // 早到子工具：优先匹配同 role 或唯一未绑定的 running invoke_subagent，避免生成重复合成卡片。
    const desc = readSingleSubagentDescriptorSync(cb.sessionId, childConvId)
    const unbound = [...this.byToolId.values()].filter(
      item => item.status === 'running' && item.childRef === undefined,
    )
    if (unbound.length > 0) {
      let matched: AgySubagentRecord | undefined
      if (desc?.role !== undefined) {
        const exact = unbound.filter(
          item =>
            item.role === desc.role &&
            (item.typeName === undefined ||
              desc.typeName === undefined ||
              item.typeName === desc.typeName),
        )
        const pool = exact.length > 0 ? exact : unbound.filter(item => item.role === desc.role)
        matched = pickClosestByTime(pool, desc.mtimeMs, item => item.startedAt)
      }
      if (matched === undefined && unbound.length === 1) {
        matched = unbound[0]
      }
      if (matched !== undefined) {
        this.bindChild(matched, childConvId)
        this.emitRecord(matched, cb)
        this.ensurePolling()
        return matched.toolId
      }
    }

    // 恢复会话后的孤立子工具：读取 subagents/<childConvId>.json 合成父子代理卡，避免泄漏到主对话流。
    const record = createSyntheticSubagentRecord(childConvId, desc, this.now())
    this.byToolId.set(record.toolId, record)
    this.bindChild(record, childConvId)
    this.emitRecord(record, cb)
    this.ensurePolling()
    return record.toolId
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
    this.bindChild(record, childConvId)
    this.emitRecord(record, cb)
    this.ensurePolling()
  }

  noteChildToolStatus(childConvId: string, toolCallId: string, status: ChatToolStatus): void {
    const nowMs = this.now()
    const parentToolId = this.toolIdByChildId.get(childConvId)
    if (parentToolId !== undefined) {
      const parentRecord = this.byToolId.get(parentToolId)
      if (parentRecord !== undefined) parentRecord.lastProgressAt = nowMs
    }
    let activeMap = this.activeChildTools.get(childConvId)
    if (status === 'running' || status === 'started') {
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
        if (desc !== undefined && isFailedSubagentState(desc.state)) {
          await this.refreshChildStepCount(record)
          this.finishRecord(record, 'failed', '子代理执行失败', cb)
          continue
        }
        if (desc !== undefined && isTerminatedSubagentState(desc.state)) {
          await this.refreshChildStepCount(record)
          const tailRes = await readChildTranscriptTailAsync(record.childRef)
          const last = tailRes.kind === 'read' ? tailRes.tail?.last : undefined
          const lastType = typeof last?.type === 'string' ? last.type.toUpperCase() : ''
          const lastStatus = typeof last?.status === 'string' ? last.status.toUpperCase() : ''
          if (lastType === 'PLANNER_RESPONSE' && (lastStatus === 'ERROR' || lastStatus === 'FAILED')) {
            this.finishRecord(record, 'failed', stringField(last?.content) ?? '子代理执行失败', cb)
          } else {
            this.finishRecord(record, 'cancelled', last !== undefined ? stringField(last.content) : undefined, cb)
          }
          continue
        }
        await this.checkChildTranscript(record, cb, nowMs)
        if (record.status !== 'running') continue
        if (this.hasFreshActiveChildTools(record.childRef, nowMs)) continue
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
        }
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
    const activeMap = this.activeChildTools.get(childId)
    if (activeMap === undefined) return false
    for (const [toolCallId, updatedAt] of activeMap) {
      if (nowMs - updatedAt > this.activeChildToolStaleMs) {
        activeMap.delete(toolCallId)
      }
    }
    if (activeMap.size === 0) {
      this.activeChildTools.delete(childId)
      return false
    }
    return true
  }

  private bindChild(record: AgySubagentRecord, childConvId: string): void {
    const prevToolId = this.toolIdByChildId.get(childConvId)
    if (prevToolId !== undefined && prevToolId !== record.toolId) {
      const prevRecord = this.byToolId.get(prevToolId)
      if (prevRecord?.synthetic === true) {
        if (record.completedAtFileSize === undefined && prevRecord.completedAtFileSize !== undefined) {
          record.completedAtFileSize = prevRecord.completedAtFileSize
        }
        if (record.completedAtLineRaw === undefined && prevRecord.completedAtLineRaw !== undefined) {
          record.completedAtLineRaw = prevRecord.completedAtLineRaw
        }
        record.lastProgressAt = Math.max(record.lastProgressAt, prevRecord.lastProgressAt)
        this.byToolId.delete(prevToolId)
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
    const used = new Set<string>()
    for (const record of unbound) {
      const fresh = descriptors.filter(
        desc => !used.has(desc.conversationId) && desc.mtimeMs >= record.startedAt - DESCRIPTOR_FRESH_WINDOW_MS,
      )
      if (fresh.length === 0) continue
      const exactPool = fresh.filter(
        desc =>
          desc.role === record.role &&
          (record.typeName === undefined || desc.typeName === record.typeName),
      )
      const byRolePool = exactPool.length > 0 ? exactPool : fresh.filter(desc => desc.role === record.role)
      const matched =
        pickClosestByTime(byRolePool, record.startedAt, item => item.mtimeMs) ??
        (unbound.length === 1 && fresh.length === 1 ? fresh[0] : undefined)
      if (matched === undefined) continue
      used.add(matched.conversationId)
      this.bindChild(record, matched.conversationId)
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
  ): Promise<void> {
    const childId = record.childRef
    if (childId === undefined) return
    const stepsChanged = await this.refreshChildStepCount(record)
    if (stepsChanged) record.lastProgressAt = nowMs
    if (this.hasFreshActiveChildTools(childId, nowMs)) {
      if (stepsChanged) this.emitRecord(record, cb)
      return
    }

    const readRes = await readChildTranscriptTailAsync(childId, {
      ...(record.lastTranscriptMtimeMs !== undefined ? { knownMtimeMs: record.lastTranscriptMtimeMs } : {}),
      ...(record.lastTranscriptSize !== undefined ? { knownSize: record.lastTranscriptSize } : {}),
    })
    if (readRes.kind !== 'read') {
      if (stepsChanged) this.emitRecord(record, cb)
      return
    }
    record.lastTranscriptMtimeMs = readRes.mtimeMs
    record.lastTranscriptSize = readRes.size
    record.lastProgressAt = nowMs

    const tail = readRes.tail
    if (tail === undefined) {
      if (stepsChanged) this.emitRecord(record, cb)
      return
    }
    if (
      record.completedAtFileSize !== undefined &&
      tail.fileSize <= record.completedAtFileSize &&
      (record.completedAtLineRaw === undefined || tail.lastLineRaw === record.completedAtLineRaw)
    ) {
      if (stepsChanged) this.emitRecord(record, cb)
      return
    }

    const { last } = tail
    const type = typeof last.type === 'string' ? last.type.toUpperCase() : ''
    const status = typeof last.status === 'string' ? last.status.toUpperCase() : ''
    if (type !== 'PLANNER_RESPONSE') {
      if (stepsChanged) this.emitRecord(record, cb)
      return
    }
    if (status === 'ERROR' || status === 'FAILED') {
      record.completedAtFileSize = tail.fileSize
      record.completedAtLineRaw = tail.lastLineRaw
      this.finishRecord(record, 'failed', stringField(last.content) ?? '子代理执行失败', cb)
      return
    }
    if (status === 'CANCELLED') {
      record.completedAtFileSize = tail.fileSize
      record.completedAtLineRaw = tail.lastLineRaw
      this.finishRecord(record, 'cancelled', stringField(last.content), cb)
      return
    }
    const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : []
    if (status === 'DONE' && toolCalls.length === 0) {
      record.completedAtFileSize = tail.fileSize
      record.completedAtLineRaw = tail.lastLineRaw
      this.finishRecord(record, 'succeeded', stringField(last.content), cb)
      return
    }
    if (stepsChanged) this.emitRecord(record, cb)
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
    this.pollTimer = setInterval(() => {
      void this.pollOnce()
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  private maybeStopPolling(): void {
    const hasRunning = [...this.byToolId.values()].some(record => record.status === 'running')
    if (!hasRunning) this.stopPolling()
  }

  private stopPolling(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
  }
}
