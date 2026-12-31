import {
  isMissionTaskLike,
  resolveDefaultPlanMissionFace,
  type ChatSummary,
  type MissionGetResponse,
  type PlanMissionFace,
} from '@starhive/protocol'

export function isMobileMissionChat(
  chat: Pick<ChatSummary, 'taskKind' | 'missionProgress'> | undefined,
): boolean {
  return chat !== undefined && isMissionTaskLike(chat)
}

export function resolveLiveMobileRouteChat(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  routeDeviceId: string,
  routeChat: ChatSummary,
): ChatSummary {
  const live = chatsByDevice[routeDeviceId]?.find(c => c.chatId === routeChat.chatId)
  if (live === undefined) return routeChat
  return {
    ...live,
    ...(live.taskKind === undefined && routeChat.taskKind !== undefined
      ? { taskKind: routeChat.taskKind }
      : {}),
    ...(live.missionProgress === undefined && routeChat.missionProgress !== undefined
      ? { missionProgress: routeChat.missionProgress }
      : {}),
    ...(live.projectPath === undefined && routeChat.projectPath !== undefined
      ? { projectPath: routeChat.projectPath }
      : {}),
    ...(live.managedMissionId === undefined && routeChat.managedMissionId !== undefined
      ? { managedMissionId: routeChat.managedMissionId }
      : {}),
    ...(live.ownerPlanChatId === undefined && routeChat.ownerPlanChatId !== undefined
      ? { ownerPlanChatId: routeChat.ownerPlanChatId }
      : {}),
  }
}

function orderedDeviceChatEntries(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  preferredDeviceId: string,
): Array<readonly [string, readonly ChatSummary[]]> {
  return [
    ...(chatsByDevice[preferredDeviceId] !== undefined
      ? [[preferredDeviceId, chatsByDevice[preferredDeviceId]!] as const]
      : []),
    ...Object.entries(chatsByDevice).filter(([devId]) => devId !== preferredDeviceId),
  ]
}

export function findMobileOwnerPlanForMission(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  missionDeviceId: string,
  missionChatId: string,
  ownerPlanChatId?: string,
): { deviceId: string; chat: ChatSummary } | null {
  const ordered = orderedDeviceChatEntries(chatsByDevice, missionDeviceId)
  for (const [devId, list] of ordered) {
    const hit = list.find(
      c =>
        c.archived !== true &&
        c.chatId !== missionChatId &&
        ((ownerPlanChatId !== undefined && c.chatId === ownerPlanChatId) ||
          c.managedMissionId === missionChatId),
    )
    if (hit !== undefined) return { deviceId: devId, chat: hit }
  }
  return null
}

export function findMobileBoundMissionForPlan(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  planDeviceId: string,
  planChat: ChatSummary,
): { deviceId: string; chat: ChatSummary } | null {
  const ordered = orderedDeviceChatEntries(chatsByDevice, planDeviceId)
  const missionId = planChat.managedMissionId
  if (missionId && missionId !== planChat.chatId) {
    for (const [devId, list] of ordered) {
      const hit = list.find(c => c.chatId === missionId)
      if (hit !== undefined) return hit.archived === true ? null : { deviceId: devId, chat: hit }
    }
  }
  for (const [devId, list] of ordered) {
    const hit = list.find(
      c =>
        c.archived !== true &&
        c.chatId !== planChat.chatId &&
        isMobileMissionChat(c) &&
        c.ownerPlanChatId === planChat.chatId,
    )
    if (hit !== undefined) return { deviceId: devId, chat: hit }
  }
  return null
}

export interface MobilePlanMissionPair {
  paired: boolean
  isMissionRoute: boolean
  plan: { deviceId: string; chat: ChatSummary } | null
  mission: { deviceId: string; chat: ChatSummary } | null
}

/**
 * 双向跨节点解析当前路由会话所属的 Plan↔Mission 绑定对：
 * - 支持 `plan.managedMissionId -> mission` 与 `mission.ownerPlanChatId -> plan` 双向反查；
 * - 全链路保留各自所属的 `deviceId`（确保跨机 `missionDeviceId` 永不丢失）。
 */
export function resolveMobilePlanMissionPair(params: {
  chatsByDevice: Record<string, readonly ChatSummary[]>
  routeDeviceId: string
  routeChat: ChatSummary
  initialMissionData?: MissionGetResponse
  discoveredOwnerPlanChatId?: string
}): MobilePlanMissionPair {
  const { chatsByDevice, routeDeviceId, routeChat, initialMissionData, discoveredOwnerPlanChatId } =
    params
  const isMissionRoute = isMobileMissionChat(routeChat) || initialMissionData !== undefined
  if (isMissionRoute) {
    const ownerPlanId =
      routeChat.ownerPlanChatId ??
      initialMissionData?.ledger.ownerPlanChatId ??
      discoveredOwnerPlanChatId
    const plan = findMobileOwnerPlanForMission(
      chatsByDevice,
      routeDeviceId,
      routeChat.chatId,
      ownerPlanId,
    )
    return {
      paired: plan !== null,
      isMissionRoute: true,
      plan,
      mission: { deviceId: routeDeviceId, chat: routeChat },
    }
  }
  const mission = findMobileBoundMissionForPlan(chatsByDevice, routeDeviceId, routeChat)
  return {
    paired: mission !== null,
    isMissionRoute: false,
    plan: { deviceId: routeDeviceId, chat: routeChat },
    mission,
  }
}

/**
 * 计算移动端双 Tab 融合容器的智能默认落面（无首帧闪烁派生态）：
 * - 显式指定 `explicitInitialFace`（如点击「查看推进图 ↗」）时优先遵守；
 * - 否则复用 `@starhive/protocol` `resolveDefaultPlanMissionFace` 按 Plan 阻塞态与 Mission 阶段决定。
 */
export function resolveMobileDefaultFace(params: {
  pair: MobilePlanMissionPair
  explicitInitialFace?: PlanMissionFace
  initialMissionData?: MissionGetResponse
  liveMissionData?: MissionGetResponse | null
}): PlanMissionFace {
  const { pair, explicitInitialFace, initialMissionData, liveMissionData } = params
  if (!pair.paired) return pair.isMissionRoute ? 'mission' : 'plan'
  if (explicitInitialFace !== undefined) return explicitInitialFace
  const planPendingApprovals = pair.plan?.chat.pendingApprovals ?? 0
  const missionPhase =
    liveMissionData?.ledger.phase ??
    initialMissionData?.ledger.phase ??
    pair.mission?.chat.missionProgress?.phase
  const failedStages =
    liveMissionData?.progress.failedStages ??
    initialMissionData?.progress.failedStages ??
    pair.mission?.chat.missionProgress?.failedStages
  if (
    planPendingApprovals === 0 &&
    missionPhase === undefined &&
    (failedStages ?? 0) === 0 &&
    pair.isMissionRoute
  ) {
    return 'mission'
  }
  return resolveDefaultPlanMissionFace({
    planPendingApprovals,
    missionPhase,
    failedStages,
  })
}
