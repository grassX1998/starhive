import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { HostAgentScope, ProposalSeverity, ScenarioFlowRunRecord } from '@starhive/protocol'

import { atomicWriteFileSync } from '../shared/atomicFs.js'
import {
  capDigestBytes,
  isAllowedReviewPath,
  sanitizeReviewPath,
  sanitizeReviewText,
  type SanitizeReviewOptions,
} from './sanitizer.js'
import {
  type EvaluatedDigest,
  type ProposalEffectReport,
  type ReviewCategory,
  type ReviewSignalKind,
  type SessionTelemetryDigest,
} from './signalGate.js'
import {
  emptyMetrics,
  summarizeChatEventsJsonl,
  summarizeChatSnapshotJson,
} from './transcriptMetrics.js'

const MAX_DIGEST_LINES = 500
const MAX_READ_BYTES = 2 * 1024 * 1024

/** 正常生命周期回收/关闭原因，严禁误报为异常 host_restart。 */
export const BENIGN_HOST_END_REASONS = new Set([
  'version_recycle',
  'proxy_recycle',
  'graceful_close',
])

export const DEFAULT_CLUSTERING_HIGH_SIGNAL_THRESHOLD = 3

const SEVERITY_RANK: Record<ProposalSeverity, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
}

export interface SessionSignalCluster {
  fingerprint: string
  category: ReviewCategory
  signalKind: ReviewSignalKind
  targetKey: string
  severity: ProposalSeverity
  score: number
  occurrenceCount: number
  evidenceRefs: string[]
  projectPaths: string[]
  convergedScope: HostAgentScope
  details: string[]
  snippets: string[]
}

export function digestsPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'session-review', 'digests.jsonl')
}

/** 统计非正常原因的 host 实例重启次数（硬过滤 version_recycle / proxy_recycle / graceful_close）。 */
export function countAbnormalHostRestarts(hostInstances: readonly unknown[]): number {
  if (hostInstances.length <= 1) return 0
  let abnormal = 0
  for (let i = 0; i < hostInstances.length - 1; i += 1) {
    const rec = hostInstances[i]
    if (rec !== null && typeof rec === 'object') {
      const obj = rec as Record<string, unknown>
      const reason =
        typeof obj.endReason === 'string'
          ? obj.endReason.trim().toLowerCase()
          : typeof obj.reason === 'string'
            ? obj.reason.trim().toLowerCase()
            : ''
      if (reason.length > 0 && BENIGN_HOST_END_REASONS.has(reason)) {
        continue
      }
    }
    abnormal += 1
  }
  return abnormal
}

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

/** 识别会话终态是否已自愈/PR 已合并（merged / completed / mergedLocallyAt / remoteStatus.pr.state=merged）。 */
export function detectChatTerminalOutcome(
  brokerRoot: string,
  chatId: string,
  meta: Record<string, unknown>,
): { terminalOutcome: 'merged' | 'completed' | 'abandoned' | 'open'; selfHealed: boolean } {
  const archiveReason = typeof meta.archiveReason === 'string' ? meta.archiveReason : undefined
  if (archiveReason === 'merged') return { terminalOutcome: 'merged', selfHealed: true }
  if (archiveReason === 'completed') return { terminalOutcome: 'completed', selfHealed: true }

  const workspace =
    meta.workspace !== null && typeof meta.workspace === 'object' && !Array.isArray(meta.workspace)
      ? (meta.workspace as Record<string, unknown>)
      : undefined
  if (typeof workspace?.mergedLocallyAt === 'string' && workspace.mergedLocallyAt.trim().length > 0) {
    return { terminalOutcome: 'merged', selfHealed: true }
  }

  const remoteStatusRaw = readAllowedFileLimited(
    brokerRoot,
    join(brokerRoot, 'state', 'chats', chatId, 'remote-status.json'),
  )
  if (remoteStatusRaw !== null) {
    try {
      const parsed = JSON.parse(remoteStatusRaw) as { pr?: { state?: unknown } }
      if (parsed?.pr?.state === 'merged') {
        return { terminalOutcome: 'merged', selfHealed: true }
      }
    } catch {
      // ignore invalid remote-status.json
    }
  }

  if (archiveReason === 'abandoned') return { terminalOutcome: 'abandoned', selfHealed: false }
  return { terminalOutcome: 'open', selfHealed: false }
}

/** 将单条 <=1.5KB 脱敏遥测摘要追加写入 state/session-review/digests.jsonl（自动裁剪保留最近 500 条）。 */
export function appendSessionDigest(
  brokerRoot: string,
  digest: SessionTelemetryDigest,
): SessionTelemetryDigest {
  const capped = capDigestBytes<SessionTelemetryDigest>(digest)
  const dir = join(brokerRoot, 'state', 'session-review')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const file = digestsPath(brokerRoot)
  appendFileSync(file, `${JSON.stringify(capped)}\n`, 'utf8')

  try {
    const raw = readFileSync(file, 'utf8')
    const lines = raw.split('\n').filter(l => l.trim().length > 0)
    if (lines.length > MAX_DIGEST_LINES) {
      atomicWriteFileSync(file, `${lines.slice(-MAX_DIGEST_LINES).join('\n')}\n`)
    }
  } catch {
    // best-effort trim
  }
  return capped
}

/** 读取 state/session-review/digests.jsonl 中已落盘的轻遥测摘要（可按 cursor 增量过滤）。 */
export function readSessionDigests(
  brokerRoot: string,
  afterUpdatedAt?: string,
): SessionTelemetryDigest[] {
  const file = digestsPath(brokerRoot)
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf8')
    const out: SessionTelemetryDigest[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = JSON.parse(trimmed) as Partial<SessionTelemetryDigest>
        if (
          typeof parsed.sourceKind !== 'string' ||
          typeof parsed.refId !== 'string' ||
          typeof parsed.evidenceRef !== 'string' ||
          typeof parsed.updatedAt !== 'string' ||
          parsed.metrics === undefined
        ) {
          continue
        }
        if (afterUpdatedAt !== undefined && afterUpdatedAt.length > 0 && parsed.updatedAt <= afterUpdatedAt) {
          continue
        }
        out.push(parsed as SessionTelemetryDigest)
      } catch {
        continue
      }
    }
    return out
  } catch {
    return []
  }
}

export function resolveMetaEngine(meta: Record<string, unknown>): string | undefined {
  if (typeof meta.engine === 'string' && meta.engine.length > 0) return meta.engine
  if (typeof meta.engineExt === 'string' && meta.engineExt.length > 0) return meta.engineExt
  if (meta.engineExt && typeof meta.engineExt === 'object' && !Array.isArray(meta.engineExt)) {
    const firstKey = Object.keys(meta.engineExt as Record<string, unknown>)[0]
    if (typeof firstKey === 'string' && firstKey.length > 0) return firstKey
  }
  return undefined
}

/**
 * 阶段 1 轻采集：在 chat.closed / task.archived 时异步只读尾读单会话，
 * 生成 <=1.5KB SessionTelemetryDigest 写入 state/session-review/digests.jsonl，绝不单会话直出提案。
 */
export function captureChatSessionDigest(
  brokerRoot: string,
  chatId: string,
  options: { now?: Date; homeDir?: string; extraSecrets?: readonly string[] } = {},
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
  const nowIso = (options.now ?? new Date()).toISOString()
  const sanitizeOpts: SanitizeReviewOptions = {
    brokerRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.extraSecrets !== undefined ? { extraSecrets: options.extraSecrets } : {}),
  }

  const eventsRaw = readAllowedFileLimited(
    brokerRoot,
    join(brokerRoot, 'state', 'chats', chatId, 'events.jsonl'),
  )
  const isCronChat =
    meta.cronScout === true ||
    typeof meta.cronJobId === 'string' ||
    meta.origin === 'cron' ||
    (typeof meta.title === 'string' && /^\[?cron\b/i.test(meta.title.trim()))
  const parsed =
    eventsRaw !== null
      ? summarizeChatEventsJsonl(eventsRaw, { isCronChat, sanitizeOpts })
      : (() => {
          const snapRaw = readAllowedFileLimited(
            brokerRoot,
            join(brokerRoot, 'state', 'chats', chatId, 'snapshot.json'),
          )
          return snapRaw !== null
            ? summarizeChatSnapshotJson(snapRaw, { isCronChat, sanitizeOpts })
            : { metrics: emptyMetrics(), snippets: [] as string[] }
        })()

  const { metrics, snippets } = parsed
  const hostInstances = Array.isArray(meta.hostInstances) ? meta.hostInstances : []
  metrics.hostRestartCount = countAbnormalHostRestarts(hostInstances)

  const { terminalOutcome, selfHealed } = detectChatTerminalOutcome(brokerRoot, chatId, meta)
  const rawProject = typeof meta.projectPath === 'string' ? meta.projectPath : undefined
  const projectPath = sanitizeReviewPath(rawProject, sanitizeOpts)
  const title =
    typeof meta.title === 'string' && meta.title.trim().length > 0
      ? sanitizeReviewText(meta.title.trim(), sanitizeOpts).slice(0, 120)
      : undefined
  const engine = resolveMetaEngine(meta)
  const updatedAt = typeof meta.updatedAt === 'string' && meta.updatedAt.length > 0 ? meta.updatedAt : nowIso
  const closed = typeof meta.closedAt === 'string' && meta.closedAt.length > 0

  return appendSessionDigest(brokerRoot, {
    sourceKind: 'chat',
    refId: chatId,
    evidenceRef: `chat:${chatId}`,
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(engine !== undefined ? { engine } : {}),
    ...(title !== undefined ? { title } : {}),
    updatedAt,
    closed,
    terminalOutcome,
    selfHealed,
    metrics,
    snippets,
  })
}

/**
 * 阶段 1 轻采集：在 flow.run_completed 时记录 <=1.5KB SessionTelemetryDigest 到 digests.jsonl，
 * 绝不单次运行直出机械提案。
 */
export function captureFlowRunDigest(
  brokerRoot: string,
  run: ScenarioFlowRunRecord,
  options: { projectPath?: string; homeDir?: string; extraSecrets?: readonly string[] } = {},
): SessionTelemetryDigest {
  const sanitizeOpts: SanitizeReviewOptions = {
    brokerRoot,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.extraSecrets !== undefined ? { extraSecrets: options.extraSecrets } : {}),
  }
  const metrics = emptyMetrics()
  metrics.turnCount = Math.max(1, run.stepResults.length)
  if (run.status === 'failed') {
    metrics.cronFailedCount = 1
    metrics.maxConsecutiveFailures = 1
  } else if (run.status === 'timed_out') {
    metrics.cronTimedOutCount = 1
    metrics.maxConsecutiveFailures = 1
  }
  const snippets: string[] = []
  if (run.error !== undefined && run.error.trim().length > 0) {
    snippets.push(`flowErr:${sanitizeReviewText(run.error, sanitizeOpts).slice(0, 140)}`)
  }
  const projectPath = sanitizeReviewPath(options.projectPath, sanitizeOpts)
  return appendSessionDigest(brokerRoot, {
    sourceKind: 'flow_run',
    refId: `${run.flowId}:${run.runId}`,
    evidenceRef: `flow:${run.flowId}:${run.runId}`,
    ...(projectPath !== undefined ? { projectPath } : {}),
    title: `Flow ${run.flowId} (${run.status})`,
    updatedAt: run.finishedAt ?? run.startedAt,
    closed: true,
    terminalOutcome: run.status === 'silent' || run.status === 'notified' ? 'completed' : 'open',
    selfHealed: run.status === 'silent' || run.status === 'notified',
    metrics,
    snippets,
  })
}

function sanitizeFpPart(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/(?:^|[:/_-])(?:chat|seq|run)[-_:]?[a-z0-9-]+/g, '')
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/^[-./]+|[-./]+$/g, '')
    .slice(0, 64)
  return cleaned.length > 0 ? cleaned : fallback
}

/**
 * 规范化提案去重指纹为严格三段式 `<category>:<signalKind>:<targetKey>`：
 * 剥离 `review:chat:*`、挥发性 `chatId` 与 `seq-N-M`，避免单会话重复建卡。
 */
export function normalizeThreePartFingerprint(
  rawFingerprint: string,
  category: string,
  fallbackTarget = 'general',
): string {
  const normCategory = sanitizeFpPart(category, 'general')
  const trimmed = rawFingerprint.trim().toLowerCase()
  if (trimmed.length === 0 || /^review:chat:/i.test(trimmed)) {
    return `${normCategory}:session-signal:${sanitizeFpPart(fallbackTarget, 'general')}`
  }

  const rawParts = trimmed.split(':').map(p => p.trim()).filter(Boolean)
  const parts: string[] = []
  for (let i = 0; i < rawParts.length; i += 1) {
    const seg = rawParts[i]!
    if (seg === 'chat') {
      i += 1
      continue
    }
    if (/^(?:seq-\d+-\d+|run_[a-f0-9]+)$/i.test(seg)) continue
    parts.push(seg)
  }

  if (parts.length >= 3) {
    const cat = sanitizeFpPart(parts[0]!, normCategory)
    const sig = sanitizeFpPart(parts[1]!, 'signal')
    const target = sanitizeFpPart(parts.slice(2).join('/'), 'general')
    return `${cat}:${sig}:${target}`
  }
  if (parts.length === 2) {
    const first = sanitizeFpPart(parts[0]!, normCategory)
    const second = sanitizeFpPart(parts[1]!, 'signal')
    return first === normCategory ? `${normCategory}:${second}:general` : `${normCategory}:${first}:${second}`
  }
  return `${normCategory}:${sanitizeFpPart(parts[0] ?? 'signal', 'signal')}:general`
}

function deriveDigestTargetKey(digest: SessionTelemetryDigest): string {
  if (digest.projectPath !== undefined && digest.projectPath.trim().length > 0) {
    const base = basename(digest.projectPath.replace(/\/+$/, ''))
    if (base.length > 0) return sanitizeFpPart(base, 'project')
  }
  if (digest.engine !== undefined && digest.engine.trim().length > 0) {
    return sanitizeFpPart(digest.engine, 'engine')
  }
  if (digest.sourceKind === 'host_transcript') {
    const hostKey = digest.refId.split(':seq-')[0] ?? 'device-self'
    return sanitizeFpPart(hostKey, 'device-self')
  }
  if (digest.sourceKind === 'cron_runs' || digest.sourceKind === 'flow_run') {
    const jobKey = digest.refId.split(':')[0] ?? digest.sourceKind
    return sanitizeFpPart(jobKey, digest.sourceKind)
  }
  return sanitizeFpPart(digest.sourceKind, 'device')
}

/**
 * 阶段 2 批量聚类：按三段式指纹 `<category>:<signalKind>:<targetKey>` 聚合多会话高信号摘要，
 * 自动累加 occurrenceCount 与 evidenceRefs，全属同一项目时自动收敛为 project 作用域。
 */
export function clusterHighSignalDigests(
  highSignal: readonly EvaluatedDigest[],
): SessionSignalCluster[] {
  const byFp = new Map<string, SessionSignalCluster>()
  for (const item of highSignal) {
    const targetKey = deriveDigestTargetKey(item.digest)
    for (const sig of item.gate.signals) {
      const fp = `${sig.category}:${sig.kind}:${targetKey}`
      const existing = byFp.get(fp)
      if (existing === undefined) {
        const projectPaths =
          item.digest.projectPath !== undefined ? [item.digest.projectPath] : []
        byFp.set(fp, {
          fingerprint: fp,
          category: sig.category,
          signalKind: sig.kind,
          targetKey,
          severity: sig.severity,
          score: sig.score,
          occurrenceCount: 1,
          evidenceRefs: [item.digest.evidenceRef],
          projectPaths,
          convergedScope:
            projectPaths.length === 1
              ? { kind: 'project', projectPath: projectPaths[0]! }
              : { kind: 'device' },
          details: [sig.detail],
          snippets: item.digest.snippets.slice(0, 3),
        })
      } else {
        existing.occurrenceCount += 1
        existing.score += sig.score
        if (SEVERITY_RANK[sig.severity] > SEVERITY_RANK[existing.severity]) {
          existing.severity = sig.severity
        }
        if (!existing.evidenceRefs.includes(item.digest.evidenceRef) && existing.evidenceRefs.length < 50) {
          existing.evidenceRefs.push(item.digest.evidenceRef)
        }
        if (
          item.digest.projectPath !== undefined &&
          !existing.projectPaths.includes(item.digest.projectPath)
        ) {
          existing.projectPaths.push(item.digest.projectPath)
        }
        if (existing.details.length < 4 && !existing.details.includes(sig.detail)) {
          existing.details.push(sig.detail)
        }
        for (const snip of item.digest.snippets) {
          if (existing.snippets.length >= 4) break
          if (!existing.snippets.includes(snip)) existing.snippets.push(snip)
        }
        existing.convergedScope =
          existing.projectPaths.length === 1 && existing.evidenceRefs.every(r => r.startsWith('chat:') || r.startsWith('cron:') || r.startsWith('flow:'))
            ? { kind: 'project', projectPath: existing.projectPaths[0]! }
            : { kind: 'device' }
      }
    }
  }
  return [...byFp.values()].sort((a, b) => {
    const sevDiff = SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity]
    if (sevDiff !== 0) return sevDiff
    if (b.occurrenceCount !== a.occurrenceCount) return b.occurrenceCount - a.occurrenceCount
    return b.score - a.score
  })
}

/** 合并已落盘的 digests.jsonl 增量摘要并回写新扫到的摘要，返回推进后的最新 updatedAt 游标。 */
export function mergeAndPersistDigests(options: {
  brokerRoot: string
  scannedDigests: SessionTelemetryDigest[]
  lastDigestUpdatedAt?: string
  projectPathFilter?: string
  sanitizeOpts: SanitizeReviewOptions
  maxDigests: number
  dryRun?: boolean
}): string | undefined {
  const { brokerRoot, scannedDigests, lastDigestUpdatedAt, projectPathFilter, sanitizeOpts, maxDigests, dryRun } =
    options
  const seenRefs = new Set(scannedDigests.map(d => `${d.evidenceRef}@${d.updatedAt}`))
  const persisted = readSessionDigests(brokerRoot, lastDigestUpdatedAt)
  let maxUpdatedAt = lastDigestUpdatedAt ?? ''
  const normFilter =
    projectPathFilter !== undefined ? sanitizeReviewPath(projectPathFilter, sanitizeOpts) : undefined

  for (const d of persisted) {
    if (d.updatedAt > maxUpdatedAt) maxUpdatedAt = d.updatedAt
    if (normFilter !== undefined && d.projectPath !== normFilter) continue
    const key = `${d.evidenceRef}@${d.updatedAt}`
    if (!seenRefs.has(key) && scannedDigests.length < maxDigests) {
      seenRefs.add(key)
      scannedDigests.push(d)
    }
  }
  if (dryRun !== true) {
    const persistedKeys = new Set(persisted.map(p => `${p.evidenceRef}@${p.updatedAt}`))
    for (const d of scannedDigests) {
      if (!persistedKeys.has(`${d.evidenceRef}@${d.updatedAt}`)) {
        appendSessionDigest(brokerRoot, d)
        if (d.updatedAt > maxUpdatedAt) maxUpdatedAt = d.updatedAt
      }
    }
  }
  return maxUpdatedAt.length > 0 ? maxUpdatedAt : undefined
}

/** 渲染阶段 2 聚类后的紧凑遥测上下文，供只读 Flow / Cron Scout 定位精确代码文件与行号。 */
export function formatClusteredSessionReviewContext(
  clusters: readonly SessionSignalCluster[],
  effectReports: readonly ProposalEffectReport[] = [],
): string {
  const lines: string[] = [
    `### 高信号会话聚类摘要（共 ${clusters.length} 个三段式指纹簇，已脱敏且单源 ≤1.5KB）`,
  ]
  for (const c of clusters.slice(0, 12)) {
    const scopeLabel =
      c.convergedScope.kind === 'project' ? `project:${c.convergedScope.projectPath}` : 'device'
    lines.push(
      `- [${c.fingerprint}] sev=${c.severity} occ=${c.occurrenceCount} scope=${scopeLabel} | refs=${c.evidenceRefs.slice(0, 8).join(', ')}`,
    )
    if (c.details.length > 0) {
      lines.push(`  signals: ${c.details.join(' ; ')}`)
    }
    if (c.snippets.length > 0) {
      lines.push(`  snippets: ${c.snippets.join(' | ')}`)
    }
  }
  if (effectReports.length > 0) {
    lines.push('', '### 已采纳提案效果闭环对比（adoptedAt 前后同类异常频次）')
    for (const rep of effectReports.slice(0, 10)) {
      lines.push(
        `- ${rep.proposalId} [${rep.category}] 「${rep.title}」: before=${rep.beforeCount} -> after=${rep.afterCount} (delta=${rep.delta}, status=${rep.status})`,
      )
    }
  }
  return lines.join('\n')
}
