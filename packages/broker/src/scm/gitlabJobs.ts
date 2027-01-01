import type { ScmAccountSummary, TaskCiCheck } from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'
import { DEFAULT_TAIL_RESPONSE_BYTES, type ScmHttpResponse } from './httpClient.js'
import {
  MAX_CI_PAGINATION_PAGES,
  computeRateLimitUntil,
  fallbackPollChecks,
  formatTailLogExcerpt,
  type FailedCheckLogResult,
} from './monitorUtils.js'
import { extractScmApiError, mapScmHttpError, safeUrl } from './providerShared.js'

export interface GitLabRequestOptions {
  responseMode?: 'full' | 'tail'
  maxResponseBytes?: number
  timeoutMs?: number
}

export type GitLabRequestFn = (
  account: ScmAccountSummary,
  token: string,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  proxyEnv?: Readonly<Record<string, string | undefined>>,
  body?: unknown,
  extraHeaders?: Record<string, string>,
  reqOpts?: GitLabRequestOptions,
) => Promise<ScmHttpResponse>

export function mapGitLabJob(raw: Record<string, unknown>, fallbackIdx: number): TaskCiCheck {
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

export async function pollGitLabPipelineJobsPaginated(params: {
  request: GitLabRequestFn
  account: ScmAccountSummary
  token: string
  projectId: string
  pipelineId: number
  resolvedSha?: string
  etag?: string
  canUseEtag: boolean
  previousChecks?: readonly TaskCiCheck[]
  proxyEnv?: Readonly<Record<string, string | undefined>>
  nowMs: number
}): Promise<{
  checks: TaskCiCheck[]
  etag?: string
  etagSha?: string
  etagPipelineId?: number
  notModified?: boolean
  error?: string
  rateLimitedUntil?: string
}> {
  const {
    request,
    account,
    token,
    projectId,
    pipelineId,
    resolvedSha,
    etag,
    canUseEtag,
    previousChecks,
    proxyEnv,
    nowMs,
  } = params
  const baseJobsPath = `/projects/${projectId}/pipelines/${pipelineId}/jobs?per_page=100`
  const collected: TaskCiCheck[] = []
  let nextEtag: string | undefined
  let etagPipelineId: number | undefined
  let etagSha: string | undefined

  for (let page = 1; page <= MAX_CI_PAGINATION_PAGES; page += 1) {
    const path = page === 1 ? baseJobsPath : `${baseJobsPath}&page=${page}`
    let jobsRes: ScmHttpResponse
    try {
      jobsRes = await request(
        account,
        token,
        'GET',
        path,
        proxyEnv,
        undefined,
        page === 1 && canUseEtag && etag !== undefined ? { 'If-None-Match': etag } : undefined,
      )
    } catch (error) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: redactSecrets((error as Error).message, [token]).slice(0, 500),
      }
    }
    const jobLimit = computeRateLimitUntil(jobsRes.headers, jobsRes.status, nowMs, jobsRes.text)
    if (jobLimit !== undefined) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: extractScmApiError(jobsRes, token),
        rateLimitedUntil: jobLimit,
      }
    }
    if (page === 1 && jobsRes.status === 304) {
      const keptEtag = jobsRes.headers.etag ?? etag
      return {
        checks: fallbackPollChecks(previousChecks),
        ...(keptEtag !== undefined ? { etag: keptEtag, etagPipelineId: pipelineId } : {}),
        ...(keptEtag !== undefined && resolvedSha !== undefined ? { etagSha: resolvedSha } : {}),
        notModified: true,
      }
    }
    if (jobsRes.status < 200 || jobsRes.status >= 300 || !Array.isArray(jobsRes.json)) {
      return {
        checks: fallbackPollChecks(previousChecks),
        error: extractScmApiError(jobsRes, token),
      }
    }
    if (page === 1) {
      nextEtag = jobsRes.headers.etag
      if (nextEtag !== undefined) {
        etagPipelineId = pipelineId
        etagSha = resolvedSha
      }
    } else {
      nextEtag = undefined
      etagPipelineId = undefined
      etagSha = undefined
    }
    for (let idx = 0; idx < jobsRes.json.length; idx += 1) {
      const item = jobsRes.json[idx]
      if (typeof item !== 'object' || item === null) continue
      collected.push(mapGitLabJob(item as Record<string, unknown>, collected.length))
    }
    const hasNextHeader = 'x-next-page' in jobsRes.headers
    const nextPageNum = Number.parseInt(jobsRes.headers['x-next-page'] ?? '', 10)
    const hasMore = hasNextHeader
      ? Number.isInteger(nextPageNum) && nextPageNum > page
      : jobsRes.json.length >= 100
    if (!hasMore) break
  }

  return {
    checks: collected,
    ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
    ...(nextEtag !== undefined && etagSha !== undefined ? { etagSha } : {}),
    ...(nextEtag !== undefined && etagPipelineId !== undefined ? { etagPipelineId } : {}),
  }
}

export async function fetchGitLabFailedJobLog(
  request: GitLabRequestFn,
  input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    checkId: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  },
): Promise<FailedCheckLogResult> {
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
    { responseMode: 'tail', maxResponseBytes: DEFAULT_TAIL_RESPONSE_BYTES },
  ).catch(() => null)
  if (traceRes !== null && traceRes.status >= 200 && traceRes.status < 300) {
    const formatted = formatTailLogExcerpt(traceRes.text, [input.token])
    const hasLog = formatted.excerpt.length > 0
    return {
      name,
      excerpt: hasLog ? formatted.excerpt : '该 Job 日志为空。',
      truncated: formatted.truncated || traceRes.truncated === true,
      hasLog,
      ...(url !== undefined ? { url } : {}),
    }
  }
  if (traceRes !== null && traceRes.status >= 400) {
    throw mapScmHttpError('GitLab', '项目', traceRes, input.token, '读取 GitLab Job 日志失败')
  }
  return {
    name,
    excerpt: '暂未获取到该 Job 的失败日志，请打开链接查看详情。',
    truncated: false,
    hasLog: false,
    ...(url !== undefined ? { url } : {}),
  }
}
