import type {
  ScmAccountSummary,
  ScmAccountTestResponse,
  TaskCiCheck,
  TaskMergeMethod,
  TaskPrInfo,
  TaskPrMergeState,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'
import { ScmError } from './errors.js'
import {
  encodeOwnerRepo,
  fetchGitHubFailedCheckLog,
  pollGitHubCheckRunsPaginated,
  type GitHubRequestOptions,
} from './githubChecks.js'
import { scmHttpRequest, type ScmHttpClient, type ScmHttpResponse } from './httpClient.js'
import {
  computeRateLimitUntil,
  fallbackPollChecks,
  normalizeIsoUtcTimestamp,
  type ScmPollResult,
} from './monitorUtils.js'
import {
  extractScmApiError,
  mapScmHttpError,
  safeUrl,
  summarizeChecks,
  trimBaseUrl,
  type AutoMergeAttemptResult,
  type MergePrResult,
  type ScmCreatePrInput,
  type ScmFetchStatusInput,
  type ScmPollStatusInput,
  type ScmProviderAdapter,
  type ScmUpdatePrInput,
} from './providerShared.js'

export type { AutoMergeAttemptResult, MergePrResult } from './providerShared.js'
export type GitHubCreatePrInput = ScmCreatePrInput
export type GitHubUpdatePrInput = ScmUpdatePrInput
export type GitHubFetchStatusInput = ScmFetchStatusInput
export type GitHubPollStatusInput = ScmPollStatusInput
export type GitHubAdapter = ScmProviderAdapter

const MERGE_PR_TIMEOUT_MS = 30_000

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
  const number =
    typeof raw.number === 'number' && Number.isInteger(raw.number) && raw.number > 0 ? raw.number : 1
  const url = safeUrl(raw.html_url) ?? safeUrl(raw.url) ?? 'https://github.com'
  const mergedAt = normalizeIsoUtcTimestamp(raw.merged_at)
  const state = mergedAt !== undefined ? 'merged' : raw.state === 'open' ? 'open' : 'closed'
  const head =
    typeof raw.head === 'object' && raw.head !== null ? (raw.head as Record<string, unknown>) : null
  const headSha =
    typeof head?.sha === 'string' && head.sha.length > 0 ? head.sha.slice(0, 64) : undefined
  const nodeId = typeof raw.node_id === 'string' && raw.node_id.length > 0 ? raw.node_id : undefined
  const updatedAt = normalizeIsoUtcTimestamp(raw.updated_at)
  const mergeable = typeof raw.mergeable === 'boolean' ? raw.mergeable : undefined
  const mergeState = mapGitHubMergeState(raw.mergeable_state)
  const hasConflicts =
    mergeState === 'dirty'
      ? true
      : mergeable === true ||
          mergeState === 'clean' ||
          mergeState === 'behind' ||
          mergeState === 'unstable'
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
  const mergeCommitSha =
    state === 'merged' &&
    typeof raw.merge_commit_sha === 'string' &&
    raw.merge_commit_sha.length > 0
      ? raw.merge_commit_sha.slice(0, 64)
      : undefined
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
    ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
  return {
    pr,
    ...(headSha !== undefined ? { headSha } : {}),
    ...(nodeId !== undefined ? { nodeId } : {}),
  }
}

export function createGitHubAdapter(httpClient: ScmHttpClient = scmHttpRequest): GitHubAdapter {
  async function request(
    account: ScmAccountSummary,
    token: string,
    method: 'GET' | 'POST' | 'PATCH' | 'PUT',
    path: string,
    proxyEnv?: Readonly<Record<string, string | undefined>>,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    reqOpts?: GitHubRequestOptions,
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
        ...(reqOpts?.responseMode !== undefined ? { responseMode: reqOpts.responseMode } : {}),
        ...(reqOpts?.maxResponseBytes !== undefined
          ? { maxResponseBytes: reqOpts.maxResponseBytes }
          : {}),
        ...(reqOpts?.timeoutMs !== undefined ? { timeoutMs: reqOpts.timeoutMs } : {}),
      })
    } catch (error) {
      throw new ScmError(
        'SERVICE_UNAVAILABLE',
        redactSecrets((error as Error).message, [token]).slice(0, 500),
      )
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
        typeof res.json === 'object' && res.json !== null
          ? (res.json as Record<string, unknown>)
          : null
      if (
        res.status >= 200 &&
        res.status < 300 &&
        typeof data?.login === 'string' &&
        data.login.length > 0
      ) {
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
      return { ok: false, latencyMs, error: extractScmApiError(res, input.token) }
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
      throw mapScmHttpError('GitHub', '仓库', res, input.token, '创建 GitHub Pull Request 失败')
    }
    return mapGitHubPr(res.json as Record<string, unknown>)
  }

  async function updatePr(
    input: GitHubUpdatePrInput,
  ): Promise<{ pr: TaskPrInfo; headSha?: string; nodeId?: string }> {
    const payload: Record<string, string> = {}
    if (input.title !== undefined) payload.title = input.title
    if (input.body !== undefined) payload.body = input.body
    const res = await request(
      input.account,
      input.token,
      'PATCH',
      `/repos/${encodeOwnerRepo(input.ownerRepo)}/pulls/${input.prNumber}`,
      input.proxyEnv,
      payload,
    )
    if (res.status < 200 || res.status >= 300 || typeof res.json !== 'object' || res.json === null) {
      throw mapScmHttpError(
        'GitHub',
        'Pull Request',
        res,
        input.token,
        '更新 GitHub Pull Request 失败',
      )
    }
    return mapGitHubPr(res.json as Record<string, unknown>)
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
      : `${base}/graphql`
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
      const errors = Array.isArray((res.json as Record<string, unknown>).errors)
        ? ((res.json as Record<string, unknown>).errors as unknown[])
        : []
      if (errors.length === 0) return { ok: true, mode: 'native' }
      const firstMsg =
        typeof errors[0] === 'object' &&
        errors[0] !== null &&
        typeof (errors[0] as Record<string, unknown>).message === 'string'
          ? redactSecrets((errors[0] as Record<string, unknown>).message as string, [input.token]).slice(
              0,
              300,
            )
          : 'GitHub GraphQL 拒绝启用 Auto-merge'
      const fallbackAllowed =
        /not allowed|not enabled|clean status|protected branch|cannot be enabled|already|branch protection/i.test(
          firstMsg,
        )
      return { ok: false, fallbackAllowed, reason: firstMsg }
    }
    return {
      ok: false,
      fallbackAllowed: res.status === 403 || res.status === 404 || res.status === 422,
      reason: extractScmApiError(res, input.token),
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
    if (nodeId === undefined) return { ok: false, reason: '未获取到 PR node_id' }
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
        typeof errors[0] === 'object' &&
        errors[0] !== null &&
        typeof (errors[0] as Record<string, unknown>).message === 'string'
          ? redactSecrets((errors[0] as Record<string, unknown>).message as string, [input.token]).slice(
              0,
              300,
            )
          : '关闭 Auto-merge 失败'
      return { ok: false, reason: msg }
    }
    return { ok: false, reason: extractScmApiError(res, input.token) }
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
      undefined,
      { timeoutMs: MERGE_PR_TIMEOUT_MS },
    )
    if (res.status >= 200 && res.status < 300 && typeof res.json === 'object' && res.json !== null) {
      const json = res.json as Record<string, unknown>
      return {
        merged: json.merged === true || res.status === 200,
        ...(typeof json.sha === 'string' ? { sha: json.sha } : {}),
        ...(typeof json.message === 'string' ? { message: json.message.slice(0, 300) } : {}),
      }
    }
    throw mapScmHttpError('GitHub', '仓库', res, input.token, '合并 GitHub Pull Request 失败')
  }

  async function pollBranchRemoteStatus(input: GitHubPollStatusInput): Promise<ScmPollResult> {
    const nowDate = input.now ?? new Date()
    const nowMs = nowDate.getTime()
    const owner = input.ownerRepo.split('/')[0] ?? ''
    const repoPath = encodeOwnerRepo(input.ownerRepo)
    const headQuery = owner.length > 0 ? `${owner}:${input.branch}` : input.branch
    let pr: TaskPrInfo | undefined = input.previousPr
    let resolvedSha = input.headSha
    const fallbackHeadSha =
      pr?.state === 'merged' ? input.previousHeadSha : (input.previousHeadSha ?? input.headSha)
    let nextEtag: string | undefined = input.etag
    let notModified = false

    const pullsRes = await request(
      input.account,
      input.token,
      'GET',
      `/repos/${repoPath}/pulls?head=${encodeURIComponent(headQuery)}&state=all&per_page=10`,
      input.proxyEnv,
    )
    const pullsRateLimit = computeRateLimitUntil(
      pullsRes.headers,
      pullsRes.status,
      nowMs,
      pullsRes.text,
    )
    if (pullsRateLimit !== undefined) {
      const prevChecks = fallbackPollChecks(input.previousChecks)
      return {
        status: {
          provider: 'github',
          host: input.account.host,
          ownerRepo: input.ownerRepo,
          branch: input.branch,
          baseBranch: input.baseBranch,
          ...(fallbackHeadSha !== undefined ? { headSha: fallbackHeadSha } : {}),
          ...(pr !== undefined ? { pr } : {}),
          ci: summarizeChecks(prevChecks, pr !== undefined ? safeUrl(`${pr.url}/checks`) : undefined),
          mergedIntoBase: pr?.state === 'merged',
          syncedAt: nowDate.toISOString(),
          rateLimitedUntil: pullsRateLimit,
          error: extractScmApiError(pullsRes, input.token),
        },
        ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
        ...(input.etagSha !== undefined ? { etagSha: input.etagSha } : {}),
        rateLimitedUntil: pullsRateLimit,
      }
    }

    let pollError: string | undefined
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
        else if (pr.state === 'merged') resolvedSha = undefined
        if (
          (pr.state === 'open' && pr.mergeable === undefined) ||
          (pr.state === 'merged' && pr.mergeCommitSha === undefined)
        ) {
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
    } else {
      resolvedSha = fallbackHeadSha
      pollError = extractScmApiError(pullsRes, input.token)
    }

    let checks: TaskCiCheck[] = pollError !== undefined ? fallbackPollChecks(input.previousChecks) : []
    let rateLimitedUntil: string | undefined
    let checkError: string | undefined = pollError
    let fallbackCiUrl: string | undefined
    let etagSha: string | undefined
    if (resolvedSha !== undefined && resolvedSha.length > 0) {
      const canUseEtag =
        input.etag !== undefined &&
        (input.etagSha !== undefined
          ? input.etagSha === resolvedSha
          : input.headSha !== undefined && input.headSha === resolvedSha)
      const polled = await pollGitHubCheckRunsPaginated({
        request,
        account: input.account,
        token: input.token,
        repoPath,
        resolvedSha,
        ...(input.etag !== undefined ? { etag: input.etag } : {}),
        canUseEtag,
        ...(input.previousChecks !== undefined ? { previousChecks: input.previousChecks } : {}),
        ...(input.proxyEnv !== undefined ? { proxyEnv: input.proxyEnv } : {}),
        nowMs,
      })
      checks = polled.checks
      nextEtag = polled.etag
      if (polled.etag !== undefined) etagSha = resolvedSha
      if (polled.notModified === true) notModified = true
      if (polled.rateLimitedUntil !== undefined) rateLimitedUntil = polled.rateLimitedUntil
      if (polled.error !== undefined) checkError = polled.error
      if (polled.fallbackCiUrl !== undefined) fallbackCiUrl = polled.fallbackCiUrl
    } else {
      nextEtag = undefined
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
      ...(nextEtag !== undefined && etagSha !== undefined ? { etagSha } : {}),
      ...(notModified ? { notModified: true } : {}),
      ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
    }
  }

  async function fetchBranchRemoteStatus(input: GitHubFetchStatusInput): Promise<TaskRemoteStatus> {
    const result = await pollBranchRemoteStatus(input)
    return result.status
  }

  return {
    testAccount,
    createPr,
    updatePr,
    fetchBranchRemoteStatus,
    pollBranchRemoteStatus,
    enableAutoMerge,
    disableAutoMerge,
    mergePr,
    fetchFailedCheckLog: input => fetchGitHubFailedCheckLog(request, input),
  }
}
