import { randomUUID } from 'node:crypto'

import {
  areProjectPathsEqual, DEFAULT_ENGINE, deriveTaskDeliveryMode, getAgentPlugin,
  isBotUiWorkspacePath, isHiddenSystemWorkspacePath,
  type BrokerEvtBody, type ChatApprovalDecision, type DeviceSummary, type EngineName, type HostAgentPendingDecision,
  type HostAgentProjectOverview, type HostAgentScope, type HostAgentStateBoard,
  type HostAgentTaskConfirmation, type HostAgentTaskDigest, type HostAgentTaskRef,
  type TaskArchiveResponse, type TaskDeliveryOverride, type TaskIntent, type TaskRemoteStatus,
} from '@starhive/protocol'

import { listChatMetas, loadChatState, patchChatMeta, readChatMeta, withChatMetaLock, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { computeCopyWorkspaceDiff } from '../chat/storage/copyWorkspace.js'
import { deriveFallbackTitle } from '../chat/storage/snapshot-store.js'
import { countRunningTasks } from '../chat/storage/state-reducer.js'
import type { GitManager } from '../git/runner.js'; import type { Logger } from '../log.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'; import type { ScmManager } from '../scm/manager.js'
import { readTaskDeliveryState } from '../scm/deliveryStore.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { dedupeTaskDetailDelivery, extractLatestAssistantText, formatTaskDetailAssistantText, isTaskDetailContinuationSlice, type TaskDetailTextOptions } from '../shared/textSlice.js'
import { buildBlueprintRefPromptBlock } from './blueprintRefPrompt.js'; import { canAccessHostTask, isBotUiWorkspaceTask, isOwnedBotUiTask, matchSafeBotUiWorkspacePath } from './botUiWorkspaceAuth.js'
import type { TaskConfirmationStore } from './confirmationStore.js'; import { deviceWorkspacePathFor } from './deviceWorkspace.js'; import { assertTargetDeviceEngineReady } from './engineGuard.js'
import { pickTaskActivityFields, type HostControlEvent } from './eventBus.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, normalizeProjectPath, safeSliceChars, type ArchiveDigestRecord } from './storeHelpers.js'
import { SharedStateBoardCache } from './stateBoardCache.js'
import { buildRecentAutoArchivedTasks, isRecycleStalledTaskMeta } from './taskAutoRecycle.js'
import { validateHostForwardedAttachments } from './taskAttachments.js'
import { TaskBridgeEventTranslator } from './taskBridgeEvents.js'
import {
  buildTaskBotOrchestrator, collectTaskChangedFiles, collectTaskPendingDecisions, deriveProjectDeliveryMode, detectBaseRef,
  evaluateEventArchiveNonWorktreeGate, evaluateEventTurnLocalMergeGate, formatDecisionAnswers, inspectProjectVcsStatus,
  isTaskOwnedByBot, mergeTaskSourceTrust, normalizeApprovalDecision, pauseTaskDeliveryImpl, persistTaskNotifyPolicy, readTaskMissionProgress, resolveHostCreateTaskOptions, resumeTaskDeliveryImpl, taskProjectOf, upgradeLocalTaskToRemoteIfNeeded,
  type BotTaskOwnershipFilter, type HostCreateTaskInput, type HostMergeTaskLocalInput, type HostPauseTaskDeliveryInput, type HostPauseTaskDeliveryResult, type HostResumeTaskDeliveryInput, type HostResumeTaskDeliveryResult,
} from './taskBridgeHelpers.js'
import { promoteTaskWorkspaceImpl, sendToTaskImpl, type HostPromoteTaskWorkspaceInput, type HostPromoteTaskWorkspaceResult, type HostSendToTaskInput } from './taskPromoteBridge.js'
import { reopenTaskImpl, type HostReopenTaskInput, type HostReopenTaskResult } from './taskReopenBridge.js'
import { applyTaskCopyImpl, getTaskDiffImpl, rollbackTaskChangesImpl, type HostApplyTaskCopyInput, type HostGetTaskDiffInput, type HostRollbackTaskChangesInput } from './taskWorkspaceBridge.js'

export { normalizeApprovalDecision }

async function persistTaskAutoEventChainDepth(brokerRoot: string, chatId: string, depth: number | undefined): Promise<void> {
  if (depth === undefined || !Number.isFinite(depth) || depth <= 0) return
  const normalized = Math.trunc(depth)
  await withChatMetaLock(brokerRoot, chatId, async () => {
    const existing = await readChatMeta(brokerRoot, chatId)
    if (normalized > (existing?.autoEventChainDepth ?? 0)) await patchChatMeta(brokerRoot, chatId, { autoEventChainDepth: normalized })
  }).catch(() => undefined)
}

export interface HostTaskBridgeDeps {
  brokerRoot: string
  getChat: () => ChatManager | null
  getGit?: () => GitManager | undefined; getScm?: () => ScmManager | null
  getDeliveryAutopilot?: () => DeliveryAutopilot | null; onTriggerTaskMonitorChat?: (chatId: string) => void
  onTriggerTaskMonitorRepo?: (repoRoot: string) => void; logger?: Logger
  listManagedProjects: () => string[]
  confirmations?: TaskConfirmationStore
  countEnabledCrons: (scope?: HostAgentScope) => number
  countActiveTriggers?: () => number
  isIgnoredChat?: (chatId: string) => boolean
  getExtraActiveChatIds?: () => ReadonlySet<string>
  checkArchiveOwnership?: (meta: ChatMeta, origin: 'user' | 'event', actorDeviceId?: string) => { allowed: boolean; reason?: string }
  botOwnership?: BotTaskOwnershipFilter & { botName: string; selfDeviceId: string; hostname?: string }
  sharedBoardCache?: SharedStateBoardCache
  getAutoRecycleAt?: (chatId: string) => string | undefined; getRecycleBlockedReason?: (chatId: string) => string | undefined; getDefaultEngine?: () => EngineName; getSelfDeviceSummary?: () => DeviceSummary | undefined
  readArchiveDigests?: () => readonly ArchiveDigestRecord[]
  now?: () => Date
}

export class HostTaskBridge {
  private readonly now: () => Date
  private readonly deviceWorkspacePath: string
  private readonly events: TaskBridgeEventTranslator
  private readonly sharedCache: SharedStateBoardCache

  constructor(private readonly deps: HostTaskBridgeDeps) {
    this.now = deps.now ?? (() => new Date())
    this.deviceWorkspacePath = deviceWorkspacePathFor(deps.brokerRoot)
    this.sharedCache = deps.sharedBoardCache ?? new SharedStateBoardCache({ now: this.now })
    this.events = new TaskBridgeEventTranslator({
      brokerRoot: deps.brokerRoot,
      ...(deps.isIgnoredChat !== undefined ? { isIgnoredChat: deps.isIgnoredChat } : {}),
      isHostAlive: id => { const c = deps.getChat(); return c !== null && c.isHostAlive !== undefined ? c.isHostAlive(id) : true },
      now: this.now,
    })
  }

  invalidateStateBoardCache(): void { this.sharedCache.invalidateBoard() }
  invalidateProjectVcsCache(projectPath?: string): void { this.sharedCache.invalidateVcs(projectPath) }

  async resolveTaskRef(chatId: string, options?: { activeOnly?: boolean }): Promise<HostAgentTaskRef | null> {
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || (options?.activeOnly === true && (meta.archived === true || meta.closedAt !== undefined))) return null
    const fallbackTitle = meta.title !== undefined ? undefined : deriveFallbackTitle((await loadChatState(this.deps.brokerRoot, meta).catch(() => null))?.state.messages ?? [])
    return {
      chatId: meta.chatId, title: safeSliceChars(meta.title ?? fallbackTitle ?? meta.chatId, 200),
      projectPath: taskProjectOf(meta), ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
    }
  }

  /** 判定任务当前是否处于非阻塞的活跃执行态（主 Turn 运行中或存在活跃后台子任务，受 isHostAlive 保护）。 */
  async isTaskActivelyRunning(chatId: string): Promise<boolean> {
    const meta = await readChatMeta(this.deps.brokerRoot, chatId).catch(() => null)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined) return false
    const chatMgr = this.deps.getChat()
    if (chatMgr !== null && chatMgr.isHostAlive !== undefined && !chatMgr.isHostAlive(meta.chatId)) {
      return false
    }
    const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
    const state = loaded?.state ?? null
    if (state === null) return false
    if (state.questions.size > 0 || state.pending.size > 0) return false
    if (state.turnState === 'running') return true
    const bg = countRunningTasks(state.runningTools, state.turnState)
    return bg.runningSubagents > 0 || bg.runningBgTasks > 0
  }

  private canAccessTask(meta: ChatMeta, scope: HostAgentScope): boolean {
    return canAccessHostTask({ brokerRoot: this.deps.brokerRoot, deviceWorkspacePath: this.deviceWorkspacePath, listManagedProjects: this.deps.listManagedProjects, ...(this.deps.botOwnership?.botId !== undefined ? { selfBotId: this.deps.botOwnership.botId } : {}), meta, scope })
  }

  async buildStateBoard(scope: HostAgentScope, projectPathFilter?: string, opts?: { includeAllBots?: boolean }): Promise<HostAgentStateBoard> {
    const filter = projectPathFilter !== undefined ? normalizeProjectPath(projectPathFilter) : scope.kind === 'project' ? normalizeProjectPath(scope.projectPath) : undefined
    const ownerBucket = opts?.includeAllBots ? (this.deps.botOwnership !== undefined ? 'all:summary' : 'all:device') : (this.deps.botOwnership?.botId ?? 'device')
    const key = `${ownerBucket}|${scope.kind === 'project' ? `p:${normalizeProjectPath(scope.projectPath)}` : 'd'}|${projectPathFilter !== undefined ? normalizeProjectPath(projectPathFilter) : ''}`
    const board = await this.sharedCache.getOrBuildBoard(key, () => this.buildStateBoardUncached(scope, projectPathFilter, opts))
    const enabledCronsCount = filter !== undefined ? this.deps.countEnabledCrons({ kind: 'project', projectPath: filter }) : this.deps.countEnabledCrons(DEVICE_HOST_SCOPE)
    const activeTriggersCount = this.deps.countActiveTriggers?.()
    if (board.enabledCronsCount === enabledCronsCount && board.activeTriggersCount === activeTriggersCount) return board
    return { ...board, enabledCronsCount, ...(activeTriggersCount !== undefined ? { activeTriggersCount } : {}) }
  }

  private async buildStateBoardUncached(scope: HostAgentScope, projectPathFilter?: string, opts?: { includeAllBots?: boolean }): Promise<HostAgentStateBoard> {
    const nowIso = this.now().toISOString()
    const managedProjects = this.deps.listManagedProjects().map(normalizeProjectPath)
    const isManagedOrDeviceWs = (p: string): boolean =>
      managedProjects.some(m => areProjectPathsEqual(m, p)) ||
      areProjectPathsEqual(p, this.deviceWorkspacePath)
    const projectVcsMap = await this.sharedCache.vcs.inspectMany(
      managedProjects.filter(p => !areProjectPathsEqual(p, this.deviceWorkspacePath)), this.deps.getGit?.(), this.deps.getScm?.(),
    )
    const metas = await this.sharedCache.getChatMetas(this.deps.brokerRoot, () => listChatMetas(this.deps.brokerRoot))
    const allActiveChatIds = new Set<string>()
    const allPendingDecisions: HostAgentPendingDecision[] = []
    const activeTasks: HostAgentTaskDigest[] = []
    const pendingDecisions: HostAgentPendingDecision[] = []
    const perProject = new Map<
      string,
      { activeTasks: number; blockedDecisions: number; unconfirmedTasks: number }
    >()

    for (const project of managedProjects) {
      if (!perProject.has(project)) {
        perProject.set(project, { activeTasks: 0, blockedDecisions: 0, unconfirmedTasks: 0 })
      }
    }

    const effectiveFilter = projectPathFilter !== undefined ? normalizeProjectPath(projectPathFilter) : scope.kind === 'project' ? normalizeProjectPath(scope.projectPath) : undefined

    for (const meta of metas) {
      if (meta.archived === true || meta.closedAt !== undefined || meta.parentTask !== undefined) continue
      if (this.deps.isIgnoredChat?.(meta.chatId) === true) continue
      const proj = taskProjectOf(meta)
      if (isBotUiWorkspacePath(proj, this.deps.brokerRoot)) {
        if (opts?.includeAllBots === true || !isOwnedBotUiTask(this.deps.brokerRoot, meta, this.deps.botOwnership?.botId)) continue
      } else {
        if (opts?.includeAllBots !== true && this.deps.botOwnership !== undefined && !isTaskOwnedByBot(meta.orchestrator, this.deps.botOwnership)) continue
        if (managedProjects.length > 0 && !isManagedOrDeviceWs(proj)) continue
      }
      allActiveChatIds.add(meta.chatId)

      const bucket = perProject.get(proj) ?? { activeTasks: 0, blockedDecisions: 0, unconfirmedTasks: 0 }
      bucket.activeTasks += 1
      perProject.set(proj, bucket)

      const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
      const state = loaded?.state ?? null
      const remote = await readTaskRemoteStatus(this.deps.brokerRoot, meta.chatId).catch(() => null)
      const delivery = await readTaskDeliveryState(this.deps.brokerRoot, meta.chatId).catch(() => null)
      const missionInfo = await readTaskMissionProgress(this.deps.brokerRoot, meta)

      const { taskDecisions, blockedKind, blockedSummary } = collectTaskPendingDecisions(meta, proj, state)
      bucket.blockedDecisions += taskDecisions.length

      allPendingDecisions.push(...taskDecisions)
      if (effectiveFilter !== undefined && !areProjectPathsEqual(proj, effectiveFilter)) continue

      pendingDecisions.push(...taskDecisions)
      const chatMgr = this.deps.getChat()
      const hostAlive = chatMgr !== null && chatMgr.isHostAlive !== undefined ? chatMgr.isHostAlive(meta.chatId) : true
      const bgCounts = state !== null && hostAlive && meta.closedAt === undefined ? countRunningTasks(state.runningTools, state.turnState) : { runningSubagents: 0, runningBgTasks: 0 }
      const pr = remote?.pr
      const effectiveDelivery = delivery ?? remote?.delivery ?? null
      const autoMerge = effectiveDelivery !== null ? effectiveDelivery.policy.autoMerge : pr?.autoMergeEnabled === true
      const prCiState = pr !== undefined && remote !== null && remote.ci.state !== 'none' ? remote.ci.state : undefined

      const liveProjVcs = projectVcsMap.get(proj)
      let effectiveVcsKind = meta.workspace?.vcsKind
      let effectiveAutoMergeLocal = meta.workspace?.autoMergeLocal === true
      if (
        meta.worktree !== undefined &&
        effectiveVcsKind === 'git-local' &&
        liveProjVcs?.vcsKind === 'git-remote'
      ) {
        effectiveVcsKind = 'git-remote'
        effectiveAutoMergeLocal = false
        void upgradeLocalTaskToRemoteIfNeeded(this.deps.brokerRoot, meta.chatId, nowIso).then(up => {
          if (up) {
            chatMgr?.invalidateChatSummary?.(meta.chatId)
            this.deps.onTriggerTaskMonitorRepo?.(proj)
          }
        })
      }

      const isRunningNow = (state?.turnState ?? 'idle') === 'running' || bgCounts.runningSubagents > 0 || bgCounts.runningBgTasks > 0
      const autoRecycleAt = this.deps.getAutoRecycleAt?.(meta.chatId)
      const recycleBlockedReason = this.deps.getRecycleBlockedReason?.(meta.chatId)
      const recycleStalled = pr === undefined && isRecycleStalledTaskMeta(meta, this.now().getTime(), isRunningNow)
      const copyUnapplied = meta.workspace?.mode === 'copy' && meta.workspace.cleanedAt === undefined
        ? await computeCopyWorkspaceDiff(this.deps.brokerRoot, meta.chatId, meta.workspace.rootPath, { maxFiles: 1 }).then(d => d.files.length > 0).catch(() => undefined)
        : undefined
      activeTasks.push({
        chatId: meta.chatId,
        title: safeSliceChars(meta.title ?? deriveFallbackTitle(state?.messages ?? []) ?? meta.chatId, 200),
        engine: meta.engine,
        projectPath: proj,
        turnState: state?.turnState ?? 'idle',
        ...(state?.turnState === 'running' ? pickTaskActivityFields(chatMgr, meta.chatId, false) : {}),
        ...(bgCounts.runningSubagents > 0 ? { runningSubagents: bgCounts.runningSubagents } : {}),
        ...(bgCounts.runningBgTasks > 0 ? { runningBgTasks: bgCounts.runningBgTasks } : {}),
        ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
        ...(meta.workspace?.mode !== undefined ? { workspaceMode: meta.workspace.mode } : {}),
        ...(meta.workspace?.mode === 'inplace' && meta.workspace.inplaceBranchHealth !== undefined
          ? { inplaceBranchHealth: meta.workspace.inplaceBranchHealth }
          : {}),
        ...(effectiveVcsKind !== undefined ? { vcsKind: effectiveVcsKind } : {}),
        ...(meta.workspace?.mergedLocallyAt !== undefined ? { mergedLocally: true } : {}),
        ...(meta.workspace?.appliedCopyAt !== undefined ? { appliedCopyAt: meta.workspace.appliedCopyAt } : {}),
        ...(copyUnapplied !== undefined ? { hasUnappliedCopyChanges: copyUnapplied } : {}),
        ...(effectiveAutoMergeLocal ? { autoMergeLocal: true } : {}),
        ...(effectiveAutoMergeLocal && meta.workspace?.autoMergeLocalStrategy !== undefined
          ? { autoMergeLocalStrategy: meta.workspace.autoMergeLocalStrategy }
          : {}),
        ...(pr !== undefined ? { prNumber: pr.number, prState: pr.state } : {}),
        ...(pr?.draft === true ? { prDraft: true } : {}),
        ...(prCiState !== undefined ? { ciState: prCiState } : {}),
        ...(effectiveDelivery?.phase !== undefined ? { deliveryPhase: effectiveDelivery.phase } : {}),
        ...(autoMerge ? { autoMerge: true } : {}),
        ...(blockedKind !== undefined ? { blockedKind } : {}),
        ...(blockedSummary !== undefined ? { blockedSummary } : {}),
        ...(meta.orchestrator !== undefined ? { orchestrator: meta.orchestrator } : {}),
        ...(meta.taskKind !== undefined ? { taskKind: meta.taskKind } : {}),
        ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
        ...(meta.recyclePolicy !== undefined ? { recyclePolicy: meta.recyclePolicy } : {}),
        ...(autoRecycleAt !== undefined ? { autoRecycleAt } : {}),
        ...(recycleStalled ? { recycleStalled: true } : {}),
        ...(recycleBlockedReason !== undefined ? { recycleBlockedReason: safeSliceChars(recycleBlockedReason, 200) } : {}),
        deliveryMode: deriveTaskDeliveryMode({
          ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
          workspaceMode: meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace'),
          vcsKind: effectiveVcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git'),
        }),
        ...(meta.managedMissionId !== undefined ? { managedMissionId: meta.managedMissionId } : {}),
        ...(missionInfo?.ownerPlanChatId !== undefined ? { ownerPlanChatId: missionInfo.ownerPlanChatId } : {}),
        ...(missionInfo?.progress !== undefined ? { missionProgress: missionInfo.progress } : {}),
        updatedAt: meta.updatedAt,
      })
    }

    activeTasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))

    const skipBotPrivateState = opts?.includeAllBots === true && this.deps.botOwnership !== undefined
    let allConfirmations: HostAgentTaskConfirmation[] = []
    if (!skipBotPrivateState && this.deps.confirmations !== undefined) {
      for (const cid of this.deps.getExtraActiveChatIds?.() ?? []) allActiveChatIds.add(cid)
      allConfirmations = this.deps.confirmations.reconcile(
        allActiveChatIds,
        allPendingDecisions,
        nowIso,
      )
      for (const conf of allConfirmations) {
        if (conf.state !== 'pending') continue
        const p = normalizeProjectPath(conf.taskRef.projectPath)
        const b = perProject.get(p)
        if (b !== undefined) b.unconfirmedTasks += 1
      }
    }

    const filteredConfirmations = effectiveFilter !== undefined ? allConfirmations.filter(c => normalizeProjectPath(c.taskRef.projectPath) === effectiveFilter) : allConfirmations
    const enabledCronsCount = effectiveFilter !== undefined ? this.deps.countEnabledCrons({ kind: 'project', projectPath: effectiveFilter }) : this.deps.countEnabledCrons(DEVICE_HOST_SCOPE)

    let projectOverviews: HostAgentProjectOverview[] | undefined
    if (scope.kind === 'device' && effectiveFilter === undefined) {
      projectOverviews = [...perProject.entries()]
        .filter(([projectPath]) => !isHiddenSystemWorkspacePath(projectPath, this.deps.brokerRoot))
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([projectPath, stats]) => {
          const pScope: HostAgentScope = { kind: 'project', projectPath }
          const vcs = projectVcsMap.get(projectPath)
          return {
            projectPath,
            hostId: DEVICE_HOST_ID,
            activeTasks: stats.activeTasks,
            blockedDecisions: stats.blockedDecisions,
            unconfirmedTasks: stats.unconfirmedTasks,
            enabledCrons: this.deps.countEnabledCrons(pScope),
            ...(vcs !== undefined
              ? {
                  vcsKind: vcs.vcsKind,
                  ...(vcs.remoteProvider !== undefined ? { remoteProvider: vcs.remoteProvider } : {}),
                  ...(vcs.remoteRepo !== undefined ? { remoteRepo: vcs.remoteRepo } : {}),
                  ...(vcs.vcsKind === 'git-remote' ? { scmBound: vcs.scmBound } : {}),
                }
              : {}),
          }
        })
    }

    const activeTriggersCount = this.deps.countActiveTriggers?.()
    const recentAutoArchived = !skipBotPrivateState && this.deps.readArchiveDigests !== undefined ? buildRecentAutoArchivedTasks({ digests: this.deps.readArchiveDigests(), metas, nowMs: this.now().getTime(), ...(effectiveFilter !== undefined ? { projectPathFilter: effectiveFilter } : {}) }) : []
    return {
      generatedAt: nowIso, scope, activeTasks: activeTasks.slice(0, 200), pendingDecisions: pendingDecisions.slice(0, 100),
      pendingTaskConfirmations: filteredConfirmations.slice(0, 200), enabledCronsCount,
      ...(activeTriggersCount !== undefined ? { activeTriggersCount } : {}),
      ...(projectOverviews !== undefined ? { projectOverviews: projectOverviews.slice(0, 200) } : {}),
      ...(recentAutoArchived.length > 0 ? { recentAutoArchived } : {}),
    }
  }

  async getTaskDetail(chatId: string, scope: HostAgentScope, options?: TaskDetailTextOptions): Promise<Record<string, unknown>> {
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null || !this.canAccessTask(meta, scope)) {
      throw new Error(`任务不存在或不属于当前设备已托管项目：${chatId}`)
    }
    const loaded = await loadChatState(this.deps.brokerRoot, meta).catch(() => null)
    const state = loaded?.state ?? null
    const assistantText = formatTaskDetailAssistantText(extractLatestAssistantText(state) ?? '', options)
    const title = meta.title ?? deriveFallbackTitle(state?.messages ?? []) ?? meta.chatId
    const turnState = state?.turnState ?? 'idle'
    if (isTaskDetailContinuationSlice(options)) {
      return { chatId: meta.chatId, title, turnState, lastAssistantTextMeta: assistantText.meta, lastAssistantText: assistantText.text }
    }
    const remote = await readTaskRemoteStatus(this.deps.brokerRoot, chatId).catch(() => null)
    const delivery = await readTaskDeliveryState(this.deps.brokerRoot, chatId).catch(() => null)
    const chatMgr = this.deps.getChat()
    const hostAlive = chatMgr !== null && chatMgr.isHostAlive !== undefined ? chatMgr.isHostAlive(meta.chatId) : true
    const bgCounts = state !== null && hostAlive && meta.closedAt === undefined ? countRunningTasks(state.runningTools, state.turnState) : { runningSubagents: 0, runningBgTasks: 0 }
    const changedFiles = await collectTaskChangedFiles(meta, this.deps.getGit?.(), this.deps.brokerRoot)
    return dedupeTaskDetailDelivery({
      chatId: meta.chatId, title, engine: meta.engine,
      projectPath: taskProjectOf(meta), worktree: meta.worktree, ...(meta.workspace !== undefined ? { workspace: meta.workspace } : {}),
      ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
      ...(meta.worktree?.baseBranch !== undefined ? { baseRef: meta.worktree.baseBranch } : {}),
      ...(state !== null ? { lastSeq: state.lastSeq } : {}),
      ...(changedFiles !== undefined ? { changedFiles } : {}),
      turnState,
      ...(state?.turnState === 'running' ? pickTaskActivityFields(chatMgr, meta.chatId, true) : {}),
      ...(bgCounts.runningSubagents > 0 ? { runningSubagents: bgCounts.runningSubagents } : {}),
      ...(bgCounts.runningBgTasks > 0 ? { runningBgTasks: bgCounts.runningBgTasks } : {}),
      lastAssistantTextMeta: assistantText.meta, lastAssistantText: assistantText.text, plan: state?.plan,
      remoteStatus: remote, delivery,
      pendingQuestions: state ? [...state.questions.values()] : [],
      pendingApprovals: state ? [...state.pending.values()] : [],
      ...(meta.notifyOn !== undefined ? { notifyOn: meta.notifyOn } : {}),
      ...(meta.taskIntent !== undefined ? { taskIntent: meta.taskIntent } : {}),
      ...(meta.cronScout === true ? { cronScout: true } : {}),
      ...(meta.missionId !== undefined ? { missionId: meta.missionId } : {}),
      ...(meta.triggerOrigin !== undefined ? { triggerOrigin: meta.triggerOrigin } : {}),
      ...(meta.recyclePolicy !== undefined ? { recyclePolicy: meta.recyclePolicy } : {}),
      ...(this.deps.getAutoRecycleAt?.(meta.chatId) !== undefined ? { autoRecycleAt: this.deps.getAutoRecycleAt(meta.chatId) } : {}),
      archived: meta.archived === true, closedAt: meta.closedAt,
    })
  }

  async createTask(
    input: HostCreateTaskInput,
  ): Promise<{ chatId: string; branch?: string; projectPath: string; workspaceMode?: string }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const normalizedProj = normalizeProjectPath(input.projectPath)
    const managed = this.deps.listManagedProjects().map(normalizeProjectPath)
    if (
      !managed.some(m => areProjectPathsEqual(m, normalizedProj)) &&
      !areProjectPathsEqual(normalizedProj, this.deviceWorkspacePath) &&
      !(this.deps.botOwnership?.botId !== undefined && matchSafeBotUiWorkspacePath(this.deps.brokerRoot, normalizedProj, this.deps.botOwnership.botId) !== null)
    ) {
      throw new Error(
        `项目路径 "${input.projectPath}" 不在当前设备已托管项目白名单中（可用项目：${managed.join(', ') || '无'}）`,
      )
    }
    const git = this.deps.getGit?.()
    const scm = this.deps.getScm?.()
    const liveVcs = await inspectProjectVcsStatus(normalizedProj, git, scm)
    const isGitReady = liveVcs === null ? true : liveVcs.vcsKind === 'git-remote' || liveVcs.vcsKind === 'git-local'
    const isRemoteRepo = liveVcs?.vcsKind === 'git-remote'
    const scmDefaultBranch =
      isRemoteRepo && scm !== null && scm !== undefined
        ? (await scm.projectGet(normalizedProj).catch(() => null))?.config.defaultBranch
        : undefined
    const resolved = resolveHostCreateTaskOptions({ input, normalizedProj, deviceWorkspacePath: this.deviceWorkspacePath, isGitReady })
    const useWorktreeHints = isGitReady && resolved.workspaceMode !== 'inplace' && resolved.workspaceMode !== 'none'
    const baseRef = useWorktreeHints
      ? (input.baseRef ?? scmDefaultBranch ?? liveVcs?.defaultBranch ?? (await detectBaseRef(git, normalizedProj)))
      : undefined
    const allowAutoMergeLocal = resolved.taskIntent === 'execute' && !isRemoteRepo && input.autoMergeLocal === true
    const engine: EngineName = input.engine ?? this.deps.getDefaultEngine?.() ?? DEFAULT_ENGINE
    assertTargetDeviceEngineReady(this.deps.getSelfDeviceSummary?.(), engine, this.deps.botOwnership?.hostname)
    const trimmedModel = input.model?.trim()
    const questionToolName = getAgentPlugin(engine).builtinSkillAdapter.questionToolName
    const questionToolLabel =
      questionToolName !== undefined ? `结构化提问工具（\`${questionToolName}\`）` : '引擎原生问题卡'
    const cardGuidance = /\b(ask_question|AskUserQuestion)\b|原生问题卡/i.test(input.prompt)
      ? ''
      : `\n\n## 与 Host Agent 协作确认约定\n如在实现过程中需要向用户确认方案分支、需求范围或破坏性变更，请优先调用${questionToolLabel}给出清晰选项卡片，避免仅用纯文本追问。`
    const blueprintBlock = input.blueprintRef !== undefined ? await buildBlueprintRefPromptBlock({ brokerRoot: this.deps.brokerRoot, targetProjectPath: normalizedProj, blueprintRef: input.blueprintRef }) : null
    const initialText = `# ${input.title}\n\n${blueprintBlock !== null ? `${blueprintBlock}\n\n` : ''}${input.prompt}${cardGuidance}`
    const bo = this.deps.botOwnership
    const effectiveOrchestrator = input.orchestrator ?? (bo !== undefined ? buildTaskBotOrchestrator({ selfDeviceId: bo.selfDeviceId, ...(bo.hostname !== undefined ? { hostname: bo.hostname } : {}), botId: bo.botId, botName: bo.botName, boundAt: this.now().toISOString(), ...(input.delegation !== undefined ? { delegation: input.delegation } : {}) }) : undefined)
    const commonBody = {
      opId: `host-${randomUUID().slice(0, 12)}`, projectPath: normalizedProj, engine, workspaceMode: resolved.workspaceMode,
      ...(input.title.trim().length > 0 ? { title: input.title.trim().slice(0, 200) } : {}),
      ...(baseRef !== undefined ? { baseRef } : {}), ...(input.branch !== undefined && useWorktreeHints ? { branch: input.branch } : {}),
      ...(resolved.allowSharedInplace ? { allowSharedInplace: true } : {}), ...(resolved.readonly ? { readonly: true } : {}),
      ...(input.cronScout === true ? { cronScout: true } : {}), ...(input.cronActionMode !== undefined ? { cronActionMode: input.cronActionMode } : {}),
      ...(allowAutoMergeLocal ? { autoMergeLocal: true } : {}),
      ...(allowAutoMergeLocal && input.autoMergeLocalStrategy !== undefined ? { autoMergeLocalStrategy: input.autoMergeLocalStrategy } : {}),
      ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
      ...(input.triggerOrigin !== undefined ? { triggerOrigin: input.triggerOrigin } : {}),
      taskIntent: resolved.taskIntent, ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
      ...(input.findingMeta !== undefined ? { findingMeta: input.findingMeta } : {}),
      ...(input.blueprintRef !== undefined ? { blueprintRef: input.blueprintRef } : {}),
      ...mergeTaskSourceTrust(input),
      ...(input.stagingDrafts !== undefined && input.stagingDrafts.length > 0 ? { stagingDrafts: input.stagingDrafts } : {}),
      ...(effectiveOrchestrator !== undefined ? { orchestrator: effectiveOrchestrator } : {}),
      clientProto: 3 as const,
    }
    const validatedAttachments = await validateHostForwardedAttachments(input.attachments)
    const hasModel = trimmedModel !== undefined && trimmedModel.length > 0
    const res = (await chat.dispatch('task.create', hasModel ? commonBody : {
      ...commonBody,
      initialInput: {
        clientMessageId: `host-msg-${randomUUID().slice(0, 12)}`, text: initialText,
        ...(validatedAttachments !== undefined && validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}),
      },
    })) as { chatId: string; worktree?: { branch?: string }; workspace?: { mode?: string } }
    if (effectiveOrchestrator !== undefined) {
      const existingMeta = await readChatMeta(this.deps.brokerRoot, res.chatId).catch(() => null)
      if (existingMeta !== null && existingMeta.orchestrator === undefined) {
        await patchChatMeta(this.deps.brokerRoot, res.chatId, { orchestrator: effectiveOrchestrator }).catch(() => undefined)
      }
      chat.invalidateChatSummary?.(res.chatId)
    }
    if (input.notifyOn !== undefined) await persistTaskNotifyPolicy(this.deps.brokerRoot, res.chatId, input.notifyOn)
    if (input.autoEventChainDepth !== undefined && input.autoEventChainDepth > 0) {
      await persistTaskAutoEventChainDepth(this.deps.brokerRoot, res.chatId, input.autoEventChainDepth)
    }
    if (hasModel) {
      await chat
        .dispatch('chat.setModel', { chatId: res.chatId, model: trimmedModel, clientProto: 3 })
        .catch(() => undefined)
      await chat.dispatch('chat.send', {
        chatId: res.chatId,
        clientMessageId: `host-msg-${randomUUID().slice(0, 12)}`,
        input: { kind: 'prompt', text: initialText, ...(validatedAttachments !== undefined && validatedAttachments.length > 0 ? { attachments: validatedAttachments } : {}) },
        clientProto: 3,
      })
    }
    const deliveryMode = deriveProjectDeliveryMode(liveVcs?.vcsKind, liveVcs?.scmBound, res.workspace?.mode, resolved.taskIntent)
    this.invalidateStateBoardCache()
    return {
      chatId: res.chatId,
      projectPath: normalizedProj,
      ...(res.worktree?.branch !== undefined ? { branch: res.worktree.branch } : {}),
      ...(res.workspace?.mode !== undefined ? { workspaceMode: res.workspace.mode } : {}),
      ...(liveVcs !== null ? { vcsKind: liveVcs.vcsKind, deliveryMode } : {}),
      ...(liveVcs?.vcsKind === 'git-remote' ? { scmBound: liveVcs.scmBound } : {}),
      ...(liveVcs?.remoteRepo !== undefined ? { remoteRepo: liveVcs.remoteRepo } : {}),
    }
  }

  async mergeTaskLocal(input: HostMergeTaskLocalInput): Promise<Record<string, unknown>> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, input.chatId)
    if (meta === null || !this.canAccessTask(meta, input.scope)) {
      throw new Error(`任务不存在或越界：${input.chatId}`)
    }
    if (isBotUiWorkspaceTask(this.deps.brokerRoot, meta)) {
      return { merged: false, reason: 'policy_denied', message: 'Bot UI 工作区采用原地本地提交模式，不支持本地分支合并' }
    }
    const origin = input.origin ?? 'user'
    const ownerCheck = this.deps.checkArchiveOwnership?.(meta, origin)
    const liveVcs =
      origin === 'event'
        ? await inspectProjectVcsStatus(taskProjectOf(meta), this.deps.getGit?.(), this.deps.getScm?.())
        : null
    const gate = evaluateEventTurnLocalMergeGate({
      meta,
      origin,
      ...(input.strategy !== undefined ? { requestedStrategy: input.strategy } : {}),
      ...(ownerCheck !== undefined ? { ownerCheck } : {}),
      ...(liveVcs !== null ? { liveVcsKind: liveVcs.vcsKind } : {}),
    })
    if (!gate.allowed) {
      return { merged: false, reason: 'policy_denied', message: gate.reason }
    }
    const res = (await chat.dispatch('task.mergeLocal', {
      chatId: input.chatId,
      ...(gate.strategy !== undefined ? { strategy: gate.strategy } : {}),
      ...(input.autoArchive === true ? { autoArchive: true } : {}),
    })) as Record<string, unknown>
    if (res.archived === true) this.events.clearTask(input.chatId)
    this.invalidateStateBoardCache()
    return res
  }

  promoteTaskWorkspace(input: HostPromoteTaskWorkspaceInput): Promise<HostPromoteTaskWorkspaceResult> {
    return promoteTaskWorkspaceImpl({ brokerRoot: this.deps.brokerRoot, deviceWorkspacePath: this.deviceWorkspacePath, listManagedProjects: this.deps.listManagedProjects, ...(this.deps.botOwnership?.botId !== undefined ? { selfBotId: this.deps.botOwnership.botId } : {}), getChat: this.deps.getChat, ...(this.deps.getGit !== undefined ? { getGit: this.deps.getGit } : {}), invalidateStateBoardCache: () => this.invalidateStateBoardCache(), now: this.now }, input)
  }

  async sendToTask(input: HostSendToTaskInput & { autoEventChainDepth?: number }): Promise<{ ok: boolean }> {
    const res = await sendToTaskImpl({ brokerRoot: this.deps.brokerRoot, deviceWorkspacePath: this.deviceWorkspacePath, listManagedProjects: this.deps.listManagedProjects, ...(this.deps.botOwnership?.botId !== undefined ? { selfBotId: this.deps.botOwnership.botId } : {}), getChat: this.deps.getChat, ...(this.deps.getGit !== undefined ? { getGit: this.deps.getGit } : {}), invalidateStateBoardCache: () => this.invalidateStateBoardCache(), now: this.now }, input)
    if (res.ok && input.autoEventChainDepth !== undefined && input.autoEventChainDepth > 0) {
      await persistTaskAutoEventChainDepth(this.deps.brokerRoot, input.chatId, input.autoEventChainDepth)
    }
    return res
  }

  async stopTask(chatId: string, scope: HostAgentScope): Promise<{ ok: boolean }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null || !this.canAccessTask(meta, scope)) {
      throw new Error(`任务不存在或越界：${chatId}`)
    }
    await chat.dispatch('chat.interrupt', { chatId })
    this.invalidateStateBoardCache()
    return { ok: true }
  }

  async archiveTask(
    chatId: string, scope: HostAgentScope, force: boolean, origin: 'user' | 'event' = 'user', actorDeviceId?: string,
  ): Promise<{ ok: boolean; reason?: string; projectPath?: string; archivedOwnerPlanChatId?: string }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, chatId)
    if (meta === null || !this.canAccessTask(meta, scope)) {
      throw new Error(`任务不存在或越界：${chatId}`)
    }
    const ownerCheck = force ? this.deps.checkArchiveOwnership?.(meta, origin, actorDeviceId) : undefined
    if (ownerCheck !== undefined && !ownerCheck.allowed) return { ok: false, ...(ownerCheck.reason !== undefined ? { reason: ownerCheck.reason } : {}) }
    const proj = taskProjectOf(meta)
    if (meta.kind === 'task') {
      if (origin === 'event' && meta.worktree === undefined) {
        const gate = await evaluateEventArchiveNonWorktreeGate(this.deps.brokerRoot, meta, force)
        if (!gate.allowed) return { ok: false, ...(gate.reason !== undefined ? { reason: gate.reason } : {}) }
      }
      const res = (await chat.dispatch('task.archive', {
        chatId,
        force,
        origin,
        clientProto: 3,
      })) as TaskArchiveResponse | undefined
      if (res !== undefined && res.archived === false) {
        return {
          ok: false,
          reason: res.blocked?.reason ?? '归档门禁拦截（尚未合并）',
        }
      }
      this.events.clearTask(chatId)
      this.invalidateStateBoardCache()
      return { ok: true, projectPath: proj, ...(res?.archived === true && res.archivedOwnerPlanChatId !== undefined ? { archivedOwnerPlanChatId: res.archivedOwnerPlanChatId } : {}) }
    }
    if (origin === 'event' || !force) {
      return { ok: false, reason: '非隔离 Task 普通会话不允许自动回收，请由用户显式确认或强制归档' }
    }
    await chat.dispatch('chat.close', { chatId }).catch(() => undefined)
    await chat.dispatch('chat.archive', { chatId, archived: true, clientProto: 3 })
    this.events.clearTask(chatId)
    this.invalidateStateBoardCache()
    return { ok: true, projectPath: proj }
  }

  async answerDecision(input: {
    chatId: string
    scope: HostAgentScope
    kind: 'question' | 'approval'
    requestId: string
    decision?: string
    answers?: Record<string, string | string[]>
    note?: string
  }): Promise<{ ok: boolean }> {
    const chat = this.deps.getChat()
    if (chat === null) throw new Error('ChatManager 未初始化')
    const meta = await readChatMeta(this.deps.brokerRoot, input.chatId)
    if (meta === null || !this.canAccessTask(meta, input.scope)) {
      throw new Error(`任务不存在或越界：${input.chatId}`)
    }
    if (input.kind === 'approval') {
      await chat.dispatch('chat.approve', {
        chatId: input.chatId,
        requestId: input.requestId,
        decision: normalizeApprovalDecision(input.decision),
        ...(input.note !== undefined ? { message: input.note } : {}),
        clientProto: 3,
      })
      this.events.clearDecisionPending(input.chatId, input.requestId)
      this.invalidateStateBoardCache()
      return { ok: true }
    }
    const formattedAnswers = formatDecisionAnswers(input.answers)
    await chat.dispatch('chat.answer', {
      chatId: input.chatId, requestId: input.requestId, answers: formattedAnswers, clientProto: 3,
    })
    this.events.clearDecisionPending(input.chatId, input.requestId)
    this.invalidateStateBoardCache()
    return { ok: true }
  }

  private deliveryControlDeps() { return { brokerRoot: this.deps.brokerRoot, deviceWorkspacePath: this.deviceWorkspacePath, listManagedProjects: this.deps.listManagedProjects, ...(this.deps.botOwnership?.botId !== undefined ? { selfBotId: this.deps.botOwnership.botId } : {}), ...(this.deps.getDeliveryAutopilot ? { getDeliveryAutopilot: this.deps.getDeliveryAutopilot } : {}), ...(this.deps.onTriggerTaskMonitorChat ? { onTriggerTaskMonitorChat: this.deps.onTriggerTaskMonitorChat } : {}), invalidateStateBoardCache: () => this.invalidateStateBoardCache(), ...(this.deps.logger ? { logger: this.deps.logger } : {}) } }
  resumeTaskDelivery(input: HostResumeTaskDeliveryInput): Promise<HostResumeTaskDeliveryResult> { return resumeTaskDeliveryImpl(this.deliveryControlDeps(), input) }
  pauseTaskDelivery(input: HostPauseTaskDeliveryInput): Promise<HostPauseTaskDeliveryResult> { return pauseTaskDeliveryImpl(this.deliveryControlDeps(), input) }
  reopenTask(input: HostReopenTaskInput): Promise<HostReopenTaskResult> { return reopenTaskImpl({ brokerRoot: this.deps.brokerRoot, deviceWorkspacePath: this.deviceWorkspacePath, listManagedProjects: this.deps.listManagedProjects, ...(this.deps.botOwnership?.botId !== undefined ? { selfBotId: this.deps.botOwnership.botId } : {}), getChat: this.deps.getChat, invalidateStateBoardCache: () => this.invalidateStateBoardCache() }, input) }
  private workspaceBridgeDeps() { return { brokerRoot: this.deps.brokerRoot, deviceWorkspacePath: this.deviceWorkspacePath, listManagedProjects: this.deps.listManagedProjects, ...(this.deps.botOwnership?.botId !== undefined ? { selfBotId: this.deps.botOwnership.botId } : {}), getChat: this.deps.getChat, ...(this.deps.checkArchiveOwnership !== undefined ? { checkArchiveOwnership: this.deps.checkArchiveOwnership } : {}), clearTaskEvents: (id: string) => this.events.clearTask(id), invalidateStateBoardCache: () => this.invalidateStateBoardCache() } }
  getTaskDiff(input: HostGetTaskDiffInput) { return getTaskDiffImpl(this.workspaceBridgeDeps(), input) }
  applyTaskCopy(input: HostApplyTaskCopyInput) { return applyTaskCopyImpl(this.workspaceBridgeDeps(), input) }
  rollbackTaskChanges(input: HostRollbackTaskChangesInput) { return rollbackTaskChangesImpl(this.workspaceBridgeDeps(), input) }

  /** 将 ChatManager 实时流事件翻译为单机 HostControlEvent（全量覆盖 task.completed）。 */
  translateChatEvent(body: BrokerEvtBody<'chat.event'>): Promise<HostControlEvent | null> {
    return this.events.translateChatEvent(body)
  }

  /** 将远端 PR/CI/Autopilot 状态变化翻译为高信号单机事件（带状态指纹去重）。 */
  translateRemoteStatus(chatId: string, status: TaskRemoteStatus): Promise<HostControlEvent | null> {
    return this.events.translateRemoteStatus(chatId, status)
  }

  /** 检测远端 PR/CI/Delivery 状态变化，区分「仅需刷新状态板」与「高信号唤醒事件」。 */
  inspectRemoteStatus(
    chatId: string,
    status: TaskRemoteStatus,
  ): Promise<{ event: HostControlEvent | null; boardChanged: boolean; projectPath?: string }> {
    return this.events.inspectRemoteStatus(chatId, status)
  }
}
