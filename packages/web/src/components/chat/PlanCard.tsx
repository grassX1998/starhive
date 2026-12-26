import type { ChatMode, ChatStreamEvent, MissionPhase } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { FloatingMenu, type FloatingRectAnchor } from '../../layout'
import { MarkdownView } from './MarkdownView'
import type { BlobLoader } from './ToolBlobOutput'

type ApprovalRequest = Extract<ChatStreamEvent, { type: 'approval_req' }>

export interface PlanDecision {
  decision: 'once' | 'reject'
  nextMode?: ChatMode
  message?: string
  edited?: { proposalId: string; text: string }
}

export interface PlanCardDualTrack {
  canPromoteWorktree?: boolean
  promoting?: boolean
  onPromoteWorktree?: () => void
  managedMissionId?: string
  managedMissionPhase?: MissionPhase
  managedMissionStageCount?: number
  startingMission?: boolean
  /** 顶栏双面容器已展示「批准并启动 Mission」主按钮时，底部去重收敛为轻量定位链接。 */
  topBarHandlesMissionStart?: boolean
  onApproveStartMission?: () => void
  onOpenManagedMission?: () => void
}

export interface PlanCardProps {
  request: ApprovalRequest
  disabled: boolean
  submitting?: boolean
  loadBlob?: BlobLoader
  dualTrack?: PlanCardDualTrack
  onDecide: (decision: PlanDecision) => void
}

/**
 * chat.v3 第三批：Claude ExitPlanMode 计划审阅卡（V4 / 门控 `planReview`）。
 * 支持按需加载冻结计划 blob、选择批准后的执行模式（acceptEdits / default）、编辑计划正文或要求修改。
 */
export function PlanCard(props: PlanCardProps): ReactNode {
  const plan = 'plan' in props.request ? props.request.plan : undefined
  const [view, setView] = useState<'review' | 'edit' | 'revise'>('review')
  const [nextMode, setNextMode] = useState<'acceptEdits' | 'default'>('acceptEdits')
  const [execMenuAnchor, setExecMenuAnchor] = useState<FloatingRectAnchor | null>(null)
  const execMenuTriggerRef = useRef<HTMLButtonElement>(null)
  const [fullText, setFullText] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [editedText, setEditedText] = useState('')
  const [reviseNote, setReviseNote] = useState('')
  const loadControllerRef = useRef<AbortController | null>(null)

  const planRef = plan?.ref
  const loadBlob = props.loadBlob

  useEffect(() => {
    setFullText(null)
    setLoadError(false)
    if (planRef === undefined || loadBlob === undefined) return
    loadControllerRef.current?.abort()
    const controller = new AbortController()
    loadControllerRef.current = controller
    setLoading(true)
    void loadBlob(planRef, () => undefined, controller.signal).then(
      loaded => {
        if (!controller.signal.aborted) {
          loadControllerRef.current = null
          setFullText(loaded)
          setLoading(false)
        }
      },
      () => {
        if (!controller.signal.aborted) {
          loadControllerRef.current = null
          setLoadError(true)
          setLoading(false)
        }
      },
    )
    return () => {
      controller.abort()
      loadControllerRef.current?.abort()
      loadControllerRef.current = null
    }
  }, [planRef, loadBlob])

  if (plan === undefined) return null

  const displayText = fullText ?? plan.text
  const execLabel =
    nextMode === 'acceptEdits' ? CHAT_UI.planExecAcceptEdits : CHAT_UI.planExecDefault

  const loadFullManually = (): void => {
    if (planRef === undefined || loadBlob === undefined) return
    loadControllerRef.current?.abort()
    const controller = new AbortController()
    loadControllerRef.current = controller
    setLoading(true)
    setLoadError(false)
    void loadBlob(planRef, () => undefined, controller.signal).then(
      loaded => {
        if (controller.signal.aborted) return
        loadControllerRef.current = null
        setFullText(loaded)
        setLoading(false)
      },
      () => {
        if (controller.signal.aborted) return
        loadControllerRef.current = null
        setLoadError(true)
        setLoading(false)
      },
    )
  }

  const startEdit = (): void => {
    setEditedText(displayText)
    setView('edit')
  }

  const approve = (customText?: string): void => {
    if (props.disabled || props.submitting === true) return
    props.onDecide({
      decision: 'once',
      nextMode,
      ...(customText !== undefined
        ? { edited: { proposalId: 'plan', text: customText } }
        : {}),
    })
  }

  const revise = (): void => {
    if (props.disabled || props.submitting === true) return
    const trimmed = reviseNote.trim()
    props.onDecide({
      decision: 'reject',
      ...(trimmed !== '' ? { message: trimmed } : {}),
    })
  }

  return (
    <div className="ccard" role="region" aria-label={CHAT_UI.planTitle}>
      <div className="ccard-h">
        <Icon name="list" />
        <b>{CHAT_UI.planTitle}</b>
        <span className="grow" />
        <span className="ctagw" style={{ color: 'var(--anno)' }}>
          {CHAT_UI.planTag}
        </span>
      </div>
      <div className="ccard-note">{CHAT_UI.planNote}</div>
      {view === 'edit' ? (
        <>
          <textarea
            className="mono"
            style={{ minHeight: 160, fontSize: 12 }}
            value={editedText}
            disabled={props.disabled}
            onChange={event => setEditedText(event.target.value)}
          />
          <div className="ccard-acts">
            <button type="button" className="btn sm" onClick={() => setView('review')}>
              {CHAT_UI.proposalCancel}
            </button>
            <span className="small muted">{execLabel}</span>
            <span className="grow" />
            <button
              type="button"
              className="btn sm pri"
              disabled={props.disabled || props.submitting === true || editedText.trim() === ''}
              onClick={() => approve(editedText)}
            >
              <Icon name="check" />
              {props.submitting === true ? CHAT_UI.approvalSubmitting : CHAT_UI.planSaveAndApprove}
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="cplan">
            <MarkdownView text={displayText} />
          </div>
          {fullText === null && planRef !== undefined && loadBlob !== undefined ? (
            <button
              type="button"
              className="cdiff-more"
              disabled={loading}
              onClick={loadFullManually}
            >
              {loading ? CHAT_UI.toolOutputLoading(0) : CHAT_UI.planLoadFull}
            </button>
          ) : null}
          {loadError ? <div className="ccard-note err">{CHAT_UI.toolOutputFailed}</div> : null}
          {view === 'revise' ? (
            <>
              <textarea
                value={reviseNote}
                placeholder={CHAT_UI.planRevisePlaceholder}
                disabled={props.disabled}
                onChange={event => setReviseNote(event.target.value)}
              />
              <div className="ccard-acts">
                <button type="button" className="btn sm" onClick={() => setView('review')}>
                  {CHAT_UI.proposalBack}
                </button>
                <span className="grow" />
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={props.disabled || props.submitting === true}
                  onClick={revise}
                >
                  {CHAT_UI.planReviseSend}
                </button>
              </div>
            </>
          ) : (
            <div className="ccard-acts">
              <span className="split">
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={props.disabled || props.submitting === true}
                  onClick={() => approve()}
                >
                  <Icon name="check" />
                  {CHAT_UI.planApprove}
                </button>
                <button
                  ref={execMenuTriggerRef}
                  type="button"
                  className="btn sm pri"
                  title={CHAT_UI.planExecMenu}
                  aria-label={CHAT_UI.planExecMenu}
                  aria-haspopup="menu"
                  aria-expanded={execMenuAnchor !== null}
                  disabled={props.disabled}
                  onClick={event => {
                    if (execMenuAnchor !== null) {
                      setExecMenuAnchor(null)
                      return
                    }
                    const rect = event.currentTarget.getBoundingClientRect()
                    setExecMenuAnchor({
                      left: rect.left,
                      top: rect.top,
                      right: rect.right,
                      bottom: rect.bottom,
                    })
                  }}
                >
                  <Icon name="chev" className="chev dn" />
                </button>
              </span>
              <span className="small muted">{execLabel}</span>
              {props.dualTrack?.canPromoteWorktree === true &&
              props.dualTrack.onPromoteWorktree !== undefined ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={props.disabled || props.dualTrack.promoting === true}
                  data-testid="plan-card-promote-worktree-btn"
                  onClick={props.dualTrack.onPromoteWorktree}
                >
                  {props.dualTrack.promoting === true ? (
                    <span className="spin" aria-hidden="true" />
                  ) : (
                    <Icon name="branch" />
                  )}
                  晋升 Worktree 自执行
                </button>
              ) : null}
              {props.dualTrack?.managedMissionId !== undefined &&
              props.dualTrack.managedMissionPhase === 'planning' &&
              props.dualTrack.topBarHandlesMissionStart !== true &&
              props.dualTrack.onApproveStartMission !== undefined ? (
                <button
                  type="button"
                  className="btn sm pri"
                  disabled={props.disabled || props.dualTrack.startingMission === true}
                  data-testid="plan-card-approve-mission-btn"
                  onClick={props.dualTrack.onApproveStartMission}
                >
                  {props.dualTrack.startingMission === true ? (
                    <span className="spin" aria-hidden="true" />
                  ) : (
                    <Icon name="layers" />
                  )}
                  {props.dualTrack.managedMissionStageCount !== undefined &&
                  props.dualTrack.managedMissionStageCount > 0
                    ? `批准并启动关联 Mission (${props.dualTrack.managedMissionStageCount} 阶段)`
                    : '批准并启动关联 Mission'}
                </button>
              ) : props.dualTrack?.managedMissionId !== undefined &&
                props.dualTrack.onOpenManagedMission !== undefined ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={props.disabled}
                  data-testid="plan-card-open-mission-btn"
                  onClick={props.dualTrack.onOpenManagedMission}
                >
                  <Icon name="layers" />
                  {props.dualTrack.managedMissionPhase === 'planning'
                    ? '定位到 Mission 草案'
                    : '查看托管 Mission'}
                </button>
              ) : null}
              <span className="grow" />
              {plan.editable ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={props.disabled}
                  onClick={startEdit}
                >
                  <Icon name="pencil" />
                  {CHAT_UI.planEditApprove}
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm"
                disabled={props.disabled}
                onClick={() => setView('revise')}
              >
                {CHAT_UI.planRevise}
              </button>
            </div>
          )}
          <FloatingMenu
            open={execMenuAnchor !== null}
            anchor={execMenuAnchor}
            anchorEl={execMenuTriggerRef.current}
            placement="top-start"
            estimatedWidth={220}
            estimatedHeight={96}
            label={CHAT_UI.planExecMenu}
            onClose={() => setExecMenuAnchor(null)}
          >
            <button
              type="button"
              role="menuitem"
              className={`mi${nextMode === 'acceptEdits' ? ' on' : ''}`}
              onClick={() => {
                setNextMode('acceptEdits')
                setExecMenuAnchor(null)
              }}
            >
              {CHAT_UI.planExecAcceptEdits}
              <small>{CHAT_UI.planExecRecommended}</small>
            </button>
            <button
              type="button"
              role="menuitem"
              className={`mi${nextMode === 'default' ? ' on' : ''}`}
              onClick={() => {
                setNextMode('default')
                setExecMenuAnchor(null)
              }}
            >
              {CHAT_UI.planExecDefault}
            </button>
          </FloatingMenu>
        </>
      )}
    </div>
  )
}
