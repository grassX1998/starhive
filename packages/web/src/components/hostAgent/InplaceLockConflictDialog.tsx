import {
  humanizeInplaceLockedError,
  parseInplaceLockedError,
  type EngineName,
  type HostAgentScope,
  type HostAgentTaskDigest,
  type HostProposal,
} from '@starhive/protocol'
import { useCallback, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import type { ProposalApproveOptions } from './ProposalStagingDrafts'

export interface ProposalLockConflict {
  proposalId: string
  proposalTitle?: string
  deviceId?: string
  hostId?: string
  scope?: HostAgentScope
  projectPath?: string
  opts: ProposalApproveOptions
  holderChatId: string
  holderTitle: string
  holderTurnState?: string
}

export interface ProposalApproveTargetOverride {
  deviceId: string
  hostId?: string
  scope: HostAgentScope
  proposalTitle?: string
  projectPath?: string
  onBusyChange?: (busy: boolean) => void
  onErrorToast?: (err: unknown) => void
}

export interface InplaceLockConflictDialogProps {
  conflict: ProposalLockConflict
  busy: boolean
  errorMsg?: string | null
  onClose: () => void
  onArchiveAndRetry?: () => void
  onOpenHolder?: () => void
  onProceedShared?: () => void
}

/** 非 Git 原地工作区写锁冲突时的轻量解除弹窗：提供一键归档重试、查看占用任务与共享并行选项。 */
export function InplaceLockConflictDialog({
  conflict,
  busy,
  errorMsg,
  onClose,
  onArchiveAndRetry,
  onOpenHolder,
  onProceedShared,
}: InplaceLockConflictDialogProps): ReactNode {
  const [confirmShared, setConfirmShared] = useState(false)
  const holderRunning =
    conflict.holderTurnState !== undefined && conflict.holderTurnState !== 'idle'
  const holderStatusText = holderRunning
    ? '正在运行中，建议先查看任务进度'
    : '当前空闲，可直接归档释放写锁'

  return (
    <Modal label="非 Git 原地工作区写锁冲突" onClose={onClose}>
      <div className="dh">
        <h2>原地工作区写锁被占用</h2>
        <button
          type="button"
          className="ib"
          aria-label="关闭弹窗"
          disabled={busy}
          onClick={onClose}
        >
          <Icon name="x" />
        </button>
      </div>

      <div className="db" data-testid="inplace-lock-conflict-dialog">
        <div className="note warn" role="alert">
          <Icon name="warn" />
          <div className="grow">
            <div>
              当前项目为非 Git 原地目录，写锁正被任务{' '}
              <strong>「{conflict.holderTitle}」</strong> 占用（<code>{conflict.holderChatId}</code>
              ）。
            </div>
            <div style={{ marginTop: 4, fontSize: 12, opacity: 0.9 }}>
              占用任务状态：{holderStatusText}
            </div>
          </div>
        </div>

        <div className="note" style={{ fontSize: 12 }}>
          <Icon name="info" />
          <span>
            提示：如需同时运行多个互不干扰的任务，可在项目设置或新建任务页初始化 Git 仓库以启用
            Worktree 隔离。
          </span>
        </div>

        {errorMsg ? (
          <div className="note err" role="alert" data-testid="inplace-lock-conflict-error">
            <Icon name="alert" />
            <span>{errorMsg}</span>
          </div>
        ) : null}

        {onProceedShared !== undefined ? (
          <label className="task-draft-check" style={{ marginTop: 4 }}>
            <input
              type="checkbox"
              checked={confirmShared}
              disabled={busy}
              data-testid="inplace-lock-confirm-shared"
              onChange={e => setConfirmShared(e.target.checked)}
            />
            <span>我已了解并发写覆盖风险，仍要共享主目录并行派发</span>
          </label>
        ) : null}
      </div>

      <div className="df" style={{ flexWrap: 'wrap', gap: 8 }}>
        {onOpenHolder !== undefined ? (
          <button
            type="button"
            className="btn"
            disabled={busy}
            data-testid="inplace-lock-open-holder"
            onClick={onOpenHolder}
          >
            查看占用任务
          </button>
        ) : null}
        {onProceedShared !== undefined ? (
          <button
            type="button"
            className="btn"
            disabled={busy || !confirmShared}
            data-testid="inplace-lock-proceed-shared"
            onClick={onProceedShared}
          >
            共享主目录并行派发
          </button>
        ) : null}
        <button type="button" className="btn" disabled={busy} onClick={onClose}>
          取消
        </button>
        {onArchiveAndRetry !== undefined ? (
          <button
            type="button"
            className="btn pri"
            disabled={busy || holderRunning}
            title={holderRunning ? '占用任务正在运行中，请先查看或等待其空闲' : undefined}
            data-testid="inplace-lock-archive-retry"
            onClick={onArchiveAndRetry}
          >
            {busy ? '处理中…' : '归档占用任务并派发'}
          </button>
        ) : null}
      </div>
    </Modal>
  )
}

export interface UseProposalApproveFlowParams {
  connection: UiConnection | null
  deviceId: string
  scope: HostAgentScope
  proposals: readonly HostProposal[]
  activeTasks: readonly HostAgentTaskDigest[]
  runAction?: (
    fn: (isStillCurrent: () => boolean) => Promise<void>,
    successToast?: string,
    options?: { onError?: (err: unknown) => boolean },
  ) => Promise<boolean>
  reloadAll: () => Promise<void>
  onToast: (msg: string) => void
  onOpenTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  /** 为 true 时，直接批准成功不触发全局 onToast（例如 DecisionDeck 已自带原地 feedbackBanner）。 */
  suppressSuccessToast?: boolean
  onProposalApproved?: (meta: { deviceId: string; hostId?: string; proposalId: string }) => void
}

/** 统一封装提案派发与 INPLACE_LOCKED 锁冲突解除流（供 HostAgentView、HostWorkspaceRightPane 与侧栏收件箱复用）。 */
export function useProposalApproveFlow({
  connection,
  deviceId,
  scope,
  proposals,
  activeTasks,
  runAction,
  reloadAll,
  onToast,
  onOpenTask,
  suppressSuccessToast = false,
  onProposalApproved,
}: UseProposalApproveFlowParams): {
  handleApproveProposal: (
    proposalId: string,
    opts: ProposalApproveOptions,
    targetOverride?: ProposalApproveTargetOverride,
  ) => Promise<boolean>
  conflictDialog: ReactNode
} {
  const [conflict, setConflict] = useState<ProposalLockConflict | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)

  const openConflictFor = useCallback(
    (
      proposalId: string,
      opts: ProposalApproveOptions,
      rawMessage: string,
      targetOverride?: ProposalApproveTargetOverride,
    ): boolean => {
      const parsed = parseInplaceLockedError(rawMessage)
      if (parsed === null) return false
      const proposal = proposals.find(p => p.id === proposalId)
      const holderTask = activeTasks.find(t => t.chatId === parsed.holderChatId)
      const effectiveScope = targetOverride?.scope ?? scope
      const effectiveDeviceId = targetOverride?.deviceId ?? deviceId
      const projectPath =
        targetOverride?.projectPath ??
        holderTask?.projectPath ??
        (proposal?.scope.kind === 'project' ? proposal.scope.projectPath : undefined) ??
        (effectiveScope.kind === 'project' ? effectiveScope.projectPath : undefined)
      const proposalTitle = targetOverride?.proposalTitle ?? proposal?.title
      setDialogError(null)
      setConflict({
        proposalId,
        deviceId: effectiveDeviceId,
        ...(targetOverride?.hostId !== undefined ? { hostId: targetOverride.hostId } : {}),
        scope: effectiveScope,
        ...(proposalTitle !== undefined ? { proposalTitle } : {}),
        ...(projectPath !== undefined ? { projectPath } : {}),
        opts,
        holderChatId: parsed.holderChatId,
        holderTitle: parsed.holderTitle,
        ...(holderTask?.turnState !== undefined ? { holderTurnState: holderTask.turnState } : {}),
      })
      return true
    },
    [activeTasks, deviceId, proposals, scope],
  )

  const handleApproveProposal = useCallback(
    async (
      proposalId: string,
      opts: ProposalApproveOptions,
      targetOverride?: ProposalApproveTargetOverride,
    ): Promise<boolean> => {
      if (!connection) return false
      const targetDeviceId = targetOverride?.deviceId ?? deviceId
      const targetScope = targetOverride?.scope ?? scope
      const exec = async (isStillCurrent: () => boolean): Promise<void> => {
        const res = await connection.hostAgent.approveProposal(targetDeviceId, {
          scope: targetScope,
          proposalId,
          ...opts,
        })
        if (!isStillCurrent()) return
        onProposalApproved?.({
          deviceId: targetDeviceId,
          ...(targetOverride?.hostId !== undefined ? { hostId: targetOverride.hostId } : {}),
          proposalId,
        })
        await reloadAll()
        if (isStillCurrent() && !suppressSuccessToast) {
          const title = targetOverride?.proposalTitle ?? res.proposal?.title
          onToast(
            res.taskChatId !== undefined
              ? targetOverride?.proposalTitle !== undefined
                ? `已批准提案并派发任务：${targetOverride.proposalTitle}`
                : `已派发执行任务 ${res.taskChatId}`
              : (opts.approvedDraftIds?.length ?? 0) > 0
                ? '已确认提案并执行公开写回草稿'
                : res.proposal?.applyAction === 'append_memory'
                  ? title
                    ? `已采纳提案并写入记忆：${title}`
                    : '已采纳提案并写入记忆'
                  : '已确认采纳提案',
          )
        }
      }
      if (runAction !== undefined) {
        return runAction(exec, undefined, {
          onError: err => {
            const msg = err instanceof Error ? err.message : String(err)
            return openConflictFor(proposalId, opts, msg, targetOverride)
          },
        })
      }
      targetOverride?.onBusyChange?.(true)
      try {
        await exec(() => true)
        return true
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!openConflictFor(proposalId, opts, msg, targetOverride)) {
          if (targetOverride?.onErrorToast !== undefined) {
            targetOverride.onErrorToast(err)
          } else {
            onToast(`批准提案失败：${msg}`)
          }
        }
        return false
      } finally {
        targetOverride?.onBusyChange?.(false)
      }
    },
    [
      connection,
      deviceId,
      onProposalApproved,
      onToast,
      openConflictFor,
      reloadAll,
      runAction,
      scope,
      suppressSuccessToast,
    ],
  )

  const handleArchiveAndRetry = useCallback(async (): Promise<void> => {
    if (!connection || !conflict) return
    const targetDeviceId = conflict.deviceId ?? deviceId
    const targetScope = conflict.scope ?? scope
    setDialogBusy(true)
    setDialogError(null)
    try {
      const archiveRes = await connection.archiveTask(targetDeviceId, conflict.holderChatId, false)
      if (!archiveRes.archived) {
        setDialogError(
          '占用任务存在未确认的变更或运行中子任务，暂无法自动归档。请点击「查看占用任务」手动处理后重试。',
        )
        return
      }
      const approveRes = await connection.hostAgent.approveProposal(targetDeviceId, {
        scope: targetScope,
        proposalId: conflict.proposalId,
        ...conflict.opts,
      })
      onProposalApproved?.({
        deviceId: targetDeviceId,
        ...(conflict.hostId !== undefined ? { hostId: conflict.hostId } : {}),
        proposalId: conflict.proposalId,
      })
      setConflict(null)
      await reloadAll()
      onToast(`已归档旧任务并派发执行任务 ${approveRes.taskChatId}`)
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      setDialogError(humanizeInplaceLockedError(raw))
    } finally {
      setDialogBusy(false)
    }
  }, [conflict, connection, deviceId, onProposalApproved, onToast, reloadAll, scope])

  const handleProceedShared = useCallback(async (): Promise<void> => {
    if (!connection || !conflict) return
    const targetDeviceId = conflict.deviceId ?? deviceId
    const targetScope = conflict.scope ?? scope
    setDialogBusy(true)
    setDialogError(null)
    try {
      const approveRes = await connection.hostAgent.approveProposal(targetDeviceId, {
        scope: targetScope,
        proposalId: conflict.proposalId,
        ...conflict.opts,
        allowSharedInplace: true,
      })
      onProposalApproved?.({
        deviceId: targetDeviceId,
        ...(conflict.hostId !== undefined ? { hostId: conflict.hostId } : {}),
        proposalId: conflict.proposalId,
      })
      setConflict(null)
      await reloadAll()
      onToast(`已共享主目录并派发执行任务 ${approveRes.taskChatId}`)
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err)
      setDialogError(humanizeInplaceLockedError(raw))
    } finally {
      setDialogBusy(false)
    }
  }, [conflict, connection, deviceId, onProposalApproved, onToast, reloadAll, scope])

  const conflictDialog =
    conflict !== null ? (
      <InplaceLockConflictDialog
        conflict={conflict}
        busy={dialogBusy}
        errorMsg={dialogError}
        onClose={() => {
          if (!dialogBusy) setConflict(null)
        }}
        onArchiveAndRetry={() => void handleArchiveAndRetry()}
        onProceedShared={() => void handleProceedShared()}
        {...(onOpenTask !== undefined && conflict.projectPath !== undefined
          ? {
              onOpenHolder: () => {
                const { holderChatId, projectPath, deviceId: holderDeviceId } = conflict
                setConflict(null)
                if (projectPath !== undefined) onOpenTask(holderChatId, projectPath, holderDeviceId)
              },
            }
          : {})}
      />
    ) : null

  return { handleApproveProposal, conflictDialog }
}
