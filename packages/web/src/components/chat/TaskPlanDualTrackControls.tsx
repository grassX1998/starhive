import type {
  ChatSummary,
  MissionGetResponse,
  TaskIntent,
  TaskPromoteUncommittedStrategy,
  TaskPromoteWorkspaceBlockedDirty,
} from '@starhive/protocol'

type PromoteDeliveryMode = 'autopilot' | 'prompt' | 'manual'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import { missionPhaseLabel } from './missionBoardHelpers'
import { TaskPromoteToExecuteButton } from './TaskIntentControls'
import { useMissionLiveRefresh } from './useMissionLiveRefresh'

export const PROPOSE_MISSION_DEFAULT_PROMPT =
  '请基于当前定稿方案调用 propose_mission 生成结构化多阶段 Mission 草案，我将审阅后批准并启动。'

export interface TaskPlanDualTrackControlsProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chat: ChatSummary
  effectiveIntent: TaskIntent
  cleaned: boolean
  switchingIntent: boolean
  onFallbackPromoteInplace: () => void
  onOpenMission?: (missionChatId: string) => void
  onProposeMission?: (prompt: string) => void
  onWorkspacePromoted?: () => void
  /** 托管 Mission 已归档时降级为只读摘要，禁止失效会话跳转。 */
  missionArchived?: boolean
  /** 托管 Mission 数据更新时通知外层（如双面容器 Tab 进度同步）。 */
  onMissionDataChange?: (data: MissionGetResponse | null) => void
  onNotice?: (message: string) => void
}

function formatDeliveryToast(
  mode: 'autopilot' | 'prompt' | 'manual' | 'none',
  branch?: string,
  carried?: boolean,
): string {
  const deliveryLabel =
    mode === 'autopilot'
      ? 'PR 自动托管'
      : mode === 'prompt'
        ? 'PR 收尾确认'
        : mode === 'manual'
          ? '手动交付'
          : '无远端 PR 交付'
  const branchPart = branch !== undefined ? `（分支 ${branch}）` : ''
  const patchPart = carried === true ? '，已迁移未提交改动' : ''
  return `已晋升工作区并切换为执行${branchPart} · ${deliveryLabel}${patchPart}`
}

export function TaskPlanDualTrackControls({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  chat,
  effectiveIntent,
  cleaned,
  switchingIntent,
  onFallbackPromoteInplace,
  onOpenMission,
  onProposeMission,
  onWorkspacePromoted,
  missionArchived = false,
  onMissionDataChange,
  onNotice,
}: TaskPlanDualTrackControlsProps): ReactNode {
  const defaultFetchRemote = chat.workspace?.vcsKind !== 'git-local'
  const [optionsOpen, setOptionsOpen] = useState(false)
  const [baseRef, setBaseRef] = useState('')
  const [branch, setBranch] = useState('')
  const [fetchRemote, setFetchRemote] = useState(defaultFetchRemote)
  const [deliveryOverrideMode, setDeliveryOverrideMode] = useState<'' | PromoteDeliveryMode>('')
  const [promoting, setPromoting] = useState(false)
  const [dirtyBlocked, setDirtyBlocked] = useState<TaskPromoteWorkspaceBlockedDirty | null>(null)
  const [managedMission, setManagedMission] = useState<MissionGetResponse | null>(null)
  const [startingMission, setStartingMission] = useState(false)

  const managedMissionId = chat.managedMissionId
  const ready = connection !== null && connectionOpen && deviceOnline
  const canQueryMission =
    ready && managedMissionId !== undefined && typeof connection.scm?.missionGet === 'function'
  const onMissionDataChangeRef = useRef(onMissionDataChange)
  onMissionDataChangeRef.current = onMissionDataChange

  useEffect(() => {
    setOptionsOpen(false)
    setBaseRef('')
    setBranch('')
    setFetchRemote(chat.workspace?.vcsKind !== 'git-local')
    setDeliveryOverrideMode('')
    setPromoting(false)
    setDirtyBlocked(null)
    setManagedMission(null)
    setStartingMission(false)
    onMissionDataChangeRef.current?.(null)
  }, [chat.chatId, chat.workspace?.vcsKind])

  const fetchManagedMission = useCallback(async (): Promise<void> => {
    if (!canQueryMission || managedMissionId === undefined) return
    try {
      const res = await connection.scm.missionGet(deviceId, managedMissionId)
      setManagedMission(res)
      onMissionDataChangeRef.current?.(res)
    } catch {
      // 静默降级，保留基础展示
    }
  }, [canQueryMission, connection, deviceId, managedMissionId])

  useEffect(() => {
    if (!canQueryMission || managedMissionId === undefined) {
      if (managedMissionId === undefined) {
        setManagedMission(null)
        onMissionDataChangeRef.current?.(null)
      }
      return
    }
    void fetchManagedMission()
  }, [canQueryMission, managedMissionId, chat.lastSeq, fetchManagedMission])

  const managedStageChatIds = useMemo(
    () => (managedMission?.ledger.stages ?? []).map(s => s.chatId),
    [managedMission],
  )
  useMissionLiveRefresh({
    connection,
    ready: canQueryMission && !missionArchived,
    deviceId,
    chatId: managedMissionId ?? '',
    stageChatIds: managedStageChatIds,
    onRefresh: fetchManagedMission,
  })

  const missionPhase = managedMission?.ledger.phase
  const missionStageCount =
    managedMission?.progress.totalStages ?? managedMission?.ledger.stages?.length ?? 0
  const missionDoneStages = managedMission?.progress.doneStages ?? 0
  const hasActiveManagedMission =
    managedMissionId !== undefined &&
    !missionArchived &&
    missionPhase !== 'completed' &&
    missionPhase !== 'cancelled'

  const wsMode = chat.workspace?.mode ?? (chat.worktree !== undefined ? 'worktree' : 'inplace')
  const isChildTask = chat.parentTask !== undefined || chat.missionId !== undefined
  const isExploreOrPlan = effectiveIntent === 'plan' || effectiveIntent === 'explore'
  const canPromoteWorkspace =
    chat.kind === 'task' &&
    !cleaned &&
    isExploreOrPlan &&
    chat.worktree === undefined &&
    wsMode === 'inplace' &&
    !isChildTask &&
    !hasActiveManagedMission
  const targetMode: 'worktree' | 'copy' =
    chat.workspace?.vcsKind === 'non-git' ? 'copy' : 'worktree'

  const runPromote = async (carryUncommitted?: TaskPromoteUncommittedStrategy): Promise<void> => {
    if (!ready || promoting) return
    setPromoting(true)
    try {
      const trimmedBaseRef = baseRef.trim()
      const trimmedBranch = branch.trim()
      const res = await connection.promoteTaskWorkspace(deviceId, {
        chatId: chat.chatId,
        targetMode,
        ...(targetMode === 'worktree' && trimmedBaseRef !== '' ? { baseRef: trimmedBaseRef } : {}),
        ...(targetMode === 'worktree' && trimmedBranch !== '' ? { branch: trimmedBranch } : {}),
        ...(targetMode === 'worktree' ? { fetchRemote } : {}),
        ...(deliveryOverrideMode !== '' ? { deliveryOverride: { mode: deliveryOverrideMode } } : {}),
        ...(carryUncommitted !== undefined ? { carryUncommitted } : {}),
      })
      if (!res.promoted) {
        setDirtyBlocked(res.blocked)
        setOptionsOpen(false)
        return
      }
      setDirtyBlocked(null)
      setOptionsOpen(false)
      onNotice?.(
        formatDeliveryToast(res.effectiveDeliveryMode, res.worktree?.branch, res.carriedUncommitted),
      )
      onWorkspacePromoted?.()
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : '工作区晋升失败')
    } finally {
      setPromoting(false)
    }
  }

  const handleApproveStartMission = async (): Promise<void> => {
    if (
      !ready ||
      managedMissionId === undefined ||
      startingMission ||
      typeof connection.scm?.missionControl !== 'function'
    ) {
      return
    }
    setStartingMission(true)
    try {
      const res = await connection.scm.missionControl(deviceId, {
        chatId: managedMissionId,
        action: 'start',
      })
      setManagedMission(prev => {
        const next: MissionGetResponse =
          prev !== null
            ? { ...prev, ledger: res.ledger, progress: res.progress }
            : { chatId: managedMissionId, ledger: res.ledger, progress: res.progress }
        onMissionDataChangeRef.current?.(next)
        return next
      })
      onNotice?.('已批准并启动关联 Mission')
      onWorkspacePromoted?.()
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : '启动关联 Mission 失败')
    } finally {
      setStartingMission(false)
    }
  }

  const showPromoteTrack = chat.kind === 'task' && !cleaned && isExploreOrPlan
  const showMissionTrack = chat.kind === 'task' && !cleaned && effectiveIntent === 'plan'
  const showManagedMissionCapsule = managedMissionId !== undefined

  if (!showPromoteTrack && !showManagedMissionCapsule) return null

  return (
    <>
      {showPromoteTrack && canPromoteWorkspace ? (
        <span className="split" data-testid="plan-promote-split-btn">
          <button
            type="button"
            className="btn sm pri"
            disabled={!ready || promoting}
            data-testid="plan-promote-worktree-btn"
            title={
              targetMode === 'worktree'
                ? '同会话晋升为隔离 Worktree 并切换为执行阶段'
                : '同会话晋升为隔离副本工作区并切换为执行阶段'
            }
            onClick={() => void runPromote()}
          >
            {promoting ? <span className="spin" aria-hidden="true" /> : <Icon name="branch" />}
            {targetMode === 'worktree' ? '晋升 Worktree 自执行' : '晋升副本自执行'}
          </button>
          <button
            type="button"
            className="btn sm pri"
            disabled={!ready || promoting}
            aria-label="晋升工作区选项"
            aria-expanded={optionsOpen}
            data-testid="plan-promote-options-btn"
            title="自定义基准分支、新分支名与交付策略"
            onClick={() => setOptionsOpen(open => !open)}
          >
            <Icon name="chev" className="chev dn" />
          </button>
        </span>
      ) : showMissionTrack && !hasActiveManagedMission ? (
        <TaskPromoteToExecuteButton
          disabled={!ready}
          busy={switchingIntent}
          onClick={onFallbackPromoteInplace}
        />
      ) : null}

      {managedMissionId !== undefined ? (
        missionArchived ? (
          <span
            className="task-ctx-badge"
            data-testid="plan-archived-mission-summary"
            title={`原托管 Mission（${managedMissionId}）已归档，当前仅展示只读摘要`}
          >
            <Icon name="layers" />
            {missionPhase !== undefined
              ? `已归档 Mission 摘要 · ${missionDoneStages}/${missionStageCount} ${missionPhaseLabel(missionPhase)}`
              : '已归档 Mission 摘要'}
          </span>
        ) : (
          <>
            {missionPhase === 'planning' ? (
              <button
                type="button"
                className="btn sm pri"
                disabled={!ready || startingMission}
                data-testid="plan-approve-start-mission-btn"
                title="批准当前 Mission 草案并立即交由 MissionRunner 推进"
                onClick={() => void handleApproveStartMission()}
              >
                {startingMission ? (
                  <span className="spin" aria-hidden="true" />
                ) : (
                  <Icon name="check" />
                )}
                {missionStageCount > 0
                  ? `批准并启动关联 Mission (${missionStageCount} 阶段)`
                  : '批准并启动关联 Mission'}
              </button>
            ) : null}
            {onOpenMission !== undefined ? (
              <button
                type="button"
                className={`btn sm${missionPhase === 'paused' ? ' task-mission-link warn' : ''}`}
                data-testid="plan-open-managed-mission-btn"
                title="查看当前 Plan Task 托管的 Mission 拓扑与进度"
                onClick={() => onOpenMission(managedMissionId)}
              >
                <Icon name="layers" />
                {missionPhase !== undefined
                  ? `查看托管 Mission · ${missionDoneStages}/${missionStageCount} ${missionPhaseLabel(missionPhase)}`
                  : '查看托管 Mission'}
              </button>
            ) : null}
          </>
        )
      ) : showMissionTrack && !isChildTask && onProposeMission !== undefined ? (
        <button
          type="button"
          className="btn sm"
          disabled={!ready || promoting}
          data-testid="plan-propose-mission-btn"
          title="让当前 Plan Task 生成结构化多阶段 Mission 草案，审阅后一键启动"
          onClick={() => onProposeMission(PROPOSE_MISSION_DEFAULT_PROMPT)}
        >
          <Icon name="layers" />
          生成关联 Mission
        </button>
      ) : null}

      {optionsOpen && canPromoteWorkspace ? (
        <div
          className="task-delivery-popover task-promote-popover"
          role="dialog"
          aria-label="晋升 Worktree 选项"
          data-testid="promote-workspace-popover"
        >
          <div className="task-delivery-head">
            <strong>
              {targetMode === 'worktree' ? '晋升 Worktree 自执行选项' : '晋升隔离副本选项'}
            </strong>
            <button
              type="button"
              className="ib"
              aria-label="关闭"
              onClick={() => setOptionsOpen(false)}
            >
              <Icon name="x" />
            </button>
          </div>
          <div className="task-delivery-body">
            {targetMode === 'worktree' ? (
              <>
                <label className="task-draft-field">
                  <span>基准分支 / Ref（可选）</span>
                  <input
                    type="text"
                    className="input mono"
                    value={baseRef}
                    disabled={promoting}
                    placeholder="留空则使用项目默认分支"
                    data-testid="promote-opt-base-ref"
                    onChange={e => setBaseRef(e.target.value)}
                  />
                </label>
                <label className="task-draft-field">
                  <span>新分支名（可选）</span>
                  <input
                    type="text"
                    className="input mono"
                    value={branch}
                    disabled={promoting}
                    placeholder="留空自动生成 task/<id>"
                    data-testid="promote-opt-branch"
                    onChange={e => setBranch(e.target.value)}
                  />
                </label>
                <label className="task-draft-check">
                  <input
                    type="checkbox"
                    checked={fetchRemote}
                    disabled={promoting}
                    data-testid="promote-opt-fetch-remote"
                    onChange={e => setFetchRemote(e.target.checked)}
                  />
                  <span>创建 Worktree 前拉取远端最新提交</span>
                </label>
                <label className="task-draft-field">
                  <span>交付策略覆盖</span>
                  <select
                    className="input"
                    value={deliveryOverrideMode}
                    disabled={promoting}
                    data-testid="promote-opt-delivery"
                    onChange={e => setDeliveryOverrideMode(e.target.value as '' | PromoteDeliveryMode)}
                  >
                    <option value="">继承项目 / 全局默认策略</option>
                    <option value="autopilot">自动托管（autopilot）</option>
                    <option value="prompt">收尾确认（prompt）</option>
                    <option value="manual">手动交付（manual）</option>
                  </select>
                </label>
              </>
            ) : null}
            <div className="task-delivery-foot">
              <button
                type="button"
                className="btn sm"
                disabled={promoting || switchingIntent}
                data-testid="promote-fallback-inplace-btn"
                onClick={() => {
                  setOptionsOpen(false)
                  onFallbackPromoteInplace()
                }}
              >
                仅原地转为执行
              </button>
              <span className="grow" />
              <button
                type="button"
                className="btn sm pri"
                disabled={!ready || promoting}
                data-testid="promote-opt-submit-btn"
                onClick={() => void runPromote()}
              >
                {promoting ? <span className="spin" aria-hidden="true" /> : null}
                确认晋升
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {dirtyBlocked !== null ? (
        <Modal
          label="主目录存在未提交改动"
          className="task-dirty-modal"
          onClose={() => {
            if (!promoting) setDirtyBlocked(null)
          }}
        >
          <div data-testid="promote-dirty-workspace-modal">
            <div className="dlg-h">
              <Icon name="warn" />
              <h3>主目录存在 {dirtyBlocked.dirtyFiles} 处未提交改动</h3>
              <span className="grow" />
              <button
                type="button"
                className="ib"
                aria-label="关闭"
                disabled={promoting}
                onClick={() => setDirtyBlocked(null)}
              >
                <Icon name="x" />
              </button>
            </div>
            <div className="dlg-b">
              <p className="small muted" style={{ margin: '0 0 8px' }}>
                {dirtyBlocked.message ??
                  '当前主目录处于可写态且存在未提交改动。请选择新建隔离 Worktree 时的改动处理方式：'}
              </p>
              {dirtyBlocked.samplePaths !== undefined && dirtyBlocked.samplePaths.length > 0 ? (
                <ul className="task-dirty-sample-list" data-testid="promote-dirty-sample-paths">
                  {dirtyBlocked.samplePaths.slice(0, 8).map(p => (
                    <li key={p} className="mono">
                      {p}
                    </li>
                  ))}
                  {dirtyBlocked.dirtyFiles > dirtyBlocked.samplePaths.length ? (
                    <li className="muted">
                      …以及另外 {dirtyBlocked.dirtyFiles - dirtyBlocked.samplePaths.length} 个文件
                    </li>
                  ) : null}
                </ul>
              ) : null}
            </div>
            <div className="dlg-f task-dirty-modal-acts">
              <button
                type="button"
                className="btn sm"
                disabled={promoting}
                data-testid="promote-dirty-cancel-btn"
                onClick={() => setDirtyBlocked(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={!ready || promoting}
                data-testid="promote-dirty-clean-head-btn"
                onClick={() => void runPromote('none')}
              >
                基于干净 HEAD 新建
              </button>
              <button
                type="button"
                className="btn sm pri"
                disabled={!ready || promoting}
                data-testid="promote-dirty-carry-patch-btn"
                onClick={() => void runPromote('patch')}
              >
                {promoting ? <span className="spin" aria-hidden="true" /> : null}
                以 patch 携带未提交改动迁移到新 worktree
              </button>
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  )
}
