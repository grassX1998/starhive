import type { ChatSummary, DeviceSummary, MissionGetResponse } from '@starhive/protocol'
import { useCallback, useMemo, useState, type ReactNode } from 'react'

import { collectActiveChatIds, MissionBoard } from '../components/chat/MissionBoard'
import { PlanMissionDualFaceBar } from '../components/chat/PlanMissionDualFaceBar'
import { CopyTaskIdButton } from '../components/CopyTaskIdButton'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { Button } from '../ui'
import { useMobileBackHandler } from './mobileBackStack'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileChatPage } from './MobileChatPage'
import { formatMobileChatSubtitle, resolveMobileTaskRoute } from './mobileShellHelpers'

export { formatMobileChatSubtitle }

export function isMobileMissionChat(
  chat: Pick<ChatSummary, 'taskKind' | 'missionProgress'> | undefined,
): boolean {
  return chat !== undefined && (chat.taskKind === 'orchestrator' || chat.missionProgress !== undefined)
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
  }
}

export function findMobileOwnerPlanForMission(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  missionDeviceId: string,
  missionChatId: string,
  ownerPlanChatId?: string,
): { deviceId: string; chat: ChatSummary } | null {
  const ordered = [
    ...(chatsByDevice[missionDeviceId] !== undefined
      ? [[missionDeviceId, chatsByDevice[missionDeviceId]!] as const]
      : []),
    ...Object.entries(chatsByDevice).filter(([devId]) => devId !== missionDeviceId),
  ]
  for (const [devId, list] of ordered) {
    const hit = list.find(
      c =>
        c.archived !== true &&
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
  const missionId = planChat.managedMissionId
  if (!missionId || missionId === planChat.chatId) return null
  const ordered = [
    ...(chatsByDevice[planDeviceId] !== undefined
      ? [[planDeviceId, chatsByDevice[planDeviceId]!] as const]
      : []),
    ...Object.entries(chatsByDevice).filter(([devId]) => devId !== planDeviceId),
  ]
  for (const [devId, list] of ordered) {
    const hit = list.find(c => c.chatId === missionId)
    if (hit !== undefined) return hit.archived === true ? null : { deviceId: devId, chat: hit }
  }
  return null
}

export interface MobileMissionPageProps {
  connection: UiConnection | null
  deviceId: string
  deviceHostname: string
  chatsByDevice: Record<string, readonly ChatSummary[]>
  summary: ChatSummary
  initialMissionData?: MissionGetResponse
  ownerPlan?: { deviceId: string; chat: ChatSummary } | null
  connectionOpen: boolean
  deviceOnline: boolean
  onBack: () => void
  onOpenStageTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onSwitchToPlan?: (deviceId: string, chat: ChatSummary) => void
  onOpenOwnerPlanById?: (chatId: string, projectPath?: string, deviceId?: string) => void
  onArchived?: () => void
  onReopened?: () => void
  onMissionChanged?: () => void
  onToast: (message: string) => void
}

/**
 * 移动端全屏 Mission 推进图详情页：
 * - 单一真相源复用 `<MissionBoard hideHeaderTitle defaultDrawerOpen={false} />`；
 * - 顶栏精简为 `← / 标题 / 节点·项目名 / ⋯`，彻底移除无效 Diff、聊天空态与底部输入框；
 * - 集成 Android 返回栈（优先收起阶段详情抽屉）与 Plan ↔ Mission 双面原地切换。
 */
export function MobileMissionPage(props: MobileMissionPageProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const [liveData, setLiveData] = useState<MissionGetResponse | null>(
    props.initialMissionData ?? null,
  )
  const [moreOpen, setMoreOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerCloseSignal, setDrawerCloseSignal] = useState(0)
  const [archiving, setArchiving] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [reopenedLocally, setReopenedLocally] = useState(false)

  useMobileBackHandler(drawerOpen, () => {
    setDrawerCloseSignal(n => n + 1)
  })

  const online = props.connection !== null && props.connectionOpen && props.deviceOnline
  const isArchived = props.summary.archived === true && !reopenedLocally

  const activeChatIds = useMemo(
    () => collectActiveChatIds([], undefined, undefined, props.chatsByDevice),
    [props.chatsByDevice],
  )

  const resolvedOwnerPlan = useMemo(
    () =>
      props.ownerPlan ??
      findMobileOwnerPlanForMission(
        props.chatsByDevice,
        props.deviceId,
        props.summary.chatId,
        liveData?.ledger.ownerPlanChatId,
      ),
    [
      liveData?.ledger.ownerPlanChatId,
      props.chatsByDevice,
      props.deviceId,
      props.ownerPlan,
      props.summary.chatId,
    ],
  )

  const ownerPlanChatId = resolvedOwnerPlan?.chat.chatId ?? liveData?.ledger.ownerPlanChatId

  const handleOpenOwnerPlan = useCallback(
    (target?: { chatId: string; projectPath?: string }): void => {
      setMoreOpen(false)
      if (resolvedOwnerPlan !== null && props.onSwitchToPlan !== undefined) {
        props.onSwitchToPlan(resolvedOwnerPlan.deviceId, resolvedOwnerPlan.chat)
        return
      }
      const chatId = target?.chatId ?? ownerPlanChatId
      if (!chatId) return
      props.onOpenOwnerPlanById?.(
        chatId,
        target?.projectPath ?? liveData?.projectPath ?? props.summary.projectPath,
        props.deviceId,
      )
    },
    [
      liveData?.projectPath,
      ownerPlanChatId,
      props,
      resolvedOwnerPlan,
    ],
  )

  const handleArchive = async (): Promise<void> => {
    if (props.connection === null || archiving) return
    setArchiving(true)
    try {
      if (typeof props.connection.archiveTask === 'function') {
        await props.connection.archiveTask(props.deviceId, props.summary.chatId)
      } else if (typeof props.connection.chatArchive === 'function') {
        await props.connection.chatArchive(props.deviceId, props.summary.chatId, true)
      }
      bridge.haptic('success')
      setMoreOpen(false)
      props.onToast('已归档 Mission')
      props.onArchived?.()
      props.onBack()
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '归档 Mission 失败')
    } finally {
      setArchiving(false)
    }
  }

  const handleReopen = async (): Promise<void> => {
    if (props.connection === null || reopening) return
    setReopening(true)
    try {
      if (typeof props.connection.reopenTask === 'function') {
        await props.connection.reopenTask(props.deviceId, {
          chatId: props.summary.chatId,
          recyclePolicy: 'manual',
        })
      } else if (typeof props.connection.chatArchive === 'function') {
        await props.connection.chatArchive(props.deviceId, props.summary.chatId, false)
      } else {
        props.onToast('当前连接暂不支持恢复操作')
        return
      }
      bridge.haptic('success')
      setReopenedLocally(true)
      setMoreOpen(false)
      props.onToast('已恢复 Mission')
      props.onReopened?.()
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '恢复 Mission 失败')
    } finally {
      setReopening(false)
    }
  }

  const title = liveData?.title?.trim() || props.summary.title?.trim() || 'Mission 推进图'
  const subtitle = formatMobileChatSubtitle(
    props.deviceHostname,
    liveData?.projectPath ?? props.summary.projectPath ?? props.summary.cwd,
  )
  const missionPhase = liveData?.ledger.phase ?? props.summary.missionProgress?.phase
  const doneStages =
    liveData?.progress.doneStages ?? props.summary.missionProgress?.doneStages ?? 0
  const totalStages =
    liveData?.progress.totalStages ?? props.summary.missionProgress?.totalStages ?? 0
  const showOfflineEmpty =
    !props.deviceOnline && liveData === null && props.initialMissionData === undefined

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-mission-page"
    >
      <header className="m-appbar">
        <button
          type="button"
          className="m-icon-btn"
          aria-label="返回"
          data-testid="mobile-mission-back-btn"
          onClick={props.onBack}
        >
          ←
        </button>
        <div className="m-appbar-title">
          <strong data-testid="mobile-mission-title">{title}</strong>
          <small data-testid="mobile-mission-subtitle">{subtitle}</small>
        </div>
        <button
          type="button"
          className="m-icon-btn"
          aria-label="更多操作"
          data-testid="mobile-mission-more-btn"
          onClick={() => setMoreOpen(true)}
        >
          ⋯
        </button>
      </header>

      {resolvedOwnerPlan !== null && props.onSwitchToPlan !== undefined ? (
        <PlanMissionDualFaceBar
          face="mission"
          onChangeFace={face => {
            if (face === 'plan') handleOpenOwnerPlan()
          }}
          {...(missionPhase !== undefined ? { missionPhase } : {})}
          doneStages={doneStages}
          totalStages={totalStages}
          planAttention={(resolvedOwnerPlan.chat.pendingApprovals ?? 0) > 0}
        />
      ) : null}

      {isArchived ? (
        <div
          className="m-archived-banner"
          role="status"
          data-testid="mobile-mission-archived-banner"
        >
          <span className="small muted">📦 该 Mission 已归档（只读查看）</span>
          <Button
            variant="primary"
            size="sm"
            data-testid="mobile-mission-reopen-btn"
            loading={reopening}
            disabled={!online || reopening}
            onClick={() => void handleReopen()}
          >
            {reopening ? '恢复中…' : '恢复继续'}
          </Button>
        </div>
      ) : null}

      {showOfflineEmpty ? (
        <div
          className="m-scroll"
          data-testid="mobile-mission-offline-empty"
          style={{ textAlign: 'center', paddingTop: 40 }}
        >
          <div className="muted small">
            目标节点 {props.deviceHostname} 当前离线，节点恢复在线后将自动加载 Mission 推进图。
          </div>
        </div>
      ) : (
        <MissionBoard
          key={`mobile-mission:${props.deviceId}:${props.summary.chatId}`}
          connection={props.connection}
          connectionOpen={props.connectionOpen}
          deviceOnline={props.deviceOnline}
          deviceId={props.deviceId}
          chatId={props.summary.chatId}
          hideHeaderTitle
          defaultDrawerOpen={false}
          drawerCloseSignal={drawerCloseSignal}
          onDrawerOpenChange={setDrawerOpen}
          activeChatIds={activeChatIds}
          {...(props.initialMissionData !== undefined
            ? { initialData: props.initialMissionData }
            : {})}
          onDataChange={setLiveData}
          onOpenStageTask={target =>
            props.onOpenStageTask(
              target.chatId,
              target.projectPath,
              target.deviceId ?? props.deviceId,
            )
          }
          {...(ownerPlanChatId !== undefined
            ? { onOpenOwnerPlan: target => handleOpenOwnerPlan(target) }
            : {})}
          {...(!isArchived ? { onArchiveMission: () => void handleArchive() } : {})}
          {...(props.onMissionChanged !== undefined
            ? { onMissionChanged: props.onMissionChanged }
            : {})}
          onNotice={props.onToast}
        />
      )}

      <MobileBottomSheet
        open={moreOpen}
        title="Mission 操作"
        dataTestId="mobile-mission-more-sheet"
        onClose={() => setMoreOpen(false)}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div
            className="m-card-row"
            style={{
              justifyContent: 'space-between',
              padding: '8px 10px',
              borderRadius: 10,
              background: 'var(--bg, #0f1115)',
              border: '1px solid var(--line, rgba(255,255,255,0.1))',
            }}
          >
            <span className="muted small">Mission ID</span>
            <CopyTaskIdButton taskId={props.summary.chatId} testId="mobile-mission-copy-id" />
          </div>
          {ownerPlanChatId !== undefined ? (
            <Button
              style={{ minHeight: 44 }}
              data-testid="mobile-mission-more-owner-plan"
              onClick={() => handleOpenOwnerPlan()}
            >
              📋 查看来源 Plan（方案与监护）
            </Button>
          ) : null}
          {isArchived ? (
            <Button
              variant="primary"
              style={{ minHeight: 44 }}
              data-testid="mobile-mission-more-reopen"
              loading={reopening}
              disabled={!online || reopening}
              onClick={() => void handleReopen()}
            >
              ♻️ 恢复 Mission
            </Button>
          ) : (
            <Button
              variant="danger"
              style={{ minHeight: 44 }}
              data-testid="mobile-mission-more-archive"
              loading={archiving}
              disabled={!online || archiving}
              onClick={() => void handleArchive()}
            >
              📦 归档 Mission
            </Button>
          )}
        </div>
      </MobileBottomSheet>
    </div>
  )
}

export interface MobileChatOrMissionRouteProps {
  connection: UiConnection | null
  connectionOpen: boolean
  devices: readonly DeviceSummary[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  routeDeviceId: string
  routeChat: ChatSummary
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  onBack: () => void
  onOpenTerminal: (deviceId: string) => void
  onOpenTaskById: (chatId: string, projectPath?: string, deviceId?: string) => void
  onReplaceChatRoute: (deviceId: string, chat: ChatSummary) => void
  onRefreshChats: (deviceId: string) => void
  onToast: (message: string) => void
}

/** 移动端任务路由统一分流器：实时合并最新摘要，按 Mission 与普通对话分流，并打通 Plan ↔ Mission 原地切换。 */
export function MobileChatOrMissionRoute(props: MobileChatOrMissionRouteProps): ReactNode {
  const { routeDeviceId, routeChat, chatsByDevice, devices, initialMissionDataByChatId } = props
  const liveChat = useMemo(
    () => resolveLiveMobileRouteChat(chatsByDevice, routeDeviceId, routeChat),
    [chatsByDevice, routeChat, routeDeviceId],
  )
  const dev = useMemo(() => devices.find(d => d.deviceId === routeDeviceId), [devices, routeDeviceId])
  const deviceHostname = dev?.hostname ?? routeDeviceId
  const deviceOnline = dev?.status === 'online'
  const initialMissionData = initialMissionDataByChatId?.[liveChat.chatId]
  const isMission = isMobileMissionChat(liveChat) || initialMissionData !== undefined

  if (isMission) {
    const ownerPlan = findMobileOwnerPlanForMission(chatsByDevice, routeDeviceId, liveChat.chatId)
    return (
      <MobileMissionPage
        key={`mission:${routeDeviceId}:${liveChat.chatId}`}
        connection={props.connection}
        deviceId={routeDeviceId}
        deviceHostname={deviceHostname}
        chatsByDevice={chatsByDevice}
        summary={liveChat}
        {...(initialMissionData !== undefined ? { initialMissionData } : {})}
        ownerPlan={ownerPlan}
        connectionOpen={props.connectionOpen}
        deviceOnline={deviceOnline}
        onBack={props.onBack}
        onOpenStageTask={props.onOpenTaskById}
        onSwitchToPlan={props.onReplaceChatRoute}
        onOpenOwnerPlanById={(chatId, projectPath, devId) => {
          const resolved = resolveMobileTaskRoute({
            chatsByDevice,
            devices,
            chatId,
            ...(projectPath !== undefined ? { projectPath } : {}),
            ...(devId !== undefined ? { deviceId: devId } : {}),
          })
          if (resolved !== null) props.onReplaceChatRoute(resolved.deviceId, resolved.chat)
          else props.onToast(`未找到来源 Plan：${chatId}`)
        }}
        onArchived={() => props.onRefreshChats(routeDeviceId)}
        onReopened={() => props.onRefreshChats(routeDeviceId)}
        onMissionChanged={() => props.onRefreshChats(routeDeviceId)}
        onToast={props.onToast}
      />
    )
  }

  const boundMission = findMobileBoundMissionForPlan(chatsByDevice, routeDeviceId, liveChat)
  return (
    <MobileChatPage
      key={`chat:${routeDeviceId}:${liveChat.chatId}`}
      connection={props.connection}
      deviceId={routeDeviceId}
      deviceHostname={deviceHostname}
      {...(dev?.home !== undefined ? { deviceHome: dev.home } : {})}
      projectPath={liveChat.projectPath ?? liveChat.cwd}
      summary={liveChat}
      boundMission={boundMission}
      onSwitchToMission={props.onReplaceChatRoute}
      connectionOpen={props.connectionOpen}
      deviceOnline={deviceOnline}
      onBack={props.onBack}
      onOpenTerminal={() => props.onOpenTerminal(routeDeviceId)}
      onArchived={() => props.onRefreshChats(routeDeviceId)}
      onReopened={() => props.onRefreshChats(routeDeviceId)}
      onToast={props.onToast}
    />
  )
}
