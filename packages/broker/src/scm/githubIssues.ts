import type { FlowStagingDraft, GitRemoteEntry, ProjectScmConfig, ScmProxyMode } from '@starhive/protocol'

import { ScmError } from './errors.js'
import { encodeOwnerRepo } from './githubChecks.js'
import { scmHttpRequest, type ScmHttpClient, type ScmHttpResponse } from './httpClient.js'
import { computeRateLimitUntil, normalizeIsoUtcTimestamp } from './monitorUtils.js'
import { mapScmHttpError, safeUrl, trimBaseUrl } from './providerShared.js'
import type { ScmStore } from './store.js'

export interface GitHubIssueTarget {
  apiBaseUrl: string
  token: string
  ownerRepo: string
  proxyMode?: ScmProxyMode
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface GitHubIssueComment {
  id: number
  author: string
  authorAssociation?: string
  body: string
  createdAt?: string
  updatedAt?: string
  htmlUrl?: string
}

export interface GitHubIssueItem {
  number: number
  title: string
  body: string
  state: 'open' | 'closed'
  labels: string[]
  author: string
  authorAssociation?: string
  assignees: string[]
  createdAt?: string
  updatedAt?: string
  htmlUrl?: string
  commentsCount: number
}

export interface GitHubLabelActor {
  login: string
  authorAssociation?: string
  label: string
  createdAt?: string
}

export interface GitHubIssuesListResult {
  notModified: boolean
  etag?: string
  rateLimitedUntil?: string
  issues: GitHubIssueItem[]
}

export interface GitHubStagingDraftExecutionResult {
  ok: true
  draftId: string
  kind: FlowStagingDraft['kind']
  ownerRepo: string
  issueNumber: number
  url?: string
}

const DEFAULT_MAX_COMMENTS = 10
const MAX_ALLOWED_COMMENTS = 20

function githubIssueHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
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

function extractLogin(rawUser: unknown): string {
  const user = asRecord(rawUser)
  const login = strOrEmpty(user?.login).trim()
  return login.length > 0 ? login : 'unknown'
}

function extractLabels(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) return []
  const out: string[] = []
  for (const item of rawLabels) {
    if (typeof item === 'string' && item.trim().length > 0) {
      out.push(item.trim())
    } else {
      const obj = asRecord(item)
      const name = strOrEmpty(obj?.name).trim()
      if (name.length > 0) out.push(name)
    }
  }
  return out
}

function extractAssignees(rawAssignees: unknown): string[] {
  if (!Array.isArray(rawAssignees)) return []
  const out: string[] = []
  for (const item of rawAssignees) {
    const obj = asRecord(item)
    const login = strOrEmpty(obj?.login).trim()
    if (login.length > 0) out.push(login)
  }
  return out
}

function projectIssue(raw: unknown): GitHubIssueItem | null {
  const obj = asRecord(raw)
  if (obj === null) return null
  // GitHub /issues 接口会同时返回 Pull Request，过滤掉含 pull_request 字段的条目
  if (obj.pull_request !== undefined) return null
  const num = typeof obj.number === 'number' && Number.isInteger(obj.number) && obj.number > 0
    ? obj.number
    : null
  if (num === null) return null
  const createdAt = normalizeIsoUtcTimestamp(obj.created_at)
  const updatedAt = normalizeIsoUtcTimestamp(obj.updated_at)
  const htmlUrl = safeUrl(obj.html_url)
  const assoc = strOrEmpty(obj.author_association).trim()
  return {
    number: num,
    title: strOrEmpty(obj.title),
    body: strOrEmpty(obj.body),
    state: obj.state === 'closed' ? 'closed' : 'open',
    labels: extractLabels(obj.labels),
    author: extractLogin(obj.user),
    ...(assoc.length > 0 ? { authorAssociation: assoc } : {}),
    assignees: extractAssignees(obj.assignees),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(htmlUrl !== undefined ? { htmlUrl } : {}),
    commentsCount: typeof obj.comments === 'number' && Number.isFinite(obj.comments)
      ? Math.max(0, Math.floor(obj.comments))
      : 0,
  }
}

function projectComment(raw: unknown): GitHubIssueComment | null {
  const obj = asRecord(raw)
  if (obj === null) return null
  const id = typeof obj.id === 'number' && Number.isInteger(obj.id) && obj.id > 0 ? obj.id : null
  if (id === null) return null
  const createdAt = normalizeIsoUtcTimestamp(obj.created_at)
  const updatedAt = normalizeIsoUtcTimestamp(obj.updated_at)
  const htmlUrl = safeUrl(obj.html_url)
  const assoc = strOrEmpty(obj.author_association).trim()
  return {
    id,
    author: extractLogin(obj.user),
    ...(assoc.length > 0 ? { authorAssociation: assoc } : {}),
    body: strOrEmpty(obj.body),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(htmlUrl !== undefined ? { htmlUrl } : {}),
  }
}

async function requestGitHub(
  httpClient: ScmHttpClient,
  target: GitHubIssueTarget,
  req: {
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE'
    path: string
    headers?: Record<string, string>
    body?: unknown
  },
): Promise<ScmHttpResponse> {
  const base = trimBaseUrl(target.apiBaseUrl)
  return httpClient({
    method: req.method,
    url: `${base}${req.path}`,
    headers: githubIssueHeaders(target.token, req.headers),
    ...(req.body !== undefined ? { body: req.body } : {}),
    ...(target.proxyMode !== undefined ? { proxyMode: target.proxyMode } : {}),
    ...(target.proxyEnv !== undefined ? { proxyEnv: target.proxyEnv } : {}),
  })
}

/**
 * 列出 GitHub 仓库 Issue（支持 `If-None-Match` ETag 304 省配额、`since` 游标与 403/429 退避）。
 * 严格白名单投影字段，绝不自动抓取 Issue 正文/评论中的外部图片或附件 URL。
 */
export async function listGitHubIssues(
  target: GitHubIssueTarget,
  opts: {
    etag?: string
    since?: string
    labels?: readonly string[]
    state?: 'open' | 'all'
    perPage?: number
    nowMs?: number
  } = {},
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubIssuesListResult> {
  const params = new URLSearchParams({
    state: opts.state ?? 'open',
    sort: 'updated',
    direction: 'desc',
    per_page: String(Math.max(1, Math.min(50, Math.floor(opts.perPage ?? 30)))),
  })
  if (opts.since !== undefined && opts.since.trim().length > 0) {
    params.set('since', opts.since.trim())
  }
  if (opts.labels !== undefined && opts.labels.length > 0) {
    params.set('labels', opts.labels.join(','))
  }

  const extraHeaders: Record<string, string> = {}
  if (opts.etag !== undefined && opts.etag.trim().length > 0) {
    extraHeaders['If-None-Match'] = opts.etag.trim()
  }

  const res = await requestGitHub(httpClient, target, {
    method: 'GET',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/issues?${params.toString()}`,
    headers: extraHeaders,
  })

  const etag = res.headers.etag ?? opts.etag
  if (res.status === 304) {
    return {
      notModified: true,
      ...(etag !== undefined ? { etag } : {}),
      issues: [],
    }
  }

  const nowMs = opts.nowMs ?? Date.now()
  const rateLimitedUntil = computeRateLimitUntil(res.headers, res.status, nowMs, res.text)
  if (rateLimitedUntil !== undefined) {
    return {
      notModified: false,
      ...(etag !== undefined ? { etag } : {}),
      rateLimitedUntil,
      issues: [],
    }
  }

  if (res.status < 200 || res.status >= 300) {
    throw mapScmHttpError('GitHub', 'Issue', res, target.token, '拉取 GitHub Issue 列表失败')
  }

  const rawList = Array.isArray(res.json) ? res.json : []
  const issues: GitHubIssueItem[] = []
  for (const item of rawList) {
    const projected = projectIssue(item)
    if (projected !== null) issues.push(projected)
  }

  return {
    notModified: false,
    ...(etag !== undefined ? { etag } : {}),
    issues,
  }
}

/** 列出指定 Issue 的评论（严格白名单投影，默认上限 10 条）。 */
export async function listGitHubIssueComments(
  target: GitHubIssueTarget,
  issueNumber: number,
  opts: {
    maxComments?: number
    since?: string
  } = {},
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubIssueComment[]> {
  const maxComments = Math.max(
    1,
    Math.min(MAX_ALLOWED_COMMENTS, Math.floor(opts.maxComments ?? DEFAULT_MAX_COMMENTS)),
  )
  const params = new URLSearchParams({
    per_page: String(maxComments),
  })
  if (opts.since !== undefined && opts.since.trim().length > 0) {
    params.set('since', opts.since.trim())
  }
  const res = await requestGitHub(httpClient, target, {
    method: 'GET',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/issues/${String(issueNumber)}/comments?${params.toString()}`,
  })
  if (res.status < 200 || res.status >= 300) {
    throw mapScmHttpError('GitHub', 'Issue', res, target.token, '拉取 GitHub Issue 列表失败')
  }
  const rawList = Array.isArray(res.json) ? res.json : []
  const comments: GitHubIssueComment[] = []
  for (const item of rawList) {
    const projected = projectComment(item)
    if (projected !== null) comments.push(projected)
    if (comments.length >= maxComments) break
  }
  return comments
}

async function resolveCollaboratorAssociation(
  target: GitHubIssueTarget,
  login: string,
  httpClient: ScmHttpClient,
): Promise<string | undefined> {
  try {
    const res = await requestGitHub(httpClient, target, {
      method: 'GET',
      path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/collaborators/${encodeURIComponent(login)}/permission`,
    })
    if (res.status < 200 || res.status >= 300) return undefined
    const obj = asRecord(res.json)
    const perm = strOrEmpty(obj?.permission).toLowerCase()
    if (perm === 'admin' || perm === 'maintain' || perm === 'write') return 'COLLABORATOR'
    return 'NONE'
  } catch {
    return undefined
  }
}

/**
 * 通过 Timeline API 确定性核验触发标签的贴标者（用于 `requireMaintainerLabel: true`）。
 * 返回匹配 `labelNames`（若为空则匹配任意标签）的最新 `labeled` 事件操作者。
 */
export async function verifyGitHubLabelActor(
  target: GitHubIssueTarget,
  issueNumber: number,
  labelNames?: readonly string[],
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubLabelActor | null> {
  const res = await requestGitHub(httpClient, target, {
    method: 'GET',
    path: `/repos/${encodeOwnerRepo(target.ownerRepo)}/issues/${String(issueNumber)}/timeline?per_page=100`,
  })
  if (res.status < 200 || res.status >= 300) {
    throw mapScmHttpError('GitHub', 'Issue', res, target.token, '拉取 GitHub Issue 列表失败')
  }
  const events = Array.isArray(res.json) ? res.json : []
  const wanted =
    labelNames !== undefined && labelNames.length > 0
      ? new Set(labelNames.map(l => l.trim().toLowerCase()).filter(l => l.length > 0))
      : null

  let matched: { login: string; authorAssociation?: string; label: string; createdAt?: string } | null = null
  for (const raw of events) {
    const ev = asRecord(raw)
    if (ev === null || ev.event !== 'labeled') continue
    const labelObj = asRecord(ev.label)
    const labelName = strOrEmpty(labelObj?.name).trim()
    if (labelName.length === 0) continue
    if (wanted !== null && !wanted.has(labelName.toLowerCase())) continue
    const actorObj = asRecord(ev.actor)
    const login = strOrEmpty(actorObj?.login).trim()
    if (login.length === 0) continue
    const directAssoc =
      strOrEmpty(ev.author_association).trim() || strOrEmpty(actorObj?.author_association).trim()
    const createdAt = normalizeIsoUtcTimestamp(ev.created_at)
    matched = {
      login,
      ...(directAssoc.length > 0 ? { authorAssociation: directAssoc } : {}),
      label: labelName,
      ...(createdAt !== undefined ? { createdAt } : {}),
    }
  }

  if (matched === null) return null
  if (matched.authorAssociation === undefined) {
    const inferred = await resolveCollaboratorAssociation(target, matched.login, httpClient)
    if (inferred !== undefined) matched.authorAssociation = inferred
  }
  return matched
}

/** 解析 Staging Draft 的 `targetRef`（支持 `owner/repo#123` 或 `#123`）。 */
export function parseGitHubIssueTargetRef(
  targetRef: string,
  fallbackOwnerRepo?: string,
): { ownerRepo: string; issueNumber: number } {
  const trimmed = targetRef.trim()
  const fullMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/.exec(trimmed)
  if (fullMatch !== null) {
    const issueNumber = Number.parseInt(fullMatch[2]!, 10)
    if (Number.isInteger(issueNumber) && issueNumber > 0) {
      return { ownerRepo: fullMatch[1]!, issueNumber }
    }
  }
  const shortMatch = /^#(\d+)$/.exec(trimmed)
  if (shortMatch !== null && fallbackOwnerRepo !== undefined && fallbackOwnerRepo.trim().length > 0) {
    const issueNumber = Number.parseInt(shortMatch[1]!, 10)
    if (Number.isInteger(issueNumber) && issueNumber > 0) {
      return { ownerRepo: fallbackOwnerRepo.trim(), issueNumber }
    }
  }
  throw new ScmError('BAD_REQUEST', `无效的 GitHub Issue 目标引用：${targetRef}`)
}

/**
 * 确定性执行已获人工确认的 GitHub Staging Draft 写回（发评论 / 贴标 / 移除标签 / 关闭 Issue）。
 * 调用方必须先经 `dispatchApprovedStagingDraft` 完成人工确认门禁校验。
 */
export async function executeGitHubStagingDraft(
  target: GitHubIssueTarget,
  draft: FlowStagingDraft,
  httpClient: ScmHttpClient = scmHttpRequest,
): Promise<GitHubStagingDraftExecutionResult> {
  if (draft.platform !== 'github') {
    throw new ScmError('BAD_REQUEST', `当前写回执行器仅支持 github 平台，收到：${draft.platform}`)
  }
  const { ownerRepo, issueNumber } = parseGitHubIssueTargetRef(draft.targetRef, target.ownerRepo)
  const effectiveTarget: GitHubIssueTarget = { ...target, ownerRepo }
  const encodedRepo = encodeOwnerRepo(ownerRepo)

  if (draft.kind === 'comment') {
    const body = (draft.body ?? '').trim()
    if (body.length === 0) {
      throw new ScmError('BAD_REQUEST', 'comment 类型 Staging Draft 缺少评论正文')
    }
    const res = await requestGitHub(httpClient, effectiveTarget, {
      method: 'POST',
      path: `/repos/${encodedRepo}/issues/${String(issueNumber)}/comments`,
      body: { body },
    })
    if (res.status < 200 || res.status >= 300) {
      throw mapScmHttpError('GitHub', 'Issue', res, target.token, '执行 GitHub Staging Draft 写回失败')
    }
    const url = safeUrl(asRecord(res.json)?.html_url)
    return {
      ok: true,
      draftId: draft.id,
      kind: draft.kind,
      ownerRepo,
      issueNumber,
      ...(url !== undefined ? { url } : {}),
    }
  }

  if (draft.kind === 'add_labels') {
    const labels = (draft.labels ?? []).map(l => l.trim()).filter(l => l.length > 0)
    if (labels.length === 0) {
      throw new ScmError('BAD_REQUEST', 'add_labels 类型 Staging Draft 缺少标签列表')
    }
    const res = await requestGitHub(httpClient, effectiveTarget, {
      method: 'POST',
      path: `/repos/${encodedRepo}/issues/${String(issueNumber)}/labels`,
      body: { labels },
    })
    if (res.status < 200 || res.status >= 300) {
      throw mapScmHttpError('GitHub', 'Issue', res, target.token, '执行 GitHub Staging Draft 写回失败')
    }
    return { ok: true, draftId: draft.id, kind: draft.kind, ownerRepo, issueNumber }
  }

  if (draft.kind === 'remove_labels') {
    const labels = (draft.labels ?? []).map(l => l.trim()).filter(l => l.length > 0)
    if (labels.length === 0) {
      throw new ScmError('BAD_REQUEST', 'remove_labels 类型 Staging Draft 缺少标签列表')
    }
    for (const label of labels) {
      const res = await requestGitHub(httpClient, effectiveTarget, {
        method: 'DELETE',
        path: `/repos/${encodedRepo}/issues/${String(issueNumber)}/labels/${encodeURIComponent(label)}`,
      })
      if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
        throw mapScmHttpError('GitHub', 'Issue', res, target.token, '移除 GitHub Issue 标签失败')
      }
    }
    return { ok: true, draftId: draft.id, kind: draft.kind, ownerRepo, issueNumber }
  }

  // close_issue：若附带关闭说明则先发评论，再确定性关闭 Issue
  const closeBody = (draft.body ?? '').trim()
  if (closeBody.length > 0) {
    const commentRes = await requestGitHub(httpClient, effectiveTarget, {
      method: 'POST',
      path: `/repos/${encodedRepo}/issues/${String(issueNumber)}/comments`,
      body: { body: closeBody },
    })
    if (commentRes.status < 200 || commentRes.status >= 300) {
      throw mapScmHttpError('GitHub', 'Issue', commentRes, target.token, '发送关闭说明评论失败')
    }
  }
  const closeRes = await requestGitHub(httpClient, effectiveTarget, {
    method: 'PATCH',
    path: `/repos/${encodedRepo}/issues/${String(issueNumber)}`,
    body: { state: 'closed' },
  })
  if (closeRes.status < 200 || closeRes.status >= 300) {
    throw mapScmHttpError('GitHub', 'Issue', closeRes, target.token, '关闭 GitHub Issue 失败')
  }
  const url = safeUrl(asRecord(closeRes.json)?.html_url)
  return {
    ok: true,
    draftId: draft.id,
    kind: draft.kind,
    ownerRepo,
    issueNumber,
    ...(url !== undefined ? { url } : {}),
  }
}

export type GitHubIssueTargetSource =
  | { projectPath: string; ownerRepo?: string }
  | { accountId: string; owner: string; repo: string }
  | { ownerRepo: string; projectPath?: string }

/**
 * 基于 `ScmStore`（`<root>/state/scm-secrets.json`）与项目远端配置解析 `GitHubIssueTarget`。
 */
export async function resolveGitHubIssueTargetFromStore(
  deps: {
    store: ScmStore
    resolveProjectRemote?: (projectPath: string) => Promise<{ config: ProjectScmConfig | null; remote: GitRemoteEntry | undefined }>
    getProxyEnv?: () =>
      | Readonly<Record<string, string | undefined>>
      | Promise<Readonly<Record<string, string | undefined>>>
  },
  source: GitHubIssueTargetSource,
): Promise<GitHubIssueTarget | null> {
  const proxyEnv = await deps.getProxyEnv?.()
  if ('accountId' in source) {
    const matched = await deps.store.getAccountWithSecret(source.accountId)
    if (matched === null || matched.account.provider !== 'github') return null
    return {
      apiBaseUrl: matched.account.apiBaseUrl,
      token: matched.token,
      ownerRepo: `${source.owner}/${source.repo}`,
      proxyMode: matched.account.proxyMode,
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
    }
  }
  if (source.projectPath !== undefined && deps.resolveProjectRemote !== undefined) {
    try {
      const { config, remote } = await deps.resolveProjectRemote(source.projectPath)
      const ownerRepo = source.ownerRepo ?? remote?.ownerRepo
      if (ownerRepo === undefined || ownerRepo.length === 0) return null
      const matched =
        config?.accountId !== undefined
          ? await deps.store.getAccountWithSecret(config.accountId)
          : remote?.host !== undefined
            ? await deps.store.findAccountByHost(remote.host, remote.provider)
            : null
      if (matched === null || matched.account.provider !== 'github') return null
      return {
        apiBaseUrl: matched.account.apiBaseUrl,
        token: matched.token,
        ownerRepo,
        proxyMode: matched.account.proxyMode,
        ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      }
    } catch {
      if (source.ownerRepo === undefined) return null
    }
  }
  if (source.ownerRepo !== undefined && source.ownerRepo.length > 0) {
    const byHost = await deps.store.findAccountByHost('github.com', 'github')
    if (byHost !== null) {
      return {
        apiBaseUrl: byHost.account.apiBaseUrl,
        token: byHost.token,
        ownerRepo: source.ownerRepo,
        proxyMode: byHost.account.proxyMode,
        ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      }
    }
    const accounts = await deps.store.listAccounts()
    const firstGh = accounts.find(a => a.provider === 'github' && a.tokenSet)
    if (firstGh !== undefined) {
      const matched = await deps.store.getAccountWithSecret(firstGh.accountId)
      if (matched !== null) {
        return {
          apiBaseUrl: matched.account.apiBaseUrl,
          token: matched.token,
          ownerRepo: source.ownerRepo,
          proxyMode: matched.account.proxyMode,
          ...(proxyEnv !== undefined ? { proxyEnv } : {}),
        }
      }
    }
  }
  return null
}
