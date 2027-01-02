import { isSubtaskSummary, type ChatMode, type ChatSendV3Input, type ChatSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { createSessionBlobLoader } from '../components/chat/chatBlobCache'
import { downloadRemoteAttachment, useChatAttachments } from '../components/chat/chatAttachments'
import { loadChatImagePreview } from '../components/chat/chatImages'
import type { FileAttachmentCardTarget } from '../components/chat/FileAttachmentCard'
import { catalogFeatureSet, resolveChatModes } from '../components/chat/chatViewHelpers'
import { newClientMessageId } from '../components/chat/composerUtils'
import type { PlanDecision } from '../components/chat/PlanCard'
import { PlanMissionDualFaceBar } from '../components/chat/PlanMissionDualFaceBar'
import { computeSilentMinutes, isStallBannerVisible } from '../components/chat/stallFormat'
import { TaskPlanReviewPanel } from '../components/chat/TaskStagingDrafts'
import { resolveActiveChatAccountSelector, useSubscriptionAccountsContext } from '../components/chat/SubscriptionAccountsContext'
import { useChatSubscription } from '../components/chat/useChatSubscription'
import { useHostAgentFilePreview } from '../components/hostAgent/HostAgentFilePreviewModal'
import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI } from '../copy'
import { getClientBridge } from '../lib/clientBridge'
import { MAX_PREVIEW_IMAGE_BYTES } from '../lib/filePreviewUtils'
import { extractAgentPlan } from '../state/chat/agentPlan'
import type { ChatApprovalState } from '../state/chat/types'
import { chatTitle } from '../state/chatStore'
import { Button } from '../ui'
import { MobileChatComposer, type MobileComposerDelivery } from './MobileChatComposer'
import { MobileChatLightbox } from './MobileChatMessageItem'
import { MobileChatMessageList } from './MobileChatMessageList'
import { MobileDiffSheet } from './MobileDiffSheet'
import { MobileFilePreviewLayer, type MobileInlinePreviewDoc } from './MobileFilePreviewLayer'
import { MobileInteractionDock } from './MobileInteractionDock'
import { collectMobilePlanDocs, MobileChatMoreSheet, MobilePlanSheet } from './MobilePlanSheet'
import { formatMobileChatSubtitle } from './mobileShellHelpers'

export interface MobileChatChromeMeta {
  title: string
  subtitle: string
  hasPlanEntry: boolean
  hasPendingPlan: boolean
  planDocsCount: number
  canShowDiff: boolean
  pendingApprovals: number
}

export interface MobileChatPageProps {
  connection: UiConnection | null
  deviceId: string
  deviceHostname: string
  deviceHome?: string
  projectPath: string
  summary: ChatSummary
  boundMission?: { deviceId: string; chat: ChatSummary } | null
  onSwitchToMission?: (deviceId: string, chat: ChatSummary) => void
  /** 在双 Tab 融合容器内渲染时隐藏自身顶栏与双面切换条（由外层共享顶栏承载）。 */
  hideChrome?: boolean
  /** 外层融合容器通知当前 Plan 面打开 Plan / Diff / 更多 抽屉的信号。 */
  sheetRequest?: { kind: 'plan' | 'diff' | 'more'; seq: number } | null
  /** 向外层融合容器同步实时标题、Plan 入口与 Diff 可用状态。 */
  onChromeMetaChange?: (meta: MobileChatChromeMeta) => void
  connectionOpen: boolean
  deviceOnline: boolean
  onBack: () => void
  onOpenTerminal: () => void
  onArchived?: () => void
  onReopened?: () => void
  onToast: (message: string) => void
}

/**
 * Android / 移动端全屏单栏对话详情页：
 * - 顶栏收敛为 `← / 标题 / Diff / ⋯`，支持 Stall 疑似卡死横幅与一键「⚡ 快捷解卡」；
 * - 「⋯」Bottom Sheet 提供一键复制 Task ID、快捷解卡、查看 Plan、归档任务与打开项目终端；
 * - 复用 `useChatSubscription` 与 `useChatImages` 支持引用块复制与图片附件发送。
 */
export function MobileChatPage(props: MobileChatPageProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [archiving, setArchiving] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [reopenedLocally, setReopenedLocally] = useState(false)
  const [locallyMuted, setLocallyMuted] = useState(false)
  const [sheet, setSheet] = useState<'none' | 'plan' | 'diff' | 'more'>('none')
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)
  const [inlinePreview, setInlinePreview] = useState<MobileInlinePreviewDoc | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pinnedToBottomRef = useRef(true)
  const lastSheetSeqRef = useRef(0)

  useEffect(() => {
    if (props.sheetRequest != null && props.sheetRequest.seq !== lastSheetSeqRef.current) {
      lastSheetSeqRef.current = props.sheetRequest.seq
      setSheet(props.sheetRequest.kind)
    }
  }, [props.sheetRequest])

  const filePreview = useHostAgentFilePreview({
    resetKey: `${props.deviceId}:${props.summary.chatId}`,
    resolveBaseDir: () => props.projectPath,
  })

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> =>
      props.connection === null
        ? Promise.reject(new Error('not connected'))
        : loadChatImagePreview(props.connection, props.deviceId, path, mimeType, MAX_PREVIEW_IMAGE_BYTES),
    [props.connection, props.deviceId],
  )

  const { state, catalog, catalogStatus } = useChatSubscription({
    connection: props.connection, deviceId: props.deviceId, chatId: props.summary.chatId,
    connectionOpen: props.connectionOpen, deviceOnline: props.deviceOnline,
    engine: props.summary.engine, summary: props.summary, onNotice: props.onToast,
  })

  const v3Ready = catalogStatus === 'ready'
  const features = useMemo(() => catalogFeatureSet(catalog, v3Ready), [catalog, v3Ready])
  const loadBlob = useMemo(
    () => createSessionBlobLoader(props.connection, props.deviceId, props.summary.chatId),
    [props.connection, props.deviceId, props.summary.chatId],
  )
  const canSteer = v3Ready && features.has('steer')
  const canQueue = v3Ready && features.has('queue')

  const images = useChatAttachments({
    connection: props.connection, deviceId: props.deviceId, chatId: props.summary.chatId,
    home: props.deviceHome, onNotice: props.onToast,
  })
  const handleDownloadAttachment = useCallback(
    (target: FileAttachmentCardTarget): Promise<void> =>
      downloadRemoteAttachment(props.connection, props.deviceId, target, props.onToast),
    [props.connection, props.deviceId, props.onToast],
  )

  const planTasks = state.plan?.tasks ?? []
  const extractedPlan = useMemo(() => extractAgentPlan(state.items, { turnState: state.turnState }), [state.items, state.turnState])
  const planDocs = useMemo(() => collectMobilePlanDocs(state.plan, extractedPlan.artifacts), [extractedPlan.artifacts, state.plan])
  const pendingPlan = useMemo(() => state.approvals.find(a => a.status === 'pending' && a.request.kind === 'plan'), [state.approvals])
  const hasPlanEntry = planDocs.length > 0 || planTasks.length > 0 || pendingPlan !== undefined
  const quickPreviewFiles = useMemo(() => planDocs.map(doc => ({ path: doc.path, label: doc.title ?? doc.name })), [planDocs])
  const isRunning = state.turnState === 'running'
  const readOnlySubtask = isSubtaskSummary(props.summary)
  const isArchived = props.summary.archived === true && !reopenedLocally
  const online = props.connection !== null && props.connectionOpen && props.deviceOnline
  const subAccounts = useSubscriptionAccountsContext()
  const activeAccountSelector = useMemo(() => resolveActiveChatAccountSelector({ accounts: subAccounts, deviceId: props.deviceId, engine: props.summary.engine, ...(props.summary.accountId !== undefined ? { accountId: props.summary.accountId } : {}), ...(props.summary.accountPinned === true ? { accountPinned: true } : {}) }), [subAccounts, props.deviceId, props.summary.engine, props.summary.accountId, props.summary.accountPinned])

  const stallSummary = useMemo(() => {
    const s = props.summary
    return {
      turnState: state.turnState,
      ...(s.stallLevel !== undefined ? { stallLevel: s.stallLevel } : {}),
      ...(s.lastActivityAt !== undefined ? { lastActivityAt: s.lastActivityAt } : {}),
      ...(s.runningSince !== undefined ? { runningSince: s.runningSince } : {}),
      ...(s.stalledSince !== undefined ? { stalledSince: s.stalledSince } : {}),
      ...(s.activeToolSummary !== undefined ? { activeToolSummary: s.activeToolSummary } : {}),
      ...(s.stallMutedTurnId !== undefined ? { stallMutedTurnId: s.stallMutedTurnId } : {}),
    }
  }, [props.summary, state.turnState])
  const stallVisible = !locallyMuted && isStallBannerVisible(stallSummary)

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 48
    pinnedToBottomRef.current = atBottom
    setShowScrollBottom(prev => (prev === !atBottom ? prev : !atBottom))
  }

  const scrollToBottom = (): void => {
    const el = scrollRef.current
    if (!el) return
    pinnedToBottomRef.current = true
    setShowScrollBottom(false)
    el.scrollTop = el.scrollHeight
  }

  useEffect(() => {
    if (scrollRef.current && pinnedToBottomRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [state.items])

  const handleSend = async (
    delivery?: MobileComposerDelivery,
    clientMessageId?: string,
  ): Promise<boolean> => {
    const text = draft.trim()
    if ((!text && images.attachments.length === 0) || props.connection === null || busy) {
      return false
    }
    if (images.uploading) {
      props.onToast('图片正在上传，请稍候…')
      return false
    }
    setBusy(true)
    try {
      const attachments = images.attachments.length > 0 ? images.attachments : undefined
      if (v3Ready && typeof props.connection.sendChatV3 === 'function') {
        const input: ChatSendV3Input =
          attachments !== undefined
            ? { kind: 'prompt', text, attachments }
            : { kind: 'prompt', text }
        await props.connection.sendChatV3(props.deviceId, props.summary.chatId, {
          clientMessageId: clientMessageId ?? newClientMessageId(),
          input,
          ...(delivery !== undefined ? { delivery } : {}),
          ...(state.revert?.staged === true ? { revertVersion: state.revert.version } : {}),
        })
        if (delivery === 'queue') props.onToast(CHAT_UI.sendQueued)
        else if (delivery === 'steer') props.onToast(CHAT_UI.sendSteerQueued)
      } else {
        await props.connection.sendChat(props.deviceId, props.summary.chatId, text, attachments)
      }
      setDraft('')
      images.clear()
      bridge.haptic('light')
      return true
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      setBusy(false)
    }
  }

  const handleQueueEdit = async (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<boolean> => {
    if (props.connection === null || typeof props.connection.chatQueueEdit !== 'function') {
      return false
    }
    try {
      await props.connection.chatQueueEdit(
        props.deviceId,
        props.summary.chatId,
        clientMessageId,
        version,
        op,
        text,
      )
      return true
    } catch {
      props.onToast(
        op === 'cancel'
          ? CHAT_UI.queueCancelFailed
          : op === 'steer'
            ? CHAT_UI.queueSteerFailed
            : CHAT_UI.queueEditFailed,
      )
      return false
    }
  }

  const handleStop = async (): Promise<void> => {
    if (props.connection === null) return
    bridge.haptic('warning')
    try {
      await props.connection.interruptChat(props.deviceId, props.summary.chatId)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    }
  }

  const handleQuickUnstuck = async (): Promise<void> => {
    if (props.connection === null || restarting) return
    setRestarting(true)
    bridge.haptic('warning')
    try {
      if (typeof props.connection.restartChatEngine === 'function') {
        await props.connection.restartChatEngine(props.deviceId, props.summary.chatId)
      } else {
        await props.connection.interruptChat(props.deviceId, props.summary.chatId)
      }
      setLocallyMuted(true)
      setSheet('none')
      props.onToast('已触发快捷解卡，正在重启引擎续跑')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '快捷解卡失败')
    } finally {
      setRestarting(false)
    }
  }

  const handleMuteStall = async (): Promise<void> => {
    setLocallyMuted(true)
    if (props.connection === null || typeof props.connection.muteChatStall !== 'function') return
    try {
      await props.connection.muteChatStall(props.deviceId, props.summary.chatId)
    } catch {
      // 本地已静音，静默忽略网络抖动
    }
  }

  const handleArchive = async (): Promise<void> => {
    if (props.connection === null || archiving) return
    setArchiving(true)
    try {
      if (props.summary.kind === 'task' && typeof props.connection.archiveTask === 'function') {
        const res = await props.connection.archiveTask(props.deviceId, props.summary.chatId)
        if (res !== undefined && res.archived === false) {
          props.onToast(
            res.blocked.reason === 'active_mission'
              ? (res.blocked.message ?? '该方案仍绑定活跃 Mission，请先归档对应 Mission')
              : (res.blocked.reason ?? '归档被门禁拦截'),
          )
          return
        }
      } else if (typeof props.connection.chatArchive === 'function') {
        await props.connection.chatArchive(props.deviceId, props.summary.chatId, true)
      }
      bridge.haptic('success')
      setSheet('none')
      props.onToast('已归档任务')
      props.onArchived?.()
      props.onBack()
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '归档失败')
    } finally {
      setArchiving(false)
    }
  }

  const handleReopen = async (): Promise<void> => {
    if (props.connection === null || reopening) return
    setReopening(true)
    try {
      if (props.summary.kind !== 'session' && typeof props.connection.reopenTask === 'function') {
        await props.connection.reopenTask(props.deviceId, { chatId: props.summary.chatId, recyclePolicy: 'manual' })
      } else if (typeof props.connection.chatArchive === 'function') {
        await props.connection.chatArchive(props.deviceId, props.summary.chatId, false)
      } else {
        props.onToast('当前连接暂不支持恢复操作')
        return
      }
      bridge.haptic('success')
      setReopenedLocally(true)
      setSheet('none')
      props.onToast('已恢复任务，可继续对话')
      props.onReopened?.()
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '恢复任务失败')
    } finally {
      setReopening(false)
    }
  }

  const handleApprove = async (
    requestId: string,
    decision: 'once' | 'session' | 'reject',
  ): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.approveChat(props.deviceId, props.summary.chatId, requestId, decision)
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleDecidePlan = async (requestId: string, decision: PlanDecision): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.approveChat(
        props.deviceId,
        props.summary.chatId,
        requestId,
        decision.decision,
        {
          ...(decision.nextMode !== undefined ? { nextMode: decision.nextMode } : {}),
          ...(decision.message !== undefined ? { message: decision.message } : {}),
          ...(decision.edited !== undefined ? { edited: decision.edited } : {}),
        },
      )
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handlePreviewPendingPlan = (approval: ChatApprovalState): void => {
    const plan = approval.request.kind === 'plan' ? approval.request.plan : undefined
    if (plan === undefined) return
    setInlinePreview({ title: '待审阅执行计划', content: plan.text, baseDir: props.projectPath })
    if (plan.ref !== undefined) {
      const controller = new AbortController()
      void loadBlob(plan.ref, () => undefined, controller.signal).then(
        full => setInlinePreview(prev => (prev !== null ? { ...prev, content: full } : prev)),
        () => undefined,
      )
    }
  }

  const handleAnswer = async (
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.chatAnswer(props.deviceId, props.summary.chatId, requestId, answer)
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleSetMode = useCallback(
    async (mode: ChatMode): Promise<void> => {
      if (props.connection === null || typeof props.connection.setChatMode !== 'function') return
      try {
        await props.connection.setChatMode(props.deviceId, props.summary.chatId, mode)
        bridge.haptic('light')
      } catch (error) {
        props.onToast(error instanceof Error ? error.message : '切换模式失败')
      }
    },
    [bridge, props.connection, props.deviceId, props.onToast, props.summary.chatId],
  )

  const handleSetModel = useCallback(
    async (patch: { model: string; effort?: string }): Promise<boolean> => {
      if (props.connection === null || typeof props.connection.chatSetModel !== 'function') {
        return false
      }
      try {
        await props.connection.chatSetModel(props.deviceId, props.summary.chatId, patch)
        bridge.haptic('light')
        return true
      } catch (error) {
        props.onToast(error instanceof Error ? error.message : '切换模型失败')
        return false
      }
    },
    [bridge, props.connection, props.deviceId, props.onToast, props.summary.chatId],
  )

  const availableModes = useMemo(
    () => resolveChatModes(state, catalog),
    [state, catalog],
  )

  const title = chatTitle(state) || props.summary.title?.trim() || `${props.summary.engine} 对话`
  const subtitle = formatMobileChatSubtitle(props.deviceHostname, props.projectPath)
  const canShowDiff =
    props.summary.workspace?.mode !== 'none' && props.summary.workspace?.vcsKind !== 'non-git'
  const silentMins = computeSilentMinutes(stallSummary)
  const stallTool = stallSummary.activeToolSummary?.trim()
  const boundMissionProgress = props.boundMission?.chat.missionProgress
  const livePendingCount = Math.max(
    props.summary.pendingApprovals ?? 0,
    state.approvals.filter(a => a.status === 'pending').length,
  )
  const { onChromeMetaChange } = props

  useEffect(() => {
    onChromeMetaChange?.({
      title,
      subtitle,
      hasPlanEntry,
      hasPendingPlan: pendingPlan !== undefined,
      planDocsCount: planDocs.length,
      canShowDiff,
      pendingApprovals: livePendingCount,
    })
  }, [canShowDiff, hasPlanEntry, livePendingCount, onChromeMetaChange, pendingPlan, planDocs.length, subtitle, title])

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }} data-testid="mobile-chat-page">
      {!props.hideChrome ? (
        <header className="m-appbar">
          <button type="button" className="m-icon-btn" aria-label="返回" data-testid="mobile-chat-back-btn" onClick={props.onBack}>←</button>
          <div className="m-appbar-title">
            <strong>{title}</strong>
            <small>{subtitle}</small>
          </div>
          {hasPlanEntry ? (
            <button type="button" className="m-icon-btn m-appbar-plan-btn" data-testid="mobile-chat-plan-btn" onClick={() => setSheet('plan')}>
              Plan
              {pendingPlan !== undefined ? <span className="m-appbar-badge-dot" aria-label="有待审阅计划" /> : planDocs.length > 0 ? <span className="m-badge subtle">{planDocs.length}</span> : null}
            </button>
          ) : null}
          {canShowDiff ? (
            <button type="button" className="m-icon-btn" data-testid="mobile-chat-diff-btn" onClick={() => setSheet('diff')}>Diff</button>
          ) : null}
          <button type="button" className="m-icon-btn" aria-label="更多操作" data-testid="mobile-chat-more-btn" onClick={() => setSheet('more')}>⋯</button>
        </header>
      ) : null}

      {!props.hideChrome && props.boundMission != null && props.onSwitchToMission !== undefined ? (
        <PlanMissionDualFaceBar
          face="plan"
          onChangeFace={face => {
            if (face === 'mission' && props.boundMission != null) {
              props.onSwitchToMission!(props.boundMission.deviceId, props.boundMission.chat)
            }
          }}
          {...(boundMissionProgress?.phase !== undefined ? { missionPhase: boundMissionProgress.phase } : {})}
          doneStages={boundMissionProgress?.doneStages ?? 0}
          totalStages={boundMissionProgress?.totalStages ?? 0}
          planAttention={(props.summary.pendingApprovals ?? 0) > 0}
        />
      ) : null}

      {stallVisible ? (
        <div className={`m-stall-banner${stallSummary.stallLevel === 'critical' ? ' critical' : ''}`} role="status" data-testid="mobile-chat-stall-banner">
          <div style={{ minWidth: 0, flex: 1 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>⚠️ 疑似卡死{silentMins !== undefined ? ` · 已静默 ${silentMins}m` : ''}</div>
            <div className="muted" style={{ fontSize: 12 }}>{stallTool ? `等待工具：${stallTool}` : '等待模型响应'}</div>
          </div>
          <div className="m-inline-actions" style={{ marginTop: 0 }}>
            <Button variant="primary" size="sm" data-testid="mobile-chat-unstuck-btn" loading={restarting} disabled={!online || restarting || readOnlySubtask} onClick={() => void handleQuickUnstuck()}>⚡ 快捷解卡</Button>
            <Button size="sm" data-testid="mobile-chat-stall-mute-btn" disabled={restarting} onClick={() => void handleMuteStall()}>静音</Button>
          </div>
        </div>
      ) : null}

      <div ref={scrollRef} className="m-scroll" data-testid="mobile-chat-scroll" onScroll={handleScroll} style={{ position: 'relative' }}>
        {props.summary.kind === 'task' ? (
          <TaskPlanReviewPanel connection={props.connection} connectionOpen={props.connectionOpen} deviceOnline={props.deviceOnline} deviceId={props.deviceId} chat={props.summary} onNotice={props.onToast} />
        ) : null}
        {state.items.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 28 }}>暂无消息，在下方输入指令开始对话。</div>
        ) : (
          <MobileChatMessageList
            items={state.items} deviceId={props.deviceId} chatId={props.summary.chatId} cwd={props.projectPath}
            {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
            v3={v3Ready} features={features} loadImage={loadImage} loadBlob={loadBlob}
            onPreviewImage={(url, path) => setLightbox({ url, path })}
            onOpenFile={(path, line) => { setInlinePreview(null); filePreview.openFile(path, line) }}
            onDownloadAttachment={handleDownloadAttachment}
            onOpenDiff={() => setSheet('diff')}
          />
        )}
        {state.error !== undefined ? (
          <div className="mark-err small" role="alert" style={{ padding: '8px 10px' }}>对话错误：{state.error.message}</div>
        ) : null}
      </div>

      {showScrollBottom ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0', flexShrink: 0 }}>
          <button type="button" className="m-chip" data-testid="mobile-scroll-bottom-btn" style={{ minHeight: 30, fontSize: 12 }} onClick={scrollToBottom}>↓ 回到底部</button>
        </div>
      ) : null}

      {props.summary.retiredEngine !== undefined ? (
        <div className="m-composer muted small" role="status" data-testid="mobile-retired-engine-readonly-banner" style={{ justifyContent: 'center', padding: '10px 12px', textAlign: 'center' }}>
          该引擎（{props.summary.retiredEngine}）已下线，历史对话仅支持只读查看，请新建对话继续
        </div>
      ) : readOnlySubtask ? (
        <div className="m-composer muted small" data-testid="mobile-subtask-readonly-banner" style={{ justifyContent: 'center', padding: '10px 12px', textAlign: 'center' }}>
          跨项目只读子任务（由父任务托管），不支持直接输入或审批操作
        </div>
      ) : isArchived ? (
        <div className="m-archived-banner" role="status" data-testid="mobile-chat-archived-banner">
          <span className="small muted">📦 该任务已归档（只读模式），恢复后可继续对话</span>
          <Button variant="primary" size="sm" data-testid="mobile-chat-reopen-btn" loading={reopening} disabled={!online || reopening} onClick={() => void handleReopen()}>{reopening ? '恢复中…' : '恢复继续'}</Button>
        </div>
      ) : (
        <>
          <MobileInteractionDock
            approvals={state.approvals}
            {...(state.questions !== undefined ? { questions: state.questions } : {})}
            busy={busy || !online} loadBlob={loadBlob}
            onApprove={(id, dec) => void handleApprove(id, dec)}
            onDecidePlan={(id, dec) => void handleDecidePlan(id, dec)}
            onPreviewPlanText={(docTitle, content) => setInlinePreview({ title: docTitle, content, baseDir: props.projectPath })}
            onAnswer={(id, ans) => void handleAnswer(id, ans)}
          />
          <MobileChatComposer
            testIdPrefix="mobile-chat" draft={draft} onDraftChange={setDraft}
            placeholder={props.deviceOnline ? '给 Agent 发送指令…' : '目标设备已离线'} textareaAriaLabel="输入消息"
            fileInputRef={fileInputRef} online={online} disableInputWhenOffline isRunning={isRunning} sending={busy}
            canSteer={canSteer} canQueue={canQueue} queue={canQueue || canSteer ? (state.queue ?? []) : []}
            onQueueEdit={handleQueueEdit} images={images.images}
            onAddImages={files => images.add(files)} onRemoveImage={id => images.remove(id)}
            onSend={handleSend} onAbort={() => void handleStop()}
            configBar={{
              engine: props.summary.engine,
              mode: state.mode,
              modes: availableModes,
              allowRuntimeMode: v3Ready,
              features,
              catalog,
              ...(state.model !== undefined ? { model: state.model } : {}),
              ...(activeAccountSelector !== undefined ? { accountSelector: activeAccountSelector } : {}),
              onSetMode: mode => void handleSetMode(mode),
              onSetModel: handleSetModel,
            }}
          />
        </>
      )}

      <MobilePlanSheet
        open={sheet === 'plan'} onClose={() => setSheet('none')} docs={planDocs} tasks={planTasks}
        {...(pendingPlan !== undefined ? { pendingPlan } : {})} busy={busy || !online}
        onOpenFile={path => { setInlinePreview(null); filePreview.openFile(path) }}
        onPreviewPendingPlan={handlePreviewPendingPlan} onDecidePlan={(id, dec) => void handleDecidePlan(id, dec)}
      />
      <MobileDiffSheet open={sheet === 'diff'} deviceId={props.deviceId} projectPath={props.projectPath} connection={props.connection} onClose={() => setSheet('none')} />

      <MobileChatMoreSheet
        open={sheet === 'more'} chatId={props.summary.chatId} readOnlySubtask={readOnlySubtask}
        isArchived={isArchived} online={online} restarting={restarting} reopening={reopening}
        archiving={archiving} planCount={planDocs.length || planTasks.length}
        onClose={() => setSheet('none')}
        onQuickUnstuck={() => void handleQuickUnstuck()}
        onOpenPlan={() => setSheet('plan')}
        onOpenTerminal={() => { setSheet('none'); props.onOpenTerminal() }}
        onReopen={() => void handleReopen()}
        onArchive={() => void handleArchive()}
      />

      <MobileFilePreviewLayer
        connection={props.connection} connectionOpen={online} deviceId={props.deviceId}
        target={filePreview.active ?? null} inlineDoc={inlinePreview} canGoBack={filePreview.canGoBack}
        quickFiles={quickPreviewFiles} loadImage={loadImage}
        onOpenFile={(path, line) => { setInlinePreview(null); filePreview.openFile(path, line) }}
        onGoBack={filePreview.goBack}
        onClose={() => { filePreview.close(); setInlinePreview(null) }}
        onToast={props.onToast}
      />

      <MobileChatLightbox lightbox={lightbox} onClose={() => setLightbox(null)} />
    </div>
  )
}
