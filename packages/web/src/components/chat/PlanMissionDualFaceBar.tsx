import {
  isMissionTaskLike,
  resolveDefaultPlanMissionFace,
  type ChatSummary,
  type MissionGetResponse,
  type MissionPhase,
  type PlanMissionFace,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { missionPhaseLabel } from './missionBoardHelpers'
import styles from './PlanMissionDualFaceBar.module.css'

export type { PlanMissionFace }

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

  // Case 2: 当前选中 Mission，反查仍活跃的来源 Plan Task（支持 managedMissionId 与 ownerPlanChatId 双向匹配）
  const isMission = isMissionTaskLike(active)
  if (isMission) {
    const ownerPlan =
      (active.ownerPlanChatId !== undefined
        ? pool.find(c => c.archived !== true && c.chatId === active.ownerPlanChatId)
        : undefined) ??
      pool.find(c => c.archived !== true && c.managedMissionId === active.chatId)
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

/** 基于 Protocol `resolveDefaultPlanMissionFace` 计算 ChatColumn 打开复合卡时的智能默认落面。 */
export function resolveChatColumnDefaultFace(params: {
  active: ChatSummary
  pair: ResolvedPlanMissionPair
  liveMissionData: MissionGetResponse | null
}): PlanMissionFace {
  const { active, pair, liveMissionData } = params
  if (!pair.paired) {
    return isMissionTaskLike(active) ? 'mission' : 'plan'
  }
  const planChat = pair.planChat ?? active
  const progress =
    liveMissionData?.progress ?? pair.missionChat?.missionProgress ?? active.missionProgress
  return resolveDefaultPlanMissionFace({
    planPendingApprovals: planChat.pendingApprovals,
    missionPhase: liveMissionData?.ledger.phase ?? progress?.phase,
    failedStages: progress?.failedStages,
  })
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
  precomputedPair?: ResolvedPlanMissionPair
}): DualFaceComputed {
  const { active, dualFace, liveMissionData, precomputedPair } = params
  const pair = precomputedPair ?? resolvePlanMissionPair(params)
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

/** ChatColumn 复合 Plan↔Mission 智能默认落面与手动 Tab 切换状态机 Hook。 */
export function usePlanMissionDualFace(params: {
  activeChatId: string | null
  active: ChatSummary | undefined
  chats: readonly ChatSummary[]
  knownChats?: readonly ChatSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
  allDeviceChats?: Record<string, ChatSummary[]>
  activeChatIds: ReadonlySet<string>
  loaded: boolean
}): {
  dualFace: PlanMissionFace
  setManualDualFace: (next: PlanMissionFace) => void
  setLiveMissionData: (data: MissionGetResponse | null) => void
  computed: DualFaceComputed | null
} {
  const { activeChatId, active, chats, knownChats, allProjectChats, allDeviceChats, activeChatIds, loaded } = params
  const [manualFace, setManualFace] = useState<{ chatId: string; face: PlanMissionFace } | null>(null)
  const [liveMissionData, setLiveMissionData] = useState<MissionGetResponse | null>(null)
  const prevActiveChatId = useRef<string | null>(activeChatId)

  const resolvedPair = useMemo(
    () =>
      active !== undefined
        ? resolvePlanMissionPair({
            active,
            chats,
            ...(knownChats !== undefined ? { knownChats } : {}),
            ...(allProjectChats !== undefined ? { allProjectChats } : {}),
            ...(allDeviceChats !== undefined ? { allDeviceChats } : {}),
            activeChatIds,
            loaded,
          })
        : null,
    [active, activeChatIds, allDeviceChats, allProjectChats, chats, knownChats, loaded],
  )

  const setManualDualFace = useCallback(
    (next: PlanMissionFace) => {
      if (activeChatId !== null) setManualFace({ chatId: activeChatId, face: next })
    },
    [activeChatId],
  )

  useEffect(() => {
    if (prevActiveChatId.current !== activeChatId) {
      prevActiveChatId.current = activeChatId
      setLiveMissionData(null)
    }
  }, [activeChatId])

  const defaultFace: PlanMissionFace =
    active !== undefined && resolvedPair !== null
      ? resolveChatColumnDefaultFace({ active, pair: resolvedPair, liveMissionData })
      : 'plan'
  const dualFace: PlanMissionFace =
    manualFace !== null && activeChatId !== null && manualFace.chatId === activeChatId
      ? manualFace.face
      : defaultFace

  const computed =
    active !== undefined && resolvedPair !== null
      ? computeDualFaceState({
          active,
          chats,
          ...(knownChats !== undefined ? { knownChats } : {}),
          ...(allProjectChats !== undefined ? { allProjectChats } : {}),
          ...(allDeviceChats !== undefined ? { allDeviceChats } : {}),
          activeChatIds,
          loaded,
          dualFace,
          liveMissionData,
          precomputedPair: resolvedPair,
        })
      : null

  return { dualFace, setManualDualFace, setLiveMissionData, computed }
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
