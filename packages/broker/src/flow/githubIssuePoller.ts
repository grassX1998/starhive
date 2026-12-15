import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import type {
  BotDefinition,
  GitHubIssueEvent,
  GitHubIssueTriggerSource,
  ScenarioFlow,
  ScenarioFlowRunRecord,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  listGitHubIssueComments,
  listGitHubIssues,
  verifyGitHubLabelActor,
  type GitHubIssueComment,
  type GitHubIssueItem,
  type GitHubIssueTarget,
} from '../scm/githubIssues.js'
import { scmHttpRequest, type ScmHttpClient } from '../scm/httpClient.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { fenceExternalIssueContent } from '../shared/untrustedFence.js'
import type { FlowRunTriggerContext, ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'
import { evaluateExternalInputTrust } from './trustGuard.js'

const MAX_SEEN_FINGERPRINTS = 500
const DEFAULT_POLL_INTERVAL_SEC = 120
const MIN_POLL_INTERVAL_SEC = 60
const DEFAULT_MAX_COMMENTS = 10

export interface IssueFlowCursor {
  etag?: string
  lastPolledAt?: string
  lastSince?: string
  rateLimitedUntil?: string
  seenEventFingerprints: string[]
}

interface BotIssueCursorsFile {
  version: 1
  flows: Record<string, IssueFlowCursor>
}

export interface GitHubIssuePollFlowResult {
  botId: string
  flowId: string
  skippedReason?: string
  notModified?: boolean
  rateLimitedUntil?: string
  triggeredRuns: ScenarioFlowRunRecord[]
  blockedCount: number
  dedupedCount: number
}

export interface GitHubIssuePollerDeps {
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  listHostedBots: () => BotDefinition[]
  getBotStateDir: (botId: string) => string
  resolveTarget: (source: GitHubIssueTriggerSource) => Promise<GitHubIssueTarget | null>
  httpClient?: ScmHttpClient
  now?: () => number
  logger?: Logger
}

function emptyCursor(): IssueFlowCursor {
  return { seenEventFingerprints: [] }
}

function normalizeCursor(raw: unknown): IssueFlowCursor {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return emptyCursor()
  const obj = raw as Record<string, unknown>
  const seen = Array.isArray(obj.seenEventFingerprints)
    ? obj.seenEventFingerprints
        .filter((s): s is string => typeof s === 'string' && s.length > 0)
        .slice(-MAX_SEEN_FINGERPRINTS)
    : []
  return {
    ...(typeof obj.etag === 'string' && obj.etag.length > 0 ? { etag: obj.etag } : {}),
    ...(typeof obj.lastPolledAt === 'string' && obj.lastPolledAt.length > 0
      ? { lastPolledAt: obj.lastPolledAt }
      : {}),
    ...(typeof obj.lastSince === 'string' && obj.lastSince.length > 0
      ? { lastSince: obj.lastSince }
      : {}),
    ...(typeof obj.rateLimitedUntil === 'string' && obj.rateLimitedUntil.length > 0
      ? { rateLimitedUntil: obj.rateLimitedUntil }
      : {}),
    seenEventFingerprints: seen,
  }
}

function matchesLabelFilter(labels: readonly string[], filter?: readonly string[]): boolean {
  if (filter === undefined || filter.length === 0) return true
  const lowerLabels = new Set(labels.map(l => l.trim().toLowerCase()))
  return filter.some(wanted => lowerLabels.has(wanted.trim().toLowerCase()))
}

function determineIssueEventKind(
  issue: GitHubIssueItem,
  comments: readonly GitHubIssueComment[],
  events: readonly GitHubIssueEvent[],
  labelFilter?: readonly string[],
): GitHubIssueEvent | null {
  const allowed = new Set(events)
  if (allowed.has('commented') && comments.length > 0) return 'commented'
  if (
    allowed.has('labeled') &&
    issue.labels.length > 0 &&
    matchesLabelFilter(issue.labels, labelFilter)
  ) {
    return 'labeled'
  }
  if (allowed.has('assigned') && issue.assignees.length > 0) return 'assigned'
  if (allowed.has('opened')) return 'opened'
  return null
}

function computeIssueEventFingerprint(
  ownerRepo: string,
  issue: GitHubIssueItem,
  eventKind: GitHubIssueEvent,
  comments: readonly GitHubIssueComment[],
): string {
  const latestCommentId = comments.length > 0 ? comments[comments.length - 1]!.id : 0
  const sortedLabels = [...issue.labels].map(l => l.toLowerCase()).sort().join(',')
  const updated = issue.updatedAt ?? issue.createdAt ?? ''
  return `${ownerRepo}#${String(issue.number)}:${eventKind}:${updated}:c${String(latestCommentId)}:l[${sortedLabels}]`
}

function pushBoundedFingerprint(cursor: IssueFlowCursor, fp: string): void {
  if (cursor.seenEventFingerprints.includes(fp)) return
  cursor.seenEventFingerprints.push(fp)
  if (cursor.seenEventFingerprints.length > MAX_SEEN_FINGERPRINTS) {
    cursor.seenEventFingerprints = cursor.seenEventFingerprints.slice(-MAX_SEEN_FINGERPRINTS)
  }
}

/**
 * Broker 原生 GitHub Issue REST ETag 轮询触发源：
 * - 复用 `scm/githubIssues.ts` 与 `<root>/state/scm-secrets.json`（零公网暴露）；
 * - 支持 `If-None-Match` 304 省配额、403/429 速率退避与 `<botStateDir>/issue-cursors.json` 游标/去重持久化；
 * - 将拉取到的 Issue/评论接入 L1 信任分级（`evaluateExternalInputTrust`）与 L2 随机 Nonce 围栏
 *   （`fenceExternalIssueContent`），驱动 `ScenarioFlowEngine` 执行。
 */
export class GitHubIssuePoller {
  private readonly httpClient: ScmHttpClient
  private readonly now: () => number
  private readonly logger: Logger
  private readonly inflightFlows = new Set<string>()
  private timer: NodeJS.Timeout | null = null
  private started = false

  constructor(private readonly deps: GitHubIssuePollerDeps) {
    this.httpClient = deps.httpClient ?? scmHttpRequest
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger ?? silentLogger
  }

  start(tickIntervalMs = 30_000): void {
    if (this.started) return
    this.started = true
    this.timer = setInterval(() => {
      void this.pollOnce().catch(err => {
        this.logger.warn(`github issue poller tick failed: ${String(err)}`)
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
    return join(this.deps.getBotStateDir(botId), 'issue-cursors.json')
  }

  readCursors(botId: string): Record<string, IssueFlowCursor> {
    const file = this.cursorsPath(botId)
    if (!existsSync(file)) return {}
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<BotIssueCursorsFile>
      const rawFlows = parsed.flows
      if (rawFlows === null || typeof rawFlows !== 'object' || Array.isArray(rawFlows)) return {}
      const out: Record<string, IssueFlowCursor> = {}
      for (const [flowId, cursor] of Object.entries(rawFlows)) {
        out[flowId] = normalizeCursor(cursor)
      }
      return out
    } catch {
      return {}
    }
  }

  private writeCursors(botId: string, flows: Record<string, IssueFlowCursor>): void {
    const file = this.cursorsPath(botId)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const doc: BotIssueCursorsFile = { version: 1, flows }
    atomicWriteJsonSync(file, doc)
  }

  async pollOnce(opts: { force?: boolean } = {}): Promise<GitHubIssuePollFlowResult[]> {
    const results: GitHubIssuePollFlowResult[] = []
    for (const bot of this.deps.listHostedBots()) {
      for (const flow of this.deps.store.listFlows(bot.id)) {
        if (!flow.enabled || flow.trigger.kind !== 'github_issue') continue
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
  ): Promise<GitHubIssuePollFlowResult> {
    const flow = this.deps.store.getFlow(botId, flowId)
    if (flow === undefined || flow.trigger.kind !== 'github_issue') {
      return {
        botId,
        flowId,
        skippedReason: 'flow not found or not github_issue trigger',
        triggeredRuns: [],
        blockedCount: 0,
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
        blockedCount: 0,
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
  ): Promise<GitHubIssuePollFlowResult> {
    if (flow.trigger.kind !== 'github_issue') {
      return { botId, flowId: flow.id, triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
    }
    const trigger = flow.trigger
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const cursors = this.readCursors(botId)
    const cursor = cursors[flow.id] ?? emptyCursor()

    if (cursor.rateLimitedUntil !== undefined) {
      const untilMs = Date.parse(cursor.rateLimitedUntil)
      if (Number.isFinite(untilMs) && nowMs < untilMs) {
        return {
          botId,
          flowId: flow.id,
          skippedReason: 'rate_limited',
          rateLimitedUntil: cursor.rateLimitedUntil,
          triggeredRuns: [],
          blockedCount: 0,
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
          blockedCount: 0,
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
        blockedCount: 0,
        dedupedCount: 0,
      }
    }

    const listed = await listGitHubIssues(
      target,
      {
        ...(cursor.etag !== undefined ? { etag: cursor.etag } : {}),
        ...(cursor.lastSince !== undefined ? { since: cursor.lastSince } : {}),
        ...(trigger.labelFilter !== undefined && trigger.labelFilter.length > 0
          ? { labels: trigger.labelFilter }
          : {}),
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
        blockedCount: 0,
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
        blockedCount: 0,
        dedupedCount: 0,
      }
    }

    const triggeredRuns: ScenarioFlowRunRecord[] = []
    let blockedCount = 0
    let dedupedCount = 0
    let maxUpdatedAt = cursor.lastSince

    // 按更新时间升序处理，确保先触发旧事件再触发新事件
    const sortedIssues = [...listed.issues].sort((a, b) =>
      (a.updatedAt ?? '').localeCompare(b.updatedAt ?? ''),
    )

    for (const issue of sortedIssues) {
      if (issue.updatedAt !== undefined && (maxUpdatedAt === undefined || issue.updatedAt > maxUpdatedAt)) {
        maxUpdatedAt = issue.updatedAt
      }
      if (!matchesLabelFilter(issue.labels, trigger.labelFilter)) continue

      const comments =
        trigger.includeComments !== false && issue.commentsCount > 0
          ? await listGitHubIssueComments(
              target,
              issue.number,
              { maxComments: DEFAULT_MAX_COMMENTS },
              this.httpClient,
            )
          : []

      const eventKind = determineIssueEventKind(issue, comments, trigger.events, trigger.labelFilter)
      if (eventKind === null) continue

      const fp = computeIssueEventFingerprint(target.ownerRepo, issue, eventKind, comments)
      if (cursor.seenEventFingerprints.includes(fp)) {
        dedupedCount += 1
        continue
      }

      const labelActor =
        trigger.requireMaintainerLabel === true
          ? await verifyGitHubLabelActor(target, issue.number, trigger.labelFilter, this.httpClient)
          : null

      const trustEval = evaluateExternalInputTrust(
        {
          issueNumber: issue.number,
          author: issue.author,
          ...(issue.authorAssociation !== undefined
            ? { authorAssociation: issue.authorAssociation }
            : {}),
          comments: comments.map(c => ({
            id: c.id,
            author: c.author,
            ...(c.authorAssociation !== undefined ? { authorAssociation: c.authorAssociation } : {}),
          })),
          ...(labelActor !== null
            ? {
                labelActor: {
                  login: labelActor.login,
                  ...(labelActor.authorAssociation !== undefined
                    ? { authorAssociation: labelActor.authorAssociation }
                    : {}),
                },
              }
            : {}),
          ...(trigger.requireMaintainerLabel === true ? { requireMaintainerLabel: true } : {}),
          rawTextsForSignals: [issue.title, issue.body, ...comments.map(c => c.body)],
        },
        flow.inputGuard,
      )

      pushBoundedFingerprint(cursor, fp)

      if (!trustEval.triggerAllowed) {
        blockedCount += 1
        const skippedAt = new Date(this.now()).toISOString()
        const skippedRecord: ScenarioFlowRunRecord = {
          runId: `run_${randomBytes(6).toString('hex')}`,
          flowId: flow.id,
          botId,
          triggerSource: 'github_issue',
          status: 'skipped',
          startedAt: skippedAt,
          finishedAt: skippedAt,
          durationMs: 0,
          preflightReason: trustEval.blockReason ?? '外部输入信任校验未通过，已拦截触发',
          stepResults: [],
          attentionOutcome: 'silent',
          summary: trustEval.blockReason ?? '外部输入信任校验未通过，已拦截触发',
          trustTier: trustEval.effectiveTier,
          ...(trustEval.taintSources.length > 0 ? { taintSources: trustEval.taintSources } : {}),
          ...(trustEval.triggerContext.guardBlocks !== undefined &&
          trustEval.triggerContext.guardBlocks.length > 0
            ? { guardBlocks: trustEval.triggerContext.guardBlocks }
            : {}),
          ...(trustEval.downgradedReason !== undefined
            ? { downgradedReason: trustEval.downgradedReason }
            : {}),
        }
        this.deps.store.appendRun(botId, skippedRecord)
        continue
      }

      const fenced = fenceExternalIssueContent({
        number: issue.number,
        title: issue.title,
        body: issue.body,
        author: issue.author,
        ...(issue.authorAssociation !== undefined
          ? { authorAssociation: issue.authorAssociation }
          : {}),
        comments: comments.map(c => ({
          id: c.id,
          author: c.author,
          ...(c.authorAssociation !== undefined ? { authorAssociation: c.authorAssociation } : {}),
          body: c.body,
        })),
        maxInputChars: flow.inputGuard?.maxInputChars ?? 8_000,
        maxComments: DEFAULT_MAX_COMMENTS,
      })

      const triggerContext: FlowRunTriggerContext = {
        ...trustEval.triggerContext,
        triggerPayload: {
          kind: 'github_issue',
          ownerRepo: target.ownerRepo,
          issueNumber: issue.number,
          ...(issue.htmlUrl !== undefined ? { issueUrl: issue.htmlUrl } : {}),
          eventKind,
          fencedText: fenced.fencedText,
        },
      }

      const run = await this.deps.engine.executeFlow(botId, flow.id, 'github_issue', triggerContext)
      triggeredRuns.push(run)
    }

    if (maxUpdatedAt !== undefined) cursor.lastSince = maxUpdatedAt
    cursors[flow.id] = cursor
    this.writeCursors(botId, cursors)

    return {
      botId,
      flowId: flow.id,
      triggeredRuns,
      blockedCount,
      dedupedCount,
    }
  }
}
