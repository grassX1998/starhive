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
import type { AutoMergeAttemptResult, MergePrResult } from './github.js'

import { ScmError } from './errors.js'
import { scmHttpRequest, type ScmHttpClient, type ScmHttpResponse } from './httpClient.js'
import {
  computeRateLimitUntil,
  fallbackPollChecks,
  formatTailLogExcerpt,
  normalizeIsoUtcTimestamp,
  type FailedCheckLogResult,
  type ScmPollResult,
} from './monitorUtils.js'
import { redactSecrets } from './redact.js'

export interface GitLabCreateMrInput {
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

export interface GitLabFetchStatusInput {
  account: ScmAccountSummary
  token: string
  ownerRepo: string
  branch: string
  baseBranch: string
  headSha?: string
  now?: Date
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface GitLabPollStatusInput extends GitLabFetchStatusInput {
  etag?: string
  previousChecks?: readonly TaskCiCheck[]
  previousPr?: TaskPrInfo
}

export interface GitLabAdapter {
  testAccount(input: {
    account: ScmAccountSummary
    token: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<ScmAccountTestResponse>
  createPr(input: GitLabCreateMrInput): Promise<{ pr: TaskPrInfo; headSha?: string }>
  fetchBranchRemoteStatus(input: GitLabFetchStatusInput): Promise<TaskRemoteStatus>
  pollBranchRemoteStatus(input: GitLabPollStatusInput): Promise<ScmPollResult>
  enableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    headSha?: string
    mergeMethod: TaskMergeMethod
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<AutoMergeAttemptResult>
  disableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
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

function extractGitLabError(res: ScmHttpResponse, token: string): string {
  const json = typeof res.json === 'object' && res.json !== null ? (res.json as Record<string, unknown>) : null
  const raw =
    typeof json?.message === 'string'
      ? json.message
      : Array.isArray(json?.message)
        ? json.message.map(String).join('; ')
        : typeof json?.error === 'string'
          ? json.error
          : res.text.trim() || `HTTP ${res.status}`
  return redactSecrets(raw, [token]).slice(0, 500)
}

function mapGitLabError(res: ScmHttpResponse, token: string, fallback: string): ScmError {
  const detail = extractGitLabError(res, token)
  if (res.status === 401 || res.status === 403) {
    return new ScmError('UNAUTHORIZED', `GitLab 鉴权或权限不足：${detail || fallback}`)
  }
  if (res.status === 404) {
    return new ScmError('NOT_FOUND', `GitLab 项目或资源不存在：${detail || fallback}`)
  }
  if (res.status === 409 || res.status === 422) {
    return new ScmError('CONFLICT', `GitLab 请求冲突或校验失败：${detail || fallback}`)
  }
  if (res.status === 429 || res.status >= 500) {
    return new ScmError('SERVICE_UNAVAILABLE', `GitLab 服务暂时不可用：${detail || fallback}`)
  }
  return new ScmError('BAD_REQUEST', `${fallback}：${detail}`)
}

function mapGitLabMergeState(raw: Record<string, unknown>): {
  mergeable?: boolean
  hasConflicts?: boolean
  mergeState?: TaskPrMergeState
} {
  let mergeable: boolean | undefined
  let mergeState: TaskPrMergeState | undefined
  const detailed = typeof raw.detailed_merge_status === 'string' ? raw.detailed_merge_status : undefined
  const simple = typeof raw.merge_status === 'string' ? raw.merge_status : undefined
  if (detailed !== undefined) {
    mergeable = detailed === 'mergeable'
    if (detailed === 'mergeable') mergeState = 'clean'
    else if (detailed === 'conflict') mergeState = 'dirty'
    else if (detailed === 'ci_still_running' || detailed === 'ci_must_pass') mergeState = 'unstable'
    else if (detailed === 'need_rebase') mergeState = 'behind'
    else if (detailed === 'checking' || detailed === 'unchecked') mergeState = 'unknown'
    else mergeState = 'blocked'
  } else if (simple !== undefined && simple !== 'unchecked') {
    mergeable = simple === 'can_be_merged'
    mergeState = simple === 'can_be_merged' ? 'clean' : 'unknown'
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

function mapGitLabMr(raw: Record<string, unknown>, fallbackHost: string): { pr: TaskPrInfo; headSha?: string } {
  const number = typeof raw.iid === 'number' && Number.isInteger(raw.iid) && raw.iid > 0 ? raw.iid : 1
  const url = safeUrl(raw.web_url) ?? `https://${fallbackHost}`
  const mergedAt = normalizeIsoUtcTimestamp(raw.merged_at)
  const updatedAt = normalizeIsoUtcTimestamp(raw.updated_at)
  const state =
    raw.state === 'merged' || mergedAt !== undefined
      ? 'merged'
      : raw.state === 'opened'
        ? 'open'
        : 'closed'
  const headSha = typeof raw.sha === 'string' && raw.sha.length > 0 ? raw.sha.slice(0, 64) : undefined
  const mergeInfo = mapGitLabMergeState(raw)
  const autoMergeEnabled =
    raw.auto_merge === true || raw.merge_when_pipeline_succeeds === true
      ? true
      : raw.auto_merge === false || raw.merge_when_pipeline_succeeds === false
        ? false
        : undefined
  const pr: TaskPrInfo = {
    number,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 512) : '',
    url,
    state,
    draft: raw.draft === true || raw.work_in_progress === true,
    ...mergeInfo,
    ...(autoMergeEnabled !== undefined ? { autoMergeEnabled } : {}),
    ...(mergedAt !== undefined ? { mergedAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
  return { pr, ...(headSha !== undefined ? { headSha } : {}) }
}

function mapGitLabJob(raw: Record<string, unknown>, fallbackIdx: number): TaskCiCheck {
  const id = String(raw.id ?? raw.name ?? fallbackIdx).slice(0, 128)
  const name = typeof raw.name === 'string' && raw.name.length > 0 ? raw.name.slice(0, 256) : 'job'
  const rawStatus = typeof raw.status === 'string' ? raw.status : ''
  let status: TaskCiCheck['status'] = 'queued'
  let conclusion: TaskCiCheck['conclusion']
  switch (rawStatus) {
    case 'running':
      status = 'in_progress'
      break
    case 'success':
      status = 'completed'
      conclusion = 'success'
      break
    case 'failed':
      status = 'completed'
      conclusion = 'failure'
      break
    case 'canceled':
    case 'canceling':
      status = 'completed'
      conclusion = 'cancelled'
      break
    case 'skipped':
      status = 'completed'
      conclusion = 'skipped'
      break
    case 'manual':
      status = 'completed'
      conclusion = 'neutral'
      break
    default:
      status = 'queued'
      break
  }
  const url = safeUrl(raw.web_url)
  const durationSec =
    typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration >= 0
      ? Math.round(raw.duration)
      : undefined
  return {
    id,
    name,
    status,
    ...(conclusion !== undefined ? { conclusion } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(durationSec !== undefined ? { durationSec } : {}),
  }
}

function summarizeJobs(checks: TaskCiCheck[], url?: string): TaskCiSummary {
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

export function createGitLabAdapter(httpClient: ScmHttpClient = scmHttpRequest): GitLabAdapter {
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
          'PRIVATE-TOKEN': token,
          Accept: 'application/json',
          'User-Agent': 'Starhive-SCM/1.0',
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
      return {
        ok: false,
        latencyMs,
        error: extractGitLabError(res, input.token),
      }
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
      throw mapGitLabError(res, input.token, '创建 GitLab Merge Request 失败')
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
    if (res.status >= 200 && res.status < 300) {
      return { ok: true, mode: 'native' }
    }
    const detail = extractGitLabError(res, input.token)
    return {
      ok: false,
      fallbackAllowed: res.status === 405 || res.status === 406 || res.status === 422,
      reason: detail,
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
    return { ok: false, reason: extractGitLabError(res, input.token) }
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
    )
    if (res.status >= 200 && res.status < 300 && typeof res.json === 'object' && res.json !== null) {
      const json = res.json as Record<string, unknown>
      return {
        merged: json.state === 'merged' || res.status === 200,
        ...(typeof json.merge_commit_sha === 'string' ? { sha: json.merge_commit_sha } : {}),
      }
    }
    throw mapGitLabError(res, input.token, '合并 GitLab Merge Request 失败')
  }

  async function pollBranchRemoteStatus(input: GitLabPollStatusInput): Promise<ScmPollResult> {
    const nowDate = input.now ?? new Date()
    const nowMs = nowDate.getTime()
    const projectId = encodeURIComponent(input.ownerRepo)
    let pr: TaskPrInfo | undefined = input.previousPr
    let resolvedSha = input.headSha
    let nextEtag = input.etag
    let notModified = false

    const mrRes = await request(
      input.account,
      input.token,
      'GET',
      `/projects/${projectId}/merge_requests?source_branch=${encodeURIComponent(input.branch)}&state=all&order_by=updated_at&sort=desc&per_page=10`,
      input.proxyEnv,
    )
    const mrRateLimit = computeRateLimitUntil(mrRes.headers, mrRes.status, nowMs)
    if (mrRateLimit !== undefined) {
      return {
        status: {
          provider: 'gitlab',
          host: input.account.host,
          ownerRepo: input.ownerRepo,
          branch: input.branch,
          baseBranch: input.baseBranch,
          ...(resolvedSha !== undefined ? { headSha: resolvedSha } : {}),
          ...(pr !== undefined ? { pr } : {}),
          ci: summarizeJobs(fallbackPollChecks(input.previousChecks), pr?.url),
          mergedIntoBase: pr?.state === 'merged',
          syncedAt: nowDate.toISOString(),
          rateLimitedUntil: mrRateLimit,
          error: extractGitLabError(mrRes, input.token),
        },
        ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
        rateLimitedUntil: mrRateLimit,
      }
    }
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
      } else {
        pr = undefined
      }
    }

    let pipelineId: number | undefined
    let pipelineUrl: string | undefined
    const pipeQuery =
      resolvedSha !== undefined && resolvedSha.length > 0
        ? `ref=${encodeURIComponent(input.branch)}&sha=${encodeURIComponent(resolvedSha)}&per_page=1`
        : `ref=${encodeURIComponent(input.branch)}&per_page=1`
    const pipeRes = await request(
      input.account,
      input.token,
      'GET',
      `/projects/${projectId}/pipelines?${pipeQuery}`,
      input.proxyEnv,
    ).catch(() => null)
    if (pipeRes !== null && pipeRes.status >= 200 && pipeRes.status < 300 && Array.isArray(pipeRes.json)) {
      const first = pipeRes.json[0]
      if (typeof first === 'object' && first !== null) {
        const p = first as Record<string, unknown>
        if (typeof p.id === 'number' && Number.isInteger(p.id)) pipelineId = p.id
        pipelineUrl = safeUrl(p.web_url)
        if (resolvedSha === undefined && typeof p.sha === 'string' && p.sha.length > 0) {
          resolvedSha = p.sha
        }
      }
    }

    let checks: TaskCiCheck[] = []
    let rateLimitedUntil: string | undefined
    let checkError: string | undefined
    if (pipelineId !== undefined) {
      const jobsRes = await request(
        input.account,
        input.token,
        'GET',
        `/projects/${projectId}/pipelines/${pipelineId}/jobs?per_page=100`,
        input.proxyEnv,
        undefined,
        input.etag !== undefined ? { 'If-None-Match': input.etag } : undefined,
      ).catch(() => null)
      if (jobsRes !== null) {
        const jobLimit = computeRateLimitUntil(jobsRes.headers, jobsRes.status, nowMs)
        if (jobLimit !== undefined) {
          rateLimitedUntil = jobLimit
          checkError = extractGitLabError(jobsRes, input.token)
          checks = fallbackPollChecks(input.previousChecks)
        } else if (jobsRes.status === 304) {
          notModified = true
          checks = fallbackPollChecks(input.previousChecks)
          nextEtag = jobsRes.headers.etag ?? input.etag
        } else if (jobsRes.status >= 200 && jobsRes.status < 300 && Array.isArray(jobsRes.json)) {
          nextEtag = jobsRes.headers.etag
          for (let idx = 0; idx < jobsRes.json.length && checks.length < 100; idx += 1) {
            const item = jobsRes.json[idx]
            if (typeof item !== 'object' || item === null) continue
            checks.push(mapGitLabJob(item as Record<string, unknown>, idx))
          }
        }
      }
    }

    const status: TaskRemoteStatus = {
      provider: 'gitlab',
      host: input.account.host,
      ownerRepo: input.ownerRepo,
      branch: input.branch,
      baseBranch: input.baseBranch,
      ...(resolvedSha !== undefined ? { headSha: resolvedSha } : {}),
      ...(pr !== undefined ? { pr } : {}),
      ci: summarizeJobs(checks, pipelineUrl),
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

  async function fetchBranchRemoteStatus(input: GitLabFetchStatusInput): Promise<TaskRemoteStatus> {
    const res = await pollBranchRemoteStatus(input)
    return res.status
  }

  async function fetchFailedCheckLog(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    checkId: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<FailedCheckLogResult> {
    const projectId = encodeURIComponent(input.ownerRepo)
    const encodedJob = encodeURIComponent(input.checkId)
    const jobRes = await request(
      input.account,
      input.token,
      'GET',
      `/projects/${projectId}/jobs/${encodedJob}`,
      input.proxyEnv,
    ).catch(() => null)
    let name = `Job #${input.checkId}`
    let url: string | undefined
    if (
      jobRes !== null &&
      jobRes.status >= 200 &&
      jobRes.status < 300 &&
      typeof jobRes.json === 'object' &&
      jobRes.json !== null
    ) {
      const json = jobRes.json as Record<string, unknown>
      if (typeof json.name === 'string' && json.name.length > 0) name = json.name.slice(0, 256)
      url = safeUrl(json.web_url)
    }

    const traceRes = await request(
      input.account,
      input.token,
      'GET',
      `/projects/${projectId}/jobs/${encodedJob}/trace`,
      input.proxyEnv,
      undefined,
      { Accept: 'text/plain' },
    ).catch(() => null)
    if (traceRes !== null && traceRes.status >= 200 && traceRes.status < 300) {
      const formatted = formatTailLogExcerpt(traceRes.text, [input.token])
      return {
        name,
        excerpt: formatted.excerpt.length > 0 ? formatted.excerpt : '该 Job 日志为空。',
        truncated: formatted.truncated,
        ...(url !== undefined ? { url } : {}),
      }
    }
    if (traceRes !== null && traceRes.status >= 400) {
      throw mapGitLabError(traceRes, input.token, '读取 GitLab Job 日志失败')
    }
    return {
      name,
      excerpt: '暂未获取到该 Job 的失败日志，请打开链接查看详情。',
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
