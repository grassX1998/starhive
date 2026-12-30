import type { ChatSummary, MissionGetResponse, MissionPhase } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'
import { missionPhaseLabel } from './missionBoardHelpers'
import styles from './PlanMissionDualFaceBar.module.css'

export type PlanMissionFace = 'plan' | 'mission'

export interface ResolvedPlanMissionPair {
  paired: boolean
  planChat?: ChatSummary
  planDeviceId?: string
  missionChat?: ChatSummary
  missionChatId?: string
  missionDeviceId?: string
  isMissionArchived: boolean
}

function collectAllChats(
  chats: readonly ChatSummary[],
  knownChats?: readonly ChatSummary[],
  allProjectChats?: Record<string, ChatSummary[]>,
  allDeviceChats?: Record<string, ChatSummary[]>,
): { pool: ChatSummary[]; deviceIdByChatId: Map<string, string> } {
  const byId = new Map<string, ChatSummary>()
  const deviceIdByChatId = new Map<string, string>()
  const add = (list: readonly ChatSummary[] | undefined, devId?: string): void => {
    if (list === undefined) return
    for (const c of list) {
      if (!byId.has(c.chatId)) byId.set(c.chatId, c)
      if (devId !== undefined && !deviceIdByChatId.has(c.chatId)) {
        deviceIdByChatId.set(c.chatId, devId)
      }
    }
  }
  add(chats)
  add(knownChats)
  if (allProjectChats !== undefined) {
    for (const list of Object.values(allProjectChats)) add(list)
  }
  if (allDeviceChats !== undefined) {
    for (const [devId, list] of Object.entries(allDeviceChats)) add(list, devId)
  }
  return { pool: [...byId.values()], deviceIdByChatId }
}

/**
 * 解析当前活跃会话是否属于 Plan Task ↔ Mission 绑定对，以及关联 Mission 是否已归档。
 */
export function resolvePlanMissionPair(params: {
  active: ChatSummary
  chats: readonly ChatSummary[]
  knownChats?: readonly ChatSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  activeChatIds: ReadonlySet<string>
  loaded: boolean
}): ResolvedPlanMissionPair {
  const { active, chats, knownChats, allProjectChats, allDeviceChats, activeChatIds, loaded } = params
  const { pool, deviceIdByChatId } = collectAllChats(chats, knownChats, allProjectChats, allDeviceChats)

  // Case 1: 当前选中 Plan Task，持有 managedMissionId
  if (active.managedMissionId !== undefined) {
    const missionId = active.managedMissionId
    const foundMission = pool.find(c => c.chatId === missionId)
    const planDeviceId = deviceIdByChatId.get(active.chatId)
    const missionDeviceId = deviceIdByChatId.get(missionId)
    const isArchived =
      foundMission?.archived === true ||
      (foundMission === undefined && loaded && !activeChatIds.has(missionId))
    if (isArchived) {
      return {
        paired: false,
        planChat: active,
        ...(planDeviceId !== undefined ? { planDeviceId } : {}),
        ...(foundMission !== undefined ? { missionChat: foundMission } : {}),
        missionChatId: missionId,
        ...(missionDeviceId !== undefined ? { missionDeviceId } : {}),
        isMissionArchived: true,
      }
    }
    return {
      paired: true,
      planChat: active,
      ...(planDeviceId !== undefined ? { planDeviceId } : {}),
      ...(foundMission !== undefined ? { missionChat: foundMission } : {}),
      missionChatId: missionId,
      ...(missionDeviceId !== undefined ? { missionDeviceId } : {}),
      isMissionArchived: false,
    }
  }

  // Case 2: 当前选中 Mission，反查仍活跃的来源 Plan Task
  const isMission = active.taskKind === 'orchestrator' || active.missionProgress !== undefined
  if (isMission) {
    const ownerPlan = pool.find(
      c => c.archived !== true && c.managedMissionId === active.chatId,
    )
    if (ownerPlan !== undefined) {
      const planDeviceId = deviceIdByChatId.get(ownerPlan.chatId)
      const missionDeviceId = deviceIdByChatId.get(active.chatId)
      return {
        paired: true,
        planChat: ownerPlan,
        ...(planDeviceId !== undefined ? { planDeviceId } : {}),
        missionChat: active,
        missionChatId: active.chatId,
        ...(missionDeviceId !== undefined ? { missionDeviceId } : {}),
        isMissionArchived: false,
      }
    }
  }

  return { paired: false, isMissionArchived: false }
}

export interface DualFaceComputed {
  pair: ResolvedPlanMissionPair
  contextBarChat: ChatSummary
  effectivePlanChat: ChatSummary
  effectiveMissionChat: ChatSummary
  effectiveMissionChatId: string
  effectiveMissionDeviceId?: string
  renderMissionFace: boolean
  missionPhase?: MissionPhase
  doneStages: number
  totalStages: number
}

export function computeDualFaceState(params: {
  active: ChatSummary
  chats: readonly ChatSummary[]
  knownChats?: readonly ChatSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  activeChatIds: ReadonlySet<string>
  loaded: boolean
  dualFace: PlanMissionFace
  liveMissionData: MissionGetResponse | null
}): DualFaceComputed {
  const { active, dualFace, liveMissionData } = params
  const pair = resolvePlanMissionPair(params)
  const contextBarChat = pair.paired && pair.planChat !== undefined ? pair.planChat : active
  const effectivePlanChat = contextBarChat
  const effectiveMissionChat = pair.paired && pair.missionChat !== undefined ? pair.missionChat : active
  const effectiveMissionChatId =
    pair.paired && pair.missionChatId !== undefined ? pair.missionChatId : active.chatId
  const activeIsStandaloneMission =
    !pair.paired && (active.taskKind === 'orchestrator' || active.missionProgress !== undefined)
  const renderMissionFace = activeIsStandaloneMission || (pair.paired && dualFace === 'mission')
  const missionPhase =
    liveMissionData?.ledger.phase ??
    pair.missionChat?.missionProgress?.phase ??
    active.missionProgress?.phase
  const doneStages =
    liveMissionData?.progress.doneStages ??
    pair.missionChat?.missionProgress?.doneStages ??
    active.missionProgress?.doneStages ??
    0
  const totalStages =
    liveMissionData?.progress.totalStages ??
    pair.missionChat?.missionProgress?.totalStages ??
    active.missionProgress?.totalStages ??
    0
  return {
    pair,
    contextBarChat,
    effectivePlanChat,
    effectiveMissionChat,
    effectiveMissionChatId,
    ...(pair.missionDeviceId !== undefined ? { effectiveMissionDeviceId: pair.missionDeviceId } : {}),
    renderMissionFace,
    ...(missionPhase !== undefined ? { missionPhase } : {}),
    doneStages,
    totalStages,
  }
}

export interface PlanMissionDualFaceBarProps {
  face: PlanMissionFace
  onChangeFace: (face: PlanMissionFace) => void
  missionPhase?: MissionPhase
  doneStages?: number
  totalStages?: number
  planAttention?: boolean
}

/**
 * 方案 1 同容器双面 Segmented Tabs：
 * 在 Plan Task 与托管 Mission 间 0 全页跳转原地切换「方案与监护 ⇄ 执行推进图」。
 */
export function PlanMissionDualFaceBar({
  face,
  onChangeFace,
  missionPhase,
  doneStages = 0,
  totalStages = 0,
  planAttention = false,
}: PlanMissionDualFaceBarProps): ReactNode {
  const showWarnDot = missionPhase === 'paused' || planAttention
  const stageBadge = totalStages > 0 ? `${doneStages}/${totalStages}` : undefined

  return (
    <div
      className={styles.bar}
      data-testid="plan-mission-dual-face-bar"
      role="tablist"
      aria-label="方案与执行推进图切换"
    >
      <div className={styles.tabs}>
        <button
          type="button"
          role="tab"
          aria-selected={face === 'plan'}
          className={`${styles.tab}${face === 'plan' ? ` ${styles.tabActive}` : ''}`}
          data-testid="dual-face-tab-plan"
          onClick={() => onChangeFace('plan')}
        >
          <Icon name="list" />
          <span>方案与监护</span>
          {showWarnDot ? (
            <span className={`${styles.dot} ${styles.dotWarn}`} aria-label="需关注" />
          ) : null}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={face === 'mission'}
          className={`${styles.tab}${face === 'mission' ? ` ${styles.tabActive}` : ''}`}
          data-testid="dual-face-tab-mission"
          onClick={() => onChangeFace('mission')}
        >
          <Icon name="layers" />
          <span>执行推进图</span>
          {stageBadge !== undefined ? (
            <span className={styles.count} data-testid="dual-face-mission-progress">
              ({stageBadge})
            </span>
          ) : null}
        </button>
      </div>
      {missionPhase !== undefined ? (
        <span className={styles.meta} data-testid="dual-face-phase-text">
          {missionPhaseLabel(missionPhase)}
        </span>
      ) : null}
    </div>
  )
}
