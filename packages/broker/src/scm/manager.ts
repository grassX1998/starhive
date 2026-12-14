import type {
  FlowStagingDraft,
  GitHubIssueTriggerSource,
  GitRemoteEntry,
  GitRemoteInfoResponse,
  ProjectDeliveryDefaults,
  ProjectScmConfig,
  ScmAccountPutBody,
  ScmAccountSummary,
  ScmAccountTestResponse,
  ScmPrCreateBody,
  ScmPrCreateResponse,
  ScmProjectGetResponse,
  ScmProjectPutResponse,
  ScmProvider,
  TaskCiSummary,
  TaskMergeMethod,
  TaskRemoteStatus,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import {
  createGitHubAdapter,
  type AutoMergeAttemptResult,
  type GitHubAdapter,
  type MergePrResult,
} from './github.js'
import {
  executeGitHubStagingDraftFromScm,
  resolveGitHubIssueRepoContextFromScm,
  type GitHubIssueRepoContext,
  type GitHubStagingDraftExecResult,
} from './githubIssues.js'
import { createGitLabAdapter, type GitLabAdapter } from './gitlab.js'
import type { ResolvedGitAuth } from '../git/gitAuth.js'
import { ScmError } from './errors.js'
import type { ScmHttpClient } from './httpClient.js'
import type { FailedCheckLogResult, ScmPollResult } from './monitorUtils.js'
import { inferProviderFromHost } from '../git/remoteUrl.js'
import { readTaskRemoteStatus, writeTaskRemoteStatus } from './remoteStatusStore.js'
import { createScmStore, type ScmAccountWithSecret, type ScmStore } from './store.js'

export interface ResolvedTaskRemoteContext {
  config: ProjectScmConfig | null
  remoteName?: string
  host: string
  ownerRepo: string
  provider: ScmProvider
  account: ScmAccountSummary
  token: string
  branch: string
  baseBranch: string
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface ScmManagerDeps {
  brokerRoot: string
  getGit(): GitManager | undefined
  getProxyEnv?: () =>
    | Readonly<Record<string, string | undefined>>
    | Promise<Readonly<Record<string, string | undefined>>>
  onRemoteStatusUpdated?: (chatId: string, remoteStatus: TaskRemoteStatus) => void | Promise<void>
  httpClient?: ScmHttpClient
  now?: () => Date
  store?: ScmStore
  github?: GitHubAdapter
  gitlab?: GitLabAdapter
}

export interface ScmPrUpdateInput {
  chatId: string
  title?: string
  body?: string
}

export interface ScmManager {
  accountList(): Promise<ScmAccountSummary[]>
  accountPut(input: ScmAccountPutBody): Promise<ScmAccountSummary>
  accountDelete(accountId: string): Promise<void>
  accountTest(accountId: string): Promise<ScmAccountTestResponse>
  projectGet(projectPath: string): Promise<ScmProjectGetResponse>
  projectPut(projectPath: string, config: ProjectScmConfig): Promise<ScmProjectPutResponse>
  prCreate(input: ScmPrCreateBody): Promise<ScmPrCreateResponse>
  prUpdate(input: ScmPrUpdateInput): Promise<ScmPrCreateResponse>
  resolveGitAuth(repoRoot: string, remoteName?: string): Promise<ResolvedGitAuth | null>
  getProjectTaskDefaults(
    projectPath: string,
  ): Promise<{
    copyPatterns?: string[]
    setupCommand?: string
    defaultTaskMode?: ProjectScmConfig['defaultTaskMode']
    deliveryDefaults?: ProjectDeliveryDefaults
  } | null>
  isProjectScmBound(projectPath: string, opts?: { detected?: GitRemoteInfoResponse; mainRepoRoot?: string | null }): Promise<boolean>
  resolveTaskRemote(meta: {
    cwd: string
    projectPath?: string
    worktree?: { path: string; branch: string; baseBranch: string }
    workspace?: { mode: 'worktree' | 'inplace' | 'copy' | 'none' }
  }): Promise<ResolvedTaskRemoteContext | null>
  pollTaskRemote(
    ctx: ResolvedTaskRemoteContext,
    opts?: {
      headSha?: string
      etag?: string
      etagSha?: string
      etagPipelineId?: number
      previous?: TaskRemoteStatus
    },
  ): Promise<ScmPollResult>
  enableAutoMerge(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; headSha?: string; nodeId?: string; mergeMethod: TaskMergeMethod },
  ): Promise<AutoMergeAttemptResult>
  disableAutoMerge(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; nodeId?: string },
  ): Promise<{ ok: boolean; reason?: string }>
  mergePr(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; headSha?: string; mergeMethod: TaskMergeMethod },
  ): Promise<MergePrResult>
  fetchFailedCheckLog(ctx: ResolvedTaskRemoteContext, checkId: string): Promise<FailedCheckLogResult>
  resolveIssueRepoContext(source: GitHubIssueTriggerSource): Promise<GitHubIssueRepoContext | null>
  executeIssueStagingDraft(input: { draft: FlowStagingDraft; projectPath?: string; accountId?: string }): Promise<GitHubStagingDraftExecResult>
}

function emptyCiSummary(): TaskCiSummary {
  return { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] }
}

export function createScmManager(deps: ScmManagerDeps): ScmManager {
  const now = deps.now ?? (() => new Date())
  const store = deps.store ?? createScmStore(deps.brokerRoot, now)
  const github = deps.github ?? createGitHubAdapter(deps.httpClient)
  const gitlab = deps.gitlab ?? createGitLabAdapter(deps.httpClient)
  const adapterFor = (provider: ScmProvider) => (provider === 'github' ? github : gitlab)
  const baseAdapterArgs = (ctx: {
    account: ScmAccountSummary
    token: string
    ownerRepo: string
    proxyEnv?: Readonly<Record<string, string | undefined>>
  }) => ({
    account: ctx.account,
    token: ctx.token,
    ownerRepo: ctx.ownerRepo,
    ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
  })

  function requireGit(): GitManager {
    const git = deps.getGit()
    if (git === undefined) {
      throw new ScmError('SERVICE_UNAVAILABLE', 'Git 服务未就绪')
    }
    return git
  }

  async function resolveProjectConfigForRoot(
    rootPath: string,
    opts?: { detected?: GitRemoteInfoResponse; mainRepoRoot?: string | null },
  ): Promise<{ config: ProjectScmConfig | null; detected: GitRemoteInfoResponse }> {
    const git = opts?.detected !== undefined ? deps.getGit() : requireGit()
    const detected = opts?.detected ?? (await git!.remoteInfo({ root: rootPath }))
    const hasRemotes = detected.remotes.length > 0
    let config = await store.getProjectConfig(rootPath, { hasRemotes })
    if (config === null) {
      const mainRoot = opts?.mainRepoRoot !== undefined
        ? opts.mainRepoRoot
        : git?.resolveMainRepoRoot !== undefined ? await git.resolveMainRepoRoot(rootPath).catch(() => null) : null
      if (mainRoot !== null && mainRoot !== rootPath) config = await store.getProjectConfig(mainRoot, { hasRemotes })
    }
    return { config, detected }
  }

  function pickRemote(
    detected: GitRemoteInfoResponse,
    preferredName?: string,
  ): GitRemoteEntry | undefined {
    if (preferredName !== undefined) {
      const byName = detected.remotes.find(item => item.name === preferredName)
      if (byName !== undefined) return byName
    }
    return (
      detected.remotes.find(item => item.name === 'origin') ??
      detected.remotes[0]
    )
  }

  async function resolveAccountForRemote(
    remote: GitRemoteEntry | undefined,
    explicitAccountId?: string,
  ): Promise<ScmAccountWithSecret | null> {
    if (explicitAccountId !== undefined) {
      return store.getAccountWithSecret(explicitAccountId)
    }
    if (remote?.host !== undefined) {
      return store.findAccountByHost(remote.host, remote.provider)
    }
    return null
  }

  async function accountTest(accountId: string): Promise<ScmAccountTestResponse> {
    const found = await store.getAccountWithSecret(accountId)
    if (found === null) {
      throw new ScmError('NOT_FOUND', `未找到远端账号：${accountId}`)
    }
    const proxyEnv = await deps.getProxyEnv?.()
    const result = await adapterFor(found.account.provider).testAccount({
      account: found.account,
      token: found.token,
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
    })
    if (result.ok && result.username !== undefined) {
      await store.updateUsername(accountId, result.username).catch(() => undefined)
    }
    return result
  }

  async function projectGet(projectPath: string): Promise<ScmProjectGetResponse> {
    const git = deps.getGit()
    if (git !== undefined && git.inspectDirectory !== undefined) {
      const inspected = await git.inspectDirectory(projectPath)
      const saved = await store.getProjectConfig(projectPath, { hasRemotes: inspected.hasRemotes })
      const detected: GitRemoteInfoResponse = {
        remotes: inspected.remotes,
        ...(inspected.defaultBranch !== undefined ? { defaultBranch: inspected.defaultBranch } : {}),
      }
      const fallbackRemote = pickRemote(detected)?.name ?? 'origin'
      const config: ProjectScmConfig = saved ?? {
        remoteName: fallbackRemote,
        ...(detected.defaultBranch !== undefined ? { defaultBranch: detected.defaultBranch } : {}),
        ciMonitorEnabled: inspected.hasRemotes,
      }
      return {
        detected,
        config,
        vcsKind: inspected.vcsKind,
        isGitRepo: inspected.isGitRepo,
      }
    }
    const reqGit = requireGit()
    let detected: GitRemoteInfoResponse = { remotes: [] }
    let isGitRepo = true
    try {
      detected = await reqGit.remoteInfo({ root: projectPath })
    } catch {
      isGitRepo = false
    }
    const hasRemotes = isGitRepo && detected.remotes.length > 0
    const saved = await store.getProjectConfig(projectPath, { hasRemotes })
    const fallbackRemote = pickRemote(detected)?.name ?? 'origin'
    const config: ProjectScmConfig = saved ?? {
      remoteName: fallbackRemote,
      ...(detected.defaultBranch !== undefined ? { defaultBranch: detected.defaultBranch } : {}),
      ciMonitorEnabled: hasRemotes,
    }
    return {
      detected,
      config,
      vcsKind: !isGitRepo ? 'non-git' : hasRemotes ? 'git-remote' : 'git-local',
      isGitRepo,
    }
  }

  async function projectPut(projectPath: string, config: ProjectScmConfig): Promise<ScmProjectPutResponse> {
    const git = deps.getGit()
    const hasRemotes = git !== undefined ? await git.remoteInfo({ root: projectPath }).then(i => i.remotes.length > 0).catch(() => false) : undefined
    return { config: await store.putProjectConfig(projectPath, config, hasRemotes !== undefined ? { hasRemotes } : undefined) }
  }

  async function resolveGitAuth(
    repoRoot: string,
    remoteName?: string,
  ): Promise<ResolvedGitAuth | null> {
    const { config, detected } = await resolveProjectConfigForRoot(repoRoot)
    const targetRemote = pickRemote(detected, remoteName ?? config?.remoteName)
    if (targetRemote === undefined) return null

    const matched = await resolveAccountForRemote(targetRemote, config?.accountId)
    const proxyEnv = await deps.getProxyEnv?.()

    return {
      ...(matched !== null
        ? { provider: matched.account.provider }
        : targetRemote.provider !== undefined
          ? { provider: targetRemote.provider }
          : {}),
      ...(matched !== null
        ? { host: matched.account.host }
        : targetRemote.host !== undefined
          ? { host: targetRemote.host }
          : {}),
      transport: targetRemote.transport,
      ...(matched !== null ? { token: matched.token } : {}),
      ...(config?.preferHttpsWithToken !== undefined
        ? { preferHttpsWithToken: config.preferHttpsWithToken }
        : {}),
      proxyMode: matched?.account.proxyMode ?? 'auto',
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
    }
  }

  async function getProjectTaskDefaults(
    projectPath: string,
  ): Promise<{
    copyPatterns?: string[]
    setupCommand?: string
    defaultTaskMode?: ProjectScmConfig['defaultTaskMode']
    deliveryDefaults?: ProjectDeliveryDefaults
  } | null> {
    const saved = await store.getProjectConfig(projectPath)
    if (saved === null) return null
    return {
      ...(saved.worktreeInclude !== undefined ? { copyPatterns: saved.worktreeInclude } : {}),
      ...(saved.setupCommand !== undefined ? { setupCommand: saved.setupCommand } : {}),
      ...(saved.defaultTaskMode !== undefined ? { defaultTaskMode: saved.defaultTaskMode } : {}),
      ...(saved.deliveryDefaults !== undefined
        ? { deliveryDefaults: saved.deliveryDefaults }
        : {}),
    }
  }

  async function isProjectScmBound(
    projectPath: string,
    opts?: { detected?: GitRemoteInfoResponse; mainRepoRoot?: string | null },
  ): Promise<boolean> {
    try {
      const { config, detected } = await resolveProjectConfigForRoot(projectPath, opts)
      const targetRemote = pickRemote(detected, config?.remoteName)
      if (targetRemote === undefined || targetRemote.ownerRepo === undefined) return false
      return (await resolveAccountForRemote(targetRemote, config?.accountId)) !== null
    } catch { return false }
  }

  async function resolveChatPrContext(chatId: string, baseBranchOverride?: string) {
    const git = requireGit()
    const meta = await readChatMeta(deps.brokerRoot, chatId)
    if (meta === null) {
      throw new ScmError('NOT_FOUND', `对话不存在：${chatId}`)
    }
    const workRoot = meta.worktree?.path ?? meta.cwd
    const projectRoot = meta.projectPath ?? meta.cwd

    const status = await git.status({ root: workRoot })
    const branch = meta.worktree?.branch ?? status.branch
    if (branch === undefined || branch === null || branch.length === 0 || branch === 'HEAD') {
      throw new ScmError('BAD_REQUEST', '当前处于游离 HEAD 状态，无法操作 PR/MR')
    }

    const { config, detected } = await resolveProjectConfigForRoot(projectRoot)
    const targetRemote = pickRemote(detected, config?.remoteName)
    if (targetRemote === undefined || targetRemote.ownerRepo === undefined) {
      throw new ScmError('BAD_REQUEST', '未检测到有效的远端 Git 仓库地址（owner/repo）')
    }

    const matched = await resolveAccountForRemote(targetRemote, config?.accountId)
    if (matched === null) {
      throw new ScmError(
        'UNAUTHORIZED',
        '未绑定对应远端仓库账号或令牌，请先在「设置 → 远端仓库」或「项目设置」中配置',
      )
    }

    const provider: ScmProvider =
      matched.account.provider ??
      targetRemote.provider ??
      inferProviderFromHost(targetRemote.host) ??
      'github'
    const baseBranch =
      baseBranchOverride ??
      config?.defaultBranch ??
      meta.worktree?.baseBranch ??
      detected.defaultBranch ??
      'main'
    const proxyEnv = await deps.getProxyEnv?.()
    return {
      branch,
      baseBranch,
      provider,
      host: targetRemote.host ?? matched.account.host,
      ownerRepo: targetRemote.ownerRepo,
      account: matched.account,
      token: matched.token,
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
    }
  }

  async function prCreate(input: ScmPrCreateBody): Promise<ScmPrCreateResponse> {
    const ctx = await resolveChatPrContext(input.chatId, input.baseBranch)
    const adapter = adapterFor(ctx.provider)
    const baseArgs = baseAdapterArgs(ctx)

    const created = await adapter.createPr({
      ...baseArgs,
      head: ctx.branch,
      base: ctx.baseBranch,
      title: input.title,
      ...(input.body !== undefined ? { body: input.body } : {}),
      ...(input.draft !== undefined ? { draft: input.draft } : {}),
    })

    let ci = emptyCiSummary()
    try {
      const latest = await adapter.fetchBranchRemoteStatus({
        ...baseArgs,
        branch: ctx.branch,
        baseBranch: ctx.baseBranch,
        ...(created.headSha !== undefined ? { headSha: created.headSha } : {}),
        now: now(),
      })
      ci = latest.ci
    } catch {
      // ignore non-fatal CI lookup error right after PR/MR creation
    }

    const remoteStatus: TaskRemoteStatus = {
      provider: ctx.provider,
      host: ctx.host,
      ownerRepo: ctx.ownerRepo,
      branch: ctx.branch,
      baseBranch: ctx.baseBranch,
      ...(created.headSha !== undefined ? { headSha: created.headSha } : {}),
      pr: created.pr,
      ci,
      mergedIntoBase: created.pr.state === 'merged',
      syncedAt: now().toISOString(),
    }

    await writeTaskRemoteStatus(deps.brokerRoot, input.chatId, remoteStatus)
    await deps.onRemoteStatusUpdated?.(input.chatId, remoteStatus)

    return { pr: created.pr, remoteStatus }
  }

  async function prUpdate(input: ScmPrUpdateInput): Promise<ScmPrCreateResponse> {
    if (input.title === undefined && input.body === undefined) {
      throw new ScmError('BAD_REQUEST', '更新 PR/MR 至少需要提供 title 或 body')
    }
    let trimmedTitle: string | undefined
    if (input.title !== undefined) {
      trimmedTitle = input.title.trim()
      if (trimmedTitle.length === 0) throw new ScmError('BAD_REQUEST', 'PR 标题不能为空')
      if (trimmedTitle.length > 256) throw new ScmError('BAD_REQUEST', 'PR 标题长度不能超过 256 个字符')
    }
    if (input.body !== undefined && input.body.length > 65536) {
      throw new ScmError('BAD_REQUEST', 'PR 描述长度不能超过 65536 个字符')
    }

    const ctx = await resolveChatPrContext(input.chatId)
    const adapter = adapterFor(ctx.provider)
    const baseArgs = baseAdapterArgs(ctx)
    const cached = await readTaskRemoteStatus(deps.brokerRoot, input.chatId)
    let baseStatus =
      cached !== null && cached.ownerRepo === ctx.ownerRepo && cached.branch === ctx.branch
        ? cached
        : null
    let prNumber = baseStatus?.pr?.number
    if (prNumber === undefined) {
      const polled = await adapter.pollBranchRemoteStatus({
        ...baseArgs,
        branch: ctx.branch,
        baseBranch: ctx.baseBranch,
        now: now(),
      })
      baseStatus = polled.status
      prNumber = polled.status.pr?.number
    }
    if (prNumber === undefined) {
      throw new ScmError('NOT_FOUND', '当前分支尚未创建 PR/MR，请先使用 starhive-task pr create 创建')
    }

    const updated = await adapter.updatePr({
      ...baseArgs,
      prNumber,
      ...(trimmedTitle !== undefined ? { title: trimmedTitle } : {}),
      ...(input.body !== undefined ? { body: input.body } : {}),
    })

    const headSha = updated.headSha ?? baseStatus?.headSha
    const remoteStatus: TaskRemoteStatus = {
      provider: ctx.provider,
      host: ctx.host,
      ownerRepo: ctx.ownerRepo,
      branch: ctx.branch,
      baseBranch: baseStatus?.baseBranch ?? ctx.baseBranch,
      ...(headSha !== undefined ? { headSha } : {}),
      pr: updated.pr,
      ci: baseStatus?.ci ?? emptyCiSummary(),
      mergedIntoBase: updated.pr.state === 'merged',
      syncedAt: now().toISOString(),
      ...(baseStatus?.delivery !== undefined ? { delivery: baseStatus.delivery } : {}),
    }

    await writeTaskRemoteStatus(deps.brokerRoot, input.chatId, remoteStatus)
    await deps.onRemoteStatusUpdated?.(input.chatId, remoteStatus)

    return { pr: updated.pr, remoteStatus }
  }

  async function resolveTaskRemote(meta: {
    cwd: string
    projectPath?: string
    worktree?: { path: string; branch: string; baseBranch: string }
    workspace?: { mode: 'worktree' | 'inplace' | 'copy' | 'none' }
  }): Promise<ResolvedTaskRemoteContext | null> {
    if (meta.workspace !== undefined && meta.workspace.mode !== 'worktree') return null
    const git = deps.getGit()
    if (git === undefined) return null
    const workRoot = meta.worktree?.path ?? meta.cwd
    const projectRoot = meta.projectPath ?? meta.cwd
    let branch = meta.worktree?.branch
    if (branch === undefined || branch.length === 0) {
      const st = await git.status({ root: workRoot }).catch(() => null)
      if (st !== null && st.branch !== null && st.branch.length > 0 && st.branch !== 'HEAD') {
        branch = st.branch
      }
    }
    if (branch === undefined || branch.length === 0 || branch === 'HEAD') return null

    const resolved = await resolveProjectConfigForRoot(projectRoot).catch(() => null)
    if (resolved === null) return null
    const { config, detected } = resolved
    const targetRemote = pickRemote(detected, config?.remoteName)
    if (targetRemote === undefined || targetRemote.ownerRepo === undefined) return null

    const matched = await resolveAccountForRemote(targetRemote, config?.accountId)
    if (matched === null) return null

    const provider: ScmProvider =
      matched.account.provider ??
      targetRemote.provider ??
      inferProviderFromHost(targetRemote.host) ??
      'github'
    const baseBranch =
      config?.defaultBranch ?? meta.worktree?.baseBranch ?? detected.defaultBranch ?? 'main'
    const proxyEnv = await deps.getProxyEnv?.()
    return {
      config,
      remoteName: targetRemote.name,
      host: targetRemote.host ?? matched.account.host,
      ownerRepo: targetRemote.ownerRepo,
      provider,
      account: matched.account,
      token: matched.token,
      branch,
      baseBranch,
      ...(proxyEnv !== undefined ? { proxyEnv } : {}),
    }
  }

  async function pollTaskRemote(
    ctx: ResolvedTaskRemoteContext,
    opts: {
      headSha?: string
      etag?: string
      etagSha?: string
      etagPipelineId?: number
      previous?: TaskRemoteStatus
    } = {},
  ): Promise<ScmPollResult> {
    const result = await adapterFor(ctx.provider).pollBranchRemoteStatus({
      ...baseAdapterArgs(ctx),
      branch: ctx.branch,
      baseBranch: ctx.baseBranch,
      ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
      ...(opts.etag !== undefined ? { etag: opts.etag } : {}),
      ...(opts.etagSha !== undefined ? { etagSha: opts.etagSha } : {}),
      ...(opts.etagPipelineId !== undefined ? { etagPipelineId: opts.etagPipelineId } : {}),
      ...(opts.previous !== undefined
        ? {
            previousChecks: opts.previous.ci.checks,
            ...(opts.previous.pr !== undefined ? { previousPr: opts.previous.pr } : {}),
          }
        : {}),
      now: now(),
    })
    if (ctx.host !== result.status.host) {
      return { ...result, status: { ...result.status, host: ctx.host } }
    }
    return result
  }

  async function enableAutoMerge(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; headSha?: string; nodeId?: string; mergeMethod: TaskMergeMethod },
  ): Promise<AutoMergeAttemptResult> {
    return adapterFor(ctx.provider).enableAutoMerge({
      ...baseAdapterArgs(ctx),
      prNumber: opts.prNumber,
      ...(opts.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
      ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
      mergeMethod: opts.mergeMethod,
    })
  }

  async function disableAutoMerge(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; nodeId?: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    return adapterFor(ctx.provider).disableAutoMerge({
      ...baseAdapterArgs(ctx),
      prNumber: opts.prNumber,
      ...(opts.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
    })
  }

  async function mergePr(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; headSha?: string; mergeMethod: TaskMergeMethod },
  ): Promise<MergePrResult> {
    return adapterFor(ctx.provider).mergePr({
      ...baseAdapterArgs(ctx),
      prNumber: opts.prNumber,
      ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
      mergeMethod: opts.mergeMethod,
    })
  }

  async function fetchFailedCheckLog(ctx: ResolvedTaskRemoteContext, checkId: string): Promise<FailedCheckLogResult> {
    return adapterFor(ctx.provider).fetchFailedCheckLog({ ...baseAdapterArgs(ctx), checkId })
  }

  async function resolveIssueRepoContext(source: GitHubIssueTriggerSource): Promise<GitHubIssueRepoContext | null> {
    return resolveGitHubIssueRepoContextFromScm({
      source,
      getAccountWithSecret: id => store.getAccountWithSecret(id),
      findAccountByHost: (host, provider) => store.findAccountByHost(host, provider),
      resolveProjectRemote: async projectPath => {
        const { config, detected } = await resolveProjectConfigForRoot(projectPath)
        const target = pickRemote(detected, config?.remoteName)
        return target === undefined ? null : { ...(target.ownerRepo !== undefined ? { ownerRepo: target.ownerRepo } : {}), ...(target.host !== undefined ? { host: target.host } : {}), ...(target.provider !== undefined ? { provider: target.provider } : {}), ...(config?.accountId !== undefined ? { accountId: config.accountId } : {}) }
      },
      ...(deps.getProxyEnv !== undefined ? { getProxyEnv: deps.getProxyEnv } : {}),
    })
  }

  async function executeIssueStagingDraft(input: { draft: FlowStagingDraft; projectPath?: string; accountId?: string }): Promise<GitHubStagingDraftExecResult> {
    return executeGitHubStagingDraftFromScm({ ...input, resolveIssueRepoContext, findAccountByHost: (h, p) => store.findAccountByHost(h, p), ...(deps.getProxyEnv !== undefined ? { getProxyEnv: deps.getProxyEnv } : {}), ...(deps.httpClient !== undefined ? { httpClient: deps.httpClient } : {}) })
  }

  return {
    accountList: () => store.listAccounts(), accountPut: input => store.putAccount(input), accountDelete: accountId => store.deleteAccount(accountId),
    accountTest, projectGet, projectPut, prCreate, prUpdate, resolveGitAuth, getProjectTaskDefaults, isProjectScmBound,
    resolveTaskRemote, pollTaskRemote, enableAutoMerge, disableAutoMerge, mergePr, fetchFailedCheckLog, resolveIssueRepoContext, executeIssueStagingDraft,
  }
}
