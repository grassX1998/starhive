import {
  DEFAULT_ENGINE,
  resolveDefaultPlanMissionFace,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentStateBoard,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import dualStyles from '../chat/PlanMissionDualFaceBar.module.css'
import { isMissionTask } from '../hostAgent/HostCanvasMissionPreview'

export type BotModalPlanMissionFace = 'mission' | 'plan'

export interface BotPlanMissionPair {
  paired: boolean
  missionTask?: HostAgentTaskDigest
  missionLiveSummary?: ChatSummary
  planTask?: HostAgentTaskDigest
  planLiveSummary?: ChatSummary
}

function buildMinimalDigest(params: {
  chatId: string
  baseTask: HostAgentTaskDigest
  liveSummary?: ChatSummary
  overrideDeviceId?: string
  isMission: boolean
  devices: readonly DeviceSummary[]
}): HostAgentTaskDigest {
  const { chatId, baseTask, liveSummary, overrideDeviceId, isMission, devices } = params
  const deviceId = overrideDeviceId ?? baseTask.deviceId
  const device = deviceId !== undefined ? devices.find(d => d.deviceId === deviceId) : undefined
  return {
    chatId,
    title:
      liveSummary?.title ??
      (isMission ? `Mission ${chatId.slice(0, 8)}` : `来源 Plan ${chatId.slice(0, 8)}`),
    engine: liveSummary?.engine ?? baseTask.engine ?? DEFAULT_ENGINE,
    projectPath: liveSummary?.projectPath ?? liveSummary?.cwd ?? baseTask.projectPath,
    turnState: liveSummary?.turnState ?? 'idle',
    updatedAt: liveSummary?.updatedAt ?? baseTask.updatedAt,
    ...(deviceId !== undefined ? { deviceId } : {}),
    ...(device?.hostname !== undefined ? { deviceHostname: device.hostname } : {}),
    ...(liveSummary?.worktree?.branch !== undefined ? { branch: liveSummary.worktree.branch } : {}),
    ...(isMission
      ? { taskKind: 'orchestrator' as const }
      : { taskIntent: liveSummary?.taskIntent ?? ('plan' as const) }),
    ...(liveSummary?.missionProgress !== undefined
      ? { missionProgress: liveSummary.missionProgress }
      : {}),
    ...(liveSummary?.managedMissionId !== undefined
      ? { managedMissionId: liveSummary.managedMissionId }
      : {}),
    ...(liveSummary?.ownerPlanChatId !== undefined
      ? { ownerPlanChatId: liveSummary.ownerPlanChatId }
      : {}),
  }
}

/** 根据配对的 Plan↔Mission 实时状态计算弹窗智能默认落面。 */
export function resolveBotModalDefaultFace(
  pair: BotPlanMissionPair,
  fallbackIsMission: boolean,
): BotModalPlanMissionFace {
  if (!pair.paired) return fallbackIsMission ? 'mission' : 'plan'
  return resolveDefaultPlanMissionFace({
    planBlocked: pair.planTask?.blockedKind !== undefined,
    planPendingApprovals:
      pair.planLiveSummary?.pendingApprovals ?? (pair.planTask?.blockedKind !== undefined ? 1 : 0),
    missionPhase:
      pair.missionLiveSummary?.missionProgress?.phase ??
      pair.missionTask?.missionProgress?.phase,
    failedStages:
      pair.missionLiveSummary?.missionProgress?.failedStages ??
      pair.missionTask?.missionProgress?.failedStages,
  })
}

/**
 * 解析当前在 BotSubtaskModal 中打开的任务是否绑定了 Plan Task ↔ Mission 对：
 * 优先检索 `resolvedDeviceId`，兜底扫描全量 `chatsByDevice` 并利用 `ChatSummary.ownerPlanChatId`，
 * 确保跨节点 Plan↔Mission 弹窗双 Tab 稳定配对。
 */
export function resolveBotPlanMissionPair(params: {
  task: HostAgentTaskDigest
  liveSummary?: ChatSummary
  discoveredOwnerPlanChatId?: string
  subtaskList?: readonly HostAgentTaskDigest[]
  board?: HostAgentStateBoard | null
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>>
  defaultDeviceId: string
  devices?: readonly DeviceSummary[]
}): BotPlanMissionPair {
  const {
    task,
    liveSummary,
    discoveredOwnerPlanChatId,
    subtaskList = [],
    board = null,
    chatsByDevice,
    defaultDeviceId,
    devices = [],
  } = params
  const resolvedDeviceId = task.deviceId ?? defaultDeviceId
  const findDigest = (id: string): HostAgentTaskDigest | undefined =>
    subtaskList.find(t => t.chatId === id) ?? board?.activeTasks.find(t => t.chatId === id)
  const findSummaryAcrossDevices = (
    predicate: (chat: ChatSummary, deviceId: string) => boolean,
  ): { chat: ChatSummary; deviceId: string } | undefined => {
    const preferredList = chatsByDevice?.[resolvedDeviceId]
    if (preferredList !== undefined) {
      const hit = preferredList.find(c => predicate(c, resolvedDeviceId))
      if (hit !== undefined) return { chat: hit, deviceId: resolvedDeviceId }
    }
    if (chatsByDevice !== undefined) {
      for (const [devId, list] of Object.entries(chatsByDevice)) {
        if (devId === resolvedDeviceId) continue
        const hit = list.find(c => predicate(c, devId))
        if (hit !== undefined) return { chat: hit, deviceId: devId }
      }
    }
    return undefined
  }
  const findSummaryById = (id: string) => findSummaryAcrossDevices(c => c.chatId === id)

  const taskIsMission = isMissionTask(task, liveSummary)
  if (taskIsMission) {
    const ownerPlanId =
      task.ownerPlanChatId ??
      liveSummary?.ownerPlanChatId ??
      discoveredOwnerPlanChatId ??
      subtaskList.find(t => t.managedMissionId === task.chatId)?.chatId ??
      board?.activeTasks.find(t => t.managedMissionId === task.chatId)?.chatId ??
      findSummaryAcrossDevices(c => c.managedMissionId === task.chatId && c.archived !== true)?.chat.chatId
    if (ownerPlanId === undefined || ownerPlanId === task.chatId) {
      return { paired: false }
    }
    const planFound = findSummaryById(ownerPlanId)
    if (planFound?.chat.archived === true) {
      return { paired: false }
    }
    const planLiveSummary = planFound?.chat
    const planTask =
      findDigest(ownerPlanId) ??
      buildMinimalDigest({
        chatId: ownerPlanId,
        baseTask: task,
        ...(planLiveSummary !== undefined ? { liveSummary: planLiveSummary } : {}),
        ...(planFound?.deviceId !== undefined ? { overrideDeviceId: planFound.deviceId } : {}),
        isMission: false,
        devices,
      })
    return {
      paired: true,
      missionTask: task,
      ...(liveSummary !== undefined ? { missionLiveSummary: liveSummary } : {}),
      planTask,
      ...(planLiveSummary !== undefined ? { planLiveSummary } : {}),
    }
  }

  const managedMissionId =
    task.managedMissionId ??
    liveSummary?.managedMissionId ??
    subtaskList.find(t => t.ownerPlanChatId === task.chatId)?.chatId ??
    board?.activeTasks.find(t => t.ownerPlanChatId === task.chatId)?.chatId ??
    findSummaryAcrossDevices(c => c.ownerPlanChatId === task.chatId && c.archived !== true)?.chat.chatId
  if (managedMissionId === undefined || managedMissionId === task.chatId) {
    return { paired: false }
  }
  const missionFound = findSummaryById(managedMissionId)
  const missionLiveSummary = missionFound?.chat
  if (missionLiveSummary?.archived === true) {
    return { paired: false }
  }
  const missionTask =
    findDigest(managedMissionId) ??
    buildMinimalDigest({
      chatId: managedMissionId,
      baseTask: task,
      ...(missionLiveSummary !== undefined ? { liveSummary: missionLiveSummary } : {}),
      ...(missionFound?.deviceId !== undefined ? { overrideDeviceId: missionFound.deviceId } : {}),
      isMission: true,
      devices,
    })
  return {
    paired: true,
    missionTask,
    ...(missionLiveSummary !== undefined ? { missionLiveSummary } : {}),
    planTask: task,
    ...(liveSummary !== undefined ? { planLiveSummary: liveSummary } : {}),
  }
}

export interface BotSubtaskDualTabsProps {
  activeFace: BotModalPlanMissionFace
  onChangeFace: (face: BotModalPlanMissionFace) => void
  planAttention?: boolean
}

/**
 * BotSubtaskModal 顶栏 Segmented Tabs：「⊞ 推进图 ⇄ 💬 来源 Plan」，弹窗内原地切换不离场。
 */
export function BotSubtaskDualTabs({
  activeFace,
  onChangeFace,
  planAttention = false,
}: BotSubtaskDualTabsProps): ReactNode {
  return (
    <div
      className={dualStyles.tabs}
      role="tablist"
      aria-label="推进图与来源 Plan 切换"
      data-testid="bot-modal-dual-tabs"
    >
      <button
        type="button"
        role="tab"
        aria-selected={activeFace === 'mission'}
        className={`${dualStyles.tab}${activeFace === 'mission' ? ` ${dualStyles.tabActive}` : ''}`}
        data-testid="bot-modal-tab-mission"
        onClick={() => onChangeFace('mission')}
      >
        ⊞ 推进图
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeFace === 'plan'}
        className={`${dualStyles.tab}${activeFace === 'plan' ? ` ${dualStyles.tabActive}` : ''}`}
        data-testid="bot-modal-tab-plan"
        onClick={() => onChangeFace('plan')}
      >
        💬 来源 Plan
        {planAttention ? (
          <span className={`${dualStyles.dot} ${dualStyles.dotWarn}`} aria-label="需关注" />
        ) : null}
      </button>
    </div>
  )
}
