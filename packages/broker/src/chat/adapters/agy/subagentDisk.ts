import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { ChatStreamEvent } from '@starhive/protocol'

import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import { isRecord, stringField } from '../shared/parse.js'

export interface AgySubagentDescriptor {
  conversationId: string
  typeName?: string
  role?: string
  state?: string
  spawnStepIndex?: number
  mtimeMs: number
}

export interface AgyTranscriptTail {
  lineCount: number
  lastLineRaw: string
  last: Record<string, unknown>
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

/** 读取单个 `<parentBrainDir>/.system_generated/subagents/<childConvId>.json` 描述符。 */
export function readSingleSubagentDescriptorSync(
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

export function isKilledSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /KILLED|TERMINATED|FAILED|ERROR|CANCELLED/i.test(state)
}

/** 解析 transcript.jsonl 的有效非空行数与最后一条合法 JSON 对象。 */
export function parseAgyTranscriptTail(raw: string): AgyTranscriptTail | undefined {
  const lines = raw.split(/\r?\n/)
  let lineCount = 0
  let lastLineRaw: string | undefined
  let last: Record<string, unknown> | undefined
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) continue
      lineCount += 1
      lastLineRaw = trimmed
      last = parsed
    } catch {
      // 忽略写入中的半行
    }
  }
  if (last === undefined || lastLineRaw === undefined) return undefined
  return { lineCount, lastLineRaw, last }
}

/** 同步读取子会话 transcript.jsonl 当前的尾行基线（用于恢复后 send_message 唤醒防重结算）。 */
export function readChildTranscriptTailSync(childConvId: string): AgyTranscriptTail | undefined {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return undefined
  const transcriptPath = join(childBrainDir, '.system_generated', 'logs', 'transcript.jsonl')
  try {
    return parseAgyTranscriptTail(readFileSync(transcriptPath, 'utf8'))
  } catch {
    return undefined
  }
}

function extractSubagentMetaFromToolEvent(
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

/**
 * 为历史/回放事件流中缺失 `childRef` 的 `agy` `invoke_subagent` 工具事件做只读补齐：
 * 读取 `<parentBrainDir>/.system_generated/subagents/*.json`，按 `(role, typeName)` 与
 * `spawnStepIndex` 顺序把对应子会话 `conversationId` 关联到同一 `toolId` 的全部事件。
 */
export function enrichAgySubagentEvents<T extends { event: ChatStreamEvent }>(
  resumeId: string | undefined,
  entries: readonly T[],
): T[] {
  if (resumeId === undefined || resumeId.length === 0 || entries.length === 0) {
    return [...entries]
  }
  const hasMissing = entries.some(
    entry =>
      entry.event.type === 'tool_call' &&
      entry.event.name === 'invoke_subagent' &&
      entry.event.childRef === undefined,
  )
  if (!hasMissing) return [...entries]

  const descriptors = readAgySubagentDescriptorsSync(resumeId)
  if (descriptors.length === 0) return [...entries]

  const claimedChildIds = new Set<string>()
  const refByToolId = new Map<string, string>()
  for (const entry of entries) {
    if (entry.event.type !== 'tool_call') continue
    if (entry.event.childRef !== undefined) {
      claimedChildIds.add(entry.event.childRef)
      refByToolId.set(entry.event.id, entry.event.childRef)
    }
  }

  for (const entry of entries) {
    if (entry.event.type !== 'tool_call') continue
    if (entry.event.name !== 'invoke_subagent') continue
    if (refByToolId.has(entry.event.id)) continue
    const meta = extractSubagentMetaFromToolEvent(entry.event)
    if (meta.role === undefined) continue
    const exact = descriptors.find(
      desc =>
        !claimedChildIds.has(desc.conversationId) &&
        desc.role === meta.role &&
        (meta.typeName === undefined || desc.typeName === meta.typeName),
    )
    const matched =
      exact ??
      descriptors.find(desc => !claimedChildIds.has(desc.conversationId) && desc.role === meta.role)
    if (matched === undefined) continue
    claimedChildIds.add(matched.conversationId)
    refByToolId.set(entry.event.id, matched.conversationId)
  }

  if (refByToolId.size === 0) return [...entries]

  return entries.map(entry => {
    if (entry.event.type !== 'tool_call' || entry.event.childRef !== undefined) return entry
    const resolved = refByToolId.get(entry.event.id)
    if (resolved === undefined) return entry
    return {
      ...entry,
      event: {
        ...entry.event,
        childRef: resolved,
      },
    }
  })
}
