import type { ScmAccountSummary, TaskCiCheck } from '@starhive/protocol'

import type { ScmHttpResponse } from './httpClient.js'
import { formatTailLogExcerpt, type FailedCheckLogResult } from './monitorUtils.js'
import { mapScmHttpError, safeUrl } from './providerShared.js'

export type GitHubRequestFn = (
  account: ScmAccountSummary,
  token: string,
  method: 'GET' | 'POST' | 'PUT',
  path: string,
  proxyEnv?: Readonly<Record<string, string | undefined>>,
  body?: unknown,
  extraHeaders?: Record<string, string>,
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
    if (checks.length >= 100) break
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
        if (checks.length >= 100) break
      }
    } else {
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
    if (checks.length >= 100) break
  }
  return { checks, ...(ciUrl !== undefined ? { ciUrl } : {}) }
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
    throw mapScmHttpError('GitHub', '仓库', runRes, input.token, '读取 GitHub 检查日志失败')
  }
  return {
    name,
    excerpt: '该检查暂未提供可下载的文本日志，请打开链接查看详情。',
    truncated: false,
    ...(url !== undefined ? { url } : {}),
  }
}
