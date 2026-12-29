import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import {
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  chatAttachmentSchema,
  hostAgentScopeSchema,
  hostAgentToolCallInfoSchema,
  type ChatAttachment,
  type HostAgentScope,
  type HostAgentToolCallInfo,
} from '@starhive/protocol'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import type { HostControlEvent } from './eventBus.js'
import { hostDirNameForId, safeSliceChars } from './store.js'
import { isPlainRecord } from './storeHelpers.js'
import type { HostTurnOrigin } from './types.js'

export type HostTurnInterruptReason = 'broker_updating' | 'broker_restarting' | 'unexpected_exit'

export interface HostTurnCheckpoint {
  hostId: string
  scope: HostAgentScope
  origin: HostTurnOrigin
  currentSeq: number
  payloadText: string
  attachments?: ChatAttachment[]
  startedAt: string
  interruptedAt: string
  reason: HostTurnInterruptReason
  stepsCompleted: number
  partialText: string
  toolCalls: HostAgentToolCallInfo[]
  hasExecutedMutation: boolean
  resumeAttempt: number
}

export interface HostPendingTurnRecord {
  hostId: string
  scope: HostAgentScope
  origin: HostTurnOrigin
  currentSeq: number
  payloadText: string
  attachments?: ChatAttachment[]
  enqueuedAt: string
}

export interface HostRecoveryState {
  version: 1
  hostId: string
  scope: HostAgentScope
  updatedAt: string
  interruptedTurn?: HostTurnCheckpoint
  pendingTurns: HostPendingTurnRecord[]
  pendingEvents: HostControlEvent[]
}

const RECOVERY_FILENAME = 'recovery.json'
const MAX_PAYLOAD_CHARS = 32_000
const MAX_PARTIAL_TEXT_CHARS = 64_000
const MAX_TOOL_CALLS = 128
const MAX_PENDING_TURNS = 64
const MAX_PENDING_EVENTS = 64

const VALID_EVENT_SOURCES = new Set<HostControlEvent['source']>([
  'task.completed',
  'task.error',
  'task.decision_needed',
  'task.ci_failed',
  'task.pr_merged',
  'task.delivery_paused',
  'task.stalled',
  'cron.failed',
  'cron.reported',
  'trigger.fired',
  'bot.delegation_completed',
])

const VALID_INTERRUPT_REASONS = new Set<HostTurnInterruptReason>([
  'broker_updating',
  'broker_restarting',
  'unexpected_exit',
])

function parseAttachmentsList(raw: unknown): ChatAttachment[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: ChatAttachment[] = []
  for (const item of raw.slice(0, MAX_CHAT_ATTACHMENTS_PER_MESSAGE)) {
    const parsed = chatAttachmentSchema.safeParse(item)
    if (parsed.success) out.push(parsed.data)
  }
  return out.length > 0 ? out : undefined
}

function sanitizeToolCalls(raw: readonly HostAgentToolCallInfo[]): HostAgentToolCallInfo[] {
  return raw.slice(0, MAX_TOOL_CALLS).map(tc => ({
    callId: safeSliceChars(tc.callId.trim(), 128) || 'call',
    name: safeSliceChars(tc.name.trim(), 64) || 'unknown',
    inputJson: safeSliceChars(tc.inputJson, 16_000),
    ...(tc.outputText !== undefined ? { outputText: safeSliceChars(tc.outputText, 16_000) } : {}),
    ...(tc.isError === true ? { isError: true } : {}),
  }))
}

function parseControlEvent(value: unknown): HostControlEvent | null {
  if (!isPlainRecord(value)) return null
  const scope = hostAgentScopeSchema.safeParse(value.scope)
  if (!scope.success) return null
  if (
    typeof value.source !== 'string' ||
    !VALID_EVENT_SOURCES.has(value.source as HostControlEvent['source']) ||
    typeof value.summary !== 'string' ||
    typeof value.at !== 'string' ||
    value.at.length === 0
  ) {
    return null
  }
  const dedupeKey =
    typeof value.dedupeKey === 'string' && value.dedupeKey.length > 0
      ? safeSliceChars(value.dedupeKey, 256)
      : undefined
  const projectPath =
    typeof value.projectPath === 'string' && value.projectPath.length > 0
      ? safeSliceChars(value.projectPath, 1024)
      : undefined
  const chatId =
    typeof value.chatId === 'string' && value.chatId.length > 0
      ? safeSliceChars(value.chatId, 128)
      : undefined
  const taskTitle =
    typeof value.taskTitle === 'string' && value.taskTitle.length > 0
      ? safeSliceChars(value.taskTitle, 256)
      : undefined
  const branch =
    typeof value.branch === 'string' && value.branch.length > 0
      ? safeSliceChars(value.branch, 256)
      : undefined
  return {
    scope: scope.data,
    source: value.source as HostControlEvent['source'],
    summary: safeSliceChars(value.summary, 4_000),
    ...(dedupeKey !== undefined ? { dedupeKey } : {}),
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(chatId !== undefined ? { chatId } : {}),
    ...(taskTitle !== undefined ? { taskTitle } : {}),
    ...(branch !== undefined ? { branch } : {}),
    at: value.at,
  }
}

function parseTurnCheckpoint(value: unknown): HostTurnCheckpoint | null {
  if (!isPlainRecord(value)) return null
  const scope = hostAgentScopeSchema.safeParse(value.scope)
  if (!scope.success) return null
  if (
    typeof value.hostId !== 'string' ||
    value.hostId.length === 0 ||
    (value.origin !== 'user' && value.origin !== 'event') ||
    typeof value.currentSeq !== 'number' ||
    !Number.isInteger(value.currentSeq) ||
    value.currentSeq <= 0 ||
    typeof value.payloadText !== 'string' ||
    typeof value.startedAt !== 'string' ||
    value.startedAt.length === 0 ||
    typeof value.interruptedAt !== 'string' ||
    value.interruptedAt.length === 0 ||
    typeof value.reason !== 'string' ||
    !VALID_INTERRUPT_REASONS.has(value.reason as HostTurnInterruptReason) ||
    typeof value.stepsCompleted !== 'number' ||
    !Number.isInteger(value.stepsCompleted) ||
    value.stepsCompleted < 0 ||
    typeof value.partialText !== 'string' ||
    typeof value.hasExecutedMutation !== 'boolean' ||
    typeof value.resumeAttempt !== 'number' ||
    !Number.isInteger(value.resumeAttempt) ||
    value.resumeAttempt < 0
  ) {
    return null
  }
  const toolCalls: HostAgentToolCallInfo[] = []
  if (Array.isArray(value.toolCalls)) {
    for (const item of value.toolCalls.slice(0, MAX_TOOL_CALLS)) {
      const parsed = hostAgentToolCallInfoSchema.safeParse(item)
      if (parsed.success) toolCalls.push(parsed.data)
    }
  }
  const attachments = parseAttachmentsList(value.attachments)
  return {
    hostId: value.hostId,
    scope: scope.data,
    origin: value.origin,
    currentSeq: value.currentSeq,
    payloadText: safeSliceChars(value.payloadText, MAX_PAYLOAD_CHARS),
    ...(attachments !== undefined ? { attachments } : {}),
    startedAt: value.startedAt,
    interruptedAt: value.interruptedAt,
    reason: value.reason as HostTurnInterruptReason,
    stepsCompleted: value.stepsCompleted,
    partialText: safeSliceChars(value.partialText, MAX_PARTIAL_TEXT_CHARS),
    toolCalls,
    hasExecutedMutation: value.hasExecutedMutation,
    resumeAttempt: value.resumeAttempt,
  }
}

function parsePendingTurn(value: unknown): HostPendingTurnRecord | null {
  if (!isPlainRecord(value)) return null
  const scope = hostAgentScopeSchema.safeParse(value.scope)
  if (!scope.success) return null
  if (
    typeof value.hostId !== 'string' ||
    value.hostId.length === 0 ||
    (value.origin !== 'user' && value.origin !== 'event') ||
    typeof value.currentSeq !== 'number' ||
    !Number.isInteger(value.currentSeq) ||
    value.currentSeq <= 0 ||
    typeof value.payloadText !== 'string' ||
    typeof value.enqueuedAt !== 'string' ||
    value.enqueuedAt.length === 0
  ) {
    return null
  }
  const attachments = parseAttachmentsList(value.attachments)
  return {
    hostId: value.hostId,
    scope: scope.data,
    origin: value.origin,
    currentSeq: value.currentSeq,
    payloadText: safeSliceChars(value.payloadText, MAX_PAYLOAD_CHARS),
    ...(attachments !== undefined ? { attachments } : {}),
    enqueuedAt: value.enqueuedAt,
  }
}

function parseRecoveryState(value: unknown): HostRecoveryState | null {
  if (!isPlainRecord(value)) return null
  if (value.version !== 1) return null
  const scope = hostAgentScopeSchema.safeParse(value.scope)
  if (!scope.success) return null
  if (
    typeof value.hostId !== 'string' ||
    value.hostId.length === 0 ||
    typeof value.updatedAt !== 'string' ||
    value.updatedAt.length === 0
  ) {
    return null
  }
  const interruptedTurn =
    value.interruptedTurn !== undefined ? parseTurnCheckpoint(value.interruptedTurn) : null
  const pendingTurns: HostPendingTurnRecord[] = []
  if (Array.isArray(value.pendingTurns)) {
    const seenSeqs = new Set<number>()
    for (const item of value.pendingTurns) {
      const parsed = parsePendingTurn(item)
      if (parsed === null || seenSeqs.has(parsed.currentSeq)) continue
      seenSeqs.add(parsed.currentSeq)
      pendingTurns.push(parsed)
      if (pendingTurns.length >= MAX_PENDING_TURNS) break
    }
  }
  pendingTurns.sort((a, b) => a.currentSeq - b.currentSeq)

  const pendingEvents: HostControlEvent[] = []
  if (Array.isArray(value.pendingEvents)) {
    const seenKeys = new Set<string>()
    for (const item of value.pendingEvents) {
      const parsed = parseControlEvent(item)
      if (parsed === null) continue
      if (parsed.dedupeKey !== undefined) {
        if (seenKeys.has(parsed.dedupeKey)) continue
        seenKeys.add(parsed.dedupeKey)
      }
      pendingEvents.push(parsed)
      if (pendingEvents.length >= MAX_PENDING_EVENTS) break
    }
  }

  return {
    version: 1,
    hostId: value.hostId,
    scope: scope.data,
    updatedAt: value.updatedAt,
    ...(interruptedTurn !== null ? { interruptedTurn } : {}),
    pendingTurns,
    pendingEvents,
  }
}

function isEmptyRecovery(state: HostRecoveryState): boolean {
  return (
    state.interruptedTurn === undefined &&
    state.pendingTurns.length === 0 &&
    state.pendingEvents.length === 0
  )
}

/**
 * Host Agent 中断检查点与待恢复队列持久化存储：
 * - 落盘于 `<brokerRoot>/state/host-agents/<hostDir>/recovery.json`；
 * - 全程原子写，内容为空时自动删除文件，损坏时自动隔离备份，绝不阻断 Broker 启动。
 */
export class HostCheckpointStore {
  private readonly baseDir: string

  constructor(brokerRoot: string, baseDir?: string) {
    this.baseDir = baseDir ?? join(brokerRoot, 'state', 'host-agents')
  }

  private dirFor(hostId: string): string {
    return join(this.baseDir, hostDirNameForId(hostId))
  }

  private recoveryPath(hostId: string): string {
    return join(this.dirFor(hostId), RECOVERY_FILENAME)
  }

  private readFileSafely(file: string): HostRecoveryState | null {
    if (!existsSync(file)) return null
    try {
      const parsed = parseRecoveryState(JSON.parse(readFileSync(file, 'utf8')))
      if (parsed !== null) return parsed
    } catch {
      // fall through to quarantine
    }
    try {
      renameSync(file, `${file}.corrupt.${Date.now()}`)
    } catch {
      // ignore backup failure
    }
    return null
  }

  read(hostId: string): HostRecoveryState | null {
    return this.readFileSafely(this.recoveryPath(hostId))
  }

  listAll(): HostRecoveryState[] {
    if (!existsSync(this.baseDir)) return []
    const results: HostRecoveryState[] = []
    let entries: string[]
    try {
      entries = readdirSync(this.baseDir)
    } catch {
      return []
    }
    for (const entry of entries) {
      const file = join(this.baseDir, entry, RECOVERY_FILENAME)
      const parsed = this.readFileSafely(file)
      if (parsed !== null && !isEmptyRecovery(parsed)) {
        results.push(parsed)
      }
    }
    return results.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
  }

  write(state: HostRecoveryState): void {
    const file = this.recoveryPath(state.hostId)
    if (isEmptyRecovery(state)) {
      rmSync(file, { force: true })
      return
    }
    const sanitized: HostRecoveryState = {
      version: 1,
      hostId: state.hostId,
      scope: state.scope,
      updatedAt: state.updatedAt,
      ...(state.interruptedTurn !== undefined
        ? {
            interruptedTurn: {
              ...state.interruptedTurn,
              payloadText: safeSliceChars(state.interruptedTurn.payloadText, MAX_PAYLOAD_CHARS),
              partialText: safeSliceChars(state.interruptedTurn.partialText, MAX_PARTIAL_TEXT_CHARS),
              toolCalls: sanitizeToolCalls(state.interruptedTurn.toolCalls),
            },
          }
        : {}),
      pendingTurns: state.pendingTurns
        .slice(0, MAX_PENDING_TURNS)
        .map(item => ({
          ...item,
          payloadText: safeSliceChars(item.payloadText, MAX_PAYLOAD_CHARS),
        }))
        .sort((a, b) => a.currentSeq - b.currentSeq),
      pendingEvents: state.pendingEvents.slice(0, MAX_PENDING_EVENTS).map(ev => ({
        ...ev,
        summary: safeSliceChars(ev.summary, 4_000),
      })),
    }
    mkdirSync(this.dirFor(state.hostId), { recursive: true, mode: 0o700 })
    atomicWriteJsonSync(file, sanitized, 0o600)
  }

  clear(hostId: string): void {
    rmSync(this.recoveryPath(hostId), { force: true })
  }

  /** 清空会话上下文时仅清理 interruptedTurn 与 pendingTurns，严格保留未消费的业务 pendingEvents。 */
  clearConversationTurns(hostId: string, nowIso: string): void {
    const existing = this.read(hostId)
    if (existing === null) return
    this.write({
      version: 1,
      hostId: existing.hostId,
      scope: existing.scope,
      updatedAt: nowIso,
      pendingTurns: [],
      pendingEvents: existing.pendingEvents,
    })
  }

  setInterruptedTurn(checkpoint: HostTurnCheckpoint, nowIso: string): void {
    const existing = this.read(checkpoint.hostId)
    const pendingTurns = (existing?.pendingTurns ?? []).filter(
      item => item.currentSeq !== checkpoint.currentSeq,
    )
    this.write({
      version: 1,
      hostId: checkpoint.hostId,
      scope: checkpoint.scope,
      updatedAt: nowIso,
      interruptedTurn: checkpoint,
      pendingTurns,
      pendingEvents: existing?.pendingEvents ?? [],
    })
  }

  clearInterruptedTurn(hostId: string, currentSeq: number, nowIso: string): void {
    const existing = this.read(hostId)
    if (existing === null) return
    const nextPending = existing.pendingTurns.filter(item => item.currentSeq !== currentSeq)
    const keepInterrupted =
      existing.interruptedTurn !== undefined && existing.interruptedTurn.currentSeq !== currentSeq
        ? existing.interruptedTurn
        : undefined
    this.write({
      version: 1,
      hostId: existing.hostId,
      scope: existing.scope,
      updatedAt: nowIso,
      ...(keepInterrupted !== undefined ? { interruptedTurn: keepInterrupted } : {}),
      pendingTurns: nextPending,
      pendingEvents: existing.pendingEvents,
    })
  }

  enqueuePendingTurn(record: HostPendingTurnRecord, nowIso: string): void {
    const existing = this.read(record.hostId)
    if (existing?.interruptedTurn?.currentSeq === record.currentSeq) return
    const pendingTurns = (existing?.pendingTurns ?? []).filter(
      item => item.currentSeq !== record.currentSeq,
    )
    pendingTurns.push(record)
    this.write({
      version: 1,
      hostId: record.hostId,
      scope: record.scope,
      updatedAt: nowIso,
      ...(existing?.interruptedTurn !== undefined
        ? { interruptedTurn: existing.interruptedTurn }
        : {}),
      pendingTurns,
      pendingEvents: existing?.pendingEvents ?? [],
    })
  }

  appendPendingEvents(
    hostId: string,
    scope: HostAgentScope,
    events: readonly HostControlEvent[],
    nowIso: string,
  ): void {
    if (events.length === 0) return
    const existing = this.read(hostId)
    const merged: HostControlEvent[] = [...(existing?.pendingEvents ?? [])]
    const seenKeys = new Set<string>(
      merged.map(item => item.dedupeKey).filter((k): k is string => k !== undefined),
    )
    for (const ev of events) {
      if (ev.dedupeKey !== undefined) {
        if (seenKeys.has(ev.dedupeKey)) continue
        seenKeys.add(ev.dedupeKey)
      }
      merged.push(ev)
      if (merged.length >= MAX_PENDING_EVENTS) break
    }
    this.write({
      version: 1,
      hostId,
      scope,
      updatedAt: nowIso,
      ...(existing?.interruptedTurn !== undefined
        ? { interruptedTurn: existing.interruptedTurn }
        : {}),
      pendingTurns: existing?.pendingTurns ?? [],
      pendingEvents: merged,
    })
  }
}
