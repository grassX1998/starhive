import type { ScmAccountSummary, TaskCiCheck } from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'
import { DEFAULT_TAIL_RESPONSE_BYTES, type ScmHttpResponse } from './httpClient.js'
import {
  MAX_CI_PAGINATION_PAGES,
  computeRateLimitUntil,
  fallbackPollChecks,
  formatTailLogExcerpt,
  parseNextPageFromLinkHeader,
  type FailedCheckLogResult,
} from './monitorUtils.js'
import { extractScmApiError, mapScmHttpError, safeUrl } from './providerShared.js'

export interface GitHubRequestOptions {
  responseMode?: 'full' | 'tail'
  maxResponseBytes?: number
  timeoutMs?: number
}

export type GitHubRequestFn = (
  account: ScmAccountSummary,
  token: string,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  proxyEnv?: Readonly<Record<string, string | undefined>>,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  reqOpts?: GitHubRequestOptions,
) => Promise<ScmHttpResponse>

export function encodeOwnerRepo(ownerRepo: string): string {
  return ownerRepo
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/')
}

export function mapGitHubCheckConclusion(raw: unknown): TaskCiCheck['conclusion'] {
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

export function mapGitHubCheckStatus(raw: unknown): TaskCiCheck['status'] {
  if (raw === 'in_progress') return 'in_progress'
  if (raw === 'completed') return 'completed'
  return 'queued'
}

export function computeDurationSec(startedAt: unknown, completedAt: unknown): number | undefined {
  if (typeof startedAt !== 'string' || typeof completedAt !== 'string') return undefined
  const s = Date.parse(startedAt)
  const e = Date.parse(completedAt)
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return undefined
  return Math.round((e - s) / 1000)
}

export function parseGitHubCheckRuns(rawList: unknown): TaskCiCheck[] {
  const checks: TaskCiCheck[] = []
  if (!Array.isArray(rawList)) return checks
  for (const rawItem of rawList) {
    if (typeof rawItem !== 'object' || rawItem === null) continue
    const item = rawItem as Record<string, unknown>
    const id = String(item.id ?? item.name ?? checks.length)
    const name =
      typeof item.name === 'string' && item.name.length > 0 ? item.name.slice(0, 256) : 'check'
    const status = mapGitHubCheckStatus(item.status)
    const conclusion = status === 'completed' ? mapGitHubCheckConclusion(item.conclusion) : undefined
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
    if (checks.length >= MAX_CI_PAGINATION_PAGES * 100) break
  }
  return checks
}

/** Fine-grained PAT 仅授予 Actions: Read-only 而未开 Checks: Read-only 时的降级轮询。 */
export async function pollGitHubActionsFallbackChecks(
  request: GitHubRequestFn,
  account: ScmAccountSummary,
  token: string,
  repoPath: string,
  headSha: string,
  proxyEnv?: Readonly<Record<string, string | undefined>>,
  nowMs = Date.now(),
): Promise<{
  checks: TaskCiCheck[]
  ciUrl?: string
  error?: string
  rateLimitedUntil?: string
}> {
  let runsRes: ScmHttpResponse
  try {
    runsRes = await request(
      account,
      token,
      'GET',
      `/repos/${repoPath}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=10`,
      proxyEnv,
    )
  } catch (error) {
    return {
      checks: [],
      error: redactSecrets((error as Error).message, [token]).slice(0, 500),
    }
  }
  const runsLimit = computeRateLimitUntil(runsRes.headers, runsRes.status, nowMs, runsRes.text)
  if (runsLimit !== undefined) {
    return {
      checks: [],
      error: extractScmApiError(runsRes, token),
      rateLimitedUntil: runsLimit,
    }
  }
  if (
    runsRes.status < 200 ||
    runsRes.status >= 300 ||
    typeof runsRes.json !== 'object' ||
    runsRes.json === null
  ) {
    return { checks: [], error: extractScmApiError(runsRes, token) }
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
      item.workflow_id !== undefined
        ? String(item.workflow_id)
        : `run:${String(item.id ?? selectedRuns.length)}`
    if (seenWorkflows.has(wfKey)) continue
    seenWorkflows.add(wfKey)
    selectedRuns.push(item)
    if (selectedRuns.length >= 5) break
  }

  const ciUrl = safeUrl(selectedRuns[0]?.html_url)
  const checks: TaskCiCheck[] = []
  const maxChecks = MAX_CI_PAGINATION_PAGES * 100
  for (const wfRun of selectedRuns) {
    const runId = wfRun.id
    if (typeof runId !== 'number' && typeof runId !== 'string') continue
    let addedJobs = false
    for (let page = 1; page <= MAX_CI_PAGINATION_PAGES; page += 1) {
      const pageSuffix = page === 1 ? '' : `&page=${page}`
      let jobsRes: ScmHttpResponse
      try {
        jobsRes = await request(
          account,
          token,
          'GET',
          `/repos/${repoPath}/actions/runs/${encodeURIComponent(String(runId))}/jobs?per_page=100${pageSuffix}`,
          proxyEnv,
        )
      } catch (error) {
        return {
          checks: [],
          ...(ciUrl !== undefined ? { ciUrl } : {}),
          error: redactSecrets((error as Error).message, [token]).slice(0, 500),
        }
      }
      const jobsLimit = computeRateLimitUntil(jobsRes.headers, jobsRes.status, nowMs, jobsRes.text)
      if (jobsLimit !== undefined) {
        return {
          checks: [],
          ...(ciUrl !== undefined ? { ciUrl } : {}),
          error: extractScmApiError(jobsRes, token),
          rateLimitedUntil: jobsLimit,
        }
      }
      if (
        jobsRes.status < 200 ||
        jobsRes.status >= 300 ||
        typeof jobsRes.json !== 'object' ||
        jobsRes.json === null
      ) {
        if (page === 1) break
        return {
          checks: [],
          ...(ciUrl !== undefined ? { ciUrl } : {}),
          error: extractScmApiError(jobsRes, token),
        }
      }
      const jsonObj = jobsRes.json as Record<string, unknown>
      const jobsList = jsonObj.jobs
      if (!Array.isArray(jobsList) || jobsList.length === 0) break
      addedJobs = true
      for (const rawJob of jobsList) {
        if (typeof rawJob !== 'object' || rawJob === null) continue
        const job = rawJob as Record<string, unknown>
        const status = mapGitHubCheckStatus(job.status)
        const conclusion =
          status === 'completed' ? mapGitHubCheckConclusion(job.conclusion) : undefined
        const url = safeUrl(job.html_url)
        const durationSec = computeDurationSec(job.started_at, job.completed_at)
        checks.push({
          id: String(job.id ?? job.name ?? checks.length).slice(0, 128),
          name:
            typeof job.name === 'string' && job.name.length > 0 ? job.name.slice(0, 256) : 'job',
          status,
          ...(conclusion !== undefined ? { conclusion } : {}),
          ...(url !== undefined ? { url } : {}),
          ...(durationSec !== undefined ? { durationSec } : {}),
        })
        if (checks.length >= maxChecks) break
      }
      if (checks.length >= maxChecks) break
      const nextFromLink = parseNextPageFromLinkHeader(jobsRes.headers.link)
      const totalCount = typeof jsonObj.total_count === 'number' ? jsonObj.total_count : 0
      const hasMore =
        nextFromLink !== null || (jobsList.length >= 100 && totalCount > page * 100)
      if (!hasMore) break
    }
    if (!addedJobs) {
      const status = mapGitHubCheckStatus(wfRun.status)
      const conclusion =
        status === 'completed' ? mapGitHubCheckConclusion(wfRun.conclusion) : undefined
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
    if (checks.length >= maxChecks) break
  }
  return { checks, ...(ciUrl !== undefined ? { ciUrl } : {}) }
}

/** 分页拉取 GitHub commit check-runs；保留错误与旧 checks，避免 API 异常被当成 ci=none。 */
export async function pollGitHubCheckRunsPaginated(params: {
  request: GitHubRequestFn
  account: ScmAccountSummary
  token: string
  repoPath: string
  resolvedSha: string
  etag?: string
  canUseEtag: boolean
  previousChecks?: readonly TaskCiCheck[]
  proxyEnv?: Readonly<Record<string, string | undefined>>
  nowMs: number
}): Promise<{
  checks: TaskCiCheck[]
  etag?: string
  notModified?: boolean
  error?: string
  rateLimitedUntil?: string
  fallbackCiUrl?: string
}> {
  const {
    request,
    account,
    token,
    repoPath,
    resolvedSha,
    etag,
    canUseEtag,
    previousChecks,
    proxyEnv,
    nowMs,
  } = params
  const basePath = `/repos/${repoPath}/commits/${encodeURIComponent(resolvedSha)}/check-runs?per_page=100`
  let firstRes: ScmHttpResponse
  try {
    firstRes = await request(
      account,
      token,
      'GET',
      basePath,
      proxyEnv,
      undefined,
      canUseEtag && etag !== undefined ? { 'If-None-Match': etag } : undefined,
    )
  } catch (error) {
    return {
      checks: fallbackPollChecks(previousChecks),
      ...(canUseEtag && etag !== undefined ? { etag } : {}),
      error: redactSecrets((error as Error).message, [token]).slice(0, 500),
    }
  }

  const runsRateLimit = computeRateLimitUntil(firstRes.headers, firstRes.status, nowMs, firstRes.text)
  if (runsRateLimit !== undefined) {
    return {
      checks: fallbackPollChecks(previousChecks),
      ...(canUseEtag && etag !== undefined ? { etag } : {}),
      error: extractScmApiError(firstRes, token),
      rateLimitedUntil: runsRateLimit,
    }
  }
  if (firstRes.status === 304) {
    const keptEtag = firstRes.headers.etag ?? etag
    return {
      checks: fallbackPollChecks(previousChecks),
      ...(keptEtag !== undefined ? { etag: keptEtag } : {}),
      notModified: true,
    }
  }
  if (firstRes.status === 403 || firstRes.status === 404) {
    const actionsResult = await pollGitHubActionsFallbackChecks(
      request,
      account,
      token,
      repoPath,
      resolvedSha,
      proxyEnv,
      nowMs,
    )
    if (actionsResult.error !== undefined) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: actionsResult.error,
        ...(actionsResult.rateLimitedUntil !== undefined
          ? { rateLimitedUntil: actionsResult.rateLimitedUntil }
          : {}),
        ...(actionsResult.ciUrl !== undefined ? { fallbackCiUrl: actionsResult.ciUrl } : {}),
      }
    }
    return {
      checks: actionsResult.checks,
      ...(actionsResult.ciUrl !== undefined ? { fallbackCiUrl: actionsResult.ciUrl } : {}),
    }
  }
  if (
    firstRes.status < 200 ||
    firstRes.status >= 300 ||
    typeof firstRes.json !== 'object' ||
    firstRes.json === null
  ) {
    return {
      checks: fallbackPollChecks(previousChecks),
      error: extractScmApiError(firstRes, token),
    }
  }

  const firstObj = firstRes.json as Record<string, unknown>
  const allChecks = parseGitHubCheckRuns(firstObj.check_runs)
  let nextEtag = firstRes.headers.etag
  let pageCount = 1

  let nextPage = parseNextPageFromLinkHeader(firstRes.headers.link)
  const firstTotal = typeof firstObj.total_count === 'number' ? firstObj.total_count : 0
  if (nextPage === null && allChecks.length >= 100 && firstTotal > allChecks.length) {
    nextPage = 2
  }

  while (nextPage !== null && pageCount < MAX_CI_PAGINATION_PAGES) {
    let pageRes: ScmHttpResponse
    try {
      pageRes = await request(account, token, 'GET', `${basePath}&page=${nextPage}`, proxyEnv)
    } catch (error) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: redactSecrets((error as Error).message, [token]).slice(0, 500),
      }
    }
    const pageLimit = computeRateLimitUntil(pageRes.headers, pageRes.status, nowMs, pageRes.text)
    if (pageLimit !== undefined) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: extractScmApiError(pageRes, token),
        rateLimitedUntil: pageLimit,
      }
    }
    if (
      pageRes.status < 200 ||
      pageRes.status >= 300 ||
      typeof pageRes.json !== 'object' ||
      pageRes.json === null
    ) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: extractScmApiError(pageRes, token),
      }
    }
    pageCount += 1
    nextEtag = undefined
    const pageObj = pageRes.json as Record<string, unknown>
    const pageChecks = parseGitHubCheckRuns(pageObj.check_runs)
    if (pageChecks.length === 0) break
    allChecks.push(...pageChecks)
    const linkNext = parseNextPageFromLinkHeader(pageRes.headers.link)
    const pageTotal = typeof pageObj.total_count === 'number' ? pageObj.total_count : firstTotal
    if (linkNext !== null && linkNext > nextPage) {
      nextPage = linkNext
    } else if (pageChecks.length >= 100 && pageTotal > allChecks.length) {
      nextPage += 1
    } else {
      nextPage = null
    }
  }

  return {
    checks: allChecks,
    ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
  }
}

/** 读取 GitHub Check Run 或 Actions Job 失败日志摘要。 */
export async function fetchGitHubFailedCheckLog(
  request: GitHubRequestFn,
  input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    checkId: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  },
): Promise<FailedCheckLogResult> {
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
    { responseMode: 'tail', maxResponseBytes: DEFAULT_TAIL_RESPONSE_BYTES },
  ).catch(() => null)
  if (logRes !== null && logRes.status >= 200 && logRes.status < 300 && logRes.text.trim().length > 0) {
    const formatted = formatTailLogExcerpt(logRes.text, [input.token])
    return {
      name,
      excerpt: formatted.excerpt,
      truncated: formatted.truncated || logRes.truncated === true,
      hasLog: true,
      ...(url !== undefined ? { url } : {}),
    }
  }

  if (outputText.trim().length > 0) {
    const formatted = formatTailLogExcerpt(outputText, [input.token])
    return {
      name,
      excerpt: formatted.excerpt,
      truncated: formatted.truncated,
      hasLog: true,
      ...(url !== undefined ? { url } : {}),
    }
  }

  if (!metadataResolved && runRes !== null && runRes.status >= 400) {
    throw mapScmHttpError('GitHub', '仓库', runRes, input.token, '读取 GitHub 检查日志失败')
  }
  return {
    name,
    excerpt: '该检查暂未提供可下载的文本日志，请打开链接查看详情。',
    truncated: false,
    hasLog: false,
    ...(url !== undefined ? { url } : {}),
  }
}
