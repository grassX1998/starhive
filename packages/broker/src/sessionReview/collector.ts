import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { parseHostCacheDiagnostics } from '../hostAgent/storeHelpers.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import {
  capDigestBytes,
  countRedactedMarkers,
  isAllowedReviewPath,
  sanitizeReviewPath,
  sanitizeReviewText,
  type SanitizeReviewOptions,
} from './sanitizer.js'
import {
  aggregateSignalCounts,
  evaluateAdoptedProposalEffects,
  filterHighSignalDigests,
  formatSessionReviewContext,
  type EvaluatedDigest,
  type ProposalEffectReport,
  type ReviewSignalKind,
  type SessionTelemetryDigest,
  type SessionTelemetryMetrics,
  type SignalHistoryPoint,
} from './signalGate.js'

export {
  evaluateAdoptedProposalEffects,
  formatSessionReviewContext,
  type ProposalEffectReport,
  type SignalHistoryPoint,
}

export const DEFAULT_IDLE_THRESHOLD_MS = 15 * 60 * 1000
const MAX_READ_BYTES = 2 * 1024 * 1024
const MAX_SIGNAL_HISTORY = 60
const MAX_WATERMARK_CHATS = 2000

const CORRECTION_RE =
  /(?:不对|不是这样|错了|搞错了|重新来|别这样|不要这样|撤回|回滚|误判|误派|wrong|revert|undo|stop doing|not what i asked|don't do that)/i
const USELESS_EVENT_REPLY_RE =
  /(?:无需操作|暂无需要处理|已收到|无需进一步|no action needed|nothing to do|all good|acknowledged)/i

export interface SessionReviewWatermark {
  version: 1
  lastScanAt: string
  chats: Record<string, { updatedAt: string; closed: boolean; reviewedAt: string }>
  hostTranscriptSeq: Record<string, number>
  lastCronRunAt?: string
  signalHistory: SignalHistoryPoint[]
}

export interface CollectSessionTelemetryOptions {
  brokerRoot: string
  now?: Date
  idleThresholdMs?: number
  homeDir?: string
  extraSecrets?: readonly string[]
  projectPathFilter?: string
  maxDigests?: number
  /** 为 true 时只读采集不回写 watermark.json。 */
  dryRun?: boolean
}

export interface CollectSessionTelemetryResult {
  scannedDigests: SessionTelemetryDigest[]
  highSignal: EvaluatedDigest[]
  signalCounts: Partial<Record<ReviewSignalKind, number>>
  watermark: SessionReviewWatermark
}

function emptyMetrics(): SessionTelemetryMetrics {
  return {
    turnCount: 0,
    userTurnCount: 0,
    errorCount: 0,
    hostRestartCount: 0,
    maxConsecutiveFailures: 0,
    correctionCount: 0,
    interruptedCount: 0,
    cacheEligibleTurns: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    eventTurnCount: 0,
    uselessEventTurnCount: 0,
    redactedCount: 0,
    cronFailedCount: 0,
    cronTimedOutCount: 0,
  }
}

export function watermarkPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'session-review', 'watermark.json')
}

export function readSessionReviewWatermark(brokerRoot: string): SessionReviewWatermark {
  const file = watermarkPath(brokerRoot)
  if (!existsSync(file)) {
    return { version: 1, lastScanAt: '', chats: {}, hostTranscriptSeq: {}, signalHistory: [] }
  }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<SessionReviewWatermark>
    return {
      version: 1,
      lastScanAt: typeof raw.lastScanAt === 'string' ? raw.lastScanAt : '',
      chats: raw.chats && typeof raw.chats === 'object' ? { ...raw.chats } : {},
      hostTranscriptSeq:
        raw.hostTranscriptSeq && typeof raw.hostTranscriptSeq === 'object'
          ? { ...raw.hostTranscriptSeq }
          : {},
      ...(typeof raw.lastCronRunAt === 'string' ? { lastCronRunAt: raw.lastCronRunAt } : {}),
      signalHistory: Array.isArray(raw.signalHistory) ? raw.signalHistory.slice(-MAX_SIGNAL_HISTORY) : [],
    }
  } catch {
    return { version: 1, lastScanAt: '', chats: {}, hostTranscriptSeq: {}, signalHistory: [] }
  }
}

export function writeSessionReviewWatermark(
  brokerRoot: string,
  watermark: SessionReviewWatermark,
): void {
  const file = watermarkPath(brokerRoot)
  mkdirSync(join(brokerRoot, 'state', 'session-review'), { recursive: true, mode: 0o700 })
  const chatEntries = Object.entries(watermark.chats)
  const trimmedChats =
    chatEntries.length > MAX_WATERMARK_CHATS
      ? Object.fromEntries(chatEntries.slice(-MAX_WATERMARK_CHATS))
      : watermark.chats
  atomicWriteJsonSync(file, {
    ...watermark,
    chats: trimmedChats,
    signalHistory: watermark.signalHistory.slice(-MAX_SIGNAL_HISTORY),
  })
}

function readAllowedFileLimited(brokerRoot: string, filePath: string): string | null {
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

function collectChatDigest(
  brokerRoot: string,
  chatId: string,
  nowMs: number,
  idleThresholdMs: number,
  watermark: SessionReviewWatermark,
  sanitizeOpts: SanitizeReviewOptions,
  projectPathFilter?: string,
): SessionTelemetryDigest | null {
  const metaPath = join(brokerRoot, 'state', 'chats', chatId, 'meta.json')
  const metaRaw = readAllowedFileLimited(brokerRoot, metaPath)
  if (metaRaw === null) return null

  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(metaRaw) as Record<string, unknown>
  } catch {
    return null
  }
  const updatedAt = typeof meta.updatedAt === 'string' ? meta.updatedAt : ''
  const closed = typeof meta.closedAt === 'string' && meta.closedAt.length > 0
  const updatedMs = Date.parse(updatedAt)
  if (!closed && (!Number.isFinite(updatedMs) || nowMs - updatedMs < idleThresholdMs)) {
    return null
  }
  const prev = watermark.chats[chatId]
  if (prev !== undefined && prev.updatedAt === updatedAt && prev.closed === closed) {
    return null
  }

  const rawProject = typeof meta.projectPath === 'string' ? meta.projectPath : undefined
  if (projectPathFilter !== undefined && rawProject !== projectPathFilter) return null

  const metrics = emptyMetrics()
  const snippets: string[] = []
  const hostInstances = Array.isArray(meta.hostInstances) ? meta.hostInstances : []
  if (hostInstances.length > 1) metrics.hostRestartCount = hostInstances.length - 1

  const eventsPath = join(brokerRoot, 'state', 'chats', chatId, 'events.jsonl')
  const eventsRaw = readAllowedFileLimited(brokerRoot, eventsPath)
  if (eventsRaw !== null) {
    let consecutiveFail = 0
    for (const line of eventsRaw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let ev: Record<string, unknown>
      try {
        const parsed = JSON.parse(trimmed) as { event?: Record<string, unknown> }
        if (!parsed.event || typeof parsed.event !== 'object') continue
        ev = parsed.event
      } catch {
        continue
      }
      const type = typeof ev.type === 'string' ? ev.type : ''
      if (type === 'user_message' || type === 'message') {
        const role = type === 'user_message' ? 'user' : ev.role
        const text = typeof ev.text === 'string' ? ev.text : ''
        if (role === 'user') {
          metrics.userTurnCount += 1
          if (CORRECTION_RE.test(text)) {
            metrics.correctionCount += 1
            if (snippets.length < 3) {
              snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
            }
          }
        }
        metrics.redactedCount += countRedactedMarkers(text)
      } else if (type === 'turn_end') {
        metrics.turnCount += 1
        if (ev.interrupted === true || ev.reason === 'interrupted') metrics.interruptedCount += 1
        const usage = ev.usage as Record<string, unknown> | undefined
        if (usage && typeof usage === 'object') {
          const inp = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
          const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
          if (inp > 0) {
            metrics.cacheEligibleTurns += 1
            metrics.totalInputTokens += inp
            metrics.totalCacheReadTokens += cacheRead
          }
        }
      } else if (type === 'error') {
        metrics.errorCount += 1
        const msg = typeof ev.message === 'string' ? ev.message : ''
        metrics.redactedCount += countRedactedMarkers(msg)
        if (snippets.length < 4 && msg.length > 0) {
          snippets.push(`err:${sanitizeReviewText(msg, sanitizeOpts).slice(0, 140)}`)
        }
      } else if (type === 'tool_output' || type === 'tool_call') {
        const text =
          typeof ev.text === 'string'
            ? ev.text
            : typeof ev.output === 'string'
              ? ev.output
              : typeof ev.input === 'string'
                ? ev.input
                : ''
        const redactions = countRedactedMarkers(text)
        if (redactions > 0) {
          metrics.redactedCount += redactions
          if (snippets.length < 4) {
            snippets.push(`redacted:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
          }
        }
        if (ev.isError === true || ev.status === 'error') {
          consecutiveFail += 1
          if (consecutiveFail > metrics.maxConsecutiveFailures) {
            metrics.maxConsecutiveFailures = consecutiveFail
          }
        } else if (ev.status === 'completed' || ev.status === 'ok' || ev.isError === false) {
          consecutiveFail = 0
        }
      }
    }
  }

  watermark.chats[chatId] = {
    updatedAt,
    closed,
    reviewedAt: new Date(nowMs).toISOString(),
  }

  const title =
    typeof meta.title === 'string' && meta.title.trim().length > 0
      ? sanitizeReviewText(meta.title.trim(), sanitizeOpts).slice(0, 120)
      : undefined
  const projectPath = sanitizeReviewPath(rawProject, sanitizeOpts)
  const engine = typeof meta.engine === 'string' ? meta.engine : undefined

  return capDigestBytes<SessionTelemetryDigest>({
    sourceKind: 'chat',
    refId: chatId,
    evidenceRef: `chat:${chatId}`,
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(title !== undefined ? { title } : {}),
    updatedAt: updatedAt || new Date(nowMs).toISOString(),
    closed,
    metrics,
    snippets,
  })
}

function collectHostTranscriptDigests(
  brokerRoot: string,
  nowMs: number,
  idleThresholdMs: number,
  watermark: SessionReviewWatermark,
  sanitizeOpts: SanitizeReviewOptions,
): SessionTelemetryDigest[] {
  const hostRoot = join(brokerRoot, 'state', 'host-agents')
  if (!existsSync(hostRoot)) return []
  let dirs: string[]
  try {
    dirs = readdirSync(hostRoot)
  } catch {
    return []
  }

  const out: SessionTelemetryDigest[] = []
  for (const dirName of dirs) {
    const tPath = join(hostRoot, dirName, 'transcript.jsonl')
    const raw = readAllowedFileLimited(brokerRoot, tPath)
    if (raw === null) continue
    const lastSeq = watermark.hostTranscriptSeq[dirName] ?? 0
    const entries: Array<Record<string, unknown>> = []
    let maxSeq = lastSeq
    let latestAt = ''

    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const entry = JSON.parse(trimmed) as Record<string, unknown>
        const seq = typeof entry.seq === 'number' ? entry.seq : 0
        if (seq <= lastSeq) continue
        if (seq > maxSeq) maxSeq = seq
        if (typeof entry.at === 'string' && entry.at > latestAt) latestAt = entry.at
        entries.push(entry)
      } catch {
        continue
      }
    }
    if (entries.length === 0) continue

    const latestMs = Date.parse(latestAt)
    if (Number.isFinite(latestMs) && nowMs - latestMs < idleThresholdMs) continue

    const metrics = emptyMetrics()
    const snippets: string[] = []
    let consecutiveFail = 0

    for (const entry of entries) {
      const kind = typeof entry.kind === 'string' ? entry.kind : ''
      if (kind === 'user') {
        metrics.userTurnCount += 1
        const text = typeof entry.text === 'string' ? entry.text : ''
        metrics.redactedCount += countRedactedMarkers(text)
        if (CORRECTION_RE.test(text)) {
          metrics.correctionCount += 1
          if (snippets.length < 3) {
            snippets.push(`corr:${sanitizeReviewText(text, sanitizeOpts).slice(0, 120)}`)
          }
        }
      } else if (kind === 'assistant') {
        metrics.turnCount += 1
        const text = typeof entry.text === 'string' ? entry.text : ''
        metrics.redactedCount += countRedactedMarkers(text)
        const toolCalls = Array.isArray(entry.toolCalls)
          ? (entry.toolCalls as Array<Record<string, unknown>>)
          : []
        for (const tc of toolCalls) {
          const outText = typeof tc.outputText === 'string' ? tc.outputText : ''
          const inText = typeof tc.inputJson === 'string' ? tc.inputJson : ''
          const redactions = countRedactedMarkers(outText) + countRedactedMarkers(inText)
          if (redactions > 0) {
            metrics.redactedCount += redactions
            if (snippets.length < 4) {
              snippets.push(`redacted:${sanitizeReviewText(outText || inText, sanitizeOpts).slice(0, 120)}`)
            }
          }
          if (tc.isError === true) {
            consecutiveFail += 1
            if (consecutiveFail > metrics.maxConsecutiveFailures) {
              metrics.maxConsecutiveFailures = consecutiveFail
            }
          } else {
            consecutiveFail = 0
          }
        }
        const usage = entry.usage as Record<string, unknown> | undefined
        if (usage && typeof usage === 'object') {
          const inp = typeof usage.inputTokens === 'number' ? usage.inputTokens : 0
          const cacheRead = typeof usage.cacheReadTokens === 'number' ? usage.cacheReadTokens : 0
          if (inp > 0) {
            metrics.cacheEligibleTurns += 1
            metrics.totalInputTokens += inp
            metrics.totalCacheReadTokens += cacheRead
          }
        }
        if (entry.origin === 'event') {
          metrics.eventTurnCount += 1
          if (
            toolCalls.length === 0 &&
            (text.trim().length <= 120 || USELESS_EVENT_REPLY_RE.test(text))
          ) {
            metrics.uselessEventTurnCount += 1
          }
        }
      } else if (kind === 'error') {
        metrics.errorCount += 1
        const msg = typeof entry.message === 'string' ? entry.message : ''
        metrics.redactedCount += countRedactedMarkers(msg)
        if (snippets.length < 4 && msg.length > 0) {
          snippets.push(`err:${sanitizeReviewText(msg, sanitizeOpts).slice(0, 140)}`)
        }
      }
    }

    const diagRaw = readAllowedFileLimited(brokerRoot, join(hostRoot, dirName, 'cache-diagnostics.json'))
    if (diagRaw !== null) {
      try {
        const diag = parseHostCacheDiagnostics(JSON.parse(diagRaw))
        if (diag !== null && diag.zeroCacheAlertCount > 0) {
          snippets.push(
            `cache_diag:zero_cache_alerts=${diag.zeroCacheAlertCount},streak_turns=${diag.consecutiveZeroCacheTurns},streak_input=${diag.consecutiveZeroCacheInputTokens},protocol=${diag.routeProtocol ?? 'unknown'}`,
          )
        }
      } catch {
        // ignore invalid diagnostics
      }
    }

    watermark.hostTranscriptSeq[dirName] = maxSeq
    out.push(
      capDigestBytes<SessionTelemetryDigest>({
        sourceKind: 'host_transcript',
        refId: `${dirName}:seq-${lastSeq + 1}-${maxSeq}`,
        evidenceRef: `host:${dirName}:seq-${lastSeq + 1}-${maxSeq}`,
        title: `HostAgent ${dirName} (seq ${lastSeq + 1}..${maxSeq})`,
        updatedAt: latestAt || new Date(nowMs).toISOString(),
        closed: false,
        metrics,
        snippets,
      }),
    )
  }
  return out
}

function collectCronRunDigests(
  brokerRoot: string,
  nowMs: number,
  watermark: SessionReviewWatermark,
  sanitizeOpts: SanitizeReviewOptions,
  projectPathFilter?: string,
): SessionTelemetryDigest[] {
  const runsPath = join(brokerRoot, 'state', 'cron', 'runs.jsonl')
  const raw = readAllowedFileLimited(brokerRoot, runsPath)
  if (raw === null) return []

  const since = watermark.lastCronRunAt ?? ''
  let maxStartedAt = since
  const byJob = new Map<string, Array<Record<string, unknown>>>()

  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const rec = JSON.parse(trimmed) as Record<string, unknown>
      const startedAt = typeof rec.startedAt === 'string' ? rec.startedAt : ''
      if (startedAt.length === 0 || (since.length > 0 && startedAt <= since)) continue
      if (startedAt > maxStartedAt) maxStartedAt = startedAt
      const scope = rec.scope as { kind?: string; projectPath?: string } | undefined
      if (
        projectPathFilter !== undefined &&
        (scope?.kind !== 'project' || scope.projectPath !== projectPathFilter)
      ) {
        continue
      }
      const jobId = typeof rec.jobId === 'string' ? rec.jobId : 'unknown'
      const list = byJob.get(jobId) ?? []
      list.push(rec)
      byJob.set(jobId, list)
    } catch {
      continue
    }
  }

  if (maxStartedAt.length > 0) watermark.lastCronRunAt = maxStartedAt
  const out: SessionTelemetryDigest[] = []
  for (const [jobId, runs] of byJob) {
    const metrics = emptyMetrics()
    const snippets: string[] = []
    let consecutiveFail = 0
    let latestAt = ''
    let rawProject: string | undefined

    for (const r of runs) {
      metrics.turnCount += 1
      const st = typeof r.status === 'string' ? r.status : ''
      const at = typeof r.startedAt === 'string' ? r.startedAt : ''
      if (at > latestAt) latestAt = at
      const scope = r.scope as { kind?: string; projectPath?: string } | undefined
      if (scope?.kind === 'project' && typeof scope.projectPath === 'string') {
        rawProject = scope.projectPath
      }
      if (st === 'failed' || st === 'timed_out') {
        if (st === 'failed') metrics.cronFailedCount += 1
        else metrics.cronTimedOutCount += 1
        consecutiveFail += 1
        if (consecutiveFail > metrics.maxConsecutiveFailures) {
          metrics.maxConsecutiveFailures = consecutiveFail
        }
        const err = typeof r.error === 'string' ? r.error : ''
        metrics.redactedCount += countRedactedMarkers(err)
        if (snippets.length < 3 && err.length > 0) {
          snippets.push(`cronErr:${sanitizeReviewText(err, sanitizeOpts).slice(0, 140)}`)
        }
      } else {
        consecutiveFail = 0
      }
    }

    const projectPath = sanitizeReviewPath(rawProject, sanitizeOpts)
    out.push(
      capDigestBytes<SessionTelemetryDigest>({
        sourceKind: 'cron_runs',
        refId: jobId,
        evidenceRef: `cron:${jobId}`,
        ...(projectPath !== undefined ? { projectPath } : {}),
        title: `CronJob ${jobId} (${runs.length} runs)`,
        updatedAt: latestAt || new Date(nowMs).toISOString(),
        closed: true,
        metrics,
        snippets,
      }),
    )
  }
  return out
}

/**
 * 增量扫描已结束或空闲 >=15min 的 sessions / host-agent transcript / cron runs，
 * 物理白名单隔离密钥目录，产出 <=1.5KB 脱敏摘要并经 SignalGate 筛选高信号会话。
 */
export function collectSessionTelemetry(
  options: CollectSessionTelemetryOptions,
): CollectSessionTelemetryResult {
  const now = options.now ?? new Date()
  const nowMs = now.getTime()
  const nowIso = now.toISOString()
  const idleThresholdMs = options.idleThresholdMs ?? DEFAULT_IDLE_THRESHOLD_MS
  const maxDigests = Math.max(1, options.maxDigests ?? 50)
  const sanitizeOpts: SanitizeReviewOptions = {
    brokerRoot: options.brokerRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.extraSecrets !== undefined ? { extraSecrets: options.extraSecrets } : {}),
  }

  const watermark = readSessionReviewWatermark(options.brokerRoot)
  const scannedDigests: SessionTelemetryDigest[] = []

  const chatsRoot = join(options.brokerRoot, 'state', 'chats')
  if (existsSync(chatsRoot)) {
    let chatIds: string[] = []
    try {
      chatIds = readdirSync(chatsRoot)
    } catch {
      chatIds = []
    }
    for (const chatId of chatIds) {
      if (scannedDigests.length >= maxDigests) break
      const digest = collectChatDigest(
        options.brokerRoot,
        chatId,
        nowMs,
        idleThresholdMs,
        watermark,
        sanitizeOpts,
        options.projectPathFilter,
      )
      if (digest !== null) scannedDigests.push(digest)
    }
  }

  if (scannedDigests.length < maxDigests) {
    const hostDigests = collectHostTranscriptDigests(
      options.brokerRoot,
      nowMs,
      idleThresholdMs,
      watermark,
      sanitizeOpts,
    )
    for (const d of hostDigests) {
      if (scannedDigests.length >= maxDigests) break
      scannedDigests.push(d)
    }
  }

  if (scannedDigests.length < maxDigests) {
    const cronDigests = collectCronRunDigests(
      options.brokerRoot,
      nowMs,
      watermark,
      sanitizeOpts,
      options.projectPathFilter,
    )
    for (const d of cronDigests) {
      if (scannedDigests.length >= maxDigests) break
      scannedDigests.push(d)
    }
  }

  const highSignal = filterHighSignalDigests(scannedDigests)
  const signalCounts = aggregateSignalCounts(highSignal)

  watermark.lastScanAt = nowIso
  if (scannedDigests.length > 0) {
    watermark.signalHistory.push({
      at: nowIso,
      counts: signalCounts,
      scannedCount: scannedDigests.length,
    })
    if (watermark.signalHistory.length > MAX_SIGNAL_HISTORY) {
      watermark.signalHistory = watermark.signalHistory.slice(-MAX_SIGNAL_HISTORY)
    }
  }

  if (options.dryRun !== true) {
    writeSessionReviewWatermark(options.brokerRoot, watermark)
  }

  return { scannedDigests, highSignal, signalCounts, watermark }
}
