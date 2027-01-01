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
  /** 尾部最近 1~3 条完整 JSON 记录（时间升序，末项即 `last`）。 */
  recent: Record<string, unknown>[]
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

const PLACEHOLDER_SUBAGENT_ROLES = new Set([
  '',
  '子代理',
  '子代理任务',
  '委派子任务',
  'invoke_subagent',
  'subagent',
  'agent',
  'task',
])
const SHORT_CHILD_SESSION_TITLE_RE = /^子会话\s+[0-9a-f]{6,12}…?$/i

export function isPlaceholderSubagentRole(role: string | undefined): boolean {
  if (role === undefined) return true
  const cleaned = role
    .trim()
    .replace(/^(?:子代理\s*[:：]\s*|委派子任务\s*[:：]?\s*)+/, '')
    .trim()
  if (PLACEHOLDER_SUBAGENT_ROLES.has(cleaned.toLowerCase())) return true
  return SHORT_CHILD_SESSION_TITLE_RE.test(cleaned)
}

/** 从多行 prompt / system message 中提取首条有语义的短标题（≤60 字）。 */
export function extractShortPromptTitle(
  text: string | undefined,
  maxLen = 60,
): string | undefined {
  if (text === undefined) return undefined
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (trimmed.length === 0) continue
    if (/^(?:<!--|-->|```|<\/?[a-z_][a-z0-9_-]*>)/i.test(trimmed)) continue
    const cleaned = trimmed
      .replace(/^#{1,6}\s+/, '')
      .replace(/^[-*•]\s+/, '')
      .replace(/\s+/g, ' ')
      .trim()
    if (cleaned.length < 2 || isPlaceholderSubagentRole(cleaned)) continue
    return cleaned.length > maxLen ? `${cleaned.slice(0, Math.max(1, maxLen - 1))}…` : cleaned
  }
  return undefined
}

export function createSyntheticSubagentRecord(
  childConvId: string,
  desc: AgySubagentDescriptor | undefined,
  nowMs: number,
  baselineTail?: Pick<AgyTranscriptTail, 'fileSize' | 'lastLineRaw'>,
  fallbackTitle?: string,
): AgySubagentRecord {
  const syntheticId = `agy-subagent-${childConvId}`.slice(0, 128)
  const descRole =
    desc?.role !== undefined && !isPlaceholderSubagentRole(desc.role) ? desc.role.trim() : undefined
  const cleanFallback =
    fallbackTitle !== undefined && !isPlaceholderSubagentRole(fallbackTitle)
      ? fallbackTitle.trim()
      : undefined
  const shortFallback = `子会话 ${childConvId.slice(0, 8)}`
  const role = descRole ?? cleanFallback ?? shortFallback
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
    summary: role,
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

/** 读到落盘 descriptor 或子会话首行标题后，惰性回填占位记录的 role / typeName / summary / detail。 */
export function applySubagentMetadataBackfill(
  record: AgySubagentRecord,
  desc: AgySubagentDescriptor | undefined,
  fallbackTitle?: string,
): boolean {
  let changed = false
  const nextRole =
    desc?.role !== undefined && !isPlaceholderSubagentRole(desc.role)
      ? desc.role.trim()
      : fallbackTitle !== undefined && !isPlaceholderSubagentRole(fallbackTitle)
        ? fallbackTitle.trim()
        : undefined
  if (
    nextRole !== undefined &&
    (isPlaceholderSubagentRole(record.role) ||
      (record.synthetic === true && desc?.role !== undefined && record.role !== nextRole))
  ) {
    record.role = nextRole
    record.summary = nextRole
    changed = true
  }
  if (desc?.typeName !== undefined && desc.typeName.trim().length > 0 && record.typeName === undefined) {
    record.typeName = desc.typeName.trim()
    changed = true
  }
  if (changed) {
    const existingSteps =
      record.detail !== undefined && 'stepCount' in record.detail ? record.detail.stepCount : undefined
    record.detail = {
      description: record.role.slice(0, MAX_CHAT_TEXT_CHARS),
      ...(record.typeName !== undefined && record.typeName.length <= 128
        ? { subagentType: record.typeName }
        : {}),
      ...(existingSteps !== undefined ? { stepCount: existingSteps } : {}),
    }
  }
  return changed
}

export function mergeSubagentSpawnMetadata(
  record: AgySubagentRecord,
  input: {
    role: string
    typeName?: string
    summary: string
    detail?: ChatToolDetail
    input?: string
  },
): boolean {
  let metadataChanged = false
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
  return metadataChanged
}

export function matchUnboundSubagentRecord(
  unbound: readonly AgySubagentRecord[],
  desc: AgySubagentDescriptor | undefined,
): AgySubagentRecord | undefined {
  if (unbound.length === 0) return undefined
  if (desc?.role !== undefined) {
    const exact = unbound.filter(
      item =>
        item.role === desc.role &&
        (item.typeName === undefined ||
          desc.typeName === undefined ||
          item.typeName === desc.typeName),
    )
    const pool = exact.length > 0 ? exact : unbound.filter(item => item.role === desc.role)
    const matched = pickClosestByTime(pool, desc.mtimeMs, item => item.startedAt)
    if (matched !== undefined) return matched
  }
  return unbound.length === 1 ? unbound[0] : undefined
}

export function inheritSyntheticSubagentState(
  record: AgySubagentRecord,
  prevRecord: AgySubagentRecord,
): void {
  if (record.completedAtFileSize === undefined && prevRecord.completedAtFileSize !== undefined) {
    record.completedAtFileSize = prevRecord.completedAtFileSize
  }
  if (record.completedAtLineRaw === undefined && prevRecord.completedAtLineRaw !== undefined) {
    record.completedAtLineRaw = prevRecord.completedAtLineRaw
  }
  if (prevRecord.stepCount !== undefined && (record.stepCount ?? 0) < prevRecord.stepCount) {
    record.stepCount = prevRecord.stepCount
    record.stepScanOffset = prevRecord.stepScanOffset
    record.stepScanMtimeMs = prevRecord.stepScanMtimeMs
    record.stepScanSize = prevRecord.stepScanSize
  }
  record.lastProgressAt = Math.max(record.lastProgressAt, prevRecord.lastProgressAt)
}

export function matchDescriptorsForUnbound(
  unbound: readonly AgySubagentRecord[],
  descriptors: readonly AgySubagentDescriptor[],
): Array<{ record: AgySubagentRecord; desc: AgySubagentDescriptor }> {
  const matches: Array<{ record: AgySubagentRecord; desc: AgySubagentDescriptor }> = []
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
    matches.push({ record, desc: matched })
  }
  return matches
}

export function pruneAndCheckActiveChildTools(
  activeChildTools: Map<string, Map<string, number>>,
  childId: string,
  nowMs: number,
  staleMs: number,
): boolean {
  const activeMap = activeChildTools.get(childId)
  if (activeMap === undefined) return false
  for (const [toolCallId, updatedAt] of activeMap) {
    if (nowMs - updatedAt > staleMs) activeMap.delete(toolCallId)
  }
  if (activeMap.size === 0) {
    activeChildTools.delete(childId)
    return false
  }
  return true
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
