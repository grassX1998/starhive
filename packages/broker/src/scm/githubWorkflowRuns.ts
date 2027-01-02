import { DEFAULT_TAIL_RESPONSE_BYTES, scmHttpRequest, type ScmHttpClient, type ScmHttpResponse } from './httpClient.js'
import { encodeOwnerRepo } from './githubChecks.js'
import type { GitHubIssueTarget } from './githubIssues.js'
import { computeRateLimitUntil, formatTailLogExcerpt, normalizeIsoUtcTimestamp } from './monitorUtils.js'
import { extractScmApiError, mapScmHttpError, safeUrl, trimBaseUrl } from './providerShared.js'

export interface GitHubWorkflowRunItem {
  id: number
  runNumber: number
  runAttempt: number
  workflowId?: number
  workflowName: string
  workflowPath?: string
  headBranch: string
  headSha: string
  event: string
  status: string
  conclusion: string
  actor: string
  headCommitMessage?: string
  createdAt?: string
  updatedAt?: string
  runStartedAt?: string
  htmlUrl?: string
}

export interface GitHubWorkflowRunsListResult {
  notModified: boolean
  etag?: string
  rateLimitedUntil?: string
  runs: GitHubWorkflowRunItem[]
}

export interface GitHubWorkflowRunJob {
  id: number
  name: string
  status: string
  conclusion?: string
  runnerName?: string
  startedAt?: string
  completedAt?: string
  stepsCount: number
  executedStepsCount: number
  failedSteps: string[]
  htmlUrl?: string
}

export interface GitHubWorkflowJobLogTail {
  jobId: number
  jobName?: string
  excerpt: string
  truncated: boolean
  hasLog: boolean
}

export interface GitHubWorkflowRerunResult {
  ok: boolean
  status: number
  permissionDenied?: boolean
  rateLimitedUntil?: string
  error?: string
}

export type WorkflowFailureClass = 'transient_infra' | 'code_regression'

export interface WorkflowFailureClassification {
  failureClass: WorkflowFailureClass
  reason: string
}

const ABNORMAL_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'startup_failure',
  'action_required',
])

const FAILED_STEP_CONCLUSIONS = new Set([
  'failure',
  'timed_out',
  'startup_failure',
  'action_required',
])

const CODE_REGRESSION_LOG_RE =
  /(?:\berror\s+TS\d+\b|\bAssertionError\b|\bSyntaxError\b|\bTypeError\b|\bReferenceError\b|\bERR_TEST_FAILURE\b|\bFAIL\s+\S+|\bFailed\s+tests?\b|\bELIFECYCLE\b|\bESLint\b[^\n]{0,80}\berror\b|compilation\s+failed|cannot\s+find\s+module|property\s+'[^']+'\s+does\s+not\s+exist|expected\s+.+\s+to\s+(?:be|equal|match|contain))/i

const TRANSIENT_INFRA_LOG_RE =
  /(?:lost\s+communication\s+with\s+the\s+server|runner\s+has\s+received\s+a\s+shutdown\s+signal|\bECONNRESET\b|\bETIMEDOUT\b|\bEAI_AGAIN\b|\bENOTFOUND\b|\bECONNREFUSED\b|socket\s+hang\s+up|TLS\s+handshake\s+timeout|Could\s+not\s+resolve\s+host|\b502\s+Bad\s+Gateway\b|\b503\s+Service\s+Unavailable\b|\b504\s+Gateway\s+Timeout\b|\bHTTP\s+50[0234](?::[^\n(]{1,120})?\s+\(https:\/\/(?:api|uploads)\.github\.com\/|secondary\s+rate\s+limit|API\s+rate\s+limit\s+exceeded|fetch\s+failed|The\s+job\s+was\s+not\s+acquired\s+by\s+Runner)/i

function githubActionsHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Starhive-SCM/1.0',
    ...(extra ?? {}),
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function strOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function positiveIntOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

async function requestGitHubActions(
  httpClient: ScmHttpClient,
  target: GitHubIssueTarget,
  req: {
    method: 'GET' | 'POST'
    path: string
    headers?: Record<string, string>
    responseMode?: 'full' | 'tail'
    maxResponseBytes?: number
  },
): Promise<ScmHttpResponse> {
  const base = trimBaseUrl(target.apiBaseUrl)
  return httpClient({
    method: req.method,
    url: `${base}${req.path}`,
    headers: githubActionsHeaders(target.token, req.headers),
    ...(req.responseMode !== undefined ? { responseMode: req.responseMode } : {}),
    ...(req.maxResponseBytes !== undefined ? { maxResponseBytes: req.maxResponseBytes } : {}),
    ...(target.proxyMode !== undefined ? { proxyMode: target.proxyMode } : {}),
    ...(target.proxyEnv !== undefined ? { proxyEnv: target.proxyEnv } : {}),
  })
}

function projectWorkflowRun(raw: unknown): GitHubWorkflowRunItem | null {
  const obj = asRecord(raw)
  if (obj === null) return null
  const id = positiveIntOrNull(obj.id)
  if (id === null) return null
  const runNumber = positiveIntOrNull(obj.run_number) ?? id
  const runAttempt = positiveIntOrNull(obj.run_attempt) ?? 1
  const workflowId = positiveIntOrNull(obj.workflow_id)
  const workflowName = strOrEmpty(obj.name).trim() || `Workflow #${String(workflowId ?? id)}`
  const workflowPath = strOrEmpty(obj.path).trim()
  const headBranch = strOrEmpty(obj.head_branch).trim()
  const headSha = strOrEmpty(obj.head_sha).trim()
  const event = strOrEmpty(obj.event).trim()
  const status = strOrEmpty(obj.status).trim()
  const conclusion = strOrEmpty(obj.conclusion).trim()
  const actorObj = asRecord(obj.triggering_actor) ?? asRecord(obj.actor)
  const actor = strOrEmpty(actorObj?.login).trim() || 'unknown'
  const headCommit = asRecord(obj.head_commit)
  const headCommitMessage = strOrEmpty(headCommit?.message).trim()
  const createdAt = normalizeIsoUtcTimestamp(obj.created_at)
  const updatedAt = normalizeIsoUtcTimestamp(obj.updated_at)
  const runStartedAt = normalizeIsoUtcTimestamp(obj.run_started_at)
  const htmlUrl = safeUrl(obj.html_url)

  return {
    id,
    runNumber,
    runAttempt,
    ...(workflowId !== null ? { workflowId } : {}),
    workflowName,
    ...(workflowPath.length > 0 ? { workflowPath } : {}),
    headBranch,
    headSha,
    event,
    status,
    conclusion,
    actor,
    ...(headCommitMessage.length > 0 ? { headCommitMessage } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(runStartedAt !== undefined ? { runStartedAt } : {}),
    ...(htmlUrl !== undefined ? { htmlUrl } : {}),
  }
}

function projectWorkflowRunJob(raw: unknown): GitHubWorkflowRunJob | null {
  const obj = asRecord(raw)
  if (obj === null) return null
  const id = positiveIntOrNull(obj.id)
  if (id === null) return null
  const name = strOrEmpty(obj.name).trim() || `Job #${String(id)}`
  const status = strOrEmpty(obj.status).trim() || 'unknown'
  const conclusion = strOrEmpty(obj.conclusion).trim()
  const runnerName = strOrEmpty(obj.runner_name).trim()
  const startedAt = normalizeIsoUtcTimestamp(obj.started_at)
  const completedAt = normalizeIsoUtcTimestamp(obj.completed_at)
  const htmlUrl = safeUrl(obj.html_url)

  const rawSteps = Array.isArray(obj.steps) ? obj.steps : []
  let executedStepsCount = 0
  const failedSteps: string[] = []
  for (const rawStep of rawSteps) {
    const step = asRecord(rawStep)
    if (step === null) continue
    const stepStatus = strOrEmpty(step.status).trim()
    const stepConclusion = strOrEmpty(step.conclusion).trim()
    const stepStarted = strOrEmpty(step.started_at).trim()
    const didExecute =
      stepConclusion !== 'skipped' &&
      (stepStatus === 'completed' || stepStatus === 'in_progress' || stepStarted.length > 0)
    if (didExecute) executedStepsCount += 1
    if (FAILED_STEP_CONCLUSIONS.has(stepConclusion)) {
      const stepName = strOrEmpty(step.name).trim()
      if (stepName.length > 0) failedSteps.push(stepName)
    }
  }

  return {
    id,
    name,
    status,
    ...(conclusion.length > 0 ? { conclusion } : {}),
    ...(runnerName.length > 0 ? { runnerName } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    stepsCount: rawSteps.length,
    executedStepsCount,
    failedSteps,
    ...(htmlUrl !== undefined ? { htmlUrl } : {}),
  }
}

/**
 * 列出 GitHub Actions Workflow Runs（默认 `status=completed`，传 `status: null` 可查全状态；支持 `If-None-Match` 304 与 403/429 速率退避）。
 * 严格白名单投影字段。
 */
export async function listGitHubWorkflowRuns(
  target: GitHubIssueTarget,
  opts: {
    branch?: string
    status?: string | null
    etag?: string
    perPage?: number
    nowMs?: number
  } = {},
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubWorkflowRunsListResult> {
  const params = new URLSearchParams({
    per_page: String(Math.max(1, Math.min(50, Math.floor(opts.perPage ?? 20)))),
  })
  const status = opts.status === undefined ? 'completed' : opts.status
  if (status !== null && status.trim().length > 0) {
    params.set('status', status.trim())
  }
  if (opts.branch !== undefined && opts.branch.trim().length > 0 && !opts.branch.includes('*')) {
    params.set('branch', opts.branch.trim())
  }

  const extraHeaders: Record<string, string> = {}
  if (opts.etag !== undefined && opts.etag.trim().length > 0) {
    extraHeaders['If-None-Match'] = opts.etag.trim()
  }

  const res = await requestGitHubActions(httpClient, target, {
    method: 'GET',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/actions/runs?${params.toString()}`,
    headers: extraHeaders,
  })

  const etag = res.headers.etag ?? opts.etag
  if (res.status === 304) {
    return {
      notModified: true,
      ...(etag !== undefined ? { etag } : {}),
      runs: [],
    }
  }

  const nowMs = opts.nowMs ?? Date.now()
  const rateLimitedUntil = computeRateLimitUntil(res.headers, res.status, nowMs, res.text)
  if (rateLimitedUntil !== undefined) {
    return {
      notModified: false,
      ...(etag !== undefined ? { etag } : {}),
      rateLimitedUntil,
      runs: [],
    }
  }

  if (res.status < 200 || res.status >= 300) {
    throw mapScmHttpError('GitHub', 'Actions', res, target.token, '拉取 GitHub Workflow Runs 列表失败')
  }

  const rawObj = asRecord(res.json)
  const rawList = Array.isArray(rawObj?.workflow_runs) ? rawObj.workflow_runs : []
  const runs: GitHubWorkflowRunItem[] = []
  for (const item of rawList) {
    const projected = projectWorkflowRun(item)
    if (projected !== null) runs.push(projected)
  }

  return {
    notModified: false,
    ...(etag !== undefined ? { etag } : {}),
    runs,
  }
}

/** 列出指定 Workflow Run 的全部 Jobs（严格白名单投影）。 */
export async function listGitHubWorkflowRunJobs(
  target: GitHubIssueTarget,
  runId: number,
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubWorkflowRunJob[]> {
  const res = await requestGitHubActions(httpClient, target, {
    method: 'GET',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/actions/runs/${String(runId)}/jobs?per_page=100`,
  })
  if (res.status < 200 || res.status >= 300) {
    throw mapScmHttpError('GitHub', 'Actions', res, target.token, '拉取 GitHub Workflow Jobs 失败')
  }
  const rawObj = asRecord(res.json)
  const rawJobs = Array.isArray(rawObj?.jobs) ? rawObj.jobs : []
  const jobs: GitHubWorkflowRunJob[] = []
  for (const item of rawJobs) {
    const projected = projectWorkflowRunJob(item)
    if (projected !== null) jobs.push(projected)
  }
  return jobs
}

/** 读取指定 GitHub Actions Job 的尾部日志（`responseMode: 'tail'` + `formatTailLogExcerpt` 脱敏截断）。 */
export async function fetchGitHubWorkflowJobLogTail(
  target: GitHubIssueTarget,
  jobId: number,
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubWorkflowJobLogTail> {
  const res = await requestGitHubActions(httpClient, target, {
    method: 'GET',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/actions/jobs/${String(jobId)}/logs`,
    headers: { Accept: '*/*' },
    responseMode: 'tail',
    maxResponseBytes: DEFAULT_TAIL_RESPONSE_BYTES,
  }).catch(() => null)

  if (res === null || res.status < 200 || res.status >= 300 || res.text.trim().length === 0) {
    return { jobId, excerpt: '', truncated: false, hasLog: false }
  }
  const formatted = formatTailLogExcerpt(res.text, [target.token])
  return {
    jobId,
    excerpt: formatted.excerpt,
    truncated: formatted.truncated || res.truncated === true,
    hasLog: formatted.excerpt.length > 0,
  }
}

/** 确定性重跑指定 Workflow Run 中失败的 Jobs（需 Token 具备 `actions:write` 权限）。 */
export async function rerunGitHubWorkflowFailedJobs(
  target: GitHubIssueTarget,
  runId: number,
  opts: { nowMs?: number } = {},
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubWorkflowRerunResult> {
  const res = await requestGitHubActions(httpClient, target, {
    method: 'POST',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/actions/runs/${String(runId)}/rerun-failed-jobs`,
  })

  if (res.status >= 200 && res.status < 300) {
    return { ok: true, status: res.status }
  }

  const nowMs = opts.nowMs ?? Date.now()
  const rateLimitedUntil = computeRateLimitUntil(res.headers, res.status, nowMs, res.text)
  const error = extractScmApiError(res, target.token)
  if (rateLimitedUntil !== undefined) {
    return { ok: false, status: res.status, rateLimitedUntil, error }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, status: res.status, permissionDenied: true, error }
  }
  return { ok: false, status: res.status, error }
}

/**
 * 确定性失败分类器：精准区分 `transient_infra`（基础设施/Runner 瞬态异常）与 `code_regression`（代码回归）。
 * 遵循保守兜底原则：存在编译/测试断言失败特征或无法确认纯基础设施异常时一律归类为 `code_regression`。
 */
export function classifyWorkflowRunFailure(
  run: Pick<GitHubWorkflowRunItem, 'conclusion'>,
  jobs: readonly GitHubWorkflowRunJob[],
  jobLogs: readonly GitHubWorkflowJobLogTail[] = [],
): WorkflowFailureClassification {
  const abnormalJobs = jobs.filter(
    j => j.conclusion !== undefined && ABNORMAL_CONCLUSIONS.has(j.conclusion),
  )

  const combinedLogs = jobLogs
    .map(l => l.excerpt)
    .filter(text => text.length > 0)
    .join('\n')
  if (combinedLogs.length > 0 && CODE_REGRESSION_LOG_RE.test(combinedLogs)) {
    return {
      failureClass: 'code_regression',
      reason: '失败日志包含编译/类型/测试断言错误特征，判定为代码回归',
    }
  }

  if (abnormalJobs.length === 0) {
    if (run.conclusion === 'cancelled') {
      return {
        failureClass: 'transient_infra',
        reason: 'Workflow Run 在无异常执行 Job 情况下被取消，判定为瞬态基础设施异常',
      }
    }
    if (run.conclusion === 'timed_out' || run.conclusion === 'startup_failure') {
      return {
        failureClass: 'transient_infra',
        reason: `Workflow Run 以 ${run.conclusion} 结束且无已执行 Job，判定为排队/启动基础设施异常`,
      }
    }
    return {
      failureClass: 'code_regression',
      reason: `未检测到纯基础设施异常特征（conclusion=${run.conclusion}），保守归类为代码回归`,
    }
  }

  const allUnassignedCancelled = abnormalJobs.every(
    j =>
      j.conclusion === 'cancelled' &&
      j.executedStepsCount === 0 &&
      (j.runnerName === undefined || j.runnerName.trim().length === 0),
  )
  if (allUnassignedCancelled) {
    return {
      failureClass: 'transient_infra',
      reason: '全部异常 Job 均未分配 Runner 且未执行任何步骤即被取消（runner 未分配/排队取消）',
    }
  }

  const allCancelledWithoutFailedSteps =
    run.conclusion === 'cancelled' &&
    abnormalJobs.every(j => j.conclusion === 'cancelled' && j.failedSteps.length === 0)
  if (allCancelledWithoutFailedSteps) {
    return {
      failureClass: 'transient_infra',
      reason: 'Workflow Run 及全部异常 Job 均在运行中被取消且无失败步骤与代码回归日志特征，判定为非代码回归取消',
    }
  }

  const allInitTimedOut = abnormalJobs.every(
    j =>
      (j.conclusion === 'timed_out' || j.conclusion === 'startup_failure') &&
      j.executedStepsCount === 0,
  )
  if (allInitTimedOut) {
    return {
      failureClass: 'transient_infra',
      reason: '全部异常 Job 在执行业务步骤前即排队超时或启动失败',
    }
  }

  const logsByJobId = new Map<number, GitHubWorkflowJobLogTail>()
  for (const log of jobLogs) logsByJobId.set(log.jobId, log)

  const allAbnormalTransientLogs = abnormalJobs.every(j => {
    const log = logsByJobId.get(j.id)
    if (log === undefined || !log.hasLog || log.excerpt.length === 0) return false
    return TRANSIENT_INFRA_LOG_RE.test(log.excerpt) && !CODE_REGRESSION_LOG_RE.test(log.excerpt)
  })
  if (allAbnormalTransientLogs) {
    return {
      failureClass: 'transient_infra',
      reason: '全部失败 Job 日志均命中网络/Runner 瞬断特征且无编译测试失败信号',
    }
  }

  return {
    failureClass: 'code_regression',
    reason: '检测到常规业务步骤失败或无法确认纯基础设施异常，归类为代码回归',
  }
}

function isSameWorkflowAndBranch(
  a: Pick<GitHubWorkflowRunItem, 'workflowId' | 'workflowPath' | 'workflowName' | 'headBranch'>,
  b: Pick<GitHubWorkflowRunItem, 'workflowId' | 'workflowPath' | 'workflowName' | 'headBranch'>,
): boolean {
  if (a.headBranch.trim() !== b.headBranch.trim()) return false
  if (a.workflowId !== undefined && b.workflowId !== undefined) {
    return a.workflowId === b.workflowId
  }
  const pathA = (a.workflowPath ?? '').trim().toLowerCase()
  const pathB = (b.workflowPath ?? '').trim().toLowerCase()
  if (pathA.length > 0 && pathB.length > 0) return pathA === pathB
  return a.workflowName.trim().toLowerCase() === b.workflowName.trim().toLowerCase()
}

/** 判断指定 Workflow Run 是否已被同 workflow + 同分支上更新的 Run（含 in_progress / queued / completed）取代。 */
export function isWorkflowRunSuperseded(
  run: Pick<
    GitHubWorkflowRunItem,
    'id' | 'runNumber' | 'workflowId' | 'workflowPath' | 'workflowName' | 'headBranch' | 'createdAt'
  >,
  candidates: readonly GitHubWorkflowRunItem[],
): boolean {
  const runCreatedMs = run.createdAt !== undefined ? Date.parse(run.createdAt) : Number.NaN
  return candidates.some(other => {
    if (other.id === run.id) return false
    if (!isSameWorkflowAndBranch(run, other)) return false
    if (other.runNumber > run.runNumber) return true
    const otherCreatedMs = other.createdAt !== undefined ? Date.parse(other.createdAt) : Number.NaN
    return Number.isFinite(runCreatedMs) && Number.isFinite(otherCreatedMs) && otherCreatedMs > runCreatedMs
  })
}

/** 检查 Workflow Run（如 cancelled 或 transient_infra）是否已被同 workflow + 同分支上更新的 Run 取代（先查已完成列表，再按需轻量查询全状态列表）。 */
export async function checkWorkflowRunSuperseded(
  target: GitHubIssueTarget,
  run: GitHubWorkflowRunItem,
  completedRuns: readonly GitHubWorkflowRunItem[],
  branchRunsCache: Map<string, GitHubWorkflowRunItem[]>,
  opts: { nowMs?: number } = {},
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<boolean> {
  if (isWorkflowRunSuperseded(run, completedRuns)) return true
  let branchRuns = branchRunsCache.get(run.headBranch)
  if (branchRuns === undefined) {
    branchRuns = await listGitHubWorkflowRuns(
      target,
      {
        branch: run.headBranch,
        status: null,
        perPage: 10,
        ...(opts.nowMs !== undefined ? { nowMs: opts.nowMs } : {}),
      },
      httpClient,
    ).then(r => r.runs, () => [] as GitHubWorkflowRunItem[])
    branchRunsCache.set(run.headBranch, branchRuns)
  }
  return isWorkflowRunSuperseded(run, branchRuns)
}
