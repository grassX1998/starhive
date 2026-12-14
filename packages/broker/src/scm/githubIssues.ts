import type {
  FlowStagingDraft,
  GitHubIssueTriggerSource,
  ScmAccountSummary,
} from '@starhive/protocol'

import { redactSecrets } from '../shared/redact.js'
import { ScmError } from './errors.js'
import { encodeOwnerRepo } from './githubChecks.js'
import { scmHttpRequest, type ScmHttpClient, type ScmHttpResponse } from './httpClient.js'
import { computeRateLimitUntil, normalizeIsoUtcTimestamp } from './monitorUtils.js'
import { mapScmHttpError, safeUrl, trimBaseUrl } from './providerShared.js'
import type { ScmAccountWithSecret } from './store.js'

const MAX_DEFAULT_COMMENTS = 10
const MAX_ISSUES_PER_PAGE = 30
const TARGET_REF_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9]\d{0,9})$/

export interface GitHubIssueRepoContext {
  account: ScmAccountSummary
  token: string
  owner: string
  repo: string
  ownerRepo: string
  projectPath?: string
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface GitHubIssueSnapshot {
  number: number
  title: string
  body: string
  state: 'open' | 'closed'
  htmlUrl: string
  labels: string[]
  author: string
  authorAssociation: string
  assignees: string[]
  createdAt: string
  updatedAt: string
  commentsCount: number
}

export interface GitHubIssueComment {
  id: number
  body: string
  author: string
  authorAssociation: string
  createdAt: string
  updatedAt: string
}

export interface GitHubLabelActor {
  login: string
  authorAssociation: string
  labelName?: string
}

export interface GitHubIssuePollResult {
  notModified: boolean
  etag?: string
  rateLimitedUntil?: string
  issues: GitHubIssueSnapshot[]
}

export interface GitHubStagingDraftExecResult {
  actionSummary: string
  status: number
}

function githubIssueHeaders(token: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'Starhive-SCM/1.0',
    ...(extra ?? {}),
  }
}

async function githubRequest(
  ctx: Pick<GitHubIssueRepoContext, 'account' | 'token' | 'proxyEnv'>,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  opts: {
    httpClient?: ScmHttpClient
    body?: unknown
    extraHeaders?: Record<string, string>
  } = {},
): Promise<ScmHttpResponse> {
  const client = opts.httpClient ?? scmHttpRequest
  const url = `${trimBaseUrl(ctx.account.apiBaseUrl)}${path}`
  try {
    return await client({
      method,
      url,
      headers: githubIssueHeaders(ctx.token, opts.extraHeaders),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      proxyMode: ctx.account.proxyMode,
      ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
    })
  } catch (error) {
    throw new ScmError(
      'SERVICE_UNAVAILABLE',
      redactSecrets((error as Error).message, [ctx.token]).slice(0, 500),
    )
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null
}

function projectIssueSnapshot(raw: Record<string, unknown>): GitHubIssueSnapshot | null {
  // GitHub Issues API 同时返回 Pull Request，需严格排除
  if (raw.pull_request !== undefined && raw.pull_request !== null) return null
  const num = raw.number
  if (typeof num !== 'number' || !Number.isInteger(num) || num <= 0) return null

  const user = asRecord(raw.user)
  const labelsRaw = Array.isArray(raw.labels) ? raw.labels : []
  const labels: string[] = []
  for (const item of labelsRaw) {
    if (typeof item === 'string' && item.trim().length > 0) {
      labels.push(item.trim().slice(0, 64))
    } else {
      const obj = asRecord(item)
      if (typeof obj?.name === 'string' && obj.name.trim().length > 0) {
        labels.push(obj.name.trim().slice(0, 64))
      }
    }
    if (labels.length >= 32) break
  }

  const assigneesRaw = Array.isArray(raw.assignees) ? raw.assignees : []
  const assignees: string[] = []
  for (const item of assigneesRaw) {
    const obj = asRecord(item)
    if (typeof obj?.login === 'string' && obj.login.trim().length > 0) {
      assignees.push(obj.login.trim().slice(0, 64))
    }
    if (assignees.length >= 20) break
  }

  const createdAt = normalizeIsoUtcTimestamp(raw.created_at) ?? new Date(0).toISOString()
  const updatedAt = normalizeIsoUtcTimestamp(raw.updated_at) ?? createdAt
  const commentsCount =
    typeof raw.comments === 'number' && Number.isInteger(raw.comments) && raw.comments >= 0
      ? raw.comments
      : 0

  return {
    number: num,
    title: typeof raw.title === 'string' ? raw.title.slice(0, 512) : '',
    body: typeof raw.body === 'string' ? raw.body.slice(0, 64_000) : '',
    state: raw.state === 'closed' ? 'closed' : 'open',
    htmlUrl: safeUrl(raw.html_url) ?? '',
    labels,
    author: typeof user?.login === 'string' ? user.login.trim().slice(0, 64) : 'unknown',
    authorAssociation:
      typeof raw.author_association === 'string' && raw.author_association.trim().length > 0
        ? raw.author_association.trim().toUpperCase().slice(0, 32)
        : 'NONE',
    assignees,
    createdAt,
    updatedAt,
    commentsCount,
  }
}

function projectIssueComment(raw: Record<string, unknown>): GitHubIssueComment | null {
  const id = raw.id
  if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0) return null
  const user = asRecord(raw.user)
  const createdAt = normalizeIsoUtcTimestamp(raw.created_at) ?? new Date(0).toISOString()
  const updatedAt = normalizeIsoUtcTimestamp(raw.updated_at) ?? createdAt
  return {
    id,
    body: typeof raw.body === 'string' ? raw.body.slice(0, 32_000) : '',
    author: typeof user?.login === 'string' ? user.login.trim().slice(0, 64) : 'unknown',
    authorAssociation:
      typeof raw.author_association === 'string' && raw.author_association.trim().length > 0
        ? raw.author_association.trim().toUpperCase().slice(0, 32)
        : 'NONE',
    createdAt,
    updatedAt,
  }
}

/** 严格解析 `owner/repo#123` 格式目标引用，防止路径注入。 */
export function parseGitHubIssueTargetRef(
  targetRef: string,
): { owner: string; repo: string; ownerRepo: string; issueNumber: number } | null {
  const match = TARGET_REF_RE.exec(targetRef.trim())
  if (match === null) return null
  const owner = match[1]!
  const repo = match[2]!
  const issueNumber = Number.parseInt(match[3]!, 10)
  if (!Number.isInteger(issueNumber) || issueNumber <= 0) return null
  return { owner, repo, ownerRepo: `${owner}/${repo}`, issueNumber }
}

/**
 * 原生 REST ETag 轮询指定仓库的 Open Issues：
 * - 支持 `If-None-Match`（304 不扣配额）与 `since` 增量游标；
 * - 遇到 403/429 自动计算 `rateLimitedUntil` 退避；
 * - 严格字段白名单投影，排除 PR，绝不抓取外部图片/附件 URL。
 */
export async function pollGitHubIssues(input: {
  ctx: GitHubIssueRepoContext
  etag?: string
  since?: string
  nowMs?: number
  httpClient?: ScmHttpClient
}): Promise<GitHubIssuePollResult> {
  const nowMs = input.nowMs ?? Date.now()
  const params = new URLSearchParams({
    state: 'open',
    sort: 'updated',
    direction: 'desc',
    per_page: String(MAX_ISSUES_PER_PAGE),
  })
  if (input.since !== undefined && input.since.trim().length > 0) {
    params.set('since', input.since.trim())
  }
  const path = `/repos/${encodeOwnerRepo(input.ctx.ownerRepo)}/issues?${params.toString()}`
  const res = await githubRequest(input.ctx, 'GET', path, {
    ...(input.httpClient !== undefined ? { httpClient: input.httpClient } : {}),
    ...(input.etag !== undefined && input.etag.length > 0
      ? { extraHeaders: { 'If-None-Match': input.etag } }
      : {}),
  })

  if (res.status === 304) {
    const etag = res.headers.etag ?? input.etag
    return {
      notModified: true,
      ...(etag !== undefined ? { etag } : {}),
      issues: [],
    }
  }

  const rateLimitedUntil = computeRateLimitUntil(res.headers, res.status, nowMs, res.text)
  if (rateLimitedUntil !== undefined) {
    return {
      notModified: false,
      ...(input.etag !== undefined ? { etag: input.etag } : {}),
      rateLimitedUntil,
      issues: [],
    }
  }

  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json)) {
    throw mapScmHttpError('GitHub', 'Issues', res, input.ctx.token, '拉取 GitHub Issues 失败')
  }

  const issues: GitHubIssueSnapshot[] = []
  for (const item of res.json) {
    const obj = asRecord(item)
    if (obj === null) continue
    const projected = projectIssueSnapshot(obj)
    if (projected !== null) issues.push(projected)
  }

  const etag = res.headers.etag ?? input.etag
  return {
    notModified: false,
    ...(etag !== undefined ? { etag } : {}),
    issues,
  }
}

/** 拉取指定 Issue 评论列表（严格白名单投影，默认上限 10 条）。 */
export async function fetchGitHubIssueComments(input: {
  ctx: GitHubIssueRepoContext
  issueNumber: number
  maxComments?: number
  httpClient?: ScmHttpClient
}): Promise<GitHubIssueComment[]> {
  const limit = Math.max(1, Math.min(30, input.maxComments ?? MAX_DEFAULT_COMMENTS))
  const path = `/repos/${encodeOwnerRepo(input.ctx.ownerRepo)}/issues/${String(input.issueNumber)}/comments?per_page=${String(limit)}`
  const res = await githubRequest(input.ctx, 'GET', path, {
    ...(input.httpClient !== undefined ? { httpClient: input.httpClient } : {}),
  })
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json)) {
    throw mapScmHttpError('GitHub', 'Issue 评论', res, input.ctx.token, '拉取 GitHub Issue 评论失败')
  }
  const comments: GitHubIssueComment[] = []
  for (const item of res.json) {
    const obj = asRecord(item)
    if (obj === null) continue
    const projected = projectIssueComment(obj)
    if (projected !== null) comments.push(projected)
    if (comments.length >= limit) break
  }
  return comments
}

function mapCollaboratorPermissionToAssociation(permission: unknown): string {
  if (typeof permission !== 'string') return 'NONE'
  switch (permission.toLowerCase()) {
    case 'admin':
      return 'OWNER'
    case 'maintain':
    case 'write':
      return 'COLLABORATOR'
    default:
      return 'NONE'
  }
}

/**
 * 确定性核验触发标签的 `actor` 身份（通过 Issue Timeline API）：
 * - 查找最近一次匹配的 `labeled` 事件；
 * - 若事件未直接携带 `author_association`，回退查询仓库协作者权限 API（失败保守降级为 `NONE`）。
 */
export async function verifyGitHubMaintainerLabelActor(input: {
  ctx: GitHubIssueRepoContext
  issueNumber: number
  labelFilter?: readonly string[]
  trustedAuthors?: readonly string[]
  httpClient?: ScmHttpClient
}): Promise<GitHubLabelActor | undefined> {
  const path = `/repos/${encodeOwnerRepo(input.ctx.ownerRepo)}/issues/${String(input.issueNumber)}/timeline?per_page=100`
  const res = await githubRequest(input.ctx, 'GET', path, {
    ...(input.httpClient !== undefined ? { httpClient: input.httpClient } : {}),
  })
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json)) {
    return undefined
  }

  const filterSet =
    input.labelFilter !== undefined && input.labelFilter.length > 0
      ? new Set(input.labelFilter.map(l => l.trim().toLowerCase()))
      : null

  let matchedActor: { login: string; authorAssociation?: string; labelName?: string } | undefined
  for (let i = res.json.length - 1; i >= 0; i -= 1) {
    const ev = asRecord(res.json[i])
    if (ev === null || ev.event !== 'labeled') continue
    const labelObj = asRecord(ev.label)
    const labelName = typeof labelObj?.name === 'string' ? labelObj.name.trim() : undefined
    if (filterSet !== null && (labelName === undefined || !filterSet.has(labelName.toLowerCase()))) {
      continue
    }
    const actor = asRecord(ev.actor)
    const login = typeof actor?.login === 'string' ? actor.login.trim() : ''
    if (login.length === 0) continue
    const directAssoc =
      typeof ev.author_association === 'string'
        ? ev.author_association.trim().toUpperCase()
        : typeof actor?.author_association === 'string'
          ? actor.author_association.trim().toUpperCase()
          : undefined
    matchedActor = {
      login,
      ...(directAssoc !== undefined && directAssoc.length > 0 ? { authorAssociation: directAssoc } : {}),
      ...(labelName !== undefined ? { labelName } : {}),
    }
    break
  }

  if (matchedActor === undefined) return undefined
  if (matchedActor.authorAssociation !== undefined) {
    return {
      login: matchedActor.login,
      authorAssociation: matchedActor.authorAssociation,
      ...(matchedActor.labelName !== undefined ? { labelName: matchedActor.labelName } : {}),
    }
  }

  const normLogin = matchedActor.login.toLowerCase()
  if (input.trustedAuthors?.some(a => a.trim().replace(/^@+/, '').toLowerCase() === normLogin)) {
    return {
      login: matchedActor.login,
      authorAssociation: 'COLLABORATOR',
      ...(matchedActor.labelName !== undefined ? { labelName: matchedActor.labelName } : {}),
    }
  }

  const permPath = `/repos/${encodeOwnerRepo(input.ctx.ownerRepo)}/collaborators/${encodeURIComponent(matchedActor.login)}/permission`
  const permRes = await githubRequest(input.ctx, 'GET', permPath, {
    ...(input.httpClient !== undefined ? { httpClient: input.httpClient } : {}),
  }).catch(() => null)
  const permJson = permRes !== null && permRes.status >= 200 && permRes.status < 300 ? asRecord(permRes.json) : null
  return {
    login: matchedActor.login,
    authorAssociation: mapCollaboratorPermissionToAssociation(permJson?.permission),
    ...(matchedActor.labelName !== undefined ? { labelName: matchedActor.labelName } : {}),
  }
}

/**
 * 确定性执行人工确认后的 GitHub Staging Draft 写回（发评论 / 贴标 / 删标 / 关单）。
 */
export async function executeGitHubStagingDraft(input: {
  ctx: Pick<GitHubIssueRepoContext, 'account' | 'token' | 'proxyEnv'>
  draft: FlowStagingDraft
  httpClient?: ScmHttpClient
}): Promise<GitHubStagingDraftExecResult> {
  if (input.draft.platform !== 'github') {
    throw new ScmError('BAD_REQUEST', `暂不支持向平台 ${input.draft.platform} 执行 Staging Draft 写回`)
  }
  const parsed = parseGitHubIssueTargetRef(input.draft.targetRef)
  if (parsed === null) {
    throw new ScmError('BAD_REQUEST', `无效的 GitHub Issue 目标引用：${input.draft.targetRef}`)
  }
  const repoPath = `/repos/${encodeOwnerRepo(parsed.ownerRepo)}/issues/${String(parsed.issueNumber)}`
  const clientOpt = input.httpClient !== undefined ? { httpClient: input.httpClient } : {}

  if (input.draft.kind === 'comment') {
    const body = (input.draft.body ?? '').trim()
    if (body.length === 0) throw new ScmError('BAD_REQUEST', '评论草稿正文不能为空')
    const res = await githubRequest(input.ctx, 'POST', `${repoPath}/comments`, {
      ...clientOpt,
      body: { body },
    })
    if (res.status < 200 || res.status >= 300) {
      throw mapScmHttpError('GitHub', 'Issue 评论', res, input.ctx.token, '发送 GitHub Issue 评论失败')
    }
    return { status: res.status, actionSummary: `已向 ${parsed.ownerRepo}#${parsed.issueNumber} 发送评论` }
  }

  if (input.draft.kind === 'add_labels') {
    const labels = (input.draft.labels ?? []).map(l => l.trim()).filter(l => l.length > 0)
    if (labels.length === 0) throw new ScmError('BAD_REQUEST', '贴标草稿未包含有效标签')
    const res = await githubRequest(input.ctx, 'POST', `${repoPath}/labels`, {
      ...clientOpt,
      body: { labels },
    })
    if (res.status < 200 || res.status >= 300) {
      throw mapScmHttpError('GitHub', 'Issue 标签', res, input.ctx.token, '添加 GitHub Issue 标签失败')
    }
    return {
      status: res.status,
      actionSummary: `已为 ${parsed.ownerRepo}#${parsed.issueNumber} 添加标签 [${labels.join(', ')}]`,
    }
  }

  if (input.draft.kind === 'remove_labels') {
    const labels = (input.draft.labels ?? []).map(l => l.trim()).filter(l => l.length > 0)
    if (labels.length === 0) throw new ScmError('BAD_REQUEST', '移除标签草稿未包含有效标签')
    let lastStatus = 200
    for (const label of labels) {
      const res = await githubRequest(
        input.ctx,
        'DELETE',
        `${repoPath}/labels/${encodeURIComponent(label)}`,
        clientOpt,
      )
      if (res.status !== 404 && (res.status < 200 || res.status >= 300)) {
        throw mapScmHttpError('GitHub', 'Issue 标签', res, input.ctx.token, `移除标签 ${label} 失败`)
      }
      lastStatus = res.status
    }
    return {
      status: lastStatus,
      actionSummary: `已为 ${parsed.ownerRepo}#${parsed.issueNumber} 移除标签 [${labels.join(', ')}]`,
    }
  }

  // close_issue
  const commentBody = (input.draft.body ?? '').trim()
  if (commentBody.length > 0) {
    const commentRes = await githubRequest(input.ctx, 'POST', `${repoPath}/comments`, {
      ...clientOpt,
      body: { body: commentBody },
    })
    if (commentRes.status < 200 || commentRes.status >= 300) {
      throw mapScmHttpError('GitHub', 'Issue 评论', commentRes, input.ctx.token, '关单前发送说明评论失败')
    }
  }
  const closeRes = await githubRequest(input.ctx, 'PATCH', repoPath, {
    ...clientOpt,
    body: { state: 'closed' },
  })
  if (closeRes.status < 200 || closeRes.status >= 300) {
    throw mapScmHttpError('GitHub', 'Issue', closeRes, input.ctx.token, '关闭 GitHub Issue 失败')
  }
  return {
    status: closeRes.status,
    actionSummary: `已关闭 ${parsed.ownerRepo}#${parsed.issueNumber}`,
  }
}

export async function executeGitHubStagingDraftFromScm(input: {
  draft: FlowStagingDraft
  projectPath?: string
  accountId?: string
  resolveIssueRepoContext: (source: GitHubIssueTriggerSource) => Promise<GitHubIssueRepoContext | null>
  findAccountByHost: (host: string, provider?: 'github' | 'gitlab') => Promise<ScmAccountWithSecret | null>
  getProxyEnv?: () =>
    | Readonly<Record<string, string | undefined>>
    | Promise<Readonly<Record<string, string | undefined>>>
  httpClient?: ScmHttpClient
}): Promise<GitHubStagingDraftExecResult> {
  const parsed = parseGitHubIssueTargetRef(input.draft.targetRef)
  let ctx: GitHubIssueRepoContext | null = null
  if (input.accountId !== undefined && parsed !== null) {
    ctx = await input.resolveIssueRepoContext({
      accountId: input.accountId,
      owner: parsed.owner,
      repo: parsed.repo,
    })
  } else if (input.projectPath !== undefined) {
    ctx = await input.resolveIssueRepoContext({ projectPath: input.projectPath }).catch(() => null)
  }
  if (ctx === null && parsed !== null) {
    const found = await input.findAccountByHost('github.com', 'github')
    const proxyEnv = await input.getProxyEnv?.()
    if (found !== null) {
      ctx = {
        account: found.account,
        token: found.token,
        owner: parsed.owner,
        repo: parsed.repo,
        ownerRepo: parsed.ownerRepo,
        ...(proxyEnv !== undefined ? { proxyEnv } : {}),
      }
    }
  }
  if (ctx === null) {
    throw new ScmError('UNAUTHORIZED', '未找到可用的 GitHub 账号凭据，无法执行 Staging Draft 写回')
  }
  return executeGitHubStagingDraft({
    ctx,
    draft: input.draft,
    ...(input.httpClient !== undefined ? { httpClient: input.httpClient } : {}),
  })
}

export async function resolveGitHubIssueRepoContextFromScm(input: {
  source: GitHubIssueTriggerSource
  getAccountWithSecret: (accountId: string) => Promise<ScmAccountWithSecret | null>
  findAccountByHost: (host: string, provider?: 'github' | 'gitlab') => Promise<ScmAccountWithSecret | null>
  resolveProjectRemote: (projectPath: string) => Promise<{
    ownerRepo?: string
    host?: string
    provider?: 'github' | 'gitlab'
    accountId?: string
  } | null>
  getProxyEnv?: () =>
    | Readonly<Record<string, string | undefined>>
    | Promise<Readonly<Record<string, string | undefined>>>
}): Promise<GitHubIssueRepoContext | null> {
  const proxyEnv = await input.getProxyEnv?.()
  if ('accountId' in input.source) {
    const found = await input.getAccountWithSecret(input.source.accountId)
    if (found === null || found.account.provider !== 'github' || found.token.length === 0) return null
    return {
      account: found.account,
      token: found.token,
      owner: input.source.owner,
      repo: input.source.repo,
      ownerRepo: `${input.source.owner}/${input.source.repo}`,
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
    }
  }

  const remote = await input.resolveProjectRemote(input.source.projectPath)
  if (remote?.ownerRepo === undefined) return null
  const slashIdx = remote.ownerRepo.indexOf('/')
  if (slashIdx <= 0 || slashIdx >= remote.ownerRepo.length - 1) return null
  const owner = remote.ownerRepo.slice(0, slashIdx)
  const repo = remote.ownerRepo.slice(slashIdx + 1)

  const matched =
    remote.accountId !== undefined
      ? await input.getAccountWithSecret(remote.accountId)
      : remote.host !== undefined
        ? await input.findAccountByHost(remote.host, 'github')
        : null
  if (matched === null || matched.account.provider !== 'github' || matched.token.length === 0) {
    return null
  }
  return {
    account: matched.account,
    token: matched.token,
    owner,
    repo,
    ownerRepo: remote.ownerRepo,
    projectPath: input.source.projectPath,
    ...(proxyEnv !== undefined ? { proxyEnv } : {}),
  }
}
