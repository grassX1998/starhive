import { randomUUID } from 'node:crypto'

import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  MIN_TASK_TRIGGER_DELAY_SECONDS,
  STARHIVE_BOT_ID,
  type EngineName,
  type TaskApplyCopyResponse,
  type TaskArchiveResponse,
  type TaskRecyclePolicy,
  type TaskWorkspaceMode,
} from '@starhive/protocol'

import type { BotManager } from '../bot/manager.js'
import { loadChatState, patchChatMeta, readChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { evaluateCopyEligibility } from '../chat/storage/copyWorkspace.js'
import { countRunningTasks } from '../chat/storage/state-reducer.js'
import type { GitManager } from '../git/runner.js'
import type { DeviceRuntimeServices } from '../hostAgent/deviceRuntimeServices.js'
import { ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import type { HostAgentManager } from '../hostAgent/manager.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { collectTaskChangedFiles } from '../hostAgent/taskBridgeHelpers.js'
import { isActiveTriggerStatus, triggerInvolvesChatId } from '../hostAgent/triggerStore.js'
import type { Logger } from '../log.js'
import { readTaskDeliveryState } from '../scm/deliveryStore.js'
import { readTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import type { TaskMonitor } from '../scm/taskMonitor.js'
import { MissionAutoRecycler, type MissionAutoArchivedInfo } from './missionAutoRecycle.js'
import { MissionRunner } from './missionRunner.js'
import { MissionService } from './missionService.js'
import { routeMissionNotification } from './ownerPlanNotify.js'
import { collectGitDeliverySnapshot, verifyRemoteBaseAlignmentWithGit } from './prStageGuard.js'

export interface CreateBrokerMissionRunnerInput {
  brokerRoot: string
  selfDeviceId?: string
  hostname?: string
  getChat: () => ChatManager | null
  getGit: () => GitManager | null
  getHostAgent?: () => HostAgentManager | null
  getDeviceRuntime?: () => DeviceRuntimeServices | null
  getBotManager: () => BotManager | null
  getTaskMonitor?: () => TaskMonitor | null
  getProjectTaskDefaults?: (projectPath: string) => Promise<{
    defaultTaskMode?: TaskWorkspaceMode
    autoApplyCopy?: boolean
  } | null>
  listManagedProjects?: () => string[]
  assertBotTargetAllowed?: (botId: string, targetDeviceId: string, projectPath: string) => void
  onPlanRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  autoRecycleGraceMs?: number
  logger: Logger
}

function resolveEngine(raw?: string, fallback: EngineName = DEFAULT_ENGINE): EngineName {
  if (raw !== undefined && (ENGINE_NAMES as readonly string[]).includes(raw)) {
    return raw as EngineName
  }
  return fallback
}

function formatMissionAutoArchiveRecord(info: MissionAutoArchivedInfo): {
  digestLine: string
  eventSummary: string
} {
  const prTags = info.mergedPrs.map(pr =>
    pr.prNumber !== undefined ? `PR#${pr.prNumber}` : pr.stageId,
  )
  const prSummary =
    prTags.length > 0 ? `（已合并 ${prTags.join(', ')}）` : `（共 ${info.stageCount} 阶段）`
  const verifySuffix =
    info.verifyTier !== undefined
      ? `，验收 ${info.verifyTier} PASS${info.verifySummary ? `（${info.verifySummary.slice(0, 80)}）` : ''}`
      : ''
  const planSuffix =
    info.ownerPlanArchived === true && info.ownerPlanChatId !== undefined
      ? `，并联动归档监护方案 ${info.ownerPlanChatId}`
      : ''
  const label = `Mission「${info.title}」(${info.chatId})`
  return {
    digestLine: `全阶段完成，自动安全归档${label}${prSummary}${verifySuffix}${planSuffix}`,
    eventSummary: `${label} 全部阶段已完成${prSummary}${verifySuffix}，已由 0-Token 规则自动安全归档${planSuffix}（无需再次调用 archive_task）`,
  }
}

/** 按单一归属原则解析 Mission 宿主 Bot 运行时：独立 Mission 与远端活跃 Bot 返回 null，绝不回落至本机 `bot:starhive`。 */
function resolveMissionOwnerHost(
  botMgr: BotManager | null,
  getHostAgent: (() => HostAgentManager | null) | undefined,
  ownerBotId?: string,
): HostAgentManager | null {
  const trimmed = ownerBotId?.trim()
  if (trimmed === undefined || trimmed.length === 0) {
    return botMgr === null ? (getHostAgent?.() ?? null) : null
  }
  if (botMgr !== null) {
    const hosted = botMgr.listHostedBots()
    if (hosted.some(b => b.id === trimmed)) {
      try { return botMgr.getOrCreateRuntime(trimmed) } catch { return null }
    }
    if (trimmed === STARHIVE_BOT_ID || botMgr.listActiveScenarioBotIds?.().has(trimmed) === true) {
      return null
    }
    if (hosted.some(b => b.id === STARHIVE_BOT_ID)) {
      try { return botMgr.getOrCreateRuntime(STARHIVE_BOT_ID) } catch { return null }
    }
    return null
  }
  return getHostAgent?.() ?? null
}

/** 装配 Broker 确定性 MissionRunner（严守 Origin Gate，0-Token 驱动多阶段任务与自动安全回收）。 */
export function createBrokerMissionRunner(input: CreateBrokerMissionRunnerInput): MissionRunner {
  const resolveOwnerHost = (ownerBotId?: string): HostAgentManager | null =>
    resolveMissionOwnerHost(input.getBotManager(), input.getHostAgent, ownerBotId)

  const resolveTaskBridge = () =>
    input.getDeviceRuntime?.()?.getTaskBridge() ?? input.getHostAgent?.()?.getTaskBridge() ?? null

  const resolveTriggers = () =>
    input.getDeviceRuntime?.()?.triggers ?? input.getHostAgent?.()?.triggers ?? null

  const archiveTaskViaBroker = async (
    chatId: string,
  ): Promise<{ ok: boolean; reason?: string; projectPath?: string; archivedOwnerPlanChatId?: string }> => {
    const bridge = resolveTaskBridge()
    if (bridge !== null) {
      return bridge.archiveTask(chatId, DEVICE_HOST_SCOPE, false, 'event')
    }
    const chat = input.getChat()
    if (chat === null) return { ok: false, reason: 'ChatManager 未初始化' }
    const res = (await chat.dispatch('task.archive', {
      chatId,
      force: false,
      clientProto: 3,
    })) as TaskArchiveResponse | undefined
    if (res !== undefined && res.archived === false) {
      return { ok: false, reason: res.blocked?.reason ?? 'archive_blocked' }
    }
    return { ok: true, ...(res?.archived === true && res.archivedOwnerPlanChatId !== undefined ? { archivedOwnerPlanChatId: res.archivedOwnerPlanChatId } : {}) }
  }

  const autoRecycler = new MissionAutoRecycler(
    {
      brokerRoot: input.brokerRoot,
      archiveMissionTask: archiveTaskViaBroker,
      archiveOwnerPlanTask: archiveTaskViaBroker,
      archiveStageChildTask: archiveTaskViaBroker,
      isTaskActivelyRunning: async chatId => {
        const bridge = resolveTaskBridge()
        if (bridge !== null) return bridge.isTaskActivelyRunning(chatId)
        return false
      },
      hasActiveTriggers: chatId => {
        const triggers = resolveTriggers()
        return triggers?.store
          .listAll()
          .some(t => isActiveTriggerStatus(t.status) && triggerInvolvesChatId(t, chatId)) === true
      },
      onAutoArchived: async info => {
        const chat = input.getChat()
        chat?.invalidateChatSummary?.(info.chatId)
        if (info.ownerPlanArchived === true && info.ownerPlanChatId !== undefined) {
          chat?.invalidateChatSummary?.(info.ownerPlanChatId)
        }
        const host = resolveOwnerHost(info.ownerBotId)
        if (host !== null) {
          const { digestLine, eventSummary } = formatMissionAutoArchiveRecord(info)
          await host
            .recordAutoArchivedTask({
              chatId: info.chatId,
              taskTitle: info.title,
              projectPath: info.projectPath,
              at: info.at,
              digestLine,
              eventSummary,
              ...(info.ownerPlanArchived === true && info.ownerPlanChatId !== undefined
                ? { alsoResolveChatIds: [info.ownerPlanChatId] }
                : {}),
            })
            .catch(err => {
              input.logger.warn(
                `mission auto-recycle recordAutoArchivedTask failed for ${info.chatId}: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
          if (info.shouldNotifyHost !== false) {
            host.publishControlEvent({
              scope: DEVICE_HOST_SCOPE,
              source: 'trigger.fired',
              summary: eventSummary,
              dedupeKey: `mission:${info.chatId}:auto_archived:${info.at}`,
              chatId: info.chatId,
              taskTitle: info.title,
              autoArchived: true,
              at: info.at,
            })
          }
        } else {
          input.getBotManager()?.notifyBoardMutated?.(info.chatId)
        }
        input.logger.info(
          `mission auto-recycled (${info.chatId}, stages=${info.stageCount}, ownerPlanArchived=${String(info.ownerPlanArchived ?? false)}): ${info.title}`,
        )
      },
      onOwnerPlanCascadeArchived: async info => {
        input.getChat()?.invalidateChatSummary?.(info.planChatId)
        const host = resolveOwnerHost(info.ownerBotId)
        if (host !== null) {
          const planLabel = `监护方案「${info.planTitle ?? info.planChatId}」(${info.planChatId})`
          const line = `Mission「${info.missionTitle}」(${info.missionChatId}) 已归档，自动联动安全归档${planLabel}`
          await host
            .recordAutoArchivedTask({
              chatId: info.planChatId,
              taskTitle: info.planTitle ?? info.planChatId,
              projectPath: info.projectPath,
              at: info.at,
              digestLine: line,
              eventSummary: line,
              alsoResolveChatIds: [info.missionChatId],
            })
            .catch(err => {
              input.logger.warn(
                `mission ownerPlan cascade recordAutoArchivedTask failed for ${info.planChatId}: ${err instanceof Error ? err.message : String(err)}`,
              )
            })
        } else {
          input.getBotManager()?.notifyBoardMutated?.(info.planChatId)
        }
      },
      onAutoRecycleFallbackNotify: info => {
        const baseSummary =
          info.ledger.finalSummary?.summary ?? `Mission「${info.ledger.goal.slice(0, 80)}」已完成`
        resolveOwnerHost(info.ledger.ownerBotId)?.publishControlEvent({
          scope: DEVICE_HOST_SCOPE,
          source: 'trigger.fired',
          summary: `${baseSummary}（未自动归档：${info.reason}，请人工复核后再决定是否归档）`,
          dedupeKey: `mission:${info.missionChatId}:recycle_fallback:${info.at}`,
          chatId: info.missionChatId,
          at: info.at,
        })
      },
      logger: input.logger,
    },
    input.autoRecycleGraceMs,
  )

  return new MissionRunner({
    brokerRoot: input.brokerRoot,
    ...(input.selfDeviceId !== undefined ? { selfDeviceId: input.selfDeviceId } : {}),
    autoRecycler,
    inspectProject: async projectPath => {
      const inspected = await input.getGit()?.inspectDirectory?.(projectPath).catch(() => null)
      if (inspected === null || inspected === undefined) return null
      const defaults = await input.getProjectTaskDefaults?.(projectPath).catch(() => null)
      const copyEval =
        inspected.vcsKind === 'non-git'
          ? await evaluateCopyEligibility(projectPath).catch(() => ({
              eligible: false,
              reason: '无法评估目录副本隔离条件',
              fileCount: 0,
              totalBytes: 0,
            }))
          : null
      return {
        vcsKind: inspected.vcsKind,
        ...(inspected.defaultBranch !== undefined ? { defaultBranch: inspected.defaultBranch } : {}),
        ...(defaults?.defaultTaskMode !== undefined ? { defaultTaskMode: defaults.defaultTaskMode } : {}),
        ...(defaults?.autoApplyCopy !== undefined ? { autoApplyCopy: defaults.autoApplyCopy } : {}),
        ...(copyEval !== null ? { copyEligible: copyEval.eligible } : {}),
        ...(copyEval?.reason !== undefined ? { copyIneligibleReason: copyEval.reason } : {}),
      }
    },
    verifyRemoteBaseAlignment: req => verifyRemoteBaseAlignmentWithGit(input.getGit(), req),
    applyCopyStage: async (chatId, options) => {
      const chat = input.getChat()
      if (chat === null) return { applied: false, written: [], deleted: [], conflicts: [], blockedReason: 'policy_denied', message: 'ChatManager 未初始化，无法执行副本回写' }
      return (await chat.dispatch('task.applyCopy', { chatId, autoApply: options?.autoApply ?? true, clientProto: 3 })) as TaskApplyCopyResponse
    },
    reconcileBotUiWorkspace: async ({ botId }) => {
      const botMgr = input.getBotManager()
      if (botMgr === null) return { uiValid: false, uiInvalidReason: 'BotManager 未初始化，无法校验 Bot UI 工作区', pagesBroadcast: false, dataBroadcast: false }
      return botMgr.reconcileBotUiWorkspace(botId)
    },
    createStageTask: async stageInput => {
      const chat = input.getChat()
      if (chat === null) throw new Error('ChatManager 未初始化，无法派发 Mission 阶段任务')
      const parentMeta = await readChatMeta(input.brokerRoot, stageInput.missionChatId).catch(
        () => null,
      )
      const ownerBotId = stageInput.ownerBotId ?? parentMeta?.orchestrator?.botId
      const ownerBotDefaultEngine =
        ownerBotId !== undefined
          ? input.getBotManager()?.listHostedBots().find(b => b.id === ownerBotId)?.defaultEngine
          : undefined
      const engine = resolveEngine(stageInput.engine, ownerBotDefaultEngine ?? DEFAULT_ENGINE)
      const initialText = `# ${stageInput.title}\n\n${stageInput.prompt}`
      const trimmedModel = stageInput.model?.trim()
      const hasModel = trimmedModel !== undefined && trimmedModel.length > 0
      const isVerifyStage = stageInput.stageKind === 'verify'
      const workspaceTarget = stageInput.workspaceTarget ?? 'project'
      const isDeviceWorkspaceStage = !isVerifyStage && workspaceTarget === 'device_workspace'
      const isBotUiStage = !isVerifyStage && workspaceTarget === 'bot_ui'
      const isCrossWorkspaceStage = isDeviceWorkspaceStage || isBotUiStage
      if (isDeviceWorkspaceStage) {
        await ensureDeviceWorkspace(input.brokerRoot, input.getGit() ?? undefined)
      } else if (isBotUiStage) {
        if (ownerBotId === undefined) {
          throw new Error('bot_ui 阶段缺少归属 ownerBotId，无法初始化 Bot UI 工作区')
        }
        await input.getBotManager()?.ensureBotUiWorkspace(ownerBotId)
      }
      const inspected = isCrossWorkspaceStage
        ? null
        : await input.getGit()?.inspectDirectory?.(stageInput.projectPath).catch(() => null)
      const isNonGit = inspected?.vcsKind === 'non-git'
      const defaults = isNonGit
        ? await input.getProjectTaskDefaults?.(stageInput.projectPath).catch(() => null)
        : null
      const nonGitDefaultMode =
        defaults?.defaultTaskMode === 'copy' || defaults?.defaultTaskMode === 'inplace'
          ? defaults.defaultTaskMode
          : 'inplace'
      const effectiveWorkspaceMode = isVerifyStage
        ? 'auto'
        : isCrossWorkspaceStage
          ? 'inplace'
          : (stageInput.workspaceMode ?? (isNonGit ? nonGitDefaultMode : 'worktree'))
      const effectiveFetchRemote = isNonGit || isCrossWorkspaceStage ? false : stageInput.fetchRemote
      const effectiveAllowSharedInplace = isCrossWorkspaceStage || stageInput.allowSharedInplace === true
      const baseBody = {
        opId: `mission-${randomUUID().slice(0, 12)}`,
        projectPath: stageInput.projectPath,
        engine,
        workspaceMode: effectiveWorkspaceMode,
        fetchRemote: effectiveFetchRemote,
        ...(effectiveAllowSharedInplace ? { allowSharedInplace: true } : {}),
        ...(isVerifyStage
          ? {
              taskIntent: 'explore' as const,
              recyclePolicy: 'on_stage_done' as const,
              ...(stageInput.baseRef !== undefined ? { baseRef: stageInput.baseRef } : {}),
              ...(stageInput.strictFetch === true ? { strictFetch: true } : {}),
            }
          : isDeviceWorkspaceStage
            ? { taskIntent: 'ops' as const }
            : isBotUiStage
              ? {}
              : {
                  ...(stageInput.autoApplyCopy !== undefined ? { autoApplyCopy: stageInput.autoApplyCopy } : {}),
                  ...(stageInput.baseRef !== undefined ? { baseRef: stageInput.baseRef } : {}),
                  ...(stageInput.branch !== undefined ? { branch: stageInput.branch } : {}),
                  ...(stageInput.deliveryOverride !== undefined ? { deliveryOverride: stageInput.deliveryOverride } : {}),
                }),
        triggerOrigin: 'local' as const,
        clientProto: 3 as const,
      }
      const res = (await chat.dispatch(
        'task.create',
        hasModel
          ? baseBody
          : {
              ...baseBody,
              initialInput: {
                clientMessageId: `mission-msg-${randomUUID().slice(0, 12)}`,
                text: initialText,
              },
            },
      )) as { chatId: string; worktree?: { branch?: string } }
      const selfDeviceId = input.selfDeviceId ?? parentMeta?.orchestrator?.deviceId ?? 'local'
      const ownerBotName =
        parentMeta?.orchestrator?.botName ??
        (ownerBotId !== undefined
          ? input.getBotManager()?.listHostedBots().find(b => b.id === ownerBotId)?.name
          : undefined)
      const parentTaskTitle = parentMeta?.title?.trim() || undefined
      const boundAt = new Date().toISOString()
      // Mission 阶段任务由 MissionRunner 统一推进与终态汇报，写入完整 orchestrator 与 missionId 并设为静默免唤醒 Bot
      await patchChatMeta(input.brokerRoot, res.chatId, {
        notifyOn: 'silent',
        missionId: stageInput.missionChatId,
        orchestrator: {
          deviceId: selfDeviceId,
          hostId: ownerBotId ?? `mission:${stageInput.missionChatId}`,
          ...(ownerBotId !== undefined ? { botId: ownerBotId } : {}),
          ...(ownerBotName !== undefined && ownerBotName.length > 0 ? { botName: ownerBotName } : {}),
          parentTaskId: stageInput.missionChatId,
          parentDeviceId: selfDeviceId,
          ...(parentTaskTitle !== undefined ? { parentTaskTitle: parentTaskTitle.slice(0, 200) } : {}),
          milestoneId: stageInput.stageId,
          ...(input.hostname !== undefined && input.hostname.length > 0
            ? { hostname: input.hostname }
            : {}),
          boundAt,
        },
        updatedAt: boundAt,
      }).catch(() => undefined)
      chat.invalidateChatSummary?.(res.chatId)
      resolveTaskBridge()?.invalidateStateBoardCache()
      input.getBotManager()?.notifyBoardMutated?.(res.chatId)
      if (hasModel) {
        await chat.dispatch('chat.setConfig', {
          chatId: res.chatId,
          model: trimmedModel,
          clientProto: 3,
        })
        await chat.dispatch('chat.send', {
          chatId: res.chatId,
          clientMessageId: `mission-msg-${randomUUID().slice(0, 12)}`,
          input: { kind: 'prompt', text: initialText },
          clientProto: 3,
        })
      }
      return {
        chatId: res.chatId,
        ...(res.worktree?.branch !== undefined ? { branch: res.worktree.branch } : {}),
      }
    },
    getTaskDetail: async chatId => {
      const meta = await readChatMeta(input.brokerRoot, chatId)
      if (meta === null) return null
      const loaded = await loadChatState(input.brokerRoot, meta).catch(() => null)
      const state = loaded?.state ?? null
      const remoteStatus = await readTaskRemoteStatus(input.brokerRoot, chatId).catch(() => null)
      const delivery = await readTaskDeliveryState(input.brokerRoot, chatId).catch(() => null)
      const [changedFiles, gitDeliverySnapshot] = await Promise.all([
        collectTaskChangedFiles(meta, input.getGit(), input.brokerRoot),
        collectGitDeliverySnapshot(meta, input.getGit()),
      ])
      const lastAssistant = state?.messages.filter(m => m.role === 'assistant').slice(-1)[0]
      const chatMgr = input.getChat()
      const hostAlive = chatMgr !== null && chatMgr.isHostAlive !== undefined ? chatMgr.isHostAlive(meta.chatId) : true
      const bgCounts = state !== null && hostAlive && meta.closedAt === undefined ? countRunningTasks(state.runningTools, state.turnState) : { runningSubagents: 0, runningBgTasks: 0 }
      const hasPendingDecision = state !== null && (state.questions.size > 0 || state.pending.size > 0)
      return {
        chatId: meta.chatId,
        title: meta.title ?? meta.chatId,
        projectPath: meta.projectPath ?? meta.cwd,
        worktree: meta.worktree,
        ...(meta.workspace !== undefined ? { workspace: meta.workspace } : {}),
        ...(meta.worktree?.branch !== undefined ? { branch: meta.worktree.branch } : {}),
        ...(meta.worktree?.baseBranch !== undefined ? { baseRef: meta.worktree.baseBranch } : {}),
        ...(state !== null ? { lastSeq: state.lastSeq } : {}),
        ...(changedFiles !== undefined ? { changedFiles } : {}),
        ...(gitDeliverySnapshot !== undefined ? { gitDeliverySnapshot } : {}),
        turnState: state?.turnState ?? 'idle',
        runningSubagents: bgCounts.runningSubagents,
        runningBgTasks: bgCounts.runningBgTasks,
        hasPendingDecision,
        lastAssistantText: lastAssistant?.text?.slice(-64_000) ?? '',
        remoteStatus,
        delivery,
        archived: meta.archived === true,
      }
    },
    refreshTaskRemoteStatus: async chatId => {
      const monitor = input.getTaskMonitor?.() ?? null
      if (monitor === null) return null
      const refreshed = await monitor.refreshTask(chatId, { force: true }).catch(() => null)
      return refreshed?.remoteStatus ?? null
    },
    stopTask: async chatId => {
      const chat = input.getChat()
      if (chat === null) return
      await chat.dispatch('chat.interrupt', { chatId, clientProto: 3 }).catch(() => undefined)
    },
    sendToStageTask: async req => {
      if (req.deviceId !== undefined && req.deviceId !== input.selfDeviceId) {
        throw new Error(`跨设备阶段暂不支持同子任务纠偏消息投递 (${req.deviceId})`)
      }
      const chat = input.getChat()
      if (chat === null) throw new Error('ChatManager 未初始化，无法向阶段子任务发送消息')
      await chat.dispatch('chat.send', { chatId: req.chatId, clientMessageId: req.clientMessageId, input: { kind: 'prompt', text: req.text }, delivery: 'queue', clientProto: 3 })
    },
    scheduleMissionWakeup: async req => {
      const triggers = resolveTriggers()
      if (triggers === null) return false
      const fireMs = req.fireAt !== undefined ? Date.parse(req.fireAt) : Number.NaN
      const delaySeconds = Number.isFinite(fireMs)
        ? Math.max(MIN_TASK_TRIGGER_DELAY_SECONDS, Math.ceil((fireMs - Date.now()) / 1000))
        : MIN_TASK_TRIGGER_DELAY_SECONDS
      const when =
        req.kind === 'timer'
          ? {
              kind: 'timer' as const,
              delaySeconds,
              misfirePolicy: 'fire_immediately' as const,
            }
          : {
              kind: 'task_event' as const,
              target: { chatId: req.targetChatId! },
              on: ['completed', 'archived', 'error'] as Array<'completed' | 'archived' | 'error'>,
            }
      try {
        await triggers.upsertTrigger(
          {
            name:
              req.kind === 'timer'
                ? `Mission 定时唤醒 (${req.stageId})`
                : `Mission 锁释放监听 (${req.stageId})`,
            when,
            then: {
              kind: 'wake_mission',
              missionChatId: req.missionChatId,
              stageId: req.stageId,
              ...(req.reason !== undefined ? { reason: req.reason.slice(0, 400) } : {}),
            },
            onExpire: 'silent',
            expiresInHours: 24,
            ownerChatId: req.missionChatId,
            category: 'orchestrator',
            ...(req.idempotencyKey !== undefined ? { idempotencyKey: req.idempotencyKey } : {}),
          },
          { origin: 'user' },
        )
        return true
      } catch (err) {
        input.logger.warn(
          `mission scheduleMissionWakeup failed (${req.missionChatId}/${req.stageId}): ${String(err)}`,
        )
        return false
      }
    },
    cancelMissionWakeups: (missionChatId, stageId) => {
      const triggers = resolveTriggers()
      if (triggers === null) return
      if (stageId === undefined) {
        triggers.cancelTriggers({
          ownerChatId: missionChatId,
          category: 'orchestrator',
          reason: 'Mission 状态变更，自动清理挂起唤醒触发器',
        })
        return
      }
      for (const item of triggers.store.listPending()) {
        if (
          item.ownerChatId === missionChatId &&
          item.then.kind === 'wake_mission' &&
          item.then.stageId === stageId
        ) {
          triggers.cancelTriggers({
            triggerId: item.id,
            reason: `阶段 ${stageId} 唤醒完成或已跳过，自动清理`,
          })
        }
      }
    },
    notifyMissionEvent: ev => {
      void routeMissionNotification(ev, {
        brokerRoot: input.brokerRoot,
        deliverToOwnerPlan: async (planChatId, text) => {
          const chat = input.getChat()
          if (chat === null) return false
          await chat.dispatch('chat.send', {
            chatId: planChatId,
            clientMessageId: `mission-notice-${randomUUID().slice(0, 12)}`,
            input: { kind: 'prompt', text },
            delivery: 'queue',
            clientProto: 3,
          })
          return true
        },
        deliverToHostAgent: payload => {
          resolveOwnerHost(payload.ownerBotId)?.publishControlEvent({
            scope: DEVICE_HOST_SCOPE,
            source: 'trigger.fired',
            summary: payload.summary,
            dedupeKey: payload.dedupeKey,
            chatId: payload.chatId,
            at: payload.at,
          })
        },
        logger: input.logger,
      }).catch(err => {
        input.logger.warn(`routeMissionNotification failed (${ev.missionChatId}): ${String(err)}`)
      })
    },
    onMissionUpdated: missionChatId => {
      input.getChat()?.invalidateChatSummary?.(missionChatId)
      input.getBotManager()?.notifyBoardMutated?.(missionChatId)
    },
    onOwnerPlanRecycleReleased: (planChatId, policy) => {
      input.onPlanRecyclePolicyChanged?.(planChatId, policy)
      input.getChat()?.invalidateChatSummary?.(planChatId)
    },
    scheduleStageTaskRecycle: ({ chatId, deviceId, ownerBotId }) => {
      if (deviceId !== undefined) return
      resolveOwnerHost(ownerBotId)?.scheduleTaskAutoRecycle(chatId)
    },
    logger: input.logger,
  })
}

export function createBrokerMissionService(
  input: CreateBrokerMissionRunnerInput & { runner: MissionRunner },
): MissionService {
  return new MissionService({
    brokerRoot: input.brokerRoot,
    ...(input.selfDeviceId !== undefined ? { selfDeviceId: input.selfDeviceId } : {}),
    ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
    runner: input.runner,
    getChat: input.getChat,
    getBotDefaultEngine: botId =>
      botId !== undefined
        ? input.getBotManager()?.listHostedBots().find(b => b.id === botId)?.defaultEngine
        : undefined,
    ...(input.listManagedProjects !== undefined
      ? { listManagedProjects: input.listManagedProjects }
      : {}),
    ...(input.assertBotTargetAllowed !== undefined
      ? { assertBotTargetAllowed: input.assertBotTargetAllowed }
      : {}),
    isActiveHostedBot: botId =>
      input.getBotManager()?.listHostedBots().some(b => b.id === botId) ?? false,
    ...(input.onPlanRecyclePolicyChanged !== undefined
      ? { onPlanRecyclePolicyChanged: input.onPlanRecyclePolicyChanged }
      : {}),
    onPlanDecisionEscalated: payload => {
      resolveMissionOwnerHost(input.getBotManager(), input.getHostAgent, payload.ownerBotId)?.publishControlEvent({
        scope: DEVICE_HOST_SCOPE,
        source: 'trigger.fired',
        summary: payload.summary,
        dedupeKey: `mission:${payload.missionChatId}:plan_escalate:${payload.stageId ?? 'all'}:${payload.at}`,
        chatId: payload.missionChatId,
        at: payload.at,
      })
    },
    listRelatedTriggers: chatIds => {
      const triggersById = new Map<string, import('@starhive/protocol').TaskTriggerRecord>()
      const engine = input.getDeviceRuntime?.()?.triggers ?? input.getHostAgent?.()?.triggers
      if (engine !== undefined) {
        for (const t of engine.store.list({ status: 'all', limit: 200 })) {
          for (const id of chatIds) {
            if (triggerInvolvesChatId(t, id)) {
              triggersById.set(t.id, t)
              break
            }
          }
        }
      }
      return [...triggersById.values()]
    },
  })
}
