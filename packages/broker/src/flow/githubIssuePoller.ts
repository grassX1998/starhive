import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { BotDefinition, ScenarioFlow, ScenarioFlowRunRecord } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  fetchGitHubIssueComments,
  pollGitHubIssues,
  verifyGitHubMaintainerLabelActor,
  type GitHubIssueComment,
  type GitHubIssueRepoContext,
  type GitHubIssueSnapshot,
} from '../scm/githubIssues.js'
import type { ScmHttpClient } from '../scm/httpClient.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import {
  fenceUntrustedContent,
  sanitizeUntrustedText,
  UNTRUSTED_DATA_NOTICE,
} from '../shared/untrustedFence.js'
import type { FlowRunTriggerContext, ScenarioFlowEngine } from './engine.js'
import type { ScenarioFlowStore } from './store.js'
import { evaluateExternalInputTrust } from './trustGuard.js'

const DEFAULT_POLL_INTERVAL_SEC = 120
const MIN_POLL_INTERVAL_SEC = 60
const DEFAULT_MAX_INPUT_CHARS = 8_000
const MAX_SEEN_FINGERPRINTS = 200
const MAX_COMMENTS_PER_ISSUE = 10

export interface GitHubIssueCursorEntry {
  etag?: string
  since?: string
  lastPolledAt?: string
  rateLimitedUntil?: string
  seenEventFingerprints: string[]
}

interface IssueCursorsFile {
  version: 1
  flows: Record<string, GitHubIssueCursorEntry>
}

export interface GitHubIssuePollerDeps {
  store: ScenarioFlowStore
  engine: ScenarioFlowEngine
  listHostedBots: () => BotDefinition[]
  getBotStateDir: (botId: string) => string
  resolveRepoContext: (
    source: Extract<ScenarioFlow['trigger'], { kind: 'github_issue' }>['source'],
  ) => Promise<GitHubIssueRepoContext | null>
  httpClient?: ScmHttpClient
  now?: () => number
  logger?: Logger
}

export interface GitHubIssuePollFlowStats {
  flowId: string
  botId: string
  status: 'polled' | 'not_modified' | 'rate_limited' | 'throttled' | 'unresolved_repo' | 'error'
  triggeredRuns: ScenarioFlowRunRecord[]
  blockedCount: number
  dedupedCount: number
  error?: string
}

function readCursorsFile(filePath: string): IssueCursorsFile {
  if (!existsSync(filePath)) return { version: 1, flows: {} }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<IssueCursorsFile>
    if (raw !== null && typeof raw === 'object' && raw.flows !== undefined && typeof raw.flows === 'object') {
      const flows: Record<string, GitHubIssueCursorEntry> = {}
      for (const [k, v] of Object.entries(raw.flows)) {
        if (v !== null && typeof v === 'object') {
          flows[k] = {
            ...(typeof v.etag === 'string' ? { etag: v.etag } : {}),
            ...(typeof v.since === 'string' ? { since: v.since } : {}),
            ...(typeof v.lastPolledAt === 'string' ? { lastPolledAt: v.lastPolledAt } : {}),
            ...(typeof v.rateLimitedUntil === 'string' ? { rateLimitedUntil: v.rateLimitedUntil } : {}),
            seenEventFingerprints: Array.isArray(v.seenEventFingerprints)
              ? v.seenEventFingerprints.filter((s): s is string => typeof s === 'string').slice(-MAX_SEEN_FINGERPRINTS)
              : [],
          }
        }
      }
      return { version: 1, flows }
    }
  } catch {
    // 损坏游标回退为空
  }
  return { version: 1, flows: {} }
}

function writeCursorsFile(dir: string, filePath: string, data: IssueCursorsFile): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(filePath, data)
}

function matchesLabelFilter(issueLabels: readonly string[], labelFilter?: readonly string[]): string[] {
  if (labelFilter === undefined || labelFilter.length === 0) return [...issueLabels]
  const filterSet = new Set(labelFilter.map(l => l.trim().toLowerCase()))
  return issueLabels.filter(l => filterSet.has(l.trim().toLowerCase()))
}

/**
 * 为 Issue 匹配订阅的事件并生成确定性事件指纹（用于跨重启去重）。
 */
function buildIssueEventFingerprint(
  issue: GitHubIssueSnapshot,
  comments: readonly GitHubIssueComment[],
  trigger: Extract<ScenarioFlow['trigger'], { kind: 'github_issue' }>,
): { eventKind: 'opened' | 'labeled' | 'commented' | 'assigned'; fingerprint: string } | null {
  const matchedLabels = matchesLabelFilter(issue.labels, trigger.labelFilter)
  if (trigger.labelFilter !== undefined && trigger.labelFilter.length > 0 && matchedLabels.length === 0) {
    return null
  }

  const subscribed = new Set(trigger.events)
  if (subscribed.has('commented') && comments.length > 0) {
    const latest = comments[comments.length - 1]!
    return {
      eventKind: 'commented',
      fingerprint: `issue:${issue.number}:comment:${latest.id}:${latest.updatedAt}`,
    }
  }
  if (subscribed.has('labeled') && matchedLabels.length > 0) {
    const sorted = [...matchedLabels].map(l => l.toLowerCase()).sort().join(',')
    return {
      eventKind: 'labeled',
      fingerprint: `issue:${issue.number}:labeled:${sorted}`,
    }
  }
  if (subscribed.has('assigned') && issue.assignees.length > 0) {
    const sorted = [...issue.assignees].map(a => a.toLowerCase()).sort().join(',')
    return {
      eventKind: 'assigned',
      fingerprint: `issue:${issue.number}:assigned:${sorted}`,
    }
  }
  if (subscribed.has('opened')) {
    return {
      eventKind: 'opened',
      fingerprint: `issue:${issue.number}:opened:${issue.createdAt}`,
    }
  }
  return null
}

/**
 * L2 强化清洗与随机 Nonce 围栏拼装：
 * 严格按字符预算对标题、正文与每条评论分别施加独立 Nonce 围栏，
 * 剥离 HTML 注释、隐藏 Markdown 引用与外链图片。
 */
export function buildFencedGitHubIssuePrompt(input: {
  ownerRepo: string
  issue: GitHubIssueSnapshot
  comments: readonly GitHubIssueComment[]
  eventKind: string
  trustTier: string
  tainted: boolean
  maxInputChars?: number
}): string {
  const totalBudget = Math.max(500, Math.min(64_000, input.maxInputChars ?? DEFAULT_MAX_INPUT_CHARS))
  const titleBudget = Math.min(400, Math.floor(totalBudget * 0.1))
  const commentsCount = input.comments.length
  const bodyBudget =
    commentsCount > 0 ? Math.max(300, Math.floor(totalBudget * 0.5)) : Math.max(300, totalBudget - titleBudget)
  const perCommentBudget =
    commentsCount > 0 ? Math.max(200, Math.floor((totalBudget - titleBudget - bodyBudget) / commentsCount)) : 0

  const safeRepo = sanitizeUntrustedText(input.ownerRepo, { singleLine: true, maxChars: 128 })
  const safeAuthor = sanitizeUntrustedText(input.issue.author, { singleLine: true, maxChars: 64 })
  const safeLabels = input.issue.labels
    .map(l => sanitizeUntrustedText(l, { singleLine: true, maxChars: 48 }))
    .filter(Boolean)
    .join(', ')

  const fencedTitle = fenceUntrustedContent(input.issue.title, {
    source: 'issue_title',
    label: `#${input.issue.number} @${safeAuthor} [${input.issue.authorAssociation}]`,
    singleLine: true,
    maxChars: titleBudget,
    stripMarkdownInjectionVectors: true,
    includeNotice: false,
  })
  const fencedBody = fenceUntrustedContent(input.issue.body || '(empty body)', {
    source: 'issue_body',
    label: `#${input.issue.number} @${safeAuthor} [${input.issue.authorAssociation}]`,
    maxChars: bodyBudget,
    stripMarkdownInjectionVectors: true,
    includeNotice: false,
  })

  const lines: string[] = [
    UNTRUSTED_DATA_NOTICE,
    `[GitHub Issue Trigger] repo=${safeRepo} targetRef=${safeRepo}#${input.issue.number} event=${input.eventKind} trustTier=${input.trustTier} tainted=${String(input.tainted)}`,
    ...(input.issue.htmlUrl.length > 0 ? [`url=${input.issue.htmlUrl}`] : []),
    ...(safeLabels.length > 0 ? [`labels=${safeLabels}`] : []),
    '### Issue Title',
    fencedTitle,
    '### Issue Body',
    fencedBody,
  ]

  if (commentsCount > 0) {
    lines.push('### Issue Comments')
    for (const c of input.comments) {
      const cAuthor = sanitizeUntrustedText(c.author, { singleLine: true, maxChars: 64 })
      lines.push(
        fenceUntrustedContent(c.body || '(empty comment)', {
          source: 'issue_comment',
          label: `#${input.issue.number} c${c.id} @${cAuthor} [${c.authorAssociation}]`,
          maxChars: perCommentBudget,
          stripMarkdownInjectionVectors: true,
          includeNotice: false,
        }),
      )
    }
  }

  return lines.join('\n')
}

function recordSeenFingerprint(cursor: GitHubIssueCursorEntry, fingerprint: string): void {
  if (!cursor.seenEventFingerprints.includes(fingerprint)) {
    cursor.seenEventFingerprints.push(fingerprint)
    if (cursor.seenEventFingerprints.length > MAX_SEEN_FINGERPRINTS) {
      cursor.seenEventFingerprints = cursor.seenEventFingerprints.slice(-MAX_SEEN_FINGERPRINTS)
    }
  }
}

/**
 * Broker 原生 GitHub Issue REST ETag 轮询触发器：
 * - 零公网暴露，复用 `<root>/state/scm-secrets.json` 与 `scmHttpRequest`；
 * - 持久化 `<botStateDir>/issue-cursors.json`（ETag / since / rateLimitedUntil / seenEventFingerprints）；
 * - 接入 L1 信任分级 & Taint 传染 + L2 Nonce 围栏，驱动 `ScenarioFlowEngine`。
 */
export class GitHubIssuePoller {
  private readonly now: () => number
  private readonly logger: Logger
  private timer: NodeJS.Timeout | null = null
  private started = false
  private polling = false

  constructor(private readonly deps: GitHubIssuePollerDeps) {
    this.now = deps.now ?? (() => Date.now())
    this.logger = deps.logger ?? silentLogger
  }

  start(tickIntervalMs = 30_000): void {
    if (this.started) return
    this.started = true
    this.timer = setInterval(() => {
      void this.tick()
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

  async tick(options?: { force?: boolean }): Promise<GitHubIssuePollFlowStats[]> {
    if (this.polling) return []
    this.polling = true
    const results: GitHubIssuePollFlowStats[] = []
    try {
      for (const bot of this.deps.listHostedBots()) {
        for (const flow of this.deps.store.listFlows(bot.id)) {
          if (!flow.enabled || flow.trigger.kind !== 'github_issue') continue
          const stat = await this.pollFlow(bot, flow, options?.force === true)
          results.push(stat)
        }
      }
      return results
    } finally {
      this.polling = false
    }
  }

  async pollFlow(
    bot: BotDefinition,
    flow: ScenarioFlow,
    force = false,
  ): Promise<GitHubIssuePollFlowStats> {
    if (flow.trigger.kind !== 'github_issue') {
      return { flowId: flow.id, botId: bot.id, status: 'throttled', triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
    }
    const trigger = flow.trigger
    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const stateDir = this.deps.getBotStateDir(bot.id)
    const cursorFile = join(stateDir, 'issue-cursors.json')
    const doc = readCursorsFile(cursorFile)
    const cursor: GitHubIssueCursorEntry = doc.flows[flow.id] ?? { seenEventFingerprints: [] }

    if (!force && cursor.rateLimitedUntil !== undefined) {
      const untilMs = Date.parse(cursor.rateLimitedUntil)
      if (Number.isFinite(untilMs) && nowMs < untilMs) {
        return { flowId: flow.id, botId: bot.id, status: 'rate_limited', triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
      }
    }

    const intervalMs = Math.max(MIN_POLL_INTERVAL_SEC, trigger.pollIntervalSec ?? DEFAULT_POLL_INTERVAL_SEC) * 1000
    if (!force && cursor.lastPolledAt !== undefined) {
      const lastMs = Date.parse(cursor.lastPolledAt)
      if (Number.isFinite(lastMs) && nowMs - lastMs < intervalMs) {
        return { flowId: flow.id, botId: bot.id, status: 'throttled', triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
      }
    }

    const repoCtx = await this.deps.resolveRepoContext(trigger.source)
    if (repoCtx === null) {
      return { flowId: flow.id, botId: bot.id, status: 'unresolved_repo', triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
    }

    try {
      const pollRes = await pollGitHubIssues({
        ctx: repoCtx,
        ...(cursor.etag !== undefined ? { etag: cursor.etag } : {}),
        ...(cursor.since !== undefined ? { since: cursor.since } : {}),
        nowMs,
        ...(this.deps.httpClient !== undefined ? { httpClient: this.deps.httpClient } : {}),
      })

      cursor.lastPolledAt = nowIso
      if (pollRes.etag !== undefined) cursor.etag = pollRes.etag

      if (pollRes.rateLimitedUntil !== undefined) {
        cursor.rateLimitedUntil = pollRes.rateLimitedUntil
        doc.flows[flow.id] = cursor
        writeCursorsFile(stateDir, cursorFile, doc)
        return { flowId: flow.id, botId: bot.id, status: 'rate_limited', triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
      }

      delete cursor.rateLimitedUntil
      if (pollRes.notModified) {
        doc.flows[flow.id] = cursor
        writeCursorsFile(stateDir, cursorFile, doc)
        return { flowId: flow.id, botId: bot.id, status: 'not_modified', triggeredRuns: [], blockedCount: 0, dedupedCount: 0 }
      }

      const triggeredRuns: ScenarioFlowRunRecord[] = []
      let blockedCount = 0
      let dedupedCount = 0
      let maxUpdatedAt = cursor.since

      for (const issue of pollRes.issues) {
        if (maxUpdatedAt === undefined || issue.updatedAt > maxUpdatedAt) {
          maxUpdatedAt = issue.updatedAt
        }

        const shouldFetchComments = trigger.includeComments !== false && issue.commentsCount > 0
        const comments: GitHubIssueComment[] = shouldFetchComments
          ? await fetchGitHubIssueComments({
              ctx: repoCtx,
              issueNumber: issue.number,
              maxComments: MAX_COMMENTS_PER_ISSUE,
              ...(this.deps.httpClient !== undefined ? { httpClient: this.deps.httpClient } : {}),
            }).catch(() => [])
          : []

        const matched = buildIssueEventFingerprint(issue, comments, trigger)
        if (matched === null) continue
        if (cursor.seenEventFingerprints.includes(matched.fingerprint)) {
          dedupedCount += 1
          continue
        }

        const labelActor =
          trigger.requireMaintainerLabel === true
            ? await verifyGitHubMaintainerLabelActor({
                ctx: repoCtx,
                issueNumber: issue.number,
                ...(trigger.labelFilter !== undefined ? { labelFilter: trigger.labelFilter } : {}),
                ...(flow.inputGuard?.trustedAuthors !== undefined
                  ? { trustedAuthors: flow.inputGuard.trustedAuthors }
                  : {}),
                ...(this.deps.httpClient !== undefined ? { httpClient: this.deps.httpClient } : {}),
              })
            : undefined

        const trust = evaluateExternalInputTrust(
          {
            issueNumber: issue.number,
            author: issue.author,
            authorAssociation: issue.authorAssociation,
            comments: comments.map(c => ({
              id: c.id,
              author: c.author,
              authorAssociation: c.authorAssociation,
            })),
            ...(labelActor !== undefined ? { labelActor } : {}),
            ...(trigger.requireMaintainerLabel === true ? { requireMaintainerLabel: true } : {}),
            rawTextsForSignals: [issue.title, issue.body, ...comments.map(c => c.body)],
          },
          flow.inputGuard,
        )

        recordSeenFingerprint(cursor, matched.fingerprint)
        if (!trust.triggerAllowed) {
          blockedCount += 1
          this.logger.info(
            `github issue trigger blocked (${bot.id}/${flow.id} ${repoCtx.ownerRepo}#${issue.number}): ${trust.blockReason ?? 'policy'}`,
          )
          continue
        }

        const externalInputPrompt = buildFencedGitHubIssuePrompt({
          ownerRepo: repoCtx.ownerRepo,
          issue,
          comments,
          eventKind: matched.eventKind,
          trustTier: trust.effectiveTier,
          tainted: trust.tainted,
          ...(flow.inputGuard?.maxInputChars !== undefined
            ? { maxInputChars: flow.inputGuard.maxInputChars }
            : {}),
        })

        const triggerContext: FlowRunTriggerContext = {
          ...trust.triggerContext,
          externalInputPrompt,
          externalTargetRef: `${repoCtx.ownerRepo}#${issue.number}`,
          ...('accountId' in trigger.source ? { externalAccountId: trigger.source.accountId } : {}),
          ...(repoCtx.projectPath !== undefined ? { externalProjectPath: repoCtx.projectPath } : {}),
        }

        const run = await this.deps.engine.executeFlow(bot.id, flow.id, 'github_issue', triggerContext)
        triggeredRuns.push(run)
      }

      if (maxUpdatedAt !== undefined) cursor.since = maxUpdatedAt
      doc.flows[flow.id] = cursor
      writeCursorsFile(stateDir, cursorFile, doc)
      return {
        flowId: flow.id,
        botId: bot.id,
        status: 'polled',
        triggeredRuns,
        blockedCount,
        dedupedCount,
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.logger.warn(`github issue poll failed (${bot.id}/${flow.id}): ${msg}`)
      return {
        flowId: flow.id,
        botId: bot.id,
        status: 'error',
        triggeredRuns: [],
        blockedCount: 0,
        dedupedCount: 0,
        error: msg,
      }
    }
  }
}
