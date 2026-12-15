import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import {
  capDigestBytes,
  countRedactedMarkers,
  isAllowedReviewPath,
  sanitizeReviewText,
  type SanitizeReviewOptions,
} from './sanitizer.js'
import type { SessionTelemetryDigest } from './signalGate.js'
import { emptyMetrics } from './transcriptMetrics.js'

/** 计划内热更新（exit 75）时间窗口半径：±5s。 */
export const HOT_UPDATE_WINDOW_MS = 5_000

const MAX_READ_BYTES = 2 * 1024 * 1024
const PLANNED_UPDATE_REASONS = new Set([
  'hot_update',
  'broker_updating',
  'planned_update',
  'exit75',
  'version_recycle',
  'proxy_recycle',
  'graceful_close',
])
export const APPROVAL_BLOCKED_RE =
  /(?:approval_req|approval_blocked|待审批|等待审批|pending.*approval|waiting.*approval)/i

export function readAllowedFileLimited(brokerRoot: string, filePath: string): string | null {
  if (!isAllowedReviewPath(brokerRoot, filePath)) return null
  if (!existsSync(filePath)) return null
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size === 0) return null
    const raw = readFileSync(filePath, 'utf8')
    return raw.length > MAX_READ_BYTES ? raw.slice(-MAX_READ_BYTES) : raw
  } catch {
    return null
  }
}

/**
 * 读取 `<brokerRoot>/state/update-log.jsonl` 中全部 exit 75 热更新事件时间戳（ms）。
 * 用于在 SessionReview 中剔除计划内热更新造成的 host_restart 误报。
 */
export function readHotUpdateTimestampsMs(brokerRoot: string): number[] {
  const raw = readAllowedFileLimited(brokerRoot, join(brokerRoot, 'state', 'update-log.jsonl'))
  if (raw === null) return []
  const timestamps: number[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const rec = JSON.parse(trimmed) as { event?: unknown; code?: unknown; ts?: unknown; at?: unknown }
      const isExit75 = rec.event === 'exit75' || rec.code === 75
      if (!isExit75) continue
      const tsStr = typeof rec.ts === 'string' ? rec.ts : typeof rec.at === 'string' ? rec.at : ''
      const ms = Date.parse(tsStr)
      if (Number.isFinite(ms)) timestamps.push(ms)
    } catch {
      continue
    }
  }
  return timestamps
}

function isWithinWindow(tsMs: number, hotUpdateTsMs: readonly number[], windowMs: number): boolean {
  if (!Number.isFinite(tsMs) || hotUpdateTsMs.length === 0) return false
  for (const updateMs of hotUpdateTsMs) {
    if (Math.abs(tsMs - updateMs) <= windowMs) return true
  }
  return false
}

/**
 * 计算非计划内 host 重启次数：
 * - 若前序实例显式标记 `exitReason` 为热更新，则剔除；
 * - 若前序实例 `endedAt` 或新实例 `startedAt` 落在 `update-log.jsonl` 的 exit 75 时间窗口（±5s）内，则剔除；
 * - 其余视为异常重启计入 `hostRestartCount`。
 */
export function countUnexpectedHostRestarts(
  hostInstances: readonly unknown[],
  hotUpdateTsMs: readonly number[],
  windowMs = HOT_UPDATE_WINDOW_MS,
): number {
  if (hostInstances.length <= 1) return 0
  let unexpected = 0
  for (let i = 1; i < hostInstances.length; i += 1) {
    const prev = hostInstances[i - 1] as Record<string, unknown> | null | undefined
    const curr = hostInstances[i] as Record<string, unknown> | null | undefined
    const exitReason = typeof prev?.exitReason === 'string' ? prev.exitReason.trim().toLowerCase() : ''
    if (exitReason.length > 0 && PLANNED_UPDATE_REASONS.has(exitReason)) {
      continue
    }
    const prevEndedMs = typeof prev?.endedAt === 'string' ? Date.parse(prev.endedAt) : Number.NaN
    const currStartedMs = typeof curr?.startedAt === 'string' ? Date.parse(curr.startedAt) : Number.NaN
    if (
      isWithinWindow(prevEndedMs, hotUpdateTsMs, windowMs) ||
      isWithinWindow(currStartedMs, hotUpdateTsMs, windowMs)
    ) {
      continue
    }
    unexpected += 1
  }
  return unexpected
}

/**
 * 按 meta.json（回退至目录本身）的 mtime 倒序排列 chatId，优先扫描最新活跃会话，避免字典序饿死新会话。
 */
export function sortChatIdsByMtimeDesc(chatsRoot: string, chatIds: readonly string[]): string[] {
  const entries = chatIds.map(chatId => {
    let mtimeMs = 0
    const metaFile = join(chatsRoot, chatId, 'meta.json')
    try {
      mtimeMs = statSync(metaFile).mtimeMs
    } catch {
      try {
        mtimeMs = statSync(join(chatsRoot, chatId)).mtimeMs
      } catch {
        mtimeMs = 0
      }
    }
    return { chatId, mtimeMs }
  })
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.chatId.localeCompare(a.chatId))
  return entries.map(item => item.chatId)
}

/**
 * 增量采集 `state/bots/<botDir>/flow-runs.jsonl` 遥测，按 (botDir, flowId) 聚合为 SessionTelemetryDigest。
 */
export function collectFlowRunDigests(
  brokerRoot: string,
  nowMs: number,
  botFlowRunAt: Record<string, string>,
  sanitizeOpts: SanitizeReviewOptions,
): SessionTelemetryDigest[] {
  const botsRoot = join(brokerRoot, 'state', 'bots')
  if (!existsSync(botsRoot)) return []
  let botDirs: string[]
  try {
    botDirs = readdirSync(botsRoot)
  } catch {
    return []
  }

  const out: SessionTelemetryDigest[] = []
  for (const botDir of botDirs) {
    const runsPath = join(botsRoot, botDir, 'flow-runs.jsonl')
    const raw = readAllowedFileLimited(brokerRoot, runsPath)
    if (raw === null) continue

    const since = botFlowRunAt[botDir] ?? ''
    let maxStartedAt = since
    const byFlow = new Map<string, Array<Record<string, unknown>>>()

    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const rec = JSON.parse(trimmed) as Record<string, unknown>
        const startedAt = typeof rec.startedAt === 'string' ? rec.startedAt : ''
        if (startedAt.length === 0 || (since.length > 0 && startedAt <= since)) continue
        if (startedAt > maxStartedAt) maxStartedAt = startedAt
        const flowId = typeof rec.flowId === 'string' && rec.flowId.length > 0 ? rec.flowId : 'unknown'
        const list = byFlow.get(flowId) ?? []
        list.push(rec)
        byFlow.set(flowId, list)
      } catch {
        continue
      }
    }

    if (maxStartedAt.length > 0 && maxStartedAt !== since) {
      botFlowRunAt[botDir] = maxStartedAt
    }

    for (const [flowId, runs] of byFlow) {
      const metrics = emptyMetrics()
      const snippets: string[] = []
      let consecutiveFail = 0
      let latestAt = ''

      for (const r of runs) {
        metrics.turnCount += 1
        const st = typeof r.status === 'string' ? r.status : ''
        const at = typeof r.startedAt === 'string' ? r.startedAt : ''
        if (at > latestAt) latestAt = at
        const err = typeof r.error === 'string' ? r.error : ''
        const summary = typeof r.summary === 'string' ? r.summary : ''
        metrics.redactedCount += countRedactedMarkers(`${err} ${summary}`)

        if (st === 'failed' || st === 'timed_out') {
          if (st === 'failed') metrics.cronFailedCount += 1
          else metrics.cronTimedOutCount += 1
          consecutiveFail += 1
          if (consecutiveFail > metrics.maxConsecutiveFailures) {
            metrics.maxConsecutiveFailures = consecutiveFail
          }
          if (APPROVAL_BLOCKED_RE.test(`${err} ${summary}`)) {
            metrics.cronApprovalBlockedCount = (metrics.cronApprovalBlockedCount ?? 0) + 1
          }
          const detail = err || summary
          if (snippets.length < 3 && detail.length > 0) {
            snippets.push(`flowErr:${sanitizeReviewText(detail, sanitizeOpts).slice(0, 140)}`)
          }
        } else {
          consecutiveFail = 0
        }
      }

      out.push(
        capDigestBytes<SessionTelemetryDigest>({
          sourceKind: 'flow_runs',
          refId: `${botDir}/${flowId}`,
          evidenceRef: `flow:${botDir}:${flowId}`,
          title: `ScenarioFlow ${botDir}/${flowId} (${runs.length} runs)`,
          updatedAt: latestAt || new Date(nowMs).toISOString(),
          closed: true,
          metrics,
          snippets,
        }),
      )
    }
  }
  return out
}
