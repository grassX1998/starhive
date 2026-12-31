import type {
  ScmAccountSummary,
  ScmAccountTestResponse,
  TaskCiCheck,
  TaskCiState,
  TaskCiSummary,
  TaskMergeMethod,
  TaskPrInfo,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'
import { ScmError } from './errors.js'
import type { ScmHttpResponse } from './httpClient.js'
import type { FailedCheckLogResult, ScmPollResult } from './monitorUtils.js'

export interface ScmCreatePrInput {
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

export interface ScmUpdatePrInput {
  account: ScmAccountSummary
  token: string
  ownerRepo: string
  prNumber: number
  title?: string
  body?: string
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface ScmFetchStatusInput {
  account: ScmAccountSummary
  token: string
  ownerRepo: string
  branch: string
  baseBranch: string
  headSha?: string
  now?: Date
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface ScmPollStatusInput extends ScmFetchStatusInput {
  etag?: string
  etagSha?: string
  etagPipelineId?: number
  previousChecks?: readonly TaskCiCheck[]
  previousPr?: TaskPrInfo
  previousHeadSha?: string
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

export interface ScmProviderAdapter {
  testAccount(input: {
    account: ScmAccountSummary
    token: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }): Promise<ScmAccountTestResponse>
  createPr(input: ScmCreatePrInput): Promise<{ pr: TaskPrInfo; headSha?: string; nodeId?: string }>
  updatePr(input: ScmUpdatePrInput): Promise<{ pr: TaskPrInfo; headSha?: string; nodeId?: string }>
  fetchBranchRemoteStatus(input: ScmFetchStatusInput): Promise<TaskRemoteStatus>
  pollBranchRemoteStatus(input: ScmPollStatusInput): Promise<ScmPollResult>
  enableAutoMerge(input: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    prNumber: number
    nodeId?: string
    headSha?: string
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

export function trimBaseUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

export function safeUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return value
    return undefined
  } catch {
    return undefined
  }
}

export function extractScmApiError(res: ScmHttpResponse, token: string): string {
  const json =
    typeof res.json === 'object' && res.json !== null ? (res.json as Record<string, unknown>) : null
  const raw =
    typeof json?.message === 'string' && json.message.length > 0
      ? json.message
      : Array.isArray(json?.message)
        ? json.message.map(String).join('; ')
        : typeof json?.error === 'string' && json.error.length > 0
          ? json.error
          : res.text.trim() || `HTTP ${res.status}`
  return redactSecrets(raw, [token]).slice(0, 500)
}

export function mapScmHttpError(
  providerLabel: 'GitHub' | 'GitLab',
  resourceLabel: string,
  res: ScmHttpResponse,
  token: string,
  fallback: string,
): ScmError {
  const detail = extractScmApiError(res, token)
  if (res.status === 401 || res.status === 403) {
    return new ScmError(
      'UNAUTHORIZED',
      `${providerLabel} 鉴权或权限不足：${detail || fallback}`,
      res.status,
    )
  }
  if (res.status === 404) {
    return new ScmError(
      'NOT_FOUND',
      `${providerLabel} ${resourceLabel}或资源不存在：${detail || fallback}`,
      res.status,
    )
  }
  if (res.status === 409 || res.status === 422) {
    return new ScmError(
      'CONFLICT',
      `${providerLabel} 请求冲突或校验失败：${detail || fallback}`,
      res.status,
    )
  }
  if (res.status === 429 || res.status >= 500) {
    return new ScmError(
      'SERVICE_UNAVAILABLE',
      `${providerLabel} 服务暂时不可用：${detail || fallback}`,
      res.status,
    )
  }
  return new ScmError('BAD_REQUEST', `${fallback}：${detail}`, res.status)
}

function prioritizeChecksForCap(checks: TaskCiCheck[], cap: number): TaskCiCheck[] {
  if (checks.length <= cap) return checks
  const failed: TaskCiCheck[] = []
  const pending: TaskCiCheck[] = []
  const cancelled: TaskCiCheck[] = []
  const passed: TaskCiCheck[] = []
  for (const check of checks) {
    if (check.status !== 'completed') {
      pending.push(check)
    } else if (check.conclusion === 'failure' || check.conclusion === 'timed_out') {
      failed.push(check)
    } else if (check.conclusion === 'cancelled') {
      cancelled.push(check)
    } else {
      passed.push(check)
    }
  }
  return [...failed, ...pending, ...cancelled, ...passed].slice(0, cap)
}

export function summarizeChecks(checks: TaskCiCheck[], url?: string): TaskCiSummary {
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
    checks: prioritizeChecksForCap(checks, 100),
  }
}
