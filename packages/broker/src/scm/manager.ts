import type {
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
import { createGitLabAdapter, type GitLabAdapter } from './gitlab.js'
import type { ResolvedGitAuth } from '../git/gitAuth.js'
import { ScmError } from './errors.js'
import type { ScmHttpClient } from './httpClient.js'
import type { FailedCheckLogResult, ScmPollResult } from './monitorUtils.js'
import { inferProviderFromHost } from '../git/remoteUrl.js'
import { writeTaskRemoteStatus } from './remoteStatusStore.js'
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

export interface ScmManager {
  accountList(): Promise<ScmAccountSummary[]>
  accountPut(input: ScmAccountPutBody): Promise<ScmAccountSummary>
  accountDelete(accountId: string): Promise<void>
  accountTest(accountId: string): Promise<ScmAccountTestResponse>
  projectGet(projectPath: string): Promise<ScmProjectGetResponse>
  projectPut(projectPath: string, config: ProjectScmConfig): Promise<ScmProjectPutResponse>
  prCreate(input: ScmPrCreateBody): Promise<ScmPrCreateResponse>
  resolveGitAuth(repoRoot: string, remoteName?: string): Promise<ResolvedGitAuth | null>
  getProjectTaskDefaults(
    projectPath: string,
  ): Promise<{
    copyPatterns?: string[]
    setupCommand?: string
    defaultTaskMode?: ProjectScmConfig['defaultTaskMode']
    deliveryDefaults?: ProjectDeliveryDefaults
  } | null>
  isProjectScmBound(projectPath: string): Promise<boolean>
  resolveTaskRemote(meta: {
    cwd: string
    projectPath?: string
    worktree?: { path: string; branch: string; baseBranch: string }
    workspace?: { mode: 'worktree' | 'inplace' | 'copy' }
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
}

function emptyCiSummary(): TaskCiSummary {
  return {
    state: 'none',
    total: 0,
    passed: 0,
    failed: 0,
    pending: 0,
    checks: [],
  }
}

export function createScmManager(deps: ScmManagerDeps): ScmManager {
  const now = deps.now ?? (() => new Date())
  const store = deps.store ?? createScmStore(deps.brokerRoot, now)
  const github = deps.github ?? createGitHubAdapter(deps.httpClient)
  const gitlab = deps.gitlab ?? createGitLabAdapter(deps.httpClient)

  function requireGit(): GitManager {
    const git = deps.getGit()
    if (git === undefined) {
      throw new ScmError('SERVICE_UNAVAILABLE', 'Git 服务未就绪')
    }
    return git
  }

  async function resolveProjectConfigForRoot(rootPath: string): Promise<{
    config: ProjectScmConfig | null
    detected: GitRemoteInfoResponse
  }> {
    const git = requireGit()
    const detected = await git.remoteInfo({ root: rootPath })
    let config = await store.getProjectConfig(rootPath)
    if (config === null && git.resolveMainRepoRoot !== undefined) {
      const mainRoot = await git.resolveMainRepoRoot(rootPath).catch(() => null)
      if (mainRoot !== null && mainRoot !== rootPath) {
        config = await store.getProjectConfig(mainRoot)
      }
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

  async function accountList(): Promise<ScmAccountSummary[]> {
    return store.listAccounts()
  }

  async function accountPut(input: ScmAccountPutBody): Promise<ScmAccountSummary> {
    return store.putAccount(input)
  }

  async function accountDelete(accountId: string): Promise<void> {
    await store.deleteAccount(accountId)
  }

  async function accountTest(accountId: string): Promise<ScmAccountTestResponse> {
    const found = await store.getAccountWithSecret(accountId)
    if (found === null) {
      throw new ScmError('NOT_FOUND', `未找到远端账号：${accountId}`)
    }
    const proxyEnv = await deps.getProxyEnv?.()
    const result =
      found.account.provider === 'github'
        ? await github.testAccount({
            account: found.account,
            token: found.token,
            ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          })
        : await gitlab.testAccount({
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
    const saved = await store.getProjectConfig(projectPath)
    if (git !== undefined && git.inspectDirectory !== undefined) {
      const inspected = await git.inspectDirectory(projectPath)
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
    const fallbackRemote = pickRemote(detected)?.name ?? 'origin'
    const config: ProjectScmConfig = saved ?? {
      remoteName: fallbackRemote,
      ...(detected.defaultBranch !== undefined ? { defaultBranch: detected.defaultBranch } : {}),
      ciMonitorEnabled: isGitRepo && detected.remotes.length > 0,
    }
    return {
      detected,
      config,
      vcsKind: !isGitRepo ? 'non-git' : detected.remotes.length > 0 ? 'git-remote' : 'git-local',
      isGitRepo,
    }
  }

  async function projectPut(
    projectPath: string,
    config: ProjectScmConfig,
  ): Promise<ScmProjectPutResponse> {
    const saved = await store.putProjectConfig(projectPath, config)
    return { config: saved }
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

  async function isProjectScmBound(projectPath: string): Promise<boolean> {
    try {
      const { config, detected } = await resolveProjectConfigForRoot(projectPath)
      const targetRemote = pickRemote(detected, config?.remoteName)
      if (targetRemote === undefined || targetRemote.ownerRepo === undefined) return false
      const matched = await resolveAccountForRemote(targetRemote, config?.accountId)
      return matched !== null
    } catch {
      return false
    }
  }

  async function prCreate(input: ScmPrCreateBody): Promise<ScmPrCreateResponse> {
    const git = requireGit()
    const meta = await readChatMeta(deps.brokerRoot, input.chatId)
    if (meta === null) {
      throw new ScmError('NOT_FOUND', `对话不存在：${input.chatId}`)
    }
    const workRoot = meta.worktree?.path ?? meta.cwd
    const projectRoot = meta.projectPath ?? meta.cwd

    const status = await git.status({ root: workRoot })
    const branch = meta.worktree?.branch ?? status.branch
    if (branch === undefined || branch === null || branch.length === 0 || branch === 'HEAD') {
      throw new ScmError('BAD_REQUEST', '当前处于游离 HEAD 状态，无法创建 PR/MR')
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
      input.baseBranch ??
      config?.defaultBranch ??
      meta.worktree?.baseBranch ??
      detected.defaultBranch ??
      'main'
    const proxyEnv = await deps.getProxyEnv?.()

    const created =
      provider === 'github'
        ? await github.createPr({
            account: matched.account,
            token: matched.token,
            ownerRepo: targetRemote.ownerRepo,
            head: branch,
            base: baseBranch,
            title: input.title,
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.draft !== undefined ? { draft: input.draft } : {}),
            ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          })
        : await gitlab.createPr({
            account: matched.account,
            token: matched.token,
            ownerRepo: targetRemote.ownerRepo,
            head: branch,
            base: baseBranch,
            title: input.title,
            ...(input.body !== undefined ? { body: input.body } : {}),
            ...(input.draft !== undefined ? { draft: input.draft } : {}),
            ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          })

    let ci = emptyCiSummary()
    try {
      const latest =
        provider === 'github'
          ? await github.fetchBranchRemoteStatus({
              account: matched.account,
              token: matched.token,
              ownerRepo: targetRemote.ownerRepo,
              branch,
              baseBranch,
              ...(created.headSha !== undefined ? { headSha: created.headSha } : {}),
              now: now(),
              ...(proxyEnv !== undefined ? { proxyEnv } : {}),
            })
          : await gitlab.fetchBranchRemoteStatus({
              account: matched.account,
              token: matched.token,
              ownerRepo: targetRemote.ownerRepo,
              branch,
              baseBranch,
              ...(created.headSha !== undefined ? { headSha: created.headSha } : {}),
              now: now(),
              ...(proxyEnv !== undefined ? { proxyEnv } : {}),
            })
      ci = latest.ci
    } catch {
      // ignore non-fatal CI lookup error right after PR/MR creation
    }

    const remoteStatus: TaskRemoteStatus = {
      provider,
      host: targetRemote.host ?? matched.account.host,
      ownerRepo: targetRemote.ownerRepo,
      branch,
      baseBranch,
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

  async function resolveTaskRemote(meta: {
    cwd: string
    projectPath?: string
    worktree?: { path: string; branch: string; baseBranch: string }
    workspace?: { mode: 'worktree' | 'inplace' | 'copy' }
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
    const input = {
      account: ctx.account,
      token: ctx.token,
      ownerRepo: ctx.ownerRepo,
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
      ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
    }
    const result =
      ctx.provider === 'github'
        ? await github.pollBranchRemoteStatus(input)
        : await gitlab.pollBranchRemoteStatus(input)
    if (ctx.host !== result.status.host) {
      return { ...result, status: { ...result.status, host: ctx.host } }
    }
    return result
  }

  async function enableAutoMerge(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; headSha?: string; nodeId?: string; mergeMethod: TaskMergeMethod },
  ): Promise<AutoMergeAttemptResult> {
    if (ctx.provider === 'github') {
      return github.enableAutoMerge({
        account: ctx.account,
        token: ctx.token,
        ownerRepo: ctx.ownerRepo,
        prNumber: opts.prNumber,
        ...(opts.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
        mergeMethod: opts.mergeMethod,
        ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
      })
    }
    return gitlab.enableAutoMerge({
      account: ctx.account,
      token: ctx.token,
      ownerRepo: ctx.ownerRepo,
      prNumber: opts.prNumber,
      ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
      mergeMethod: opts.mergeMethod,
      ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
    })
  }

  async function disableAutoMerge(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; nodeId?: string },
  ): Promise<{ ok: boolean; reason?: string }> {
    if (ctx.provider === 'github') {
      return github.disableAutoMerge({
        account: ctx.account,
        token: ctx.token,
        ownerRepo: ctx.ownerRepo,
        prNumber: opts.prNumber,
        ...(opts.nodeId !== undefined ? { nodeId: opts.nodeId } : {}),
        ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
      })
    }
    return gitlab.disableAutoMerge({
      account: ctx.account,
      token: ctx.token,
      ownerRepo: ctx.ownerRepo,
      prNumber: opts.prNumber,
      ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
    })
  }

  async function mergePr(
    ctx: ResolvedTaskRemoteContext,
    opts: { prNumber: number; headSha?: string; mergeMethod: TaskMergeMethod },
  ): Promise<MergePrResult> {
    if (ctx.provider === 'github') {
      return github.mergePr({
        account: ctx.account,
        token: ctx.token,
        ownerRepo: ctx.ownerRepo,
        prNumber: opts.prNumber,
        ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
        mergeMethod: opts.mergeMethod,
        ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
      })
    }
    return gitlab.mergePr({
      account: ctx.account,
      token: ctx.token,
      ownerRepo: ctx.ownerRepo,
      prNumber: opts.prNumber,
      ...(opts.headSha !== undefined ? { headSha: opts.headSha } : {}),
      mergeMethod: opts.mergeMethod,
      ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
    })
  }

  async function fetchFailedCheckLog(
    ctx: ResolvedTaskRemoteContext,
    checkId: string,
  ): Promise<FailedCheckLogResult> {
    const input = {
      account: ctx.account,
      token: ctx.token,
      ownerRepo: ctx.ownerRepo,
      checkId,
      ...(ctx.proxyEnv !== undefined ? { proxyEnv: ctx.proxyEnv } : {}),
    }
    return ctx.provider === 'github'
      ? github.fetchFailedCheckLog(input)
      : gitlab.fetchFailedCheckLog(input)
  }

  return {
    accountList,
    accountPut,
    accountDelete,
    accountTest,
    projectGet,
    projectPut,
    prCreate,
    resolveGitAuth,
    getProjectTaskDefaults,
    isProjectScmBound,
    resolveTaskRemote,
    pollTaskRemote,
    enableAutoMerge,
    disableAutoMerge,
    mergePr,
    fetchFailedCheckLog,
  }
}
