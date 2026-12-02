import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  type ChatToolDetail,
  type ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import { stringField, truncate } from '../shared/parse.js'
import {
  isKilledSubagentState,
  parseAgyTranscriptTail,
  readAgySubagentDescriptorsSync,
  readChildTranscriptTailSync,
  readSingleSubagentDescriptorSync,
  type AgySubagentDescriptor,
} from './subagentDisk.js'

export {
  enrichAgySubagentEvents,
  readAgySubagentDescriptorsSync,
  type AgySubagentDescriptor,
} from './subagentDisk.js'

const AGY_CHILD_TOOL_PREFIX_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i
const DEFAULT_SUBAGENT_POLL_MS = 1_500
const SUBAGENT_OUTPUT_LIMIT = 8_000
const SUMMARY_LIMIT = 200
const DESCRIPTOR_FRESH_WINDOW_MS = 5_000

export interface AgySubagentRecord {
  toolId: string
  name: string
  role: string
  typeName?: string
  summary: string
  detail?: ChatToolDetail
  input?: string
  childRef?: string
  startedAt: number
  lastActivatedAt: number
  status: 'running' | 'succeeded' | 'failed'
  completedAtLineCount?: number
  completedAtLineRaw?: string
  lastTranscriptMtimeMs?: number
  lastTranscriptSize?: number
}

export interface AgySubagentEmitCallbacks {
  sessionId: string | undefined
  redact: (text: string) => string
  redactDetail: (detail: ChatToolDetail) => ChatToolDetail
  emit: (event: AdapterEvent) => void
}

/** 识别 `agy acp` 转发的子代理工具调用 ID（`<childConversationId>:<toolCallId>`）。 */
export function parseAgyChildToolCallId(
  toolCallId: string,
  parentSessionId: string | undefined,
): { childConvId: string; innerToolCallId: string } | undefined {
  const match = AGY_CHILD_TOOL_PREFIX_RE.exec(toolCallId)
  if (match?.[1] === undefined || match[2] === undefined) return undefined
  const childConvId = match[1]
  if (parentSessionId !== undefined && childConvId.toLowerCase() === parentSessionId.toLowerCase()) {
    return undefined
  }
  return { childConvId, innerToolCallId: match[2] }
}

function sameDetail(a: ChatToolDetail | undefined, b: ChatToolDetail | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function pickClosestDescriptor(
  candidates: readonly AgySubagentDescriptor[],
  startedAt: number,
): AgySubagentDescriptor | undefined {
  let best: AgySubagentDescriptor | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const delta = Math.abs(candidate.mtimeMs - startedAt)
    if (delta < bestDelta) {
      best = candidate
      bestDelta = delta
    }
  }
  return best
}

/**
 * 跟踪 Antigravity 异步子代理（`invoke_subagent`）的绑定关系、子工具隔离与真实完成状态：
 * - `invoke_subagent` 在 ACP 中启动成功即返回 `completed`，但子代理仍在后台运行；
 * - 通过 `<parentBrainDir>/.system_generated/subagents/*.json` 与 `<childConvId>:` 工具前缀绑定 `childRef`；
 * - 轮询子代理元数据与 `<childBrainDir>/.system_generated/logs/transcript.jsonl` 判定真实完成/终止。
 */
export class AgySubagentTracker {
  private readonly byToolId = new Map<string, AgySubagentRecord>()
  private readonly toolIdByChildId = new Map<string, string>()
  private readonly preExistingChildIds = new Set<string>()
  private readonly activeChildTools = new Map<string, Set<string>>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollCallbacks: AgySubagentEmitCallbacks | null = null
  private polling = false

  constructor(private readonly pollIntervalMs = DEFAULT_SUBAGENT_POLL_MS) {}

  /**
   * 在会话初始化/恢复拿到 `sessionId` 时记录磁盘上已有的子代理 ID：
   * 避免后续新调用同 `role` 的 `invoke_subagent` 错绑到重启前已完成的历史子代理。
   */
  seedExistingSubagents(parentSessionId: string | undefined): void {
    const descriptors = readAgySubagentDescriptorsSync(parentSessionId)
    for (const desc of descriptors) {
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
    const record: AgySubagentRecord = existing ?? {
      toolId: input.toolId,
      name: input.name,
      role: input.role,
      ...(input.typeName !== undefined ? { typeName: input.typeName } : {}),
      summary: input.summary,
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
      ...(input.input !== undefined ? { input: input.input } : {}),
      startedAt: input.startedAt,
      lastActivatedAt: input.startedAt,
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
    this.maybeStopPolling()
  }

  /** 将 `<childConvId>:<toolId>` 解析为父 `invoke_subagent` 的 `toolId`（必要时绑定或合成父卡）。 */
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

    // 恢复会话或早到子工具：读取 subagents/<childConvId>.json 合成父子代理卡，避免泄漏到主对话流。
    const desc = readSingleSubagentDescriptorSync(cb.sessionId, childConvId)
    const record = this.createSyntheticRecord(childConvId, desc)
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
    // 恢复会话后内存尚未映射该子代理：若磁盘存在其 descriptor，则记录当前 transcript 基线后唤醒轮询。
    const desc = readSingleSubagentDescriptorSync(cb.sessionId, childConvId)
    if (desc === undefined) return
    const tail = readChildTranscriptTailSync(childConvId)
    const record = this.createSyntheticRecord(childConvId, desc, tail)
    this.emitRecord(record, cb)
    this.ensurePolling()
  }

  noteChildToolStatus(childConvId: string, toolCallId: string, status: ChatToolStatus): void {
    let activeSet = this.activeChildTools.get(childConvId)
    if (status === 'running' || status === 'started') {
      if (activeSet === undefined) {
        activeSet = new Set()
        this.activeChildTools.set(childConvId, activeSet)
      }
      activeSet.add(toolCallId)
      return
    }
    if (activeSet !== undefined) {
      activeSet.delete(toolCallId)
      if (activeSet.size === 0) this.activeChildTools.delete(childConvId)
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
      const descriptors = new Map(
        readAgySubagentDescriptorsSync(cb.sessionId).map(item => [item.conversationId, item]),
      )
      for (const record of running) {
        if (record.childRef === undefined) continue
        const desc = descriptors.get(record.childRef)
        if (desc !== undefined && isKilledSubagentState(desc.state)) {
          this.finishRecord(record, 'failed', '子代理已终止', cb)
          continue
        }
        await this.checkChildTranscript(record, cb)
      }
      this.maybeStopPolling()
    } finally {
      this.polling = false
    }
  }

  /** 引擎进程退出时把所有仍在运行中的子代理统一收尾为 `failed` 并停止轮询。 */
  failAllRunning(
    redact: (text: string) => string,
    redactDetail: (detail: ChatToolDetail) => ChatToolDetail,
    emit: (event: AdapterEvent) => void,
  ): void {
    this.stopPolling()
    for (const record of this.byToolId.values()) {
      if (record.status !== 'running') continue
      record.status = 'failed'
      emit({
        type: 'tool_call',
        id: record.toolId,
        name: truncate(record.name, 128),
        status: 'failed',
        summary: redact(truncate(record.summary, SUMMARY_LIMIT)),
        output: '引擎已退出，任务未完成',
        kind: 'task',
        ...(record.childRef !== undefined ? { childRef: record.childRef } : {}),
        ...(record.detail !== undefined ? { detail: redactDetail(record.detail) } : {}),
        durationMs: Math.max(0, Date.now() - record.startedAt),
      })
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

  private createSyntheticRecord(
    childConvId: string,
    desc: AgySubagentDescriptor | undefined,
    baselineTail?: { lineCount: number; lastLineRaw: string },
  ): AgySubagentRecord {
    const syntheticId = `agy-subagent-${childConvId}`.slice(0, 128)
    const role = desc?.role ?? '子代理任务'
    const typeName = desc?.typeName
    const detail: ChatToolDetail = {
      description: role.slice(0, MAX_CHAT_TEXT_CHARS),
      ...(typeName !== undefined && typeName.length <= 128 ? { subagentType: typeName } : {}),
    }
    const now = Date.now()
    const record: AgySubagentRecord = {
      toolId: syntheticId,
      name: 'invoke_subagent',
      role,
      ...(typeName !== undefined ? { typeName } : {}),
      summary: `委派子任务 ${role}`,
      detail,
      childRef: childConvId,
      startedAt: now,
      lastActivatedAt: now,
      status: 'running',
      ...(baselineTail !== undefined
        ? {
            completedAtLineCount: baselineTail.lineCount,
            completedAtLineRaw: baselineTail.lastLineRaw,
          }
        : {}),
    }
    this.byToolId.set(syntheticId, record)
    this.bindChild(record, childConvId)
    return record
  }

  private bindChild(record: AgySubagentRecord, childConvId: string): void {
    record.childRef = childConvId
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
        pickClosestDescriptor(byRolePool, record.startedAt) ??
        (unbound.length === 1 && fresh.length === 1 ? fresh[0] : undefined)
      if (matched === undefined) continue
      used.add(matched.conversationId)
      this.bindChild(record, matched.conversationId)
      if (this.pollCallbacks !== null) this.emitRecord(record, this.pollCallbacks)
    }
  }

  private async checkChildTranscript(
    record: AgySubagentRecord,
    cb: AgySubagentEmitCallbacks,
  ): Promise<void> {
    const childId = record.childRef
    if (childId === undefined) return
    if ((this.activeChildTools.get(childId)?.size ?? 0) > 0) return

    const childBrainDir = resolveAgyBrainDir(childId)
    if (childBrainDir === undefined) return
    const transcriptPath = join(childBrainDir, '.system_generated', 'logs', 'transcript.jsonl')
    let info
    try {
      info = await stat(transcriptPath)
    } catch {
      return
    }
    if (
      record.lastTranscriptMtimeMs === info.mtimeMs &&
      record.lastTranscriptSize === info.size
    ) {
      return
    }
    let raw: string
    try {
      raw = await readFile(transcriptPath, 'utf8')
    } catch {
      return
    }
    record.lastTranscriptMtimeMs = info.mtimeMs
    record.lastTranscriptSize = info.size

    const tail = parseAgyTranscriptTail(raw)
    if (tail === undefined) return
    if (
      record.completedAtLineCount !== undefined &&
      tail.lineCount <= record.completedAtLineCount
    ) {
      return
    }
    if (
      record.completedAtLineRaw !== undefined &&
      tail.lastLineRaw === record.completedAtLineRaw
    ) {
      return
    }

    const { last } = tail
    const type = typeof last.type === 'string' ? last.type.toUpperCase() : ''
    const status = typeof last.status === 'string' ? last.status.toUpperCase() : ''
    if (type !== 'PLANNER_RESPONSE') return
    if (status === 'ERROR' || status === 'FAILED' || status === 'CANCELLED') {
      record.completedAtLineCount = tail.lineCount
      record.completedAtLineRaw = tail.lastLineRaw
      const errText = stringField(last.content) ?? '子代理执行失败'
      this.finishRecord(record, 'failed', errText, cb)
      return
    }
    const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : []
    if (status === 'DONE' && toolCalls.length === 0) {
      record.completedAtLineCount = tail.lineCount
      record.completedAtLineRaw = tail.lastLineRaw
      const summaryText = stringField(last.content)
      this.finishRecord(record, 'succeeded', summaryText, cb)
    }
  }

  private reactivateRecord(record: AgySubagentRecord, cb: AgySubagentEmitCallbacks): void {
    record.status = 'running'
    record.lastActivatedAt = Date.now()
    record.lastTranscriptMtimeMs = undefined
    record.lastTranscriptSize = undefined
    if (record.completedAtLineCount === undefined && record.childRef !== undefined) {
      const tail = readChildTranscriptTailSync(record.childRef)
      if (tail !== undefined) {
        record.completedAtLineCount = tail.lineCount
        record.completedAtLineRaw = tail.lastLineRaw
      }
    }
    this.emitRecord(record, cb)
    this.ensurePolling()
  }

  private finishRecord(
    record: AgySubagentRecord,
    status: 'succeeded' | 'failed',
    output: string | undefined,
    cb: AgySubagentEmitCallbacks,
  ): void {
    record.status = status
    const durationMs = Math.max(0, Date.now() - record.startedAt)
    const trimmedOutput =
      output !== undefined && output.trim().length > 0
        ? cb.redact(truncate(output.trim(), SUBAGENT_OUTPUT_LIMIT))
        : undefined
    cb.emit({
      type: 'tool_call',
      id: record.toolId,
      name: truncate(record.name, 128),
      status,
      summary: cb.redact(truncate(record.summary, SUMMARY_LIMIT)),
      ...(record.input !== undefined ? { input: record.input } : {}),
      ...(trimmedOutput !== undefined ? { output: trimmedOutput } : {}),
      kind: 'task',
      ...(record.childRef !== undefined ? { childRef: record.childRef } : {}),
      ...(record.detail !== undefined ? { detail: cb.redactDetail(record.detail) } : {}),
      durationMs,
    })
  }

  private emitRecord(record: AgySubagentRecord, cb: AgySubagentEmitCallbacks): void {
    cb.emit({
      type: 'tool_call',
      id: record.toolId,
      name: truncate(record.name, 128),
      status: record.status,
      summary: cb.redact(truncate(record.summary, SUMMARY_LIMIT)),
      ...(record.input !== undefined ? { input: record.input } : {}),
      kind: 'task',
      ...(record.childRef !== undefined ? { childRef: record.childRef } : {}),
      ...(record.detail !== undefined ? { detail: cb.redactDetail(record.detail) } : {}),
    })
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
