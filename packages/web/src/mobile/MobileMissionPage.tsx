import type { ChatSummary, MissionGetResponse } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { collectActiveChatIds, MissionBoard } from '../components/chat/MissionBoard'
import { PlanMissionDualFaceBar } from '../components/chat/PlanMissionDualFaceBar'
import { CopyTaskIdButton } from '../components/CopyTaskIdButton'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge } from '../lib/clientBridge'
import { Button } from '../ui'
import { useMobileBackHandler } from './mobileBackStack'
import { MobileBottomSheet } from './MobileBottomSheet'
import {
  findMobileBoundMissionForPlan,
  findMobileOwnerPlanForMission,
  isMobileMissionChat,
  resolveLiveMobileRouteChat,
  resolveMobileDefaultFace,
  resolveMobilePlanMissionPair,
} from './mobilePlanMissionHelpers'
import { formatMobileChatSubtitle } from './mobileShellHelpers'

export {
  findMobileBoundMissionForPlan,
  findMobileOwnerPlanForMission,
  formatMobileChatSubtitle,
  isMobileMissionChat,
  resolveLiveMobileRouteChat,
  resolveMobileDefaultFace,
  resolveMobilePlanMissionPair,
}

export interface MobileMissionArchivedMeta {
  archivedOwnerPlanChatId?: string
  ownerPlanDeviceId?: string
}

export interface MobileMissionPageProps {
  connection: UiConnection | null
  deviceId: string
  deviceHostname: string
  chatsByDevice: Record<string, readonly ChatSummary[]>
  summary: ChatSummary
  initialMissionData?: MissionGetResponse
  ownerPlan?: { deviceId: string; chat: ChatSummary } | null
  /** 在双 Tab 融合容器内渲染时隐藏自身顶栏与双面切换条（由外层共享顶栏承载）。 */
  hideChrome?: boolean
  /** 当前面是否处于可见激活态（用于控制 Android 返回键抽屉优先级）。 */
  isActive?: boolean
  /** 外层融合容器点击「⋯」按钮时递增以打开更多菜单。 */
  moreSheetRequest?: number
  onLiveDataChange?: (data: MissionGetResponse | null) => void
  connectionOpen: boolean
  deviceOnline: boolean
  onBack: () => void
  onOpenStageTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onSwitchToPlan?: (deviceId: string, chat: ChatSummary) => void
  onOpenOwnerPlanById?: (chatId: string, projectPath?: string, deviceId?: string) => void
  onArchived?: (meta?: MobileMissionArchivedMeta) => void
  onReopened?: () => void
  onMissionChanged?: () => void
  onToast: (message: string) => void
}

/**
 * 移动端全屏 Mission 推进图详情页（支持独立展示及嵌入保状态双 Tab 融合容器）：
 * - 单一真相源复用 `<MissionBoard hideHeaderTitle defaultDrawerOpen={false} />`；
 * - 顶栏精简为 `← / 标题 / 节点·项目名 / ⋯`，彻底移除无效 Diff、聊天空态与底部输入框；
 * - 集成 Android 返回栈（优先收起阶段详情抽屉）、服务端 `archiveOwnerPlan` 联动归档与 Plan ↔ Mission 双面切换。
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
  const lastMoreReqRef = useRef(0)

  useEffect(() => {
    if (
      props.moreSheetRequest !== undefined &&
      props.moreSheetRequest > 0 &&
      props.moreSheetRequest !== lastMoreReqRef.current
    ) {
      lastMoreReqRef.current = props.moreSheetRequest
      setMoreOpen(true)
    }
  }, [props.moreSheetRequest])

  useMobileBackHandler(props.isActive !== false && drawerOpen, () => {
    setDrawerCloseSignal(n => n + 1)
  })

  const { onLiveDataChange } = props
  const handleLiveDataChange = useCallback(
    (next: MissionGetResponse | null): void => {
      setLiveData(next)
      onLiveDataChange?.(next)
    },
    [onLiveDataChange],
  )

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
        liveData?.ledger.ownerPlanChatId ?? props.summary.ownerPlanChatId,
      ),
    [
      liveData?.ledger.ownerPlanChatId,
      props.chatsByDevice,
      props.deviceId,
      props.ownerPlan,
      props.summary.chatId,
      props.summary.ownerPlanChatId,
    ],
  )

  const ownerPlanChatId =
    resolvedOwnerPlan?.chat.chatId ??
    liveData?.ledger.ownerPlanChatId ??
    props.summary.ownerPlanChatId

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
    [liveData?.projectPath, ownerPlanChatId, props, resolvedOwnerPlan],
  )

  const handleArchive = async (): Promise<void> => {
    if (props.connection === null || archiving) return
    setArchiving(true)
    try {
      const archiveOwnerPlan =
        resolvedOwnerPlan !== null ? (resolvedOwnerPlan.chat.pendingApprovals ?? 0) === 0 : undefined
      let archivedOwnerPlanChatId: string | undefined
      if (typeof props.connection.archiveTask === 'function') {
        const res =
          archiveOwnerPlan !== undefined
            ? await props.connection.archiveTask(props.deviceId, props.summary.chatId, false, {
                archiveOwnerPlan,
              })
            : await props.connection.archiveTask(props.deviceId, props.summary.chatId, false)
        if (res !== undefined && res.archived === false) {
          props.onToast(res.blocked?.reason ?? '归档被门禁拦截，请先处理未完成阶段')
          return
        }
        archivedOwnerPlanChatId = res?.archived === true ? res.archivedOwnerPlanChatId : undefined
      } else if (typeof props.connection.chatArchive === 'function') {
        await props.connection.chatArchive(props.deviceId, props.summary.chatId, true)
      }
      if (
        archiveOwnerPlan === true &&
        resolvedOwnerPlan !== null &&
        resolvedOwnerPlan.deviceId !== props.deviceId &&
        archivedOwnerPlanChatId === undefined &&
        typeof props.connection.archiveTask === 'function'
      ) {
        try {
          const planRes = await props.connection.archiveTask(
            resolvedOwnerPlan.deviceId,
            resolvedOwnerPlan.chat.chatId,
            false,
          )
          if (planRes?.archived === true) archivedOwnerPlanChatId = resolvedOwnerPlan.chat.chatId
        } catch {
          // 远端 Plan 归档被拦截时不阻断 Mission 归档收口
        }
      }
      bridge.haptic('success')
      setMoreOpen(false)
      props.onToast(
        archivedOwnerPlanChatId !== undefined ? '已归档 Mission 与来源 Plan' : '已归档 Mission',
      )
      props.onArchived?.({
        ...(archivedOwnerPlanChatId !== undefined ? { archivedOwnerPlanChatId } : {}),
        ...(resolvedOwnerPlan !== null ? { ownerPlanDeviceId: resolvedOwnerPlan.deviceId } : {}),
      })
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
      {!props.hideChrome ? (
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
      ) : null}

      {!props.hideChrome && resolvedOwnerPlan !== null && props.onSwitchToPlan !== undefined ? (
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
          onDataChange={handleLiveDataChange}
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

