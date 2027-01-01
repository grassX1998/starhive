import type { ChatSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { TaskArchiveResult } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { KIND_LABEL, TASK_CI_UI, TASK_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ParentSubtaskRollup } from '../../state/subtaskGraph'
import { Modal } from '../Modal'
import { TaskFindingArchiveSection } from './TaskTrustMeta'
import {
  subtaskArchiveBadge,
  subtaskArchiveKey,
  useTaskArchiveFlow,
  type ArchivedSubtaskRef,
} from './useTaskArchiveFlow'

export type { ArchivedSubtaskRef }

export interface TaskArchiveDialogProps {
  connection: UiConnection | null
  deviceId: string
  chat: ChatSummary
  /** 若待归档任务为 Mission，透传仍活跃的来源 Plan Task，支持联动勾选一并归档。 */
  ownerPlanChat?: ChatSummary | null
  terminalCount: number
  sharedForkCount: number
  /** 直归档回退弹窗时预置服务端返回的阻塞信息（如 `active_children`）。 */
  initialBlocked?: import('./useTaskArchiveFlow').BlockedArchiveInfo | null
  /** 若待归档任务为父 Task，透传关联跨项目 Subtask 聚合结果，默认随父 Task 一并归档。 */
  subtaskRollup?: ParentSubtaskRollup | null
  onOpenSubtask?: (projectKey: string, chatId: string) => void
  /** 部分或全部关联 Subtask 先行归档成功时立即通知外层刷新列表。 */
  onSubtasksArchived?: (subtasks: readonly ArchivedSubtaskRef[]) => void
  onCancel: () => void
  onArchived: (
    result: Extract<TaskArchiveResult, { archived: true }>,
    meta?: { archivedSubtasks: readonly ArchivedSubtaskRef[] },
  ) => void
}

export function TaskArchiveDialog({
  connection, deviceId, chat, ownerPlanChat = null, initialBlocked = null,
  terminalCount, sharedForkCount, subtaskRollup, onOpenSubtask, onSubtasksArchived,
  onCancel, onArchived,
}: TaskArchiveDialogProps): ReactNode {
  const flow = useTaskArchiveFlow({
    connection, deviceId, chat, ownerPlanChat, initialBlocked, subtaskRollup,
    ...(onSubtasksArchived !== undefined ? { onSubtasksArchived } : {}),
    onArchived,
  })
  const {
    worktree,
    isOrchestratorTask,
    isWorktreeTask,
    isNonWorktreeTask,
    nonGitMode,
    nonGitChangedCount,
    nonGitHasBackup,
    rollbackChanges,
    setRollbackChanges,
    keepBranch,
    setKeepBranch,
    hasFindingFingerprint,
    dismissFindingPermanently,
    setDismissFindingPermanently,
    dismissFindingReason,
    setDismissFindingReason,
    cleaned,
    remoteMerged,
    checking,
    checkError,
    mergeCheck,
    blocked,
    confirmedForce,
    archiveSubtasks,
    confirmedSubtaskRisk,
    archivedSubtaskKeys,
    subtaskBlockedKeys,
    subtaskErrors,
    submitting,
    error,
    activeSubtasks,
    remainingSubtasks,
    onlineSubtasks,
    offlineSubtasks,
    riskyOnlineSubtasks,
    riskySubtasks,
    willArchiveSubtasks,
  } = flow

  const label = chat.title ?? worktree?.branch ?? KIND_LABEL[chat.engine]
  const runningSubagents = chat.runningSubagents ?? 0
  const runningBgTasks = chat.runningBgTasks ?? 0
  const hasRunningBackground = runningSubagents > 0 || runningBgTasks > 0
  const isBlocked = blocked !== null
  const isLocalGitBlocked =
    blocked !== null &&
    blocked.reason === 'not_merged' &&
    (blocked.hasRemote === false || chat.workspace?.vcsKind === 'git-local')
  const isCompletedMission = isOrchestratorTask && chat.missionProgress?.phase === 'completed'
  const title = isOrchestratorTask
    ? blocked?.reason === 'active_children'
      ? 'Mission 存在未归档子任务'
      : isCompletedMission
        ? '验收并归档 Mission'
        : '归档 Mission 编排任务'
    : isNonWorktreeTask
      ? nonGitMode === 'copy'
        ? '归档副本隔离任务'
        : '归档主目录任务'
      : !isWorktreeTask
        ? '归档主目录会话'
        : cleaned
          ? TASK_UI.archiveModalTitleCleaned
          : isBlocked
            ? TASK_UI.archiveModalTitleBlocked
            : TASK_UI.archiveModalTitleMerged

  return (
    <Modal
      label={title}
      onClose={() => {
        if (!submitting) onCancel()
      }}
    >
      <div className="dh">
        <h2>{title}</h2>
        <button
          type="button"
          className="ib"
          disabled={submitting}
          aria-label="关闭"
          onClick={onCancel}
        >
          <Icon name="x" />
        </button>
      </div>

      <div className="db">
        {isOrchestratorTask ? (
          blocked?.reason === 'active_children' ? (
            <>
              <div className="note warn" role="alert" data-testid="mission-archive-active-children">
                <Icon name="warn" />
                <div>
                  Mission「<strong>{label}</strong>」下仍有{' '}
                  <strong>{blocked.activeChildIds.length}</strong> 个未归档的子阶段任务，安全归档已拦截。
                </div>
              </div>
              <ul className="task-arch-list">
                <li>
                  未归档子任务：{blocked.activeChildIds.slice(0, 5).map((id, idx) => (
                    <span key={id}>
                      {idx > 0 ? '、' : ''}
                      <code>{id}</code>
                    </span>
                  ))}
                  {blocked.activeChildIds.length > 5
                    ? ` 等共 ${blocked.activeChildIds.length} 个`
                    : ''}
                </li>
                <li>可先一并级联归档已合并的子任务，或勾选确认后仅强制归档 Mission 主控记录。</li>
              </ul>
              <label className="task-arch-confirm">
                <input
                  type="checkbox"
                  checked={confirmedForce}
                  disabled={submitting}
                  data-testid="mission-archive-force-checkbox"
                  onChange={event => flow.setConfirmedForce(event.target.checked)}
                />
                <span>我确认保留上述活跃子任务，仅强制归档 Mission 主控记录</span>
              </label>
            </>
          ) : (
            <>
              <div className="note info" role="status">
                <Icon name="check" />
                <div>
                  <strong>{label}</strong> · 将收口 Mission 账本状态并归档主控记录，不会修改或清理项目主目录代码与 Worktree。
                </div>
              </div>
              <ul className="task-arch-list">
                <li>归档后仍可在历史记录中回溯 Mission 账本与各阶段产出</li>
                <li>不会删除任何项目代码或 Git 分支</li>
              </ul>
              {flow.canArchiveOwnerPlan && ownerPlanChat !== null ? (
                <>
                  <label className="task-arch-confirm" data-testid="mission-archive-owner-plan-card">
                    <input
                      type="checkbox"
                      checked={flow.archiveOwnerPlan}
                      disabled={submitting}
                      data-testid="mission-archive-owner-plan-checkbox"
                      onChange={event => flow.setArchiveOwnerPlan(event.target.checked)}
                    />
                    <span>
                      同时归档来源 Plan Task（{ownerPlanChat.title ?? ownerPlanChat.chatId.slice(0, 8)}）
                      {ownerPlanChat.pendingApprovals > 0 ? ' · 当前存在待审批阻塞，默认不勾选' : ''}
                    </span>
                  </label>
                  {!flow.archiveOwnerPlan ? (
                    <div className="note info" data-testid="mission-archive-keep-plan-hint">
                      仅归档 Mission 后，来源 Plan Task 将保留在活跃列表，其顶部胶囊自动降级为只读「已归档 Mission 摘要」。
                    </div>
                  ) : null}
                </>
              ) : null}
            </>
          )
        ) : isNonWorktreeTask ? (
          <>
            {blocked?.reason === 'unapplied_copy' ? (
              <>
                <div className="note warn" role="alert">
                  <Icon name="warn" />
                  <div>
                    受控副本中有 <strong>{blocked.changedFiles}</strong> 个文件改动尚未回写到主目录。
                  </div>
                </div>
                <label className="task-arch-confirm">
                  <input
                    type="checkbox"
                    checked={confirmedForce}
                    disabled={submitting}
                    onChange={event => flow.setConfirmedForce(event.target.checked)}
                  />
                  <span>确认放弃副本中的未回写改动并删除副本目录</span>
                </label>
              </>
            ) : blocked?.reason === 'active_running' || blocked?.reason === 'active_mission' ? (
              <>
                <div className="note warn" role="alert" data-testid={blocked.reason === 'active_mission' ? 'plan-archive-active-mission' : undefined}>
                  <Icon name="warn" />
                  <div>
                    {blocked.reason === 'active_mission'
                      ? (blocked.message ?? `当前方案仍绑定活跃 Mission（${blocked.missionChatId.slice(0, 8)} · ${blocked.missionPhase}），建议从对应 Mission 发起联动归档。`)
                      : `任务仍在运行中（${blocked.turnState}，待处理审批 ${blocked.pendingApprovals} 项）。`}
                  </div>
                </div>
                <label className="task-arch-confirm">
                  <input type="checkbox" checked={confirmedForce} disabled={submitting} onChange={event => flow.setConfirmedForce(event.target.checked)} />
                  <span>{blocked.reason === 'active_mission' ? '确认强行仅归档当前来源 Plan Task（保留活跃 Mission）' : '确认强制停止并归档当前任务'}</span>
                </label>
              </>
            ) : (
              <>
                <div className="note info" role="status">
                  <Icon name="check" />
                  <div>
                    <strong>{label}</strong> ·{' '}
                    {nonGitMode === 'copy'
                      ? '将关闭对话并删除受控副本目录（主目录不受影响）。'
                      : '将关闭对话、释放目录写锁并保留主目录当前文件改动。'}
                  </div>
                </div>
                <ul className="task-arch-list">
                  {nonGitChangedCount !== null ? (
                    <li>本次任务检测到 {nonGitChangedCount} 个文件变更</li>
                  ) : null}
                  <li>不会删除项目主目录</li>
                </ul>
                {nonGitMode === 'inplace' &&
                nonGitHasBackup &&
                (nonGitChangedCount ?? 0) > 0 ? (
                  <label className="task-arch-confirm">
                    <input
                      type="checkbox"
                      checked={rollbackChanges}
                      disabled={submitting}
                      data-testid="archive-rollback-checkbox"
                      onChange={event => setRollbackChanges(event.target.checked)}
                    />
                    <span>归档前按 Pre-edit Backup 回滚本次 Task 的全部文件改动（放弃归档）</span>
                  </label>
                ) : null}
              </>
            )}
          </>
        ) : !isWorktreeTask ? (
          <div className="note info" role="status">
            <Icon name="check" />
            <div>
              <strong>{label}</strong> · 归档当前主目录会话，不会修改或清理项目主目录代码。
            </div>
          </div>
        ) : checking ? (
          <div className="note info" role="status">
            <span className="spin" aria-hidden="true" />
            <span>{TASK_UI.archiveChecking}</span>
          </div>
        ) : cleaned ? (
          <p style={{ margin: 0 }}>{TASK_UI.archiveCleanedNotice}</p>
        ) : isBlocked && blocked.reason === 'not_merged' ? (
          <>
            <div className="note warn" role="alert">
              <Icon name="warn" />
              <div>{TASK_UI.archiveBlockedSummary(blocked.branch, blocked.baseBranch)}</div>
            </div>
            <ul className="task-arch-list">
              <li>
                目标分支：<code>{blocked.branch}</code> → <code>{blocked.baseBranch}</code>
              </li>
              <li>{TASK_UI.dirtyFilesCount(blocked.dirtyFiles)}</li>
              <li>
                {isLocalGitBlocked
                  ? `${blocked.aheadOfBase ?? blocked.unpushedCommits} 个尚未合入 ${blocked.baseBranch} 的本地提交`
                  : TASK_UI.unpushedCommitsCount(blocked.unpushedCommits)}
              </li>
              {!isLocalGitBlocked && blocked.prState !== undefined ? (
                <li>
                  PR 状态：
                  {blocked.prUrl !== undefined ? (
                    <a className="scm-link-btn" href={blocked.prUrl} target="_blank" rel="noreferrer">
                      {blocked.prState} ↗
                    </a>
                  ) : (
                    blocked.prState
                  )}
                </li>
              ) : null}
              {!isLocalGitBlocked && blocked.ciState !== undefined ? (
                <li>CI 状态：{blocked.ciState}</li>
              ) : null}
              {hasRunningBackground ? (
                <li>{TASK_UI.archiveCheckStopBgTasks(runningSubagents, runningBgTasks)}</li>
              ) : null}
              {sharedForkCount > 0 ? (
                <li>{TASK_UI.archiveCheckSharedForks(sharedForkCount)}</li>
              ) : null}
            </ul>
            {isLocalGitBlocked ? (
              <label className="task-arch-confirm">
                <input
                  type="checkbox"
                  checked={keepBranch}
                  disabled={submitting}
                  data-testid="archive-keep-branch-checkbox"
                  onChange={event => setKeepBranch(event.target.checked)}
                />
                <span>仅清理 Worktree 并归档对话，保留本地分支 <code>{blocked.branch}</code></span>
              </label>
            ) : null}
            <label className="task-arch-confirm">
              <input
                type="checkbox"
                checked={confirmedForce}
                disabled={submitting}
                onChange={event => flow.setConfirmedForce(event.target.checked)}
              />
              <span>
                {keepBranch
                  ? `我确认仅清理 Worktree 并保留本地分支 ${blocked.branch}`
                  : TASK_UI.archiveConfirmRiskLabel}
                {willArchiveSubtasks && riskyOnlineSubtasks.length > 0
                  ? '（含所选未合并子任务）'
                  : ''}
              </span>
            </label>
          </>
        ) : (
          <>
            {checkError !== null ? (
              <div className="note warn" role="alert">
                <Icon name="warn" />
                <div style={{ flex: 1, minWidth: 0 }}>{checkError}</div>
                <button
                  type="button"
                  className="btn sm"
                  disabled={submitting}
                  onClick={flow.retryCheck}
                >
                  重试检查
                </button>
              </div>
            ) : (
              <div className="note info" role="status">
                <Icon name="check" />
                <div>
                  <strong>{label}</strong> ·{' '}
                  {remoteMerged
                    ? TASK_CI_UI.archiveRemoteMergedHint(chat.remoteStatus?.pr?.number)
                    : mergeCheck !== null
                      ? mergeCheck.hasCommits === true
                        ? TASK_UI.archiveMergedSummary
                        : TASK_UI.archiveNoChangesSummary
                      : TASK_UI.archiveModalTitleMerged}
                </div>
              </div>
            )}
            <ul className="task-arch-list">
              <li>{TASK_UI.archiveCheckStopHost}</li>
              {hasRunningBackground ? (
                <li>{TASK_UI.archiveCheckStopBgTasks(runningSubagents, runningBgTasks)}</li>
              ) : null}
              {sharedForkCount > 0 ? (
                <li>{TASK_UI.archiveCheckSharedForks(sharedForkCount)}</li>
              ) : (
                <>
                  <li>{TASK_UI.archiveCheckKillTerminals(terminalCount)}</li>
                  {worktree !== undefined ? (
                    <>
                      <li>{TASK_UI.archiveCheckRemoveWorktree(worktree.path)}</li>
                      <li>{TASK_UI.archiveCheckDeleteBranch(worktree.branch)}</li>
                    </>
                  ) : null}
                </>
              )}
            </ul>
          </>
        )}

        {activeSubtasks.length > 0 ? (
          <div className="task-arch-subtasks" role="region" aria-label="未归档关联 Subtask 提醒">
            {remainingSubtasks.length === 0 ? (
              <div className="note info" role="status">
                <Icon name="check" />
                <div>关联跨项目 Subtask 已全部归档，接下来将完成父 Task 归档。</div>
              </div>
            ) : willArchiveSubtasks &&
              riskyOnlineSubtasks.length === 0 &&
              offlineSubtasks.length === 0 ? (
              <div className="note info" role="status">
                <Icon name="check" />
                <div>
                  关联 <strong>{onlineSubtasks.length}</strong> 个已合并的跨项目 Subtask，将随父 Task 一并归档并回收 Worktree 与分支。
                </div>
              </div>
            ) : willArchiveSubtasks && riskyOnlineSubtasks.length > 0 ? (
              <div className="note warn">
                <Icon name="warn" />
                <div>
                  关联 <strong>{remainingSubtasks.length}</strong> 个未归档的跨项目 Subtask（其中{' '}
                  {riskyOnlineSubtasks.length} 个仍在运行或未合并
                  {offlineSubtasks.length > 0 ? `，${offlineSubtasks.length} 个节点离线将跳过` : ''}
                  ）。将一并停止并强制回收这些在线子任务的 Worktree 与分支。
                </div>
              </div>
            ) : willArchiveSubtasks && offlineSubtasks.length > 0 ? (
              <div className="note warn">
                <Icon name="warn" />
                <div>
                  关联 <strong>{remainingSubtasks.length}</strong> 个未归档的跨项目 Subtask：将一并归档{' '}
                  {onlineSubtasks.length} 个在线子任务，其余 {offlineSubtasks.length} 个因节点离线无法自动清理。
                </div>
              </div>
            ) : (
              <div className="note warn">
                <Icon name="warn" />
                <div>
                  存在 <strong>{remainingSubtasks.length}</strong> 个未归档的跨项目 Subtask
                  {riskySubtasks.length > 0 ? `（其中 ${riskySubtasks.length} 个仍在运行或未合并）` : ''}
                  。本次仅归档父 Task，不会清理这些子任务的 Worktree 与分支。
                </div>
              </div>
            )}

            {onlineSubtasks.length > 0 ? (
              <label className="task-arch-confirm task-arch-cascade">
                <input
                  type="checkbox"
                  checked={archiveSubtasks}
                  disabled={submitting}
                  onChange={event => flow.toggleArchiveSubtasks(event.target.checked)}
                />
                <span>
                  {offlineSubtasks.length > 0
                    ? `同时归档并回收 ${onlineSubtasks.length} 个在线关联 Subtask（跳过 ${offlineSubtasks.length} 个离线子任务）`
                    : `同时归档并回收以上 ${onlineSubtasks.length} 个关联 Subtask`}
                </span>
              </label>
            ) : null}

            <ul className="task-arch-sublist">
              {activeSubtasks.map(item => {
                const key = subtaskArchiveKey(item)
                const archivedLocally = archivedSubtaskKeys.has(key)
                const blockedLocally = subtaskBlockedKeys.has(key)
                const subErr = subtaskErrors[key]
                const badge = subtaskArchiveBadge(item, { archivedLocally, blockedLocally })
                return (
                  <li
                    key={key}
                    className={
                      archivedLocally ? 'done' : subErr !== undefined ? 'err' : undefined
                    }
                  >
                    <div className="task-arch-subrow">
                      <span className="task-arch-subinfo">
                        <strong>{item.targetProjectName}</strong>
                        <span>· {item.title}</span>
                        {item.branch !== undefined ? <code>{item.branch}</code> : null}
                      </span>
                      <span className={`task-arch-subbadge ${badge.tone}`}>{badge.label}</span>
                      {onOpenSubtask !== undefined && item.online && !archivedLocally ? (
                        <button
                          type="button"
                          className="linkbtn"
                          onClick={() => {
                            onCancel()
                            onOpenSubtask(item.targetProjectKey, item.targetChatId)
                          }}
                        >
                          查看
                        </button>
                      ) : null}
                    </div>
                    {subErr !== undefined ? <div className="task-arch-suberr">{subErr}</div> : null}
                  </li>
                )
              })}
            </ul>
            {riskySubtasks.length > 0 && !isBlocked ? (
              <label className="task-arch-confirm">
                <input
                  type="checkbox"
                  checked={confirmedSubtaskRisk}
                  disabled={submitting}
                  onChange={event => flow.setConfirmedSubtaskRisk(event.target.checked)}
                />
                <span>
                  {willArchiveSubtasks && riskyOnlineSubtasks.length > 0
                    ? offlineSubtasks.length > 0
                      ? '我确认强制归档并清理以上运行中或未合并的在线子任务，并知晓离线子任务将跳过'
                      : '我确认放弃未合并改动，强制归档并清理以上运行中或未合并的子任务'
                    : '已知晓存在运行中或未合并的子任务，仍继续归档父 Task'}
                </span>
              </label>
            ) : null}
          </div>
        ) : null}

        {hasFindingFingerprint && chat.findingMeta !== undefined ? (
          <TaskFindingArchiveSection
            fingerprint={chat.findingMeta.fingerprint}
            checked={dismissFindingPermanently}
            reason={dismissFindingReason}
            disabled={submitting}
            onCheckedChange={setDismissFindingPermanently}
            onReasonChange={setDismissFindingReason}
          />
        ) : null}

        {error !== null ? (
          <div className="note err" role="alert" style={{ marginTop: 10 }}>
            <Icon name="alert" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>

      <div className="df">
        <button type="button" className="btn" disabled={submitting} onClick={onCancel}>
          取消
        </button>
        {isLocalGitBlocked && blocked?.reason === 'not_merged' && blocked.dirtyFiles === 0 ? (
          <button
            type="button"
            className="btn pri"
            disabled={checking || submitting}
            data-testid="archive-merge-local-btn"
            onClick={() => void flow.mergeLocalAndArchive()}
          >
            合并到 {blocked.baseBranch} 并归档
          </button>
        ) : null}
        {blocked?.reason === 'unapplied_copy' ? (
          <button
            type="button"
            className="btn pri"
            disabled={submitting}
            data-testid="archive-apply-copy-btn"
            onClick={() => void flow.applyCopyAndArchive()}
          >
            回写主目录并归档
          </button>
        ) : null}
        {isOrchestratorTask && blocked?.reason === 'active_children' ? (
          <button
            type="button"
            className="btn pri"
            disabled={submitting}
            data-testid="mission-archive-children-btn"
            onClick={() => void flow.submitArchive(false, { archiveChildren: true })}
          >
            {submitting ? <span className="spin" aria-hidden="true" /> : null}
            级联归档子任务并归档
          </button>
        ) : null}
        {isBlocked ? (
          <button
            type="button"
            className="btn danger"
            disabled={checking || submitting || !confirmedForce}
            data-testid="archive-force-btn"
            onClick={() => void flow.submitArchive(true)}
          >
            {submitting ? <span className="spin" aria-hidden="true" /> : null}
            {isOrchestratorTask && blocked?.reason === 'active_children'
              ? '仅强制归档 Mission'
              : keepBranch
                ? '保留分支并归档'
                : TASK_UI.archiveSubmitForce}
          </button>
        ) : (
          <button
            type="button"
            className={rollbackChanges ? 'btn danger' : 'btn pri'}
            disabled={
              checking ||
              submitting ||
              (riskySubtasks.length > 0 && !confirmedSubtaskRisk)
            }
            data-testid="archive-confirm-btn"
            onClick={() => void flow.submitArchive(false)}
          >
            {submitting ? <span className="spin" aria-hidden="true" /> : null}
            {isOrchestratorTask
              ? isCompletedMission
                ? flow.canArchiveOwnerPlan && flow.archiveOwnerPlan
                  ? '确认验收并归档（含来源 Plan）'
                  : '确认验收并归档'
                : flow.canArchiveOwnerPlan && flow.archiveOwnerPlan
                  ? '归档 Mission + 来源 Plan'
                  : '归档 Mission'
              : isNonWorktreeTask
                ? rollbackChanges
                  ? '回滚改动并归档'
                  : '确认完成并归档'
                : !isWorktreeTask
                  ? '归档会话'
                  : cleaned
                    ? TASK_UI.archiveSubmitCleaned
                    : TASK_UI.archiveSubmitMerged}
          </button>
        )}
      </div>
    </Modal>
  )
}
