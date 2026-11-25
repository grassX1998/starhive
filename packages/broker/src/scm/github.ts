import type {
  ScmAccountSummary,
  ScmAccountTestResponse,
  TaskCiCheck,
  TaskCiState,
  TaskCiSummary,
  TaskMergeMethod,
  TaskPrInfo,
  TaskPrMergeState,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { ScmError } from './errors.js'
import { scmHttpRequest, type ScmHttpClient, type ScmHttpResponse } from './httpClient.js'
import {
  computeRateLimitUntil,
  fallbackPollChecks,
  formatTailLogExcerpt,
  type FailedCheckLogResult,
  type ScmPollResult,
} from './monitorUtils.js'
import { redactSecrets } from './redact.js'

export interface GitHubCreatePrInput {
  account: ScmAccountSummary
  token: string
  ownerRepo: string
  head: string
  base: string
  title: string
  body?: string
  draft?: boolean
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface GitHubFetchStatusInput {
  account: ScmAccountSummary
  token: string
  ownerRepo: string
  branch: string
  baseBranch: string
  headSha?: string
  now?: Date
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface GitHubPollStatusInput extends GitHubFetchStatusInput {
  etag?: string
  previousChecks?: readonly TaskCiCheck[]
  previousPr?: TaskPrInfo
}

export interface AutoMergeAttemptResult {
  ok: boolean
  mode?: 'native'
  fallbackAllowed?: boolean
  reason?: string
}

export interface MergePrResult {
  merged: boolean
  sha?: string
  message?: string
}

export interface GitHubAdapter {
  testAccount(input: {
    account: ScmAccountSummary
    token: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<ScmAccountTestResponse>
  createPr(input: GitHubCreatePrInput): Promise<{ pr: TaskPrInfo; headSha?: string; nodeId?: string }>
  fetchBranchRemoteStatus(input: GitHubFetchStatusInput): Promise<TaskRemoteStatus>
  pollBranchRemoteStatus(input: GitHubPollStatusInput): Promise<ScmPollResult>
  enableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    nodeId?: string
    mergeMethod: TaskMergeMethod
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<AutoMergeAttemptResult>
  disableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    nodeId?: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<{ ok: boolean; reason?: string }>
  mergePr(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    headSha?: string
    mergeMethod: TaskMergeMethod
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<MergePrResult>
  fetchFailedCheckLog(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    checkId: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<FailedCheckLogResult>
}

function encodeOwnerRepo(ownerRepo: string): string {
  return ownerRepo
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

function trimBaseUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return value
    return undefined
  } catch {
    return undefined
  }
}

function extractApiError(res: ScmHttpResponse, token: string): string {
  const json = typeof res.json === 'object' && res.json !== null ? (res.json as Record<string, unknown>) : null
  const msg =
    typeof json?.message === 'string' && json.message.length > 0
      ? json.message
      : res.text.trim().length > 0
        ? res.text.trim()
        : `HTTP ${res.status}`
  return redactSecrets(msg, [token]).slice(0, 500)
}

function mapGitHubError(res: ScmHttpResponse, token: string, fallback: string): ScmError {
  const detail = extractApiError(res, token)
  if (res.status === 401 || res.status === 403) {
    return new ScmError('UNAUTHORIZED', `GitHub 鉴权或权限不足：${detail || fallback}`)
  }
  if (res.status === 404) {
    return new ScmError('NOT_FOUND', `GitHub 仓库或资源不存在：${detail || fallback}`)
  }
  if (res.status === 409 || res.status === 422) {
    return new ScmError('CONFLICT', `GitHub 请求冲突或校验失败：${detail || fallback}`)
  }
  if (res.status === 429 || res.status >= 500) {
    return new ScmError('SERVICE_UNAVAILABLE', `GitHub 服务暂时不可用：${detail || fallback}`)
  }
  return new ScmError('BAD_REQUEST', `${fallback}：${detail}`)
}

function githubHeaders(token: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Starhive-SCM/1.0',
  }
}

function mapGitHubMergeState(raw: unknown): TaskPrMergeState | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.toLowerCase()) {
    case 'clean':
      return 'clean'
    case 'dirty':
      return 'dirty'
    case 'blocked':
      return 'blocked'
    case 'behind':
      return 'behind'
    case 'unstable':
      return 'unstable'
    case 'unknown':
    case 'draft':
    case 'has_hooks':
      return 'unknown'
    default:
      return undefined
  }
}

function mapGitHubMergeMethod(raw: unknown): TaskMergeMethod | undefined {
  if (typeof raw !== 'string') return undefined
  switch (raw.toLowerCase()) {
    case 'squash':
      return 'squash'
    case 'merge':
      return 'merge'
    case 'rebase':
      return 'rebase'
    default:
      return undefined
  }
}

function mapGitHubPr(
  raw: Record<string, unknown>,
): { pr: TaskPrInfo; headSha?: string; nodeId?: string } {
  const number = typeof raw.number === 'number' && Number.isInteger(raw.number) ? raw.number : 1
  const url = safeUrl(raw.html_url) ?? safeUrl(raw.url) ?? 'https://github.com'
  const mergedAt = typeof raw.merged_at === 'string' && raw.merged_at.length > 0 ? raw.merged_at : undefined
  const state = mergedAt !== undefined ? 'merged' : raw.state === 'open' ? 'open' : 'closed'
  const head =
    typeof raw.head === 'object' && raw.head !== null ? (raw.head as Record<string, unknown>) : null
  const headSha = typeof head?.sha === 'string' && head.sha.length > 0 ? head.sha : undefined
  const nodeId = typeof raw.node_id === 'string' && raw.node_id.length > 0 ? raw.node_id : undefined
  const updatedAt = typeof raw.updated_at === 'string' && raw.updated_at.length > 0 ? raw.updated_at : undefined
  const mergeable = typeof raw.mergeable === 'boolean' ? raw.mergeable : undefined
  const mergeState = mapGitHubMergeState(raw.mergeable_state)
  const hasConflicts =
    mergeState === 'dirty'
      ? true
      : mergeable === true || mergeState === 'clean' || mergeState === 'behind' || mergeState === 'unstable'
        ? false
        : undefined
  const autoMergeObj =
    typeof raw.auto_merge === 'object' && raw.auto_merge !== null
      ? (raw.auto_merge as Record<string, unknown>)
      : null
  const autoMergeEnabled =
    autoMergeObj !== null ? true : raw.auto_merge === null ? false : undefined
  const autoMergeMethod =
    autoMergeObj !== null ? mapGitHubMergeMethod(autoMergeObj.merge_method) : undefined
  const pr: TaskPrInfo = {
    number,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 512) : '',
    url,
    state,
    draft: raw.draft === true,
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...(hasConflicts !== undefined ? { hasConflicts } : {}),
    ...(mergeState !== undefined ? { mergeState } : {}),
    ...(autoMergeEnabled !== undefined ? { autoMergeEnabled } : {}),
    ...(autoMergeMethod !== undefined ? { autoMergeMethod } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
  return {
    pr,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
  }
}

function mapCheckConclusion(raw: unknown): TaskCiCheck['conclusion'] {
  switch (raw) {
    case 'success':
    case 'failure':
    case 'cancelled':
    case 'skipped':
    case 'neutral':
    case 'timed_out':
      return raw
    case 'action_required':
    case 'startup_failure':
      return 'failure'
    case 'stale':
      return 'cancelled'
    default:
      return undefined
  }
}

function mapCheckStatus(raw: unknown): TaskCiCheck['status'] {
  if (raw === 'in_progress') return 'in_progress'
  if (raw === 'completed') return 'completed'
  return 'queued'
}

function summarizeChecks(checks: TaskCiCheck[], url?: string): TaskCiSummary {
  let passed = 0
  let failed = 0
  let pending = 0
  let cancelled = 0
  let running = 0
  for (const check of checks) {
    if (check.status !== 'completed') {
      pending += 1
      if (check.status === 'in_progress') running += 1
    } else if (check.conclusion === 'failure' || check.conclusion === 'timed_out') {
      failed += 1
    } else if (check.conclusion === 'cancelled') {
      cancelled += 1
    } else {
      passed += 1
    }
  }
  let state: TaskCiState = 'none'
  if (checks.length > 0) {
    if (failed > 0) state = 'failed'
    else if (running > 0) state = 'running'
    else if (pending > 0) state = 'pending'
    else if (cancelled > 0) state = 'cancelled'
    else state = 'passed'
  }
  return {
    state,
    total: checks.length,
    passed,
    failed,
    pending,
    ...(url !== undefined ? { url } : {}),
    checks: checks.slice(0, 100),
  }
}

function computeDurationSec(startedAt: unknown, completedAt: unknown): number | undefined {
  if (typeof startedAt !== 'string' || typeof completedAt !== 'string') return undefined
  const s = Date.parse(startedAt)
  const e = Date.parse(completedAt)
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return undefined
  return Math.round((e - s) / 1000)
}

export function createGitHubAdapter(httpClient: ScmHttpClient = scmHttpRequest): GitHubAdapter {
  async function request(
    account: ScmAccountSummary,
    token: string,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    proxyEnv?: Readonly<Record<string, string | undefined>>,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<ScmHttpResponse> {
    const url = `${trimBaseUrl(account.apiBaseUrl)}${path}`
    try {
      return await httpClient({
        method,
        url,
        headers: {
          ...githubHeaders(token),
          ...(extraHeaders ?? {}),
        },
        ...(body !== undefined ? { body } : {}),
        proxyMode: account.proxyMode,
        ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      })
    } catch (error) {
      throw new ScmError('SERVICE_UNAVAILABLE', redactSecrets((error as Error).message, [token]).slice(0, 500))
    }
  }

  async function testAccount(input: {
    account: ScmAccountSummary
    token: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<ScmAccountTestResponse> {
    const start = Date.now()
    try {
      const res = await request(input.account, input.token, 'GET', '/user', input.proxyEnv)
      const latencyMs = Math.max(0, Date.now() - start)
      const data =
        typeof res.json === 'object' && res.json !== null ? (res.json as Record<string, unknown>) : null
      if (res.status >= 200 && res.status < 300 && typeof data?.login === 'string' && data.login.length > 0) {
        const scopesRaw = res.headers['x-oauth-scopes']
        const scopes =
          scopesRaw !== undefined
            ? scopesRaw
                .split(',')
                .map(s => s.trim())
                .filter(s => s.length > 0 && s.length <= 64)
                .slice(0, 64)
            : undefined
        return {
          ok: true,
          username: data.login.slice(0, 128),
          ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
          latencyMs,
        }
      }
      return {
        ok: false,
        latencyMs,
        error: extractApiError(res, input.token),
      }
    } catch (error) {
      return {
        ok: false,
        latencyMs: Math.max(0, Date.now() - start),
        error: redactSecrets((error as Error).message, [input.token]).slice(0, 500),
      }
    }
  }

  async function createPr(
    input: GitHubCreatePrInput,
  ): Promise<{ pr: TaskPrInfo; headSha?: string; nodeId?: string }> {
    const res = await request(
      input.account,
      input.token,
      'POST',
      `/repos/${encodeOwnerRepo(input.ownerRepo)}/pulls`,
      input.proxyEnv,
      {
        title: input.title,
        head: input.head,
        base: input.base,
        ...(input.body !== undefined && input.body.length > 0 ? { body: input.body } : {}),
        ...(input.draft !== undefined ? { draft: input.draft } : {}),
      },
    )
    if (res.status < 200 || res.status >= 300 || typeof res.json !== 'object' || res.json === null) {
      throw mapGitHubError(res, input.token, '创建 GitHub Pull Request 失败')
    }
    return mapGitHubPr(res.json as Record<string, unknown>)
  }

  function resolveGraphqlPath(apiBaseUrl: string): string {
    const trimmed = trimBaseUrl(apiBaseUrl)
    if (trimmed.endsWith('/api/v3')) return '/graphql'
    return '/graphql'
  }

  async function graphqlRequest(
    account: ScmAccountSummary,
    token: string,
    query: string,
    variables: Record<string, unknown>,
    proxyEnv?: Readonly<Record<string, string | undefined>>,
  ): Promise<ScmHttpResponse> {
    const base = trimBaseUrl(account.apiBaseUrl)
    const url = base.endsWith('/api/v3')
      ? `${base.slice(0, -'/api/v3'.length)}/api/graphql`
      : `${base}${resolveGraphqlPath(base)}`
    try {
      return await httpClient({
        method: 'POST',
        url,
        headers: githubHeaders(token),
        body: { query, variables },
        proxyMode: account.proxyMode,
        ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      })
    } catch (error) {
      throw new ScmError(
        'SERVICE_UNAVAILABLE',
        redactSecrets((error as Error).message, [token]).slice(0, 500),
      )
    }
  }

  async function resolvePrNodeId(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    nodeId?: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<string | undefined> {
    if (input.nodeId !== undefined && input.nodeId.length > 0) return input.nodeId
    const res = await request(
      input.account,
      input.token,
      'GET',
      `/repos/${encodeOwnerRepo(input.ownerRepo)}/pulls/${input.prNumber}`,
      input.proxyEnv,
    )
    if (res.status < 200 || res.status >= 300 || typeof res.json !== 'object' || res.json === null) {
      return undefined
    }
    const raw = res.json as Record<string, unknown>
    return typeof raw.node_id === 'string' && raw.node_id.length > 0 ? raw.node_id : undefined
  }

  async function enableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    nodeId?: string
    mergeMethod: TaskMergeMethod
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<AutoMergeAttemptResult> {
    const nodeId = await resolvePrNodeId(input)
    if (nodeId === undefined) {
      return { ok: false, fallbackAllowed: true, reason: '未获取到 PR node_id' }
    }
    const methodEnum = input.mergeMethod.toUpperCase() as 'SQUASH' | 'MERGE' | 'REBASE'
    const res = await graphqlRequest(
      input.account,
      input.token,
      `mutation EnableAutoMerge($pullRequestId: ID!, $mergeMethod: PullRequestMergeMethod!) {
        enablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId, mergeMethod: $mergeMethod }) {
          pullRequest { number }
        }
      }`,
      { pullRequestId: nodeId, mergeMethod: methodEnum },
      input.proxyEnv,
    )
    if (res.status >= 200 && res.status < 300 && typeof res.json === 'object' && res.json !== null) {
      const json = res.json as Record<string, unknown>
      const errors = Array.isArray(json.errors) ? json.errors : []
      if (errors.length === 0) {
        return { ok: true, mode: 'native' }
      }
      const firstMsg =
        typeof errors[0] === 'object' && errors[0] !== null && typeof (errors[0] as Record<string, unknown>).message === 'string'
          ? redactSecrets((errors[0] as Record<string, unknown>).message as string, [input.token]).slice(0, 300)
          : 'GitHub GraphQL 拒绝启用 Auto-merge'
      const fallbackAllowed =
        /not allowed|not enabled|clean status|protected branch|cannot be enabled|already|branch protection/i.test(
          firstMsg,
        )
      return { ok: false, fallbackAllowed, reason: firstMsg }
    }
    const detail = extractApiError(res, input.token)
    return {
      ok: false,
      fallbackAllowed: res.status === 403 || res.status === 404 || res.status === 422,
      reason: detail,
    }
  }

  async function disableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    nodeId?: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<{ ok: boolean; reason?: string }> {
    const nodeId = await resolvePrNodeId(input)
    if (nodeId === undefined) {
      return { ok: false, reason: '未获取到 PR node_id' }
    }
    const res = await graphqlRequest(
      input.account,
      input.token,
      `mutation DisableAutoMerge($pullRequestId: ID!) {
        disablePullRequestAutoMerge(input: { pullRequestId: $pullRequestId }) {
          pullRequest { number }
        }
      }`,
      { pullRequestId: nodeId },
      input.proxyEnv,
    )
    if (res.status >= 200 && res.status < 300 && typeof res.json === 'object' && res.json !== null) {
      const errors = Array.isArray((res.json as Record<string, unknown>).errors)
        ? ((res.json as Record<string, unknown>).errors as unknown[])
        : []
      if (errors.length === 0) return { ok: true }
      const msg =
        typeof errors[0] === 'object' && errors[0] !== null && typeof (errors[0] as Record<string, unknown>).message === 'string'
          ? redactSecrets((errors[0] as Record<string, unknown>).message as string, [input.token]).slice(0, 300)
          : '关闭 Auto-merge 失败'
      return { ok: false, reason: msg }
    }
    return { ok: false, reason: extractApiError(res, input.token) }
  }

  async function mergePr(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    headSha?: string
    mergeMethod: TaskMergeMethod
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<MergePrResult> {
    const res = await request(
      input.account,
      input.token,
      'PUT',
      `/repos/${encodeOwnerRepo(input.ownerRepo)}/pulls/${input.prNumber}/merge`,
      input.proxyEnv,
      {
        merge_method: input.mergeMethod,
        ...(input.headSha !== undefined && input.headSha.length > 0 ? { sha: input.headSha } : {}),
      },
    )
    if (res.status >= 200 && res.status < 300 && typeof res.json === 'object' && res.json !== null) {
      const json = res.json as Record<string, unknown>
      return {
        merged: json.merged === true || res.status === 200,
        ...(typeof json.sha === 'string' ? { sha: json.sha } : {}),
        ...(typeof json.message === 'string' ? { message: json.message.slice(0, 300) } : {}),
      }
    }
    throw mapGitHubError(res, input.token, '合并 GitHub Pull Request 失败')
  }

  async function pollBranchRemoteStatus(input: GitHubPollStatusInput): Promise<ScmPollResult> {
    const nowDate = input.now ?? new Date()
    const nowMs = nowDate.getTime()
    const owner = input.ownerRepo.split('/')[0] ?? ''
    const repoPath = encodeOwnerRepo(input.ownerRepo)
    const headQuery = owner.length > 0 ? `${owner}:${input.branch}` : input.branch
    let pr: TaskPrInfo | undefined = input.previousPr
    let resolvedSha = input.headSha
    let nextEtag: string | undefined = input.etag
    let notModified = false

    const pullsRes = await request(
      input.account,
      input.token,
      'GET',
      `/repos/${repoPath}/pulls?head=${encodeURIComponent(headQuery)}&state=all&per_page=10`,
      input.proxyEnv,
    )
    const pullsRateLimit = computeRateLimitUntil(pullsRes.headers, pullsRes.status, nowMs)
    if (pullsRateLimit !== undefined) {
      const prevChecks = fallbackPollChecks(input.previousChecks)
      return {
        status: {
          provider: 'github',
          host: input.account.host,
          ownerRepo: input.ownerRepo,
          branch: input.branch,
          baseBranch: input.baseBranch,
          ...(resolvedSha !== undefined ? { headSha: resolvedSha } : {}),
          ...(pr !== undefined ? { pr } : {}),
          ci: summarizeChecks(prevChecks, pr !== undefined ? safeUrl(`${pr.url}/checks`) : undefined),
          mergedIntoBase: pr?.state === 'merged',
          syncedAt: nowDate.toISOString(),
          rateLimitedUntil: pullsRateLimit,
          error: extractApiError(pullsRes, input.token),
        },
        ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
        rateLimitedUntil: pullsRateLimit,
      }
    }

    if (pullsRes.status >= 200 && pullsRes.status < 300 && Array.isArray(pullsRes.json)) {
      const items = pullsRes.json.filter(
        (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
      )
      const chosen =
        items.find(item => item.state === 'open') ??
        items.find(item => typeof item.merged_at === 'string' && item.merged_at.length > 0) ??
        items[0]
      if (chosen !== undefined) {
        const mapped = mapGitHubPr(chosen)
        pr = mapped.pr
        if (mapped.headSha !== undefined) resolvedSha = mapped.headSha
        if (pr.state === 'open' && pr.mergeable === undefined) {
          const detailRes = await request(
            input.account,
            input.token,
            'GET',
            `/repos/${repoPath}/pulls/${pr.number}`,
            input.proxyEnv,
          ).catch(() => null)
          if (
            detailRes !== null &&
            detailRes.status >= 200 &&
            detailRes.status < 300 &&
            typeof detailRes.json === 'object' &&
            detailRes.json !== null
          ) {
            const detail = mapGitHubPr(detailRes.json as Record<string, unknown>)
            pr = detail.pr
            if (detail.headSha !== undefined) resolvedSha = detail.headSha
          }
        }
      } else {
        pr = undefined
      }
    }

    let checks: TaskCiCheck[] = []
    let rateLimitedUntil: string | undefined
    let checkError: string | undefined
    let fallbackCiUrl: string | undefined
    if (resolvedSha !== undefined && resolvedSha.length > 0) {
      const canUseEtag =
        input.etag !== undefined && (input.headSha === undefined || resolvedSha === input.headSha)
      const runsRes = await request(
        input.account,
        input.token,
        'GET',
        `/repos/${repoPath}/commits/${encodeURIComponent(resolvedSha)}/check-runs?per_page=100`,
        input.proxyEnv,
        undefined,
        canUseEtag ? { 'If-None-Match': input.etag! } : undefined,
      ).catch(() => null)
      if (runsRes !== null) {
        const runsRateLimit = computeRateLimitUntil(runsRes.headers, runsRes.status, nowMs)
        if (runsRateLimit !== undefined) {
          rateLimitedUntil = runsRateLimit
          checkError = extractApiError(runsRes, input.token)
          checks = fallbackPollChecks(input.previousChecks)
        } else if (runsRes.status === 304) {
          notModified = true
          checks = fallbackPollChecks(input.previousChecks)
          nextEtag = runsRes.headers.etag ?? input.etag
        } else if (
          runsRes.status >= 200 &&
          runsRes.status < 300 &&
          typeof runsRes.json === 'object' &&
          runsRes.json !== null
        ) {
          nextEtag = runsRes.headers.etag
          const list = (runsRes.json as Record<string, unknown>).check_runs
          if (Array.isArray(list)) {
            for (const rawItem of list) {
              if (typeof rawItem !== 'object' || rawItem === null) continue
              const item = rawItem as Record<string, unknown>
              const id = String(item.id ?? item.name ?? checks.length)
              const name =
                typeof item.name === 'string' && item.name.length > 0
                  ? item.name.slice(0, 256)
                  : 'check'
              const status = mapCheckStatus(item.status)
              const conclusion =
                status === 'completed' ? mapCheckConclusion(item.conclusion) : undefined
              const url = safeUrl(item.html_url) ?? safeUrl(item.details_url)
              const durationSec = computeDurationSec(item.started_at, item.completed_at)
              checks.push({
                id: id.slice(0, 128),
                name,
                status,
                ...(conclusion !== undefined ? { conclusion } : {}),
                ...(url !== undefined ? { url } : {}),
                ...(durationSec !== undefined ? { durationSec } : {}),
              })
              if (checks.length >= 100) break
            }
          }
        } else if (runsRes.status === 403 || runsRes.status === 404) {
          // Fine-grained PAT 仅授予 Actions: Read-only 而未开 Checks: Read-only 时降级走 Actions API
          nextEtag = undefined
          const actionsResult = await pollActionsFallbackChecks(
            input.account,
            input.token,
            repoPath,
            resolvedSha,
            input.proxyEnv,
          )
          checks = actionsResult.checks
          fallbackCiUrl = actionsResult.ciUrl
        }
      }
    }

    const ciUrl =
      pr !== undefined
        ? `${pr.url}/checks`
        : (fallbackCiUrl ?? checks.find(c => c.url !== undefined)?.url)
    const status: TaskRemoteStatus = {
      provider: 'github',
      host: input.account.host,
      ownerRepo: input.ownerRepo,
      branch: input.branch,
      baseBranch: input.baseBranch,
      ...(resolvedSha !== undefined ? { headSha: resolvedSha } : {}),
      ...(pr !== undefined ? { pr } : {}),
      ci: summarizeChecks(checks, safeUrl(ciUrl)),
      mergedIntoBase: pr?.state === 'merged',
      syncedAt: nowDate.toISOString(),
      ...(checkError !== undefined ? { error: checkError } : {}),
      ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
    }
    return {
      status,
      ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
      ...(notModified ? { notModified: true } : {}),
      ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
    }
  }

  async function pollActionsFallbackChecks(
    account: ScmAccountSummary,
    token: string,
    repoPath: string,
    headSha: string,
    proxyEnv?: Readonly<Record<string, string | undefined>>,
  ): Promise<{ checks: TaskCiCheck[]; ciUrl?: string }> {
    const runsRes = await request(
      account,
      token,
      'GET',
      `/repos/${repoPath}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=10`,
      proxyEnv,
    ).catch(() => null)
    if (
      runsRes === null ||
      runsRes.status < 200 ||
      runsRes.status >= 300 ||
      typeof runsRes.json !== 'object' ||
      runsRes.json === null
    ) {
      return { checks: [] }
    }
    const rawRuns = (runsRes.json as Record<string, unknown>).workflow_runs
    if (!Array.isArray(rawRuns) || rawRuns.length === 0) {
      return { checks: [] }
    }

    const selectedRuns: Array<Record<string, unknown>> = []
    const seenWorkflows = new Set<string>()
    for (const rawItem of rawRuns) {
      if (typeof rawItem !== 'object' || rawItem === null) continue
      const item = rawItem as Record<string, unknown>
      const wfKey =
        item.workflow_id !== undefined ? String(item.workflow_id) : `run:${String(item.id ?? selectedRuns.length)}`
      if (seenWorkflows.has(wfKey)) continue
      seenWorkflows.add(wfKey)
      selectedRuns.push(item)
      if (selectedRuns.length >= 5) break
    }

    const ciUrl = safeUrl(selectedRuns[0]?.html_url)
    const checks: TaskCiCheck[] = []
    for (const wfRun of selectedRuns) {
      const runId = wfRun.id
      if (typeof runId !== 'number' && typeof runId !== 'string') continue
      const jobsRes = await request(
        account,
        token,
        'GET',
        `/repos/${repoPath}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100`,
        proxyEnv,
      ).catch(() => null)
      const jobsList =
        jobsRes !== null &&
        jobsRes.status >= 200 &&
        jobsRes.status < 300 &&
        typeof jobsRes.json === 'object' &&
        jobsRes.json !== null
          ? (jobsRes.json as Record<string, unknown>).jobs
          : null
      if (Array.isArray(jobsList) && jobsList.length > 0) {
        for (const rawJob of jobsList) {
          if (typeof rawJob !== 'object' || rawJob === null) continue
          const job = rawJob as Record<string, unknown>
          const status = mapCheckStatus(job.status)
          const conclusion = status === 'completed' ? mapCheckConclusion(job.conclusion) : undefined
          const url = safeUrl(job.html_url)
          const durationSec = computeDurationSec(job.started_at, job.completed_at)
          checks.push({
            id: String(job.id ?? job.name ?? checks.length).slice(0, 128),
            name:
              typeof job.name === 'string' && job.name.length > 0
                ? job.name.slice(0, 256)
                : 'job',
            status,
            ...(conclusion !== undefined ? { conclusion } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(durationSec !== undefined ? { durationSec } : {}),
          })
          if (checks.length >= 100) break
        }
      } else {
        const status = mapCheckStatus(wfRun.status)
        const conclusion = status === 'completed' ? mapCheckConclusion(wfRun.conclusion) : undefined
        const url = safeUrl(wfRun.html_url)
        checks.push({
          id: String(runId).slice(0, 128),
          name:
            typeof wfRun.name === 'string' && wfRun.name.length > 0
              ? wfRun.name.slice(0, 256)
              : 'workflow',
          status,
          ...(conclusion !== undefined ? { conclusion } : {}),
          ...(url !== undefined ? { url } : {}),
        })
      }
      if (checks.length >= 100) break
    }
    return { checks, ...(ciUrl !== undefined ? { ciUrl } : {}) }
  }

  async function fetchBranchRemoteStatus(input: GitHubFetchStatusInput): Promise<TaskRemoteStatus> {
    const result = await pollBranchRemoteStatus(input)
    return result.status
  }

  async function fetchFailedCheckLog(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    checkId: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<FailedCheckLogResult> {
    const repoPath = encodeOwnerRepo(input.ownerRepo)
    const encodedCheck = encodeURIComponent(input.checkId)
    const runRes = await request(
      input.account,
      input.token,
      'GET',
      `/repos/${repoPath}/check-runs/${encodedCheck}`,
      input.proxyEnv,
    ).catch(() => null)
    let name = `Check #${input.checkId}`
    let url: string | undefined
    let outputText = ''
    let metadataResolved = false
    if (
      runRes !== null &&
      runRes.status >= 200 &&
      runRes.status < 300 &&
      typeof runRes.json === 'object' &&
      runRes.json !== null
    ) {
      metadataResolved = true
      const json = runRes.json as Record<string, unknown>
      if (typeof json.name === 'string' && json.name.length > 0) name = json.name.slice(0, 256)
      url = safeUrl(json.html_url) ?? safeUrl(json.details_url)
      if (typeof json.output === 'object' && json.output !== null) {
        const out = json.output as Record<string, unknown>
        const parts = [out.title, out.summary, out.text].filter(
          (item): item is string => typeof item === 'string' && item.trim().length > 0,
        )
        outputText = parts.join('\n\n')
      }
    } else {
      const jobRes = await request(
        input.account,
        input.token,
        'GET',
        `/repos/${repoPath}/actions/jobs/${encodedCheck}`,
        input.proxyEnv,
      ).catch(() => null)
      if (
        jobRes !== null &&
        jobRes.status >= 200 &&
        jobRes.status < 300 &&
        typeof jobRes.json === 'object' &&
        jobRes.json !== null
      ) {
        metadataResolved = true
        const jobJson = jobRes.json as Record<string, unknown>
        if (typeof jobJson.name === 'string' && jobJson.name.length > 0) {
          name = jobJson.name.slice(0, 256)
        }
        url = safeUrl(jobJson.html_url)
      }
    }

    const logRes = await request(
      input.account,
      input.token,
      'GET',
      `/repos/${repoPath}/actions/jobs/${encodedCheck}/logs`,
      input.proxyEnv,
      undefined,
      { Accept: '*/*' },
    ).catch(() => null)
    if (logRes !== null && logRes.status >= 200 && logRes.status < 300 && logRes.text.trim().length > 0) {
      const formatted = formatTailLogExcerpt(logRes.text, [input.token])
      return {
        name,
        excerpt: formatted.excerpt,
        truncated: formatted.truncated,
        ...(url !== undefined ? { url } : {}),
      }
    }

    if (outputText.trim().length > 0) {
      const formatted = formatTailLogExcerpt(outputText, [input.token])
      return {
        name,
        excerpt: formatted.excerpt,
        truncated: formatted.truncated,
        ...(url !== undefined ? { url } : {}),
      }
    }

    if (!metadataResolved && runRes !== null && runRes.status >= 400) {
      throw mapGitHubError(runRes, input.token, '读取 GitHub 检查日志失败')
    }
    return {
      name,
      excerpt: '该检查暂未提供可下载的文本日志，请打开链接查看详情。',
      truncated: false,
      ...(url !== undefined ? { url } : {}),
    }
  }

  return {
    testAccount,
    createPr,
    fetchBranchRemoteStatus,
    pollBranchRemoteStatus,
    enableAutoMerge,
    disableAutoMerge,
    mergePr,
    fetchFailedCheckLog,
  }
}
