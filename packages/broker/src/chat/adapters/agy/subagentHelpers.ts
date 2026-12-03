import {
  MAX_CHAT_TEXT_CHARS,
  type ChatToolDetail,
} from '@starhive/protocol'

import type { AdapterEvent } from '../../contracts.js'
import { truncate } from '../shared/parse.js'
import type { AgySubagentDescriptor, AgyTranscriptTail } from './subagentDisk.js'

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
  status: 'running' | 'succeeded' | 'failed'
  completedAtFileSize?: number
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
    ...(record.detail !== undefined ? { detail: cb.redactDetail(record.detail) } : {}),
    ...(extra.durationMs !== undefined ? { durationMs: extra.durationMs } : {}),
  }
}
