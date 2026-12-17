import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import type {
  BotDefinition,
  GitHubRepoTriggerSource,
  ScenarioFlow,
  ScenarioFlowRunRecord,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import type { GitHubIssueTarget } from '../scm/githubIssues.js'
import {
  checkWorkflowRunSuperseded,
  classifyWorkflowRunFailure,
  fetchGitHubWorkflowJobLogTail,
  listGitHubWorkflowRunJobs,
  listGitHubWorkflowRuns,
  rerunGitHubWorkflowFailedJobs,
  type GitHubWorkflowJobLogTail,
  type GitHubWorkflowRunItem,
  type GitHubWorkflowRunJob,
} from '../scm/githubWorkflowRuns.js'
import { scmHttpRequest, type ScmHttpClient } from '../scm/httpClient.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { fenceWorkflowRunContent } from '../shared/untrustedFence.js'
import type { FlowRunTriggerContext, ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'
import { evaluateWorkflowRunTrust } from './trustGuard.js'

const MAX_SEEN_RUN_ATTEMPTS = 500
const DEFAULT_POLL_INTERVAL_SEC = 180
const MIN_POLL_INTERVAL_SEC = 60
const COLD_START_LOOKBACK_MS = 30 * 60_000
const AUTO_RERUN_LEDGER_TTL_MS = 7 * 24 * 60 * 60_000

const ABNORMAL_JOB_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'startup_failure',
  'action_required',
])

export interface AutoRerunLedgerEntry {
  count: number
  lastRerunAt: string
}

export interface WorkflowRunFlowCursor {
  etag?: string
  lastPolledAt?: string
  rateLimitedUntil?: string
  watermarkIso?: string
  seenRunAttempts: string[]
  autoRerunLedger: Record<string, AutoRerunLedgerEntry>
}

interface BotWorkflowRunCursorsFile {
  version: 1
  flows: Record<string, WorkflowRunFlowCursor>
}

export interface GitHubWorkflowRunPollFlowResult {
  botId: string
  flowId: string
  skippedReason?: string
  notModified?: boolean
  rateLimitedUntil?: string
  triggeredRuns: ScenarioFlowRunRecord[]
  autoRerunCount: number
  dedupedCount: number
}

export interface GitHubWorkflowRunAuditNotice {
  botId: string
  flow: ScenarioFlow
  run: ScenarioFlowRunRecord
  summary: string
}

export interface GitHubWorkflowRunPollerDeps {
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  listHostedBots: () => BotDefinition[]
  getBotStateDir: (botId: string) => string
  resolveTarget: (source: GitHubRepoTriggerSource) => Promise<GitHubIssueTarget | null>
  onAuditNotify?: (notice: GitHubWorkflowRunAuditNotice) => void
  httpClient?: ScmHttpClient
  now?: () => number
  logger?: Logger
}

function emptyCursor(): WorkflowRunFlowCursor {
  return { seenRunAttempts: [], autoRerunLedger: {} }
}

function pruneAutoRerunLedger(
  ledger: Record<string, AutoRerunLedgerEntry>,
  nowMs: number,
): Record<string, AutoRerunLedgerEntry> {
  const out: Record<string, AutoRerunLedgerEntry> = {}
  for (const [runKey, entry] of Object.entries(ledger)) {
    const ts = Date.parse(entry.lastRerunAt)
    if (!Number.isFinite(ts) || nowMs - ts > AUTO_RERUN_LEDGER_TTL_MS) continue
    if (entry.count > 0) out[runKey] = entry
  }
  return out
}

function normalizeCursor(raw: unknown, nowMs: number): WorkflowRunFlowCursor {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyCursor()
  const obj = raw as Record<string, unknown>
  const seen = Array.isArray(obj.seenRunAttempts)
    ? obj.seenRunAttempts
        .filter((s): s is string => typeof s === 'string' && s.length > 0)
        .slice(-MAX_SEEN_RUN_ATTEMPTS)
    : []
  const rawLedger =
    obj.autoRerunLedger !== null &&
    typeof obj.autoRerunLedger === 'object' &&
    !Array.isArray(obj.autoRerunLedger)
      ? (obj.autoRerunLedger as Record<string, unknown>)
      : {}
  const parsedLedger: Record<string, AutoRerunLedgerEntry> = {}
  for (const [key, val] of Object.entries(rawLedger)) {
    if (val === null || typeof val !== 'object' || Array.isArray(val)) continue
    const rec = val as Record<string, unknown>
    if (
      typeof rec.count === 'number' &&
      Number.isInteger(rec.count) &&
      rec.count > 0 &&
      typeof rec.lastRerunAt === 'string' &&
      rec.lastRerunAt.length > 0
    ) {
      parsedLedger[key] = { count: rec.count, lastRerunAt: rec.lastRerunAt }
    }
  }
  return {
    ...(typeof obj.etag === 'string' && obj.etag.length > 0 ? { etag: obj.etag } : {}),
    ...(typeof obj.lastPolledAt === 'string' && obj.lastPolledAt.length > 0
      ? { lastPolledAt: obj.lastPolledAt }
      : {}),
    ...(typeof obj.rateLimitedUntil === 'string' && obj.rateLimitedUntil.length > 0
      ? { rateLimitedUntil: obj.rateLimitedUntil }
      : {}),
    ...(typeof obj.watermarkIso === 'string' && obj.watermarkIso.length > 0
      ? { watermarkIso: obj.watermarkIso }
      : {}),
    seenRunAttempts: seen,
    autoRerunLedger: pruneAutoRerunLedger(parsedLedger, nowMs),
  }
}

function pushBoundedRunAttempt(cursor: WorkflowRunFlowCursor, key: string): void {
  if (cursor.seenRunAttempts.includes(key)) return
  cursor.seenRunAttempts.push(key)
  if (cursor.seenRunAttempts.length > MAX_SEEN_RUN_ATTEMPTS) {
    cursor.seenRunAttempts = cursor.seenRunAttempts.slice(-MAX_SEEN_RUN_ATTEMPTS)
  }
}

export function matchesBranchPattern(branch: string, patterns: readonly string[]): boolean {
  const normalized = branch.trim()
  if (normalized.length === 0) return false
  for (const rawPattern of patterns) {
    const pattern = rawPattern.trim()
    if (pattern.length === 0) continue
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1)
      if (normalized.startsWith(prefix)) return true
    } else if (normalized === pattern) {
      return true
    }
  }
  return false
}

export function matchesWorkflowFilter(
  run: Pick<GitHubWorkflowRunItem, 'workflowName' | 'workflowPath'>,
  workflows?: readonly string[],
): boolean {
  if (workflows === undefined || workflows.length === 0) return true
  const nameLower = run.workflowName.trim().toLowerCase()
  const pathLower = (run.workflowPath ?? '').trim().toLowerCase()
  const baseLower = pathLower.length > 0 ? basename(pathLower) : ''
  return workflows.some(raw => {
    const wanted = raw.trim().toLowerCase()
    if (wanted.length === 0) return false
    return wanted === nameLower || (pathLower.length > 0 && (wanted === pathLower || wanted === baseLower))
  })
}

function formatFailedJobsSummary(jobs: readonly GitHubWorkflowRunJob[]): string {
  if (jobs.length === 0) return '(none)'
  return jobs
    .map(j => {
      const steps = j.failedSteps.length > 0 ? ` [${j.failedSteps.join(', ')}]` : ''
      return `${j.name}(${j.conclusion ?? j.status})${steps}`
    })
    .join('; ')
}

/**
 * Broker 原生 GitHub Actions Workflow Run REST ETag 轮询触发源：
 * - 游标与去重持久化在 `<botStateDir>/workflow-run-cursors.json`；
 * - 具备冷启动 30 分钟水位保护、`(runId, runAttempt)` 幂等与 403/429 退避；
 * - 支持双轨处置：瞬态基础设施异常确定性自动重跑（带重试上限、冷却与 7 天账本 TTL），
 *   代码回归或超限/缺权限则经 Nonce 围栏与信任分级转交 `ScenarioFlowEngine` 诊断闭环。
 */
export class GitHubWorkflowRunPoller {
  private readonly httpClient: ScmHttpClient
  private readonly now: () => number
  private readonly logger: Logger
  private readonly inflightFlows = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private started = false

  constructor(private readonly deps: GitHubWorkflowRunPollerDeps) {
    this.httpClient = deps.httpClient ?? scmHttpRequest
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger ?? silentLogger
  }

  start(tickIntervalMs = 30_000): void {
    if (this.started) return
    this.started = true
    this.timer = setInterval(() => {
      void this.pollOnce().catch(err => {
        this.logger.warn(`github workflow run poller tick failed: ${String(err)}`)
      })
    }, Math.max(1_000, tickIntervalMs))
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stop(): void {
    this.started = false
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private cursorsPath(botId: string): string {
    return join(this.deps.getBotStateDir(botId), 'workflow-run-cursors.json')
  }

  readCursors(botId: string): Record<string, WorkflowRunFlowCursor> {
    const file = this.cursorsPath(botId)
    if (!existsSync(file)) return {}
    const nowMs = this.now()
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<BotWorkflowRunCursorsFile>
      const rawFlows = parsed.flows
      if (rawFlows === null || typeof rawFlows !== 'object' || Array.isArray(rawFlows)) return {}
      const out: Record<string, WorkflowRunFlowCursor> = {}
      for (const [flowId, cursor] of Object.entries(rawFlows)) {
        out[flowId] = normalizeCursor(cursor, nowMs)
      }
      return out
    } catch {
      return {}
    }
  }

  private writeCursors(botId: string, flows: Record<string, WorkflowRunFlowCursor>): void {
    const file = this.cursorsPath(botId)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const doc: BotWorkflowRunCursorsFile = { version: 1, flows }
    atomicWriteJsonSync(file, doc)
  }

  async pollOnce(opts: { force?: boolean } = {}): Promise<GitHubWorkflowRunPollFlowResult[]> {
    const results: GitHubWorkflowRunPollFlowResult[] = []
    for (const bot of this.deps.listHostedBots()) {
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'github_workflow_run') continue
        const res = await this.pollFlow(bot.id, flow.id, opts)
        results.push(res)
      }
    }
    return results
  }

  async pollFlow(
    botId: string,
    flowId: string,
    opts: { force?: boolean } = {},
  ): Promise<GitHubWorkflowRunPollFlowResult> {
    const flow = this.deps.store.getFlow(botId, flowId)
    if (flow === undefined || flow.trigger.kind !== 'github_workflow_run') {
      return {
        botId,
        flowId,
        skippedReason: 'flow not found or not github_workflow_run trigger',
        triggeredRuns: [],
        autoRerunCount: 0,
        dedupedCount: 0,
      }
    }
    const key = `${botId}::${flowId}`
    if (this.inflightFlows.has(key)) {
      return {
        botId,
        flowId,
        skippedReason: 'poll already in progress',
        triggeredRuns: [],
        autoRerunCount: 0,
        dedupedCount: 0,
      }
    }

    this.inflightFlows.add(key)
    try {
      return await this.pollFlowInternal(botId, flow, opts.force === true)
    } finally {
      this.inflightFlows.delete(key)
    }
  }

  private async pollFlowInternal(
    botId: string,
    flow: ScenarioFlow,
    force: boolean,
  ): Promise<GitHubWorkflowRunPollFlowResult> {
    if (flow.trigger.kind !== 'github_workflow_run') {
      return { botId, flowId: flow.id, triggeredRuns: [], autoRerunCount: 0, dedupedCount: 0 }
    }
    const trigger = flow.trigger
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const cursors = this.readCursors(botId)
    const cursor = cursors[flow.id] ?? emptyCursor()
    cursor.autoRerunLedger = pruneAutoRerunLedger(cursor.autoRerunLedger, nowMs)

    if (cursor.rateLimitedUntil !== undefined) {
      const untilMs = Date.parse(cursor.rateLimitedUntil)
      if (Number.isFinite(untilMs) && nowMs < untilMs) {
        return {
          botId,
          flowId: flow.id,
          skippedReason: 'rate_limited',
          rateLimitedUntil: cursor.rateLimitedUntil,
          triggeredRuns: [],
          autoRerunCount: 0,
          dedupedCount: 0,
        }
      }
      delete cursor.rateLimitedUntil
    }

    const intervalSec = Math.max(
      MIN_POLL_INTERVAL_SEC,
      trigger.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC,
    )
    if (!force && cursor.lastPolledAt !== undefined) {
      const lastMs = Date.parse(cursor.lastPolledAt)
      if (Number.isFinite(lastMs) && nowMs - lastMs < intervalSec * 1_000) {
        return {
          botId,
          flowId: flow.id,
          skippedReason: 'poll_interval_not_elapsed',
          triggeredRuns: [],
          autoRerunCount: 0,
          dedupedCount: 0,
        }
      }
    }

    const target = await this.deps.resolveTarget(trigger.source)
    if (target === null) {
      return {
        botId,
        flowId: flow.id,
        skippedReason: 'github_target_not_resolved',
        triggeredRuns: [],
        autoRerunCount: 0,
        dedupedCount: 0,
      }
    }

    const singleExactBranch =
      trigger.branches.length === 1 && !trigger.branches[0]!.includes('*')
        ? trigger.branches[0]
        : undefined

    const listed = await listGitHubWorkflowRuns(
      target,
      {
        ...(singleExactBranch !== undefined ? { branch: singleExactBranch } : {}),
        ...(cursor.etag !== undefined ? { etag: cursor.etag } : {}),
        nowMs,
      },
      this.httpClient,
    )

    cursor.lastPolledAt = nowIso
    if (listed.etag !== undefined) cursor.etag = listed.etag

    if (listed.rateLimitedUntil !== undefined) {
      cursor.rateLimitedUntil = listed.rateLimitedUntil
      cursors[flow.id] = cursor
      this.writeCursors(botId, cursors)
      return {
        botId,
        flowId: flow.id,
        rateLimitedUntil: listed.rateLimitedUntil,
        triggeredRuns: [],
        autoRerunCount: 0,
        dedupedCount: 0,
      }
    }

    if (listed.notModified) {
      cursors[flow.id] = cursor
      this.writeCursors(botId, cursors)
      return {
        botId,
        flowId: flow.id,
        notModified: true,
        triggeredRuns: [],
        autoRerunCount: 0,
        dedupedCount: 0,
      }
    }

    const watermarkMs =
      cursor.watermarkIso !== undefined && Number.isFinite(Date.parse(cursor.watermarkIso))
        ? Date.parse(cursor.watermarkIso)
        : nowMs - COLD_START_LOOKBACK_MS

    const triggeredRuns: ScenarioFlowRunRecord[] = []
    let autoRerunCount = 0
    let dedupedCount = 0
    let maxSeenTs = watermarkMs

    const sortedRuns = [...listed.runs].sort((a, b) =>
      (a.updatedAt ?? a.createdAt ?? '').localeCompare(b.updatedAt ?? b.createdAt ?? ''),
    )

    const allowedConclusions = new Set<string>(trigger.conclusions)
    const allowedEvents = new Set<string>(trigger.events)
    const branchRunsCache = new Map<string, GitHubWorkflowRunItem[]>()
    const isSuperseded = (r: GitHubWorkflowRunItem) =>
      checkWorkflowRunSuperseded(target, r, listed.runs, branchRunsCache, { nowMs }, this.httpClient)

    for (const run of sortedRuns) {
      const runTsIso = run.updatedAt ?? run.createdAt
      const runTs = runTsIso !== undefined ? Date.parse(runTsIso) : Number.NaN
      if (Number.isFinite(runTs) && runTs > maxSeenTs) {
        maxSeenTs = runTs
      }
      if (Number.isFinite(runTs) && runTs < watermarkMs) continue
      if (!matchesBranchPattern(run.headBranch, trigger.branches)) continue
      if (!matchesWorkflowFilter(run, trigger.workflows)) continue
      if (!allowedEvents.has(run.event)) continue
      if (!allowedConclusions.has(run.conclusion)) continue

      const attemptKey = `${String(run.id)}:${String(run.runAttempt)}`
      if (cursor.seenRunAttempts.includes(attemptKey)) {
        dedupedCount += 1
        continue
      }
      if (run.conclusion === 'cancelled' && (await isSuperseded(run))) {
        pushBoundedRunAttempt(cursor, attemptKey)
        continue
      }

      const jobs = await listGitHubWorkflowRunJobs(target, run.id, this.httpClient).catch(err => {
        this.logger.warn(`list workflow jobs failed (${target.ownerRepo}#${String(run.id)}): ${String(err)}`)
        return [] as GitHubWorkflowRunJob[]
      })
      const abnormalJobs = jobs.filter(
        j => j.conclusion !== undefined && ABNORMAL_JOB_CONCLUSIONS.has(j.conclusion),
      )
      const selectedJobs = abnormalJobs.slice(0, trigger.maxFailedJobs)

      const jobLogs: GitHubWorkflowJobLogTail[] = []
      if (trigger.includeFailedJobLogs !== false) {
        for (const job of selectedJobs) {
          const isUnassignedCancelled =
            job.conclusion === 'cancelled' &&
            job.executedStepsCount === 0 &&
            (job.runnerName === undefined || job.runnerName.trim().length === 0)
          if (isUnassignedCancelled) continue
          const tail = await fetchGitHubWorkflowJobLogTail(target, job.id, this.httpClient)
          jobLogs.push({ ...tail, jobName: job.name })
        }
      }

      const classification = classifyWorkflowRunFailure(run, jobs, jobLogs)
      if (classification.failureClass === 'transient_infra' && (await isSuperseded(run))) {
        pushBoundedRunAttempt(cursor, attemptKey)
        continue
      }
      const extraGuardBlocks: string[] = []
      const autoRerunCfg = trigger.autoRerunTransient
      if (classification.failureClass === 'transient_infra' && autoRerunCfg?.enabled === true) {
        const runKey = String(run.id)
        const ledgerEntry = cursor.autoRerunLedger[runKey]
        const prevCount = ledgerEntry?.count ?? 0
        const maxRetries = autoRerunCfg.maxRetriesPerRun ?? 1
        const cooldownMs = (autoRerunCfg.cooldownSec ?? 300) * 1_000
        const lastRerunMs = ledgerEntry !== undefined ? Date.parse(ledgerEntry.lastRerunAt) : Number.NaN
        const inCooldown = Number.isFinite(lastRerunMs) && nowMs - lastRerunMs < cooldownMs

        if (prevCount >= maxRetries) {
          extraGuardBlocks.push('auto_rerun:max_retries_exhausted')
        } else if (inCooldown) {
          extraGuardBlocks.push('auto_rerun:cooldown_active')
        } else {
          const rerunRes = await rerunGitHubWorkflowFailedJobs(target, run.id, { nowMs }, this.httpClient)
          if (rerunRes.ok) {
            const nextCount = prevCount + 1
            const rerunAt = new Date(this.now()).toISOString()
            cursor.autoRerunLedger[runKey] = { count: nextCount, lastRerunAt: rerunAt }
            pushBoundedRunAttempt(cursor, attemptKey)
            autoRerunCount += 1

            const summary = `检测到瞬态基础设施异常（${classification.reason}），已自动重跑 ${target.ownerRepo} Workflow「${run.workflowName}」#${String(run.runNumber)}（attempt ${String(run.runAttempt)}，重试 ${String(nextCount)}/${String(maxRetries)}）`
            const auditRecord: ScenarioFlowRunRecord = {
              runId: `run_${randomBytes(6).toString('hex')}`,
              flowId: flow.id,
              botId,
              triggerSource: 'github_workflow_run',
              status: 'notified',
              startedAt: rerunAt,
              finishedAt: rerunAt,
              durationMs: 0,
              stepResults: [],
              severity: 'low',
              anomalyDetected: true,
              attentionOutcome: 'notify',
              summary,
            }
            this.deps.store.appendRun(botId, auditRecord)
            triggeredRuns.push(auditRecord)
            this.deps.onAuditNotify?.({ botId, flow, run: auditRecord, summary })
            continue
          }

          if (rerunRes.rateLimitedUntil !== undefined) {
            cursor.rateLimitedUntil = rerunRes.rateLimitedUntil
            extraGuardBlocks.push('auto_rerun:rate_limited')
          } else if (rerunRes.permissionDenied === true) {
            extraGuardBlocks.push('auto_rerun:permission_denied_403')
          } else {
            extraGuardBlocks.push(`auto_rerun:failed_${String(rerunRes.status)}`)
          }
        }
      }

      const logByJobId = new Map<number, GitHubWorkflowJobLogTail>()
      for (const l of jobLogs) logByJobId.set(l.jobId, l)

      const fenced = fenceWorkflowRunContent({
        ownerRepo: target.ownerRepo,
        runId: run.id,
        runAttempt: run.runAttempt,
        workflowName: run.workflowName,
        ...(run.workflowPath !== undefined ? { workflowPath: run.workflowPath } : {}),
        branch: run.headBranch,
        headSha: run.headSha,
        event: run.event,
        conclusion: run.conclusion,
        failureClass: classification.failureClass,
        ...(run.headCommitMessage !== undefined ? { commitMessage: run.headCommitMessage } : {}),
        failedJobs: selectedJobs.map(j => {
          const log = logByJobId.get(j.id)
          return {
            id: j.id,
            name: j.name,
            ...(j.conclusion !== undefined ? { conclusion: j.conclusion } : {}),
            ...(j.runnerName !== undefined ? { runnerName: j.runnerName } : {}),
            failedSteps: j.failedSteps,
            ...(log !== undefined && log.hasLog ? { logExcerpt: log.excerpt } : {}),
            ...(j.htmlUrl !== undefined ? { htmlUrl: j.htmlUrl } : {}),
          }
        }),
        maxInputChars: flow.inputGuard?.maxInputChars ?? 10_000,
      })

      const trustEval = evaluateWorkflowRunTrust({
        ownerRepo: target.ownerRepo,
        runId: run.id,
        runAttempt: run.runAttempt,
        event: run.event,
        branch: run.headBranch,
        riskSignals: fenced.signals,
      })

      const mergedGuardBlocks = [
        ...(trustEval.triggerContext.guardBlocks ?? []),
        ...extraGuardBlocks,
      ].slice(0, 50)

      const triggerContext: FlowRunTriggerContext = {
        ...trustEval.triggerContext,
        ...(mergedGuardBlocks.length > 0 ? { guardBlocks: mergedGuardBlocks } : {}),
        triggerPayload: {
          kind: 'github_workflow_run',
          ownerRepo: target.ownerRepo,
          runId: run.id,
          runNumber: run.runNumber,
          runAttempt: run.runAttempt,
          workflowName: run.workflowName,
          ...(run.workflowPath !== undefined ? { workflowPath: run.workflowPath } : {}),
          branch: run.headBranch,
          headSha: run.headSha,
          event: run.event,
          conclusion: run.conclusion,
          failureClass: classification.failureClass,
          failedJobs: formatFailedJobsSummary(selectedJobs),
          ...(run.htmlUrl !== undefined ? { htmlUrl: run.htmlUrl } : {}),
          fencedText: fenced.fencedText,
        },
      }

      pushBoundedRunAttempt(cursor, attemptKey)
      const flowRun = await this.deps.engine.executeFlow(
        botId,
        flow.id,
        'github_workflow_run',
        triggerContext,
      )
      triggeredRuns.push(flowRun)
    }

    cursor.watermarkIso =
      cursor.watermarkIso === undefined && listed.runs.length === 0
        ? nowIso
        : new Date(maxSeenTs).toISOString()
    cursors[flow.id] = cursor
    this.writeCursors(botId, cursors)

    return {
      botId,
      flowId: flow.id,
      triggeredRuns,
      autoRerunCount,
      dedupedCount,
    }
  }
}
