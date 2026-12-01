import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  type ChatToolDetail,
  type ChatToolStatus,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import { isRecord, stringField, truncate } from '../shared/parse.js'

const AGY_CHILD_TOOL_PREFIX_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i
const DEFAULT_SUBAGENT_POLL_MS = 1_500
const SUBAGENT_OUTPUT_LIMIT = 8_000
const SUMMARY_LIMIT = 200

export interface AgySubagentDescriptor {
  conversationId: string
  typeName?: string
  role?: string
  state?: string
  spawnStepIndex?: number
  mtimeMs: number
}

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
  completedAtStepIndex?: number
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

/** 解析 `<parentBrainDir>/.system_generated/subagents/*.json` 元数据列表。 */
export function readAgySubagentDescriptorsSync(
  parentSessionId: string | undefined,
): AgySubagentDescriptor[] {
  const brainDir = resolveAgyBrainDir(parentSessionId)
  if (brainDir === undefined) return []
  const dir = join(brainDir, '.system_generated', 'subagents')
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  const descriptors: AgySubagentDescriptor[] = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const fullPath = join(dir, file)
    try {
      const info = statSync(fullPath)
      const parsed: unknown = JSON.parse(readFileSync(fullPath, 'utf8'))
      if (!isRecord(parsed)) continue
      const conversationId = stringField(parsed.conversationId)
      if (conversationId === undefined) continue
      const desc = isRecord(parsed.subagentDescriptor) ? parsed.subagentDescriptor : {}
      const spawnStepIndex =
        typeof parsed.spawnStepIndex === 'number' && Number.isFinite(parsed.spawnStepIndex)
          ? parsed.spawnStepIndex
          : undefined
      descriptors.push({
        conversationId,
        ...(stringField(desc.typeName) !== undefined ? { typeName: stringField(desc.typeName) } : {}),
        ...(stringField(desc.role) !== undefined ? { role: stringField(desc.role) } : {}),
        ...(stringField(parsed.state) !== undefined ? { state: stringField(parsed.state) } : {}),
        ...(spawnStepIndex !== undefined ? { spawnStepIndex } : {}),
        mtimeMs: info.mtimeMs,
      })
    } catch {
      // 跳过并发写入中的半成品文件
    }
  }
  descriptors.sort((a, b) => {
    const stepDiff = (a.spawnStepIndex ?? Number.MAX_SAFE_INTEGER) - (b.spawnStepIndex ?? Number.MAX_SAFE_INTEGER)
    return stepDiff !== 0 ? stepDiff : a.mtimeMs - b.mtimeMs
  })
  return descriptors
}

function readSingleSubagentDescriptorSync(
  parentSessionId: string | undefined,
  childConvId: string,
): AgySubagentDescriptor | undefined {
  const brainDir = resolveAgyBrainDir(parentSessionId)
  if (brainDir === undefined) return undefined
  const fullPath = join(brainDir, '.system_generated', 'subagents', `${childConvId}.json`)
  try {
    const info = statSync(fullPath)
    const parsed: unknown = JSON.parse(readFileSync(fullPath, 'utf8'))
    if (!isRecord(parsed)) return undefined
    const desc = isRecord(parsed.subagentDescriptor) ? parsed.subagentDescriptor : {}
    return {
      conversationId: stringField(parsed.conversationId) ?? childConvId,
      ...(stringField(desc.typeName) !== undefined ? { typeName: stringField(desc.typeName) } : {}),
      ...(stringField(desc.role) !== undefined ? { role: stringField(desc.role) } : {}),
      ...(stringField(parsed.state) !== undefined ? { state: stringField(parsed.state) } : {}),
      mtimeMs: info.mtimeMs,
    }
  } catch {
    return undefined
  }
}

function isKilledSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /KILLED|TERMINATED|FAILED|ERROR|CANCELLED/i.test(state)
}

function parseLastTranscriptLine(raw: string): Record<string, unknown> | undefined {
  const lines = raw.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? ''
    if (trimmed.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) return parsed
    } catch {
      // 忽略写入中的半行
    }
  }
  return undefined
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.length > 0) {
    const ms = Date.parse(value)
    if (!Number.isNaN(ms)) return ms
  }
  return undefined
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
  private readonly activeChildTools = new Map<string, Set<string>>()
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private pollCallbacks: AgySubagentEmitCallbacks | null = null
  private polling = false

  constructor(private readonly pollIntervalMs = DEFAULT_SUBAGENT_POLL_MS) {}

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
  ): AgySubagentRecord {
    const existing = this.byToolId.get(input.toolId)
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
    record.role = input.role || record.role
    if (input.typeName !== undefined) record.typeName = input.typeName
    record.summary = input.summary
    if (input.detail !== undefined) record.detail = input.detail
    if (input.input !== undefined) record.input = input.input
    if (input.childRef !== undefined && record.childRef === undefined) {
      this.bindChild(record, input.childRef)
    }
    this.byToolId.set(input.toolId, record)
    this.pollCallbacks = cb
    if (record.childRef === undefined) {
      this.syncBindingsFromDisk(cb.sessionId)
    }
    return record
  }

  /**
   * 当 ACP 返回 `invoke_subagent` `completed` 时决定是否保持 `running` 并启动后台轮询。
   * 返回 `true` 表示由 tracker 接管生命周期（已发出或将发出 `tool_call` 事件），调用方不再立刻标为 `succeeded`。
   */
  handleLaunchCompleted(
    toolId: string,
    extractedChildRef: string | undefined,
    cb: AgySubagentEmitCallbacks,
  ): boolean {
    const record = this.byToolId.get(toolId)
    if (record === undefined) return false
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

    if (record.childRef !== undefined && record.childRef !== prevChildRef) {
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
    }
    this.byToolId.set(syntheticId, record)
    this.toolIdByChildId.set(childConvId, syntheticId)
    this.emitRecord(record, cb)
    this.ensurePolling()
    return syntheticId
  }

  /** 父会话通过 `send_message` 再次唤醒已完成子代理时，把父卡状态切回 `running`。 */
  noteMessageToChild(childConvId: string, cb: AgySubagentEmitCallbacks): void {
    const toolId = this.toolIdByChildId.get(childConvId)
    if (toolId === undefined) return
    const record = this.byToolId.get(toolId)
    if (record === undefined || record.status === 'running') return
    this.reactivateRecord(record, cb)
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
    this.activeChildTools.clear()
    this.pollCallbacks = null
  }

  dispose(): void {
    this.stopPolling()
  }

  private bindChild(record: AgySubagentRecord, childConvId: string): void {
    record.childRef = childConvId
    this.toolIdByChildId.set(childConvId, record.toolId)
  }

  private syncBindingsFromDisk(parentSessionId: string | undefined): void {
    const unbound = [...this.byToolId.values()].filter(
      record => record.status === 'running' && record.childRef === undefined,
    )
    if (unbound.length === 0) return
    const descriptors = readAgySubagentDescriptorsSync(parentSessionId).filter(
      desc => !this.toolIdByChildId.has(desc.conversationId),
    )
    if (descriptors.length === 0) return
    const used = new Set<string>()
    for (const record of unbound) {
      const exact = descriptors.find(
        desc =>
          !used.has(desc.conversationId) &&
          desc.role === record.role &&
          (record.typeName === undefined || desc.typeName === record.typeName),
      )
      const byRole =
        exact ??
        descriptors.find(desc => !used.has(desc.conversationId) && desc.role === record.role)
      const fallback =
        byRole ??
        (unbound.length === 1 && descriptors.length === 1
          ? descriptors.find(
              desc => !used.has(desc.conversationId) && desc.mtimeMs >= record.startedAt - 5_000,
            )
          : undefined)
      if (fallback === undefined) continue
      used.add(fallback.conversationId)
      this.bindChild(record, fallback.conversationId)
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

    const last = parseLastTranscriptLine(raw)
    if (last === undefined) return
    const stepIndex =
      typeof last.step_index === 'number' && Number.isFinite(last.step_index)
        ? last.step_index
        : undefined
    if (
      record.completedAtStepIndex !== undefined &&
      stepIndex !== undefined &&
      stepIndex <= record.completedAtStepIndex
    ) {
      return
    }
    const lastCreatedMs = parseIsoMs(last.created_at)
    if (
      record.completedAtStepIndex !== undefined &&
      stepIndex === undefined &&
      lastCreatedMs !== undefined &&
      lastCreatedMs < record.lastActivatedAt - 1_000
    ) {
      return
    }

    const type = typeof last.type === 'string' ? last.type.toUpperCase() : ''
    const status = typeof last.status === 'string' ? last.status.toUpperCase() : ''
    if (type !== 'PLANNER_RESPONSE') return
    if (status === 'ERROR' || status === 'FAILED' || status === 'CANCELLED') {
      if (stepIndex !== undefined) record.completedAtStepIndex = stepIndex
      const errText = stringField(last.content) ?? '子代理执行失败'
      this.finishRecord(record, 'failed', errText, cb)
      return
    }
    const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : []
    if (status === 'DONE' && toolCalls.length === 0) {
      if (stepIndex !== undefined) record.completedAtStepIndex = stepIndex
      const summaryText = stringField(last.content)
      this.finishRecord(record, 'succeeded', summaryText, cb)
    }
  }

  private reactivateRecord(record: AgySubagentRecord, cb: AgySubagentEmitCallbacks): void {
    record.status = 'running'
    record.lastActivatedAt = Date.now()
    record.lastTranscriptMtimeMs = undefined
    record.lastTranscriptSize = undefined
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
