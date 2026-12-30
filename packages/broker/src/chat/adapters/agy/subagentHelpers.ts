import {
  MAX_CHAT_TEXT_CHARS,
  type ChatStreamEvent,
  type ChatToolDetail,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { isRecord, stringField, truncate } from '../shared/parse.js'

export interface AgySubagentDescriptor {
  conversationId: string
  typeName?: string
  role?: string
  state?: string
  spawnStepIndex?: number
  mtimeMs: number
}

export interface AgyTranscriptTail {
  fileSize: number
  lastLineRaw: string
  last: Record<string, unknown>
}

const AGY_CHILD_TOOL_PREFIX_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i

export const DEFAULT_SUBAGENT_POLL_MS = 1_500
export const DEFAULT_ACTIVE_CHILD_TOOL_STALE_MS = 5 * 60_000
export const DEFAULT_UNBOUND_TIMEOUT_MS = 120_000
export const DEFAULT_DESCRIPTOR_IDLE_GRACE_MS = 15_000
export const DEFAULT_STALE_RUNNING_TIMEOUT_MS = 30 * 60_000
export const SUBAGENT_OUTPUT_LIMIT = 8_000
export const SUMMARY_LIMIT = 200
export const DESCRIPTOR_FRESH_WINDOW_MS = 5_000

export interface AgySubagentTrackerOptions {
  pollIntervalMs?: number
  activeChildToolStaleMs?: number
  unboundTimeoutMs?: number
  descriptorIdleGraceMs?: number
  staleRunningTimeoutMs?: number
  now?: () => number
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
  synthetic?: boolean
  launchCompleted?: boolean
  startedAt: number
  lastActivatedAt: number
  lastProgressAt: number
  status: 'running' | 'succeeded' | 'failed' | 'cancelled'
  completedAtFileSize?: number
  completedAtLineRaw?: string
  lastTranscriptMtimeMs?: number
  lastTranscriptSize?: number
  stepCount?: number
  stepScanOffset?: number
  stepScanMtimeMs?: number
  stepScanSize?: number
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

export function sameDetail(a: ChatToolDetail | undefined, b: ChatToolDetail | undefined): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

export function pickClosestByTime<T>(
  candidates: readonly T[],
  targetMs: number,
  timeOf: (item: T) => number,
): T | undefined {
  let best: T | undefined
  let bestDelta = Number.POSITIVE_INFINITY
  for (const candidate of candidates) {
    const delta = Math.abs(timeOf(candidate) - targetMs)
    if (delta < bestDelta) {
      best = candidate
      bestDelta = delta
    }
  }
  return best
}

export function createSyntheticSubagentRecord(
  childConvId: string,
  desc: AgySubagentDescriptor | undefined,
  nowMs: number,
  baselineTail?: Pick<AgyTranscriptTail, 'fileSize' | 'lastLineRaw'>,
): AgySubagentRecord {
  const syntheticId = `agy-subagent-${childConvId}`.slice(0, 128)
  const role = desc?.role ?? '子代理任务'
  const typeName = desc?.typeName
  const detail: ChatToolDetail = {
    description: role.slice(0, MAX_CHAT_TEXT_CHARS),
    ...(typeName !== undefined && typeName.length <= 128 ? { subagentType: typeName } : {}),
  }
  return {
    toolId: syntheticId,
    name: 'invoke_subagent',
    role,
    ...(typeName !== undefined ? { typeName } : {}),
    summary: `委派子任务 ${role}`,
    detail,
    childRef: childConvId,
    synthetic: true,
    startedAt: nowMs,
    lastActivatedAt: nowMs,
    lastProgressAt: nowMs,
    status: 'running',
    ...(baselineTail !== undefined
      ? {
          completedAtFileSize: baselineTail.fileSize,
          completedAtLineRaw: baselineTail.lastLineRaw,
        }
      : {}),
  }
}

export function buildSubagentToolCallEvent(
  record: AgySubagentRecord,
  cb: Pick<AgySubagentEmitCallbacks, 'redact' | 'redactDetail'>,
  extra: { output?: string; durationMs?: number; includeInput?: boolean } = {},
): AdapterEvent {
  const trimmedOutput =
    extra.output !== undefined && extra.output.trim().length > 0
      ? cb.redact(truncate(extra.output.trim(), SUBAGENT_OUTPUT_LIMIT))
      : undefined
  const baseDetail: ChatToolDetail | undefined =
    record.detail !== undefined
      ? record.stepCount !== undefined && record.stepCount > 0 && 'description' in record.detail
        ? { ...record.detail, stepCount: record.stepCount }
        : record.detail
      : record.stepCount !== undefined && record.stepCount > 0
        ? {
            description: record.role.slice(0, MAX_CHAT_TEXT_CHARS),
            ...(record.typeName !== undefined && record.typeName.length <= 128
              ? { subagentType: record.typeName }
              : {}),
            stepCount: record.stepCount,
          }
        : undefined
  return {
    type: 'tool_call',
    id: record.toolId,
    name: truncate(record.name, 128),
    status: record.status,
    summary: cb.redact(truncate(record.summary, SUMMARY_LIMIT)),
    ...(extra.includeInput !== false && record.input !== undefined ? { input: record.input } : {}),
    ...(trimmedOutput !== undefined ? { output: trimmedOutput } : {}),
    kind: 'task',
    ...(record.childRef !== undefined ? { childRef: record.childRef } : {}),
    ...(baseDetail !== undefined ? { detail: cb.redactDetail(baseDetail) } : {}),
    ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
  }
}

export function countToolCallsInLine(trimmed: string): number {
  if (trimmed.length === 0) return 0
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (!isRecord(parsed)) return 0
    if (typeof parsed.type !== 'string' || parsed.type.toUpperCase() !== 'PLANNER_RESPONSE') return 0
    return Array.isArray(parsed.tool_calls) ? parsed.tool_calls.length : 0
  } catch {
    return -1
  }
}

export function extractSubagentMetaFromToolEvent(
  event: Extract<ChatStreamEvent, { type: 'tool_call' }>,
): { role?: string; typeName?: string } {
  let role: string | undefined
  let typeName: string | undefined
  if (event.detail !== undefined && 'description' in event.detail) {
    if (typeof event.detail.description === 'string' && event.detail.description.trim().length > 0) {
      role = event.detail.description.trim()
    }
    if (typeof event.detail.subagentType === 'string' && event.detail.subagentType.trim().length > 0) {
      typeName = event.detail.subagentType.trim()
    }
  }
  if ((role === undefined || typeName === undefined) && event.input !== undefined) {
    try {
      const parsed: unknown = JSON.parse(event.input)
      if (isRecord(parsed)) {
        role ??= stringField(parsed.Role) ?? stringField(parsed.role) ?? stringField(parsed.description)
        typeName ??=
          stringField(parsed.TypeName) ??
          stringField(parsed.typeName) ??
          stringField(parsed.type_name) ??
          stringField(parsed.subagent_type)
      }
    } catch {
      // 忽略非 JSON 入参
    }
  }
  if (role === undefined && event.summary.startsWith('委派子任务 ')) {
    const stripped = event.summary.slice('委派子任务 '.length).trim()
    if (stripped.length > 0) role = stripped
  }
  return {
    ...(role !== undefined ? { role } : {}),
    ...(typeName !== undefined ? { typeName } : {}),
  }
}

export function estimateToolEventTimes(
  entries: readonly { event: ChatStreamEvent }[],
  explicit?: ReadonlyMap<string, number>,
): Map<string, number> {
  const result = new Map<string, number>()
  let lastMsgMs: number | undefined
  for (const entry of entries) {
    if (entry.event.type === 'message') {
      const ms = Date.parse(entry.event.message.at)
      if (Number.isFinite(ms)) lastMsgMs = ms
    } else if (entry.event.type === 'tool_call' && !result.has(entry.event.id)) {
      const provided = explicit?.get(entry.event.id)
      if (provided !== undefined) result.set(entry.event.id, provided)
      else if (lastMsgMs !== undefined) result.set(entry.event.id, lastMsgMs)
    }
  }
  let nextMsgMs: number | undefined
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const ev = entries[i]!.event
    if (ev.type === 'message') {
      const ms = Date.parse(ev.message.at)
      if (Number.isFinite(ms)) nextMsgMs = ms
    } else if (ev.type === 'tool_call' && !result.has(ev.id) && nextMsgMs !== undefined) {
      result.set(ev.id, nextMsgMs)
    }
  }
  return result
}

export function pickDescriptorForEvent(
  candidates: readonly AgySubagentDescriptor[],
  approxTimeMs: number | undefined,
): AgySubagentDescriptor | undefined {
  if (candidates.length === 0) return undefined
  if (candidates.length === 1 || approxTimeMs === undefined) return candidates[0]
  const mtimes = candidates.map(item => item.mtimeMs)
  const spread = Math.max(...mtimes) - Math.min(...mtimes)
  if (spread < 1_000) return candidates[0]
  let best = candidates[0]!
  let bestDelta = Math.abs(best.mtimeMs - approxTimeMs)
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    const delta = Math.abs(candidate.mtimeMs - approxTimeMs)
    if (delta < bestDelta) {
      best = candidate
      bestDelta = delta
    }
  }
  return best
}
