import type {
  ChatSummary,
  DeviceSummary,
  MissionGetResponse,
  PlanMissionFace,
} from '@starhive/protocol'
import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { PlanMissionDualFaceBar } from '../components/chat/PlanMissionDualFaceBar'
import type { UiConnection } from '../conn/UiConnection'
import { MobileChatPage, type MobileChatChromeMeta } from './MobileChatPage'
import { MobileMissionPage } from './MobileMissionPage'
import {
  resolveLiveMobileRouteChat,
  resolveMobileDefaultFace,
  resolveMobilePlanMissionPair,
} from './mobilePlanMissionHelpers'
import { formatMobileChatSubtitle, resolveMobileTaskRoute } from './mobileShellHelpers'

export interface MobileChatOrMissionRouteProps {
  connection: UiConnection | null
  connectionOpen: boolean
  devices: readonly DeviceSummary[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  routeDeviceId: string
  routeChat: ChatSummary
  /** 显式指定初始落面（如点击「查看推进图 ↗」传 `'mission'`）；缺省时按 Protocol 状态智能判定。 */
  initialFace?: PlanMissionFace
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  onBack: () => void
  onOpenTerminal: (deviceId: string) => void
  onOpenTaskById: (chatId: string, projectPath?: string, deviceId?: string) => void
  onReplaceChatRoute?: (deviceId: string, chat: ChatSummary) => void
  onRefreshChats: (deviceId: string) => void
  onToast: (message: string) => void
}

function dualFacePaneStyle(active: boolean) {
  return {
    position: 'absolute' as const,
    inset: 0,
    display: 'flex',
    flexDirection: 'column' as const,
    minHeight: 0,
    visibility: active ? ('visible' as const) : ('hidden' as const),
    pointerEvents: active ? ('auto' as const) : ('none' as const),
    zIndex: active ? 1 : 0,
  }
}

/**
 * 移动端任务路由统一融合容器：
 * - 普通未配对对话直接渲染 `MobileChatPage`；
 * - Plan↔Mission 绑定对及独立 Mission 进入同一保状态融合容器（共用顶栏与 `PlanMissionDualFaceBar`）：
 *   - 按 `initialFace` 与 Protocol `resolveDefaultPlanMissionFace` 零首帧闪烁智能落面；
 *   - 首次切面懒挂载、切换后双方保活（不重复挂载闪烁、不丢草稿与滚动位置）；
 *   - 全链路保真跨机 `missionDeviceId` 与 `planDeviceId`，独立 Mission 隐藏方案 Tab。
 */
export function MobileChatOrMissionRoute(props: MobileChatOrMissionRouteProps): ReactNode {
  const {
    routeDeviceId,
    routeChat,
    initialFace,
    chatsByDevice,
    devices,
    initialMissionDataByChatId,
  } = props
  const routeKey = `${routeDeviceId}:${routeChat.chatId}`
  const [liveMissionState, setLiveMissionState] = useState<{
    missionChatId: string
    data: MissionGetResponse
  } | null>(null)
  const [manualFace, setManualFace] = useState<{
    routeKey: string
    face: PlanMissionFace
  } | null>(null)
  const [visitedFaces, setVisitedFaces] = useState<{
    routeKey: string
    plan: boolean
    mission: boolean
  } | null>(null)
  const [chatChromeState, setChatChromeState] = useState<{
    chatId: string
    meta: MobileChatChromeMeta
  } | null>(null)
  const [chatSheetReq, setChatSheetReq] = useState<{
    kind: 'plan' | 'diff' | 'more'
    seq: number
  } | null>(null)
  const [missionMoreSeq, setMissionMoreSeq] = useState(0)

  const liveChat = useMemo(
    () => resolveLiveMobileRouteChat(chatsByDevice, routeDeviceId, routeChat),
    [chatsByDevice, routeChat, routeDeviceId],
  )
  const routeInitialMissionData = initialMissionDataByChatId?.[liveChat.chatId]
  const discoveredOwnerPlanChatId =
    liveMissionState !== null && liveMissionState.missionChatId === liveChat.chatId
      ? liveMissionState.data.ledger.ownerPlanChatId
      : undefined

  const pair = useMemo(
    () =>
      resolveMobilePlanMissionPair({
        chatsByDevice,
        routeDeviceId,
        routeChat: liveChat,
        ...(routeInitialMissionData !== undefined
          ? { initialMissionData: routeInitialMissionData }
          : {}),
        ...(discoveredOwnerPlanChatId !== undefined ? { discoveredOwnerPlanChatId } : {}),
      }),
    [chatsByDevice, discoveredOwnerPlanChatId, liveChat, routeDeviceId, routeInitialMissionData],
  )

  const handleChatChromeMeta = useCallback(
    (meta: MobileChatChromeMeta): void => {
      const targetPlanId = pair.plan?.chat.chatId
      if (targetPlanId !== undefined) {
        setChatChromeState({ chatId: targetPlanId, meta })
      }
    },
    [pair.plan?.chat.chatId],
  )

  // 未配对普通对话：直接渲染 MobileChatPage
  if (!pair.paired && !pair.isMissionRoute) {
    const dev = devices.find(d => d.deviceId === routeDeviceId)
    return (
      <MobileChatPage
        key={`chat:${routeDeviceId}:${liveChat.chatId}`}
        connection={props.connection}
        deviceId={routeDeviceId}
        deviceHostname={dev?.hostname ?? routeDeviceId}
        {...(dev?.home !== undefined ? { deviceHome: dev.home } : {})}
        projectPath={liveChat.projectPath ?? liveChat.cwd}
        summary={liveChat}
        connectionOpen={props.connectionOpen}
        deviceOnline={dev?.status === 'online'}
        onBack={props.onBack}
        onOpenTerminal={() => props.onOpenTerminal(routeDeviceId)}
        onArchived={() => props.onRefreshChats(routeDeviceId)}
        onReopened={() => props.onRefreshChats(routeDeviceId)}
        onToast={props.onToast}
      />
    )
  }

  const missionTarget = pair.mission!
  const planTarget = pair.plan
  const missionDev = devices.find(d => d.deviceId === missionTarget.deviceId)
  const planDev =
    planTarget !== null ? devices.find(d => d.deviceId === planTarget.deviceId) : undefined
  const missionInitialData = initialMissionDataByChatId?.[missionTarget.chat.chatId]
  const effectiveMissionData =
    (liveMissionState !== null && liveMissionState.missionChatId === missionTarget.chat.chatId
      ? liveMissionState.data
      : null) ??
    missionInitialData ??
    null

  const smartDefaultFace = resolveMobileDefaultFace({
    pair,
    ...(initialFace !== undefined ? { explicitInitialFace: initialFace } : {}),
    ...(missionInitialData !== undefined ? { initialMissionData: missionInitialData } : {}),
    liveMissionData: effectiveMissionData,
  })

  const activeFace: PlanMissionFace = !pair.paired
    ? 'mission'
    : manualFace !== null && manualFace.routeKey === routeKey
      ? manualFace.face
      : smartDefaultFace

  const handleChangeFace = (nextFace: PlanMissionFace): void => {
    if (!pair.paired) return
    setVisitedFaces(prev => {
      const base =
        prev !== null && prev.routeKey === routeKey
          ? prev
          : {
              routeKey,
              plan: activeFace === 'plan',
              mission: activeFace === 'mission',
            }
      return {
        ...base,
        plan: base.plan || nextFace === 'plan',
        mission: base.mission || nextFace === 'mission',
      }
    })
    setManualFace({ routeKey, face: nextFace })
  }

  const mountMission =
    activeFace === 'mission' ||
    (visitedFaces !== null && visitedFaces.routeKey === routeKey && visitedFaces.mission)
  const mountPlan =
    planTarget !== null &&
    (activeFace === 'plan' ||
      (visitedFaces !== null && visitedFaces.routeKey === routeKey && visitedFaces.plan))

  const planChromeMeta =
    planTarget !== null &&
    chatChromeState !== null &&
    chatChromeState.chatId === planTarget.chat.chatId
      ? chatChromeState.meta
      : null

  const missionTitle =
    effectiveMissionData?.title?.trim() || missionTarget.chat.title?.trim() || 'Mission 推进图'
  const missionSubtitle = formatMobileChatSubtitle(
    missionDev?.hostname ?? missionTarget.deviceId,
    effectiveMissionData?.projectPath ??
      missionTarget.chat.projectPath ??
      missionTarget.chat.cwd,
  )
  const planTitle =
    planChromeMeta?.title ||
    planTarget?.chat.title?.trim() ||
    (planTarget !== null ? `${planTarget.chat.engine} 对话` : '')
  const planSubtitle =
    planChromeMeta?.subtitle ||
    (planTarget !== null
      ? formatMobileChatSubtitle(
          planDev?.hostname ?? planTarget.deviceId,
          planTarget.chat.projectPath ?? planTarget.chat.cwd,
        )
      : '')
  const canShowPlanDiff =
    planChromeMeta?.canShowDiff ??
    (planTarget !== null &&
      planTarget.chat.workspace?.mode !== 'none' &&
      planTarget.chat.workspace?.vcsKind !== 'non-git')

  const missionPhase =
    effectiveMissionData?.ledger.phase ?? missionTarget.chat.missionProgress?.phase
  const doneStages =
    effectiveMissionData?.progress.doneStages ?? missionTarget.chat.missionProgress?.doneStages ?? 0
  const totalStages =
    effectiveMissionData?.progress.totalStages ??
    missionTarget.chat.missionProgress?.totalStages ??
    0
  const planAttention =
    (planChromeMeta?.pendingApprovals ?? planTarget?.chat.pendingApprovals ?? 0) > 0

  const requestChatSheet = (kind: 'plan' | 'diff' | 'more'): void => {
    setChatSheetReq(prev => ({ kind, seq: (prev?.seq ?? 0) + 1 }))
  }

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-plan-mission-container"
      data-active-face={activeFace}
    >
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid={activeFace === 'mission' ? 'mobile-mission-back-btn' : 'mobile-chat-back-btn'}
          onClick={props.onBack}
        >
          ←
        </button>
        <div className="m-appbar-title">
          <strong
            data-testid={activeFace === 'mission' ? 'mobile-mission-title' : 'mobile-chat-title'}
          >
            {activeFace === 'mission' ? missionTitle : planTitle}
          </strong>
          <small
            data-testid={
              activeFace === 'mission' ? 'mobile-mission-subtitle' : 'mobile-chat-subtitle'
            }
          >
            {activeFace === 'mission' ? missionSubtitle : planSubtitle}
          </small>
        </div>
        {activeFace === 'plan' && planChromeMeta?.hasPlanEntry ? (
          <button
            type="button"
            className="m-icon-btn m-appbar-plan-btn"
            data-testid="mobile-chat-plan-btn"
            onClick={() => requestChatSheet('plan')}
          >
            Plan
            {planChromeMeta.hasPendingPlan ? (
              <span className="m-appbar-badge-dot" aria-label="有待审阅计划" />
            ) : planChromeMeta.planDocsCount > 0 ? (
              <span className="m-badge subtle">{planChromeMeta.planDocsCount}</span>
            ) : null}
          </button>
        ) : null}
        {activeFace === 'plan' && canShowPlanDiff ? (
          <button
            type="button"
            className="m-icon-btn"
            data-testid="mobile-chat-diff-btn"
            onClick={() => requestChatSheet('diff')}
          >
            Diff
          </button>
        ) : null}
        <button
          type="button"
          className="m-icon-btn"
          aria-label="更多操作"
          data-testid={activeFace === 'mission' ? 'mobile-mission-more-btn' : 'mobile-chat-more-btn'}
          onClick={() => {
            if (activeFace === 'mission') setMissionMoreSeq(n => n + 1)
            else requestChatSheet('more')
          }}
        >
          ⋯
        </button>
      </header>

      {pair.paired ? (
        <PlanMissionDualFaceBar
          face={activeFace}
          onChangeFace={handleChangeFace}
          {...(missionPhase !== undefined ? { missionPhase } : {})}
          doneStages={doneStages}
          totalStages={totalStages}
          planAttention={planAttention}
        />
      ) : null}

      <div
        style={{
          position: 'relative',
          flex: 1,
          minHeight: 0,
          display: 'flex',
          flexDirection: 'column',
        }}
        data-testid="mobile-plan-mission-body"
      >
        {mountMission ? (
          <div
            data-testid="mobile-dual-face-pane-mission"
            data-face-active={activeFace === 'mission' ? 'true' : 'false'}
            aria-hidden={activeFace !== 'mission'}
            style={dualFacePaneStyle(activeFace === 'mission')}
          >
            <MobileMissionPage
              key={`mission:${missionTarget.deviceId}:${missionTarget.chat.chatId}`}
              hideChrome
              isActive={activeFace === 'mission'}
              moreSheetRequest={missionMoreSeq}
              onLiveDataChange={data => {
                if (data !== null) {
                  setLiveMissionState({ missionChatId: missionTarget.chat.chatId, data })
                }
              }}
              connection={props.connection}
              deviceId={missionTarget.deviceId}
              deviceHostname={missionDev?.hostname ?? missionTarget.deviceId}
              chatsByDevice={chatsByDevice}
              summary={missionTarget.chat}
              {...(missionInitialData !== undefined
                ? { initialMissionData: missionInitialData }
                : {})}
              ownerPlan={planTarget}
              connectionOpen={props.connectionOpen}
              deviceOnline={missionDev?.status === 'online'}
              onBack={props.onBack}
              onOpenStageTask={props.onOpenTaskById}
              {...(planTarget !== null ? { onSwitchToPlan: () => handleChangeFace('plan') } : {})}
              onOpenOwnerPlanById={(chatId, projectPath, devId) => {
                if (planTarget !== null && planTarget.chat.chatId === chatId) {
                  handleChangeFace('plan')
                  return
                }
                const resolved = resolveMobileTaskRoute({
                  chatsByDevice,
                  devices,
                  chatId,
                  ...(projectPath !== undefined ? { projectPath } : {}),
                  ...(devId !== undefined ? { deviceId: devId } : {}),
                })
                if (resolved !== null) {
                  if (props.onReplaceChatRoute !== undefined) {
                    props.onReplaceChatRoute(resolved.deviceId, resolved.chat)
                  } else {
                    props.onOpenTaskById(
                      resolved.chat.chatId,
                      resolved.chat.projectPath,
                      resolved.deviceId,
                    )
                  }
                } else {
                  props.onToast(`未找到来源 Plan：${chatId}`)
                }
              }}
              onArchived={meta => {
                props.onRefreshChats(missionTarget.deviceId)
                if (
                  meta?.ownerPlanDeviceId !== undefined &&
                  meta.ownerPlanDeviceId !== missionTarget.deviceId
                ) {
                  props.onRefreshChats(meta.ownerPlanDeviceId)
                }
              }}
              onReopened={() => props.onRefreshChats(missionTarget.deviceId)}
              onMissionChanged={() => props.onRefreshChats(missionTarget.deviceId)}
              onToast={props.onToast}
            />
          </div>
        ) : null}

        {mountPlan && planTarget !== null ? (
          <div
            data-testid="mobile-dual-face-pane-plan"
            data-face-active={activeFace === 'plan' ? 'true' : 'false'}
            aria-hidden={activeFace !== 'plan'}
            style={dualFacePaneStyle(activeFace === 'plan')}
          >
            <MobileChatPage
              key={`chat:${planTarget.deviceId}:${planTarget.chat.chatId}`}
              hideChrome
              sheetRequest={chatSheetReq}
              onChromeMetaChange={handleChatChromeMeta}
              connection={props.connection}
              deviceId={planTarget.deviceId}
              deviceHostname={planDev?.hostname ?? planTarget.deviceId}
              {...(planDev?.home !== undefined ? { deviceHome: planDev.home } : {})}
              projectPath={planTarget.chat.projectPath ?? planTarget.chat.cwd}
              summary={planTarget.chat}
              boundMission={missionTarget}
              onSwitchToMission={() => handleChangeFace('mission')}
              connectionOpen={props.connectionOpen}
              deviceOnline={planDev?.status === 'online'}
              onBack={props.onBack}
              onOpenTerminal={() => props.onOpenTerminal(planTarget.deviceId)}
              onArchived={() => props.onRefreshChats(planTarget.deviceId)}
              onReopened={() => props.onRefreshChats(planTarget.deviceId)}
              onToast={props.onToast}
            />
          </div>
        ) : null}
      </div>
    </div>
  )
}
