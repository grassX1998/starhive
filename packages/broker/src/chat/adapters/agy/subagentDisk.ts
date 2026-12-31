import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'

import type { ChatStreamEvent } from '@starhive/protocol'

import { isValidAgyConversationId, resolveAgyBrainDir } from '../../shared/planEnv.js'
import { isRecord, stringField } from '../shared/parse.js'
import {
  estimateToolEventTimes,
  extractSubagentMetaFromToolEvent,
  pickDescriptorForEvent,
  type AgySubagentDescriptor,
  type AgyTranscriptTail,
} from './subagentHelpers.js'
import {
  countChildTranscriptStepsSync,
  evaluateChildTranscriptTerminal,
  MAX_STEP_SCAN_CHUNK_BYTES,
  MAX_TRANSCRIPT_TAIL_WINDOW_BYTES,
  parseAgyTranscriptTail,
  readChildTranscriptTailAsync,
  readChildTranscriptTailSync,
  readChildTranscriptTitleAsync,
  readChildTranscriptTitleSync,
  resolveSafeAgyFileAsync,
  resolveSafeAgyFileSync,
  scanChildTranscriptStepsAsync,
  TRANSCRIPT_TAIL_WINDOW_BYTES,
  type AgyTranscriptStepsAsyncResult,
  type AgyTranscriptTailAsyncResult,
  type AgyTranscriptTerminalResult,
} from './subagentTranscript.js'

export {
  countChildTranscriptStepsSync,
  evaluateChildTranscriptTerminal,
  MAX_STEP_SCAN_CHUNK_BYTES,
  MAX_TRANSCRIPT_TAIL_WINDOW_BYTES,
  parseAgyTranscriptTail,
  readChildTranscriptTailAsync,
  readChildTranscriptTailSync,
  readChildTranscriptTitleAsync,
  readChildTranscriptTitleSync,
  resolveSafeAgyFileAsync,
  scanChildTranscriptStepsAsync,
  TRANSCRIPT_TAIL_WINDOW_BYTES,
  type AgySubagentDescriptor,
  type AgyTranscriptStepsAsyncResult,
  type AgyTranscriptTail,
  type AgyTranscriptTailAsyncResult,
  type AgyTranscriptTerminalResult,
}

export interface EnrichAgySubagentOptions {
  /** 整段对话中已被其他页或快照占用的 childRef 集合。 */
  claimedChildIds?: ReadonlySet<string>
  /** 整段对话中已知的 toolId -> childRef 映射。 */
  knownToolRefs?: ReadonlyMap<string, string>
  /** 可选全量事件流：分页回放时先基于全量事件算出确定性 toolId -> childRef 映射再应用到当前页。 */
  globalEntries?: readonly { event: ChatStreamEvent }[]
  /** 可选 toolId -> 发生时间戳（毫秒），用于按最接近 descriptor.mtimeMs 匹配。 */
  eventTimestampsMs?: ReadonlyMap<string, number>
}

/** 解析 `<parentBrainDir>/.system_generated/subagents/*.json` 元数据列表。 */
export function readAgySubagentDescriptorsSync(
  parentSessionId: string | undefined,
): AgySubagentDescriptor[] {
  const brainDir = resolveAgyBrainDir(parentSessionId)
  if (brainDir === undefined) return []
  const subagentsDirInfo = resolveSafeAgyFileSync(brainDir, ['.system_generated', 'subagents'], true)
  if (subagentsDirInfo === undefined) return []
  const dir = subagentsDirInfo.path
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  const descriptors: AgySubagentDescriptor[] = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const stem = file.slice(0, -'.json'.length)
    if (!isValidAgyConversationId(stem)) continue
    const fullPath = resolve(dir, file)
    const rel = relative(dir, fullPath)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    try {
      const info = lstatSync(fullPath)
      if (info.isSymbolicLink() || !info.isFile()) continue
      const parsed: unknown = JSON.parse(readFileSync(fullPath, 'utf8'))
      if (!isRecord(parsed)) continue
      const conversationId = stringField(parsed.conversationId)
      if (!isValidAgyConversationId(conversationId)) continue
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
    const stepDiff =
      (a.spawnStepIndex ?? Number.MAX_SAFE_INTEGER) - (b.spawnStepIndex ?? Number.MAX_SAFE_INTEGER)
    return stepDiff !== 0 ? stepDiff : a.mtimeMs - b.mtimeMs
  })
  return descriptors
}

/** 读取单个 `<parentBrainDir>/.system_generated/subagents/<childConvId>.json` 描述符。 */
export function readSingleSubagentDescriptorSync(
  parentSessionId: string | undefined,
  childConvId: string,
): AgySubagentDescriptor | undefined {
  if (!isValidAgyConversationId(childConvId)) return undefined
  const brainDir = resolveAgyBrainDir(parentSessionId)
  if (brainDir === undefined) return undefined
  const safeFile = resolveSafeAgyFileSync(
    brainDir,
    ['.system_generated', 'subagents', `${childConvId}.json`],
    false,
  )
  if (safeFile === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(safeFile.path, 'utf8'))
    if (!isRecord(parsed)) return undefined
    const desc = isRecord(parsed.subagentDescriptor) ? parsed.subagentDescriptor : {}
    const parsedConvId = stringField(parsed.conversationId)
    return {
      conversationId:
        parsedConvId !== undefined && isValidAgyConversationId(parsedConvId)
          ? parsedConvId
          : childConvId,
      ...(stringField(desc.typeName) !== undefined ? { typeName: stringField(desc.typeName) } : {}),
      ...(stringField(desc.role) !== undefined ? { role: stringField(desc.role) } : {}),
      ...(stringField(parsed.state) !== undefined ? { state: stringField(parsed.state) } : {}),
      mtimeMs: safeFile.mtimeMs,
    }
  } catch {
    return undefined
  }
}

export function isFailedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /FAILED|ERROR/i.test(state)
}

export function isTerminatedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /KILLED|TERMINATED|CANCELLED|CANCELED/i.test(state)
}

export function isCompletedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /(?:^|_)(IDLE|DONE|COMPLETED|FINISHED)(?:$|_)/i.test(state)
}

function resolveToolRefsFromEntries(
  descriptors: readonly AgySubagentDescriptor[],
  entries: readonly { event: ChatStreamEvent }[],
  claimedChildIds: Set<string>,
  refByToolId: Map<string, string>,
  explicitTimes?: ReadonlyMap<string, number>,
): void {
  for (const entry of entries) {
    if (entry.event.type !== 'tool_call') continue
    if (entry.event.childRef !== undefined) {
      claimedChildIds.add(entry.event.childRef)
      refByToolId.set(entry.event.id, entry.event.childRef)
    }
  }
  const approxTimes = estimateToolEventTimes(entries, explicitTimes)
  for (const entry of entries) {
    if (entry.event.type !== 'tool_call') continue
    if (entry.event.name !== 'invoke_subagent') continue
    if (refByToolId.has(entry.event.id)) continue
    const meta = extractSubagentMetaFromToolEvent(entry.event)
    if (meta.role === undefined) continue
    const exactPool = descriptors.filter(
      desc =>
        !claimedChildIds.has(desc.conversationId) &&
        desc.role === meta.role &&
        (meta.typeName === undefined || desc.typeName === meta.typeName),
    )
    const fallbackPool =
      exactPool.length > 0
        ? exactPool
        : descriptors.filter(desc => !claimedChildIds.has(desc.conversationId) && desc.role === meta.role)
    const matched = pickDescriptorForEvent(fallbackPool, approxTimes.get(entry.event.id))
    if (matched === undefined) continue
    claimedChildIds.add(matched.conversationId)
    refByToolId.set(entry.event.id, matched.conversationId)
  }
}

/**
 * 为历史/回放事件流中的 `agy` `invoke_subagent` 工具事件做只读补齐：
 * 1) 补齐缺失的 `childRef`（支持全量事件流 / 已占用集合 / 时间提示，避免跨页错绑）；
 * 2) 从子会话 `transcript.jsonl` 统计并补齐权威 `detail.stepCount`。
 */
export function enrichAgySubagentEvents<T extends { event: ChatStreamEvent }>(
  resumeId: string | undefined,
  entries: readonly T[],
  options: EnrichAgySubagentOptions = {},
): T[] {
  if (resumeId === undefined || resumeId.length === 0 || entries.length === 0) {
    return [...entries]
  }
  const hasSubagentEvents = entries.some(
    entry =>
      entry.event.type === 'tool_call' &&
      (entry.event.name === 'invoke_subagent' || entry.event.childRef !== undefined),
  )
  if (!hasSubagentEvents) return [...entries]

  const hasMissingRef = entries.some(
    entry =>
      entry.event.type === 'tool_call' &&
      entry.event.name === 'invoke_subagent' &&
      entry.event.childRef === undefined,
  )
  const refByToolId = new Map<string, string>(options.knownToolRefs)
  if (hasMissingRef) {
    const descriptors = readAgySubagentDescriptorsSync(resumeId)
    if (descriptors.length > 0) {
      const claimedChildIds = new Set<string>(options.claimedChildIds)
      if (options.globalEntries !== undefined && options.globalEntries.length > 0) {
        resolveToolRefsFromEntries(
          descriptors,
          options.globalEntries,
          claimedChildIds,
          refByToolId,
          options.eventTimestampsMs,
        )
      }
      resolveToolRefsFromEntries(
        descriptors,
        entries,
        claimedChildIds,
        refByToolId,
        options.eventTimestampsMs,
      )
    }
  }

  const stepCountCache = new Map<string, number>()
  const readStepCount = (childId: string): number => {
    const cached = stepCountCache.get(childId)
    if (cached !== undefined) return cached
    const count = countChildTranscriptStepsSync(childId)
    stepCountCache.set(childId, count)
    return count
  }

  return entries.map(entry => {
    if (entry.event.type !== 'tool_call') return entry
    const resolvedRef = entry.event.childRef ?? refByToolId.get(entry.event.id)
    if (resolvedRef === undefined) return entry
    const needsRef = entry.event.childRef === undefined
    const isTaskLike =
      entry.event.kind === 'task' ||
      entry.event.name === 'invoke_subagent' ||
      (entry.event.detail !== undefined && 'description' in entry.event.detail)
    let nextDetail = entry.event.detail
    let detailChanged = false
    if (isTaskLike) {
      const existingSteps =
        nextDetail !== undefined && 'stepCount' in nextDetail ? (nextDetail.stepCount ?? 0) : 0
      const diskSteps = readStepCount(resolvedRef)
      if (diskSteps > existingSteps) {
        if (nextDetail !== undefined && 'description' in nextDetail) {
          nextDetail = { ...nextDetail, stepCount: diskSteps }
          detailChanged = true
        } else if (nextDetail === undefined) {
          const meta = extractSubagentMetaFromToolEvent(entry.event)
          nextDetail = {
            description: meta.role ?? (entry.event.summary || `子会话 ${resolvedRef.slice(0, 8)}`),
            ...(meta.typeName !== undefined && meta.typeName.length <= 128
              ? { subagentType: meta.typeName }
              : {}),
            stepCount: diskSteps,
          }
          detailChanged = true
        }
      }
    }
    if (!needsRef && !detailChanged) return entry
    return {
      ...entry,
      event: {
        ...entry.event,
        childRef: resolvedRef,
        ...(detailChanged && nextDetail !== undefined
          ? { kind: entry.event.kind ?? 'task', detail: nextDetail }
          : {}),
      },
    }
  })
}
