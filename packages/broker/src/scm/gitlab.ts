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
  fetchGitLabFailedJobLog,
  pollGitLabPipelineJobsPaginated,
  type GitLabRequestOptions,
} from './gitlabJobs.js'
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

export type GitLabCreateMrInput = ScmCreatePrInput
export type GitLabUpdateMrInput = ScmUpdatePrInput
export type GitLabFetchStatusInput = ScmFetchStatusInput
export type GitLabPollStatusInput = ScmPollStatusInput
export type GitLabAdapter = ScmProviderAdapter

const MERGE_PR_TIMEOUT_MS = 30_000

function mapGitLabMergeState(raw: Record<string, unknown>): {
  mergeable?: boolean
  hasConflicts?: boolean
  mergeState?: TaskPrMergeState
} {
  let mergeable: boolean | undefined
  let mergeState: TaskPrMergeState | undefined
  const detailed =
    typeof raw.detailed_merge_status === 'string' ? raw.detailed_merge_status : undefined
  const simple = typeof raw.merge_status === 'string' ? raw.merge_status : undefined
  if (detailed !== undefined) {
    if (detailed === 'mergeable') {
      mergeable = true
      mergeState = 'clean'
    } else if (detailed === 'checking' || detailed === 'unchecked') {
      mergeState = 'unknown'
    } else {
      mergeable = false
      if (detailed === 'conflict') mergeState = 'dirty'
      else if (detailed === 'ci_still_running' || detailed === 'ci_must_pass') mergeState = 'unstable'
      else if (detailed === 'need_rebase') mergeState = 'behind'
      else mergeState = 'blocked'
    }
  } else if (simple !== undefined) {
    if (simple === 'unchecked' || simple === 'checking') {
      mergeState = 'unknown'
    } else {
      mergeable = simple === 'can_be_merged'
      mergeState = simple === 'can_be_merged' ? 'clean' : 'unknown'
    }
  }
  const hasConflicts =
    raw.has_conflicts === true || detailed === 'conflict'
      ? true
      : raw.has_conflicts === false || mergeState === 'clean'
        ? false
        : undefined
  return {
    ...(mergeable !== undefined ? { mergeable } : {}),
    ...(hasConflicts !== undefined ? { hasConflicts } : {}),
    ...(mergeState !== undefined ? { mergeState } : {}),
  }
}

function mapGitLabMr(
  raw: Record<string, unknown>,
  fallbackHost: string,
): { pr: TaskPrInfo; headSha?: string } {
  const number =
    typeof raw.iid === 'number' && Number.isInteger(raw.iid) && raw.iid > 0 ? raw.iid : 1
  const url = safeUrl(raw.web_url) ?? `https://${fallbackHost}`
  const mergedAt = normalizeIsoUtcTimestamp(raw.merged_at)
  const updatedAt = normalizeIsoUtcTimestamp(raw.updated_at)
  const state =
    raw.state === 'merged' || mergedAt !== undefined
      ? 'merged'
      : raw.state === 'opened'
        ? 'open'
        : 'closed'
  const headSha =
    typeof raw.sha === 'string' && raw.sha.length > 0 ? raw.sha.slice(0, 64) : undefined
  const mergeInfo = mapGitLabMergeState(raw)
  const autoMergeEnabled =
    raw.auto_merge === true || raw.merge_when_pipeline_succeeds === true
      ? true
      : raw.auto_merge === false || raw.merge_when_pipeline_succeeds === false
        ? false
        : undefined
  const rawMergeSha =
    state === 'merged'
      ? typeof raw.merge_commit_sha === 'string' && raw.merge_commit_sha.length > 0
        ? raw.merge_commit_sha
        : typeof raw.squash_commit_sha === 'string' && raw.squash_commit_sha.length > 0
          ? raw.squash_commit_sha
          : undefined
      : undefined
  const mergeCommitSha = rawMergeSha?.slice(0, 64)
  const pr: TaskPrInfo = {
    number,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 512) : '',
    url,
    state,
    draft: raw.draft === true || raw.work_in_progress === true,
    ...mergeInfo,
    ...(autoMergeEnabled !== undefined ? { autoMergeEnabled } : {}),
    ...(mergeCommitSha !== undefined ? { mergeCommitSha } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
  return { pr, ...(headSha !== undefined ? { headSha } : {}) }
}

export function createGitLabAdapter(httpClient: ScmHttpClient = scmHttpRequest): GitLabAdapter {
  async function request(
    account: ScmAccountSummary,
    token: string,
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    proxyEnv?: Readonly<Record<string, string | undefined>>,
    body?: unknown,
    extraHeaders?: Record<string, string>,
    reqOpts?: GitLabRequestOptions,
  ): Promise<ScmHttpResponse> {
    const url = `${trimBaseUrl(account.apiBaseUrl)}${path}`
    try {
      return await httpClient({
        method,
        url,
        headers: {
          'PRIVATE-TOKEN': token,
          Accept: 'application/json',
          'User-Agent': 'Starhive-SCM/1.0',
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
        typeof data?.username === 'string' &&
        data.username.length > 0
      ) {
        let scopes: string[] | undefined
        const patRes = await request(
          input.account,
          input.token,
          'GET',
          '/personal_access_tokens/self',
          input.proxyEnv,
        ).catch(() => null)
        if (
          patRes !== null &&
          patRes.status >= 200 &&
          patRes.status < 300 &&
          typeof patRes.json === 'object' &&
          patRes.json !== null
        ) {
          const rawScopes = (patRes.json as Record<string, unknown>).scopes
          if (Array.isArray(rawScopes)) {
            const parsed = rawScopes
              .filter((s): s is string => typeof s === 'string' && s.length > 0 && s.length <= 64)
              .slice(0, 64)
            if (parsed.length > 0) scopes = parsed
          }
        }
        return {
          ok: true,
          username: data.username.slice(0, 128),
          ...(scopes !== undefined ? { scopes } : {}),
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

  async function createPr(input: GitLabCreateMrInput): Promise<{ pr: TaskPrInfo; headSha?: string }> {
    const projectId = encodeURIComponent(input.ownerRepo)
    const title =
      input.draft === true && !/^draft:/i.test(input.title.trim())
        ? `Draft: ${input.title}`
        : input.title
    const res = await request(
      input.account,
      input.token,
      'POST',
      `/projects/${projectId}/merge_requests`,
      input.proxyEnv,
      {
        source_branch: input.head,
        target_branch: input.base,
        title,
        ...(input.body !== undefined && input.body.length > 0 ? { description: input.body } : {}),
      },
    )
    if (res.status < 200 || res.status >= 300 || typeof res.json !== 'object' || res.json === null) {
      throw mapScmHttpError('GitLab', '项目', res, input.token, '创建 GitLab Merge Request 失败')
    }
    return mapGitLabMr(res.json as Record<string, unknown>, input.account.host)
  }

  async function updatePr(
    input: GitLabUpdateMrInput,
  ): Promise<{ pr: TaskPrInfo; headSha?: string }> {
    const projectId = encodeURIComponent(input.ownerRepo)
    const payload: Record<string, string> = {}
    if (input.title !== undefined) payload.title = input.title
    if (input.body !== undefined) payload.description = input.body
    const res = await request(
      input.account,
      input.token,
      'PUT',
      `/projects/${projectId}/merge_requests/${input.prNumber}`,
      input.proxyEnv,
      payload,
    )
    if (res.status < 200 || res.status >= 300 || typeof res.json !== 'object' || res.json === null) {
      throw mapScmHttpError(
        'GitLab',
        'Merge Request',
        res,
        input.token,
        '更新 GitLab Merge Request 失败',
      )
    }
    return mapGitLabMr(res.json as Record<string, unknown>, input.account.host)
  }

  async function enableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    headSha?: string
    mergeMethod: TaskMergeMethod
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<AutoMergeAttemptResult> {
    const projectId = encodeURIComponent(input.ownerRepo)
    const res = await request(
      input.account,
      input.token,
      'PUT',
      `/projects/${projectId}/merge_requests/${input.prNumber}/merge`,
      input.proxyEnv,
      {
        auto_merge: true,
        merge_when_pipeline_succeeds: true,
        squash: input.mergeMethod === 'squash',
        should_remove_source_branch: true,
        ...(input.headSha !== undefined && input.headSha.length > 0 ? { sha: input.headSha } : {}),
      },
    )
    if (res.status >= 200 && res.status < 300) return { ok: true, mode: 'native' }
    return {
      ok: false,
      fallbackAllowed: res.status === 405 || res.status === 406 || res.status === 422,
      reason: extractScmApiError(res, input.token),
    }
  }

  async function disableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<{ ok: boolean; reason?: string }> {
    const projectId = encodeURIComponent(input.ownerRepo)
    const res = await request(
      input.account,
      input.token,
      'POST',
      `/projects/${projectId}/merge_requests/${input.prNumber}/cancel_merge_when_pipeline_succeeds`,
      input.proxyEnv,
    )
    if (res.status >= 200 && res.status < 300) return { ok: true }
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
    const projectId = encodeURIComponent(input.ownerRepo)
    const res = await request(
      input.account,
      input.token,
      'PUT',
      `/projects/${projectId}/merge_requests/${input.prNumber}/merge`,
      input.proxyEnv,
      {
        squash: input.mergeMethod === 'squash',
        should_remove_source_branch: true,
        ...(input.headSha !== undefined && input.headSha.length > 0 ? { sha: input.headSha } : {}),
      },
      undefined,
      { timeoutMs: MERGE_PR_TIMEOUT_MS },
    )
    if (res.status >= 200 && res.status < 300 && typeof res.json === 'object' && res.json !== null) {
      const json = res.json as Record<string, unknown>
      const rawSha =
        typeof json.merge_commit_sha === 'string' && json.merge_commit_sha.length > 0
          ? json.merge_commit_sha
          : typeof json.squash_commit_sha === 'string' && json.squash_commit_sha.length > 0
            ? json.squash_commit_sha
            : undefined
      return {
        merged: json.state === 'merged' || res.status === 200,
        ...(rawSha !== undefined ? { sha: rawSha.slice(0, 64) } : {}),
      }
    }
    throw mapScmHttpError('GitLab', '项目', res, input.token, '合并 GitLab Merge Request 失败')
  }

  async function pollBranchRemoteStatus(input: GitLabPollStatusInput): Promise<ScmPollResult> {
    const nowDate = input.now ?? new Date()
    const nowMs = nowDate.getTime()
    const projectId = encodeURIComponent(input.ownerRepo)
    let pr: TaskPrInfo | undefined = input.previousPr
    let resolvedSha = input.headSha
    const fallbackHeadSha =
      pr?.state === 'merged' ? input.previousHeadSha : (input.previousHeadSha ?? input.headSha)
    let nextEtag = input.etag
    let notModified = false

    const mrRes = await request(
      input.account,
      input.token,
      'GET',
      `/projects/${projectId}/merge_requests?source_branch=${encodeURIComponent(input.branch)}&state=all&order_by=updated_at&sort=desc&per_page=10`,
      input.proxyEnv,
    )
    const mrRateLimit = computeRateLimitUntil(mrRes.headers, mrRes.status, nowMs, mrRes.text)
    if (mrRateLimit !== undefined) {
      return {
        status: {
          provider: 'gitlab',
          host: input.account.host,
          ownerRepo: input.ownerRepo,
          branch: input.branch,
          baseBranch: input.baseBranch,
          ...(fallbackHeadSha !== undefined ? { headSha: fallbackHeadSha } : {}),
          ...(pr !== undefined ? { pr } : {}),
          ci: summarizeChecks(fallbackPollChecks(input.previousChecks), pr?.url),
          mergedIntoBase: pr?.state === 'merged',
          syncedAt: nowDate.toISOString(),
          rateLimitedUntil: mrRateLimit,
          error: extractScmApiError(mrRes, input.token),
        },
        ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
        ...(input.etagSha !== undefined ? { etagSha: input.etagSha } : {}),
        ...(input.etagPipelineId !== undefined ? { etagPipelineId: input.etagPipelineId } : {}),
        rateLimitedUntil: mrRateLimit,
      }
    }
    let checkError: string | undefined
    if (mrRes.status >= 200 && mrRes.status < 300 && Array.isArray(mrRes.json)) {
      const items = mrRes.json.filter(
        (x): x is Record<string, unknown> => typeof x === 'object' && x !== null,
      )
      const chosen =
        items.find(item => item.state === 'opened') ??
        items.find(item => item.state === 'merged') ??
        items[0]
      if (chosen !== undefined) {
        const mapped = mapGitLabMr(chosen, input.account.host)
        pr = mapped.pr
        if (mapped.headSha !== undefined) resolvedSha = mapped.headSha
        else if (pr.state === 'merged') resolvedSha = undefined
      } else {
        pr = undefined
      }
    } else {
      resolvedSha = fallbackHeadSha
      checkError = extractScmApiError(mrRes, input.token)
    }

    let pipelineId: number | undefined
    let pipelineUrl: string | undefined
    let rateLimitedUntil: string | undefined
    let checks: TaskCiCheck[] = checkError !== undefined ? fallbackPollChecks(input.previousChecks) : []
    const pipeQuery =
      resolvedSha !== undefined && resolvedSha.length > 0
        ? `ref=${encodeURIComponent(input.branch)}&sha=${encodeURIComponent(resolvedSha)}&per_page=1`
        : `ref=${encodeURIComponent(input.branch)}&per_page=1`
    let pipeRes: ScmHttpResponse | null = null
    try {
      pipeRes = await request(
        input.account,
        input.token,
        'GET',
        `/projects/${projectId}/pipelines?${pipeQuery}`,
        input.proxyEnv,
      )
    } catch (error) {
      checkError = redactSecrets((error as Error).message, [input.token]).slice(0, 500)
      checks = fallbackPollChecks(input.previousChecks)
    }
    if (pipeRes !== null) {
      const pipeLimit = computeRateLimitUntil(pipeRes.headers, pipeRes.status, nowMs, pipeRes.text)
      if (pipeLimit !== undefined) {
        rateLimitedUntil = pipeLimit
        checkError = extractScmApiError(pipeRes, input.token)
        checks = fallbackPollChecks(input.previousChecks)
      } else if (pipeRes.status >= 200 && pipeRes.status < 300 && Array.isArray(pipeRes.json)) {
        const first = pipeRes.json[0]
        if (typeof first === 'object' && first !== null) {
          const p = first as Record<string, unknown>
          if (typeof p.id === 'number' && Number.isInteger(p.id)) pipelineId = p.id
          pipelineUrl = safeUrl(p.web_url)
          if (
            resolvedSha === undefined &&
            pr?.state !== 'merged' &&
            typeof p.sha === 'string' &&
            p.sha.length > 0
          ) {
            resolvedSha = p.sha
          }
        }
      } else {
        checkError = extractScmApiError(pipeRes, input.token)
        checks = fallbackPollChecks(input.previousChecks)
      }
    }

    let etagPipelineId: number | undefined
    let etagSha: string | undefined
    if (pipelineId !== undefined && rateLimitedUntil === undefined) {
      const canUseEtag =
        input.etag !== undefined &&
        input.etagPipelineId !== undefined &&
        input.etagPipelineId === pipelineId &&
        (input.etagSha === undefined || input.etagSha === resolvedSha)
      const polled = await pollGitLabPipelineJobsPaginated({
        request,
        account: input.account,
        token: input.token,
        projectId,
        pipelineId,
        ...(resolvedSha !== undefined ? { resolvedSha } : {}),
        ...(input.etag !== undefined ? { etag: input.etag } : {}),
        canUseEtag,
        ...(input.previousChecks !== undefined ? { previousChecks: input.previousChecks } : {}),
        ...(input.proxyEnv !== undefined ? { proxyEnv: input.proxyEnv } : {}),
        nowMs,
      })
      checks = polled.checks
      nextEtag = polled.etag
      etagSha = polled.etagSha
      etagPipelineId = polled.etagPipelineId
      if (polled.notModified === true) notModified = true
      if (polled.rateLimitedUntil !== undefined) rateLimitedUntil = polled.rateLimitedUntil
      if (polled.error !== undefined) checkError = polled.error
    } else if (pipelineId === undefined) {
      nextEtag = undefined
    }

    const status: TaskRemoteStatus = {
      provider: 'gitlab',
      host: input.account.host,
      ownerRepo: input.ownerRepo,
      branch: input.branch,
      baseBranch: input.baseBranch,
      ...(resolvedSha !== undefined ? { headSha: resolvedSha } : {}),
      ...(pr !== undefined ? { pr } : {}),
      ci: summarizeChecks(checks, pipelineUrl),
      mergedIntoBase: pr?.state === 'merged',
      syncedAt: nowDate.toISOString(),
      ...(checkError !== undefined ? { error: checkError } : {}),
      ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
    }
    return {
      status,
      ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
      ...(nextEtag !== undefined && etagSha !== undefined ? { etagSha } : {}),
      ...(nextEtag !== undefined && etagPipelineId !== undefined ? { etagPipelineId } : {}),
      ...(notModified ? { notModified: true } : {}),
      ...(rateLimitedUntil !== undefined ? { rateLimitedUntil } : {}),
    }
  }

  async function fetchBranchRemoteStatus(input: GitLabFetchStatusInput): Promise<TaskRemoteStatus> {
    const res = await pollBranchRemoteStatus(input)
    return res.status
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
    fetchFailedCheckLog: input => fetchGitLabFailedJobLog(request, input),
  }
}
