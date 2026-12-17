import type {
  ProjectDeliveryMode,
  ProjectInspectResponse,
  TaskEmptyRepoStrategy,
  TaskIntent,
  TaskWorkspaceMode,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { GitBranch } from '../../conn/types'
import { PROJECT_SCM_UI, TASK_UI } from '../../copy'
import { Icon } from '../../icons'
import { deliveryModeShortLabel, type TaskDeliveryModeChoice } from './taskDraftHelpers'

export interface TaskDraftWorkspaceSectionProps {
  inspect: ProjectInspectResponse | null
  branches: GitBranch[]
  branchesLoading: boolean
  baseRef: string
  onBaseRefChange: (value: string) => void
  fetchRemote: boolean
  onFetchRemoteChange: (value: boolean) => void
  branchName: string
  onBranchNameChange: (value: string) => void
  setupCommand: string
  onSetupCommandChange: (value: string) => void
  emptyRepoStrategy: TaskEmptyRepoStrategy
  onEmptyRepoStrategyChange: (value: TaskEmptyRepoStrategy) => void
  nonGitMode: TaskWorkspaceMode
  onNonGitModeChange: (value: TaskWorkspaceMode) => void
  taskIntent?: TaskIntent
  allowSharedInplace: boolean
  onAllowSharedInplaceChange: (value: boolean) => void
  projectDeliveryMode?: ProjectDeliveryMode
  deliveryModeOverride?: TaskDeliveryModeChoice
  onDeliveryModeOverrideChange?: (value: TaskDeliveryModeChoice) => void
  forceDraftPr?: boolean
  onForceDraftPrChange?: (value: boolean) => void
  formLocked: boolean
  /** 是否展开高级选项（基线分支 / fetch / 分支名 / setupCommand）；默认 true。 */
  showAdvancedFields?: boolean
  onOpenTask?: (chatId: string) => void
  onGitInit: (createInitialCommit: boolean) => Promise<void>
}

export function TaskDraftWorkspaceSection({
  inspect,
  branches,
  branchesLoading,
  baseRef,
  onBaseRefChange,
  fetchRemote,
  onFetchRemoteChange,
  branchName,
  onBranchNameChange,
  setupCommand,
  onSetupCommandChange,
  emptyRepoStrategy,
  onEmptyRepoStrategyChange,
  nonGitMode,
  onNonGitModeChange,
  taskIntent,
  allowSharedInplace,
  onAllowSharedInplaceChange,
  projectDeliveryMode = 'prompt',
  deliveryModeOverride = 'inherit',
  onDeliveryModeOverrideChange,
  forceDraftPr = false,
  onForceDraftPrChange,
  formLocked,
  showAdvancedFields = true,
  onOpenTask,
  onGitInit,
}: TaskDraftWorkspaceSectionProps): ReactNode {
  const [gitInitConfirmOpen, setGitInitConfirmOpen] = useState(false)
  const [gitInitWithCommit, setGitInitWithCommit] = useState(true)
  const [gitInitBusy, setGitInitBusy] = useState(false)

  const vcsKind = inspect?.vcsKind ?? 'git-remote'
  const isGitRemote = vcsKind === 'git-remote'
  const isGitLocal = vcsKind === 'git-local'
  const isGitEmpty = vcsKind === 'git-empty'
  const isNonGit = vcsKind === 'non-git'

  const activeWriters = (inspect?.activeInplaceTasks ?? []).filter(t => !t.readonly)
  const showWorktreeFields =
    isGitRemote || isGitLocal || (isGitEmpty && emptyRepoStrategy === 'init-commit')

  const handleConfirmGitInit = async (): Promise<void> => {
    setGitInitBusy(true)
    try {
      await onGitInit(gitInitWithCommit)
      setGitInitConfirmOpen(false)
    } finally {
      setGitInitBusy(false)
    }
  }

  return (
    <>
      {isGitLocal ? (
        <div className="cnotice" role="status" data-testid="task-vcs-banner-local">
          <Icon name="branch" />
          <span>
            纯本地 Git 仓库（未配置远端）：Task 将在独立本地 Worktree 分支运行，完成后可一键本地合并回基准分支，无 PR/CI 流程。
          </span>
        </div>
      ) : null}

      {isGitEmpty ? (
        <div className="cnotice warn" role="status" data-testid="task-vcs-banner-empty">
          <Icon name="warn" />
          <div className="grow">
            <div>当前 Git 仓库尚无任何提交（unborn HEAD），请选择首个 Task 的创建方式：</div>
            <div className="task-engine-chips" style={{ marginTop: 8 }}>
              <button
                type="button"
                className={`chip${emptyRepoStrategy === 'init-commit' ? ' on' : ''}`}
                style={{ height: 'auto', minHeight: 28, padding: '4px 10px', lineHeight: 1.35, whiteSpace: 'normal', textAlign: 'left' }}
                disabled={formLocked}
                data-testid="empty-repo-init-commit"
                onClick={() => onEmptyRepoStrategyChange('init-commit')}
              >
                初始提交 + Worktree 隔离（推荐）
              </button>
              <button
                type="button"
                className={`chip${emptyRepoStrategy === 'inplace' ? ' on' : ''}`}
                style={{ height: 'auto', minHeight: 28, padding: '4px 10px', lineHeight: 1.35, whiteSpace: 'normal', textAlign: 'left' }}
                disabled={formLocked}
                data-testid="empty-repo-inplace"
                onClick={() => onEmptyRepoStrategyChange('inplace')}
              >
                在主目录直接执行首个 Task
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {isNonGit ? (
        <div className="cnotice" role="status" data-testid="task-vcs-banner-nongit">
          <Icon name="folder" />
          <div className="grow">
            <div>
              {(taskIntent === 'explore' || taskIntent === 'plan') && nonGitMode === 'inplace'
                ? '调研/方案任务默认原地只读，无需拷贝副本。'
                : '当前目录不是 Git 仓库：默认在主目录直接执行 Task（带独占写锁与变更快照）。'}
            </div>
            <div className="task-engine-chips" style={{ marginTop: 8 }}>
              <button
                type="button"
                className={`chip${nonGitMode === 'inplace' ? ' on' : ''}`}
                disabled={formLocked}
                data-testid="nongit-mode-inplace"
                onClick={() => onNonGitModeChange('inplace')}
              >
                原地主目录（默认）
              </button>
              <button
                type="button"
                className={`chip${nonGitMode === 'copy' ? ' on' : ''}`}
                disabled={formLocked || inspect?.copyEligible !== true}
                title={
                  inspect?.copyEligible === true
                    ? '创建受控目录副本并行开发，完成后可冲突检测并回写主目录'
                    : (inspect?.copyIneligibleReason ?? '目录超过受控副本阈值（2000 文件 / 200 MiB）')
                }
                data-testid="nongit-mode-copy"
                onClick={() => onNonGitModeChange('copy')}
              >
                受控副本隔离{inspect?.copyEligible !== true ? '（超阈值）' : ''}
              </button>
              {inspect?.gitInstalled !== false ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={formLocked || gitInitBusy}
                  data-testid="task-draft-git-init-btn"
                  onClick={() => setGitInitConfirmOpen(open => !open)}
                >
                  初始化 Git 仓库…
                </button>
              ) : null}
            </div>

            {gitInitConfirmOpen ? (
              <div
                style={{
                  marginTop: 8,
                  padding: '8px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--bd)',
                  background: 'var(--bg)',
                }}
              >
                <div style={{ fontSize: 12, marginBottom: 6 }}>
                  将在当前目录显式执行 <code>git init</code> 以启用 Worktree 分支并行与本地合并：
                </div>
                <label className="task-draft-check" style={{ marginBottom: 8 }}>
                  <input
                    type="checkbox"
                    checked={gitInitWithCommit}
                    disabled={gitInitBusy}
                    onChange={e => setGitInitWithCommit(e.target.checked)}
                  />
                  <span>同时创建初始空提交（立即解锁 Worktree 隔离）</span>
                </label>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    type="button"
                    className="btn pri sm"
                    disabled={gitInitBusy}
                    data-testid="task-draft-git-init-confirm"
                    onClick={() => void handleConfirmGitInit()}
                  >
                    {gitInitBusy ? '初始化中…' : '确认初始化 Git'}
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    disabled={gitInitBusy}
                    onClick={() => setGitInitConfirmOpen(false)}
                  >
                    取消
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {(isNonGit && nonGitMode === 'inplace') || (isGitEmpty && emptyRepoStrategy === 'inplace') ? (
        activeWriters.length > 0 ? (
          <div className="cnotice warn" role="alert" data-testid="inplace-lock-warning">
            <Icon name="warn" />
            <div className="grow">
              <div>
                主目录写锁正被活跃任务占用：
                <strong>{activeWriters[0]!.title ?? activeWriters[0]!.chatId}</strong>
                {activeWriters.length > 1 ? ` 等 ${activeWriters.length} 个任务` : ''}。
                建议先归档现有任务、改用副本隔离或初始化 Git 仓库。
                {onOpenTask !== undefined ? (
                  <button
                    type="button"
                    className="btn sm"
                    style={{ marginLeft: 8 }}
                    disabled={formLocked}
                    data-testid="inplace-lock-view-holder"
                    onClick={() => onOpenTask(activeWriters[0]!.chatId)}
                  >
                    查看占用任务
                  </button>
                ) : null}
              </div>
              <label className="task-draft-check" style={{ marginTop: 6 }}>
                <input
                  type="checkbox"
                  checked={allowSharedInplace}
                  disabled={formLocked}
                  data-testid="allow-shared-inplace-checkbox"
                  onChange={e => onAllowSharedInplaceChange(e.target.checked)}
                />
                <span>我已了解并发写覆盖风险，仍要共享主目录并行执行</span>
              </label>
            </div>
          </div>
        ) : null
      ) : null}

      {showAdvancedFields ? (
        <div className="task-draft-advanced-body" data-testid="task-draft-advanced-drawer">
          {showWorktreeFields ? (
            <>
              <div className="task-draft-row">
                <label className="task-draft-field grow">
                  <span>{TASK_UI.baseBranchLabel}</span>
                  {branches.length > 0 ? (
                    <select
                      className="input"
                      value={baseRef}
                      disabled={formLocked}
                      onChange={event => onBaseRefChange(event.target.value)}
                    >
                      {branches.map(item => (
                        <option key={item.name} value={item.name}>
                          {item.name}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      className="input"
                      value={baseRef}
                      disabled={formLocked || branchesLoading}
                      placeholder={branchesLoading ? TASK_UI.loadingBranches : 'main'}
                      onChange={event => onBaseRefChange(event.target.value)}
                    />
                  )}
                </label>
                {isGitRemote ? (
                  <label className="task-draft-check">
                    <input
                      type="checkbox"
                      checked={fetchRemote}
                      disabled={formLocked}
                      onChange={event => onFetchRemoteChange(event.target.checked)}
                    />
                    <span>{TASK_UI.fetchRemoteLabel}</span>
                  </label>
                ) : null}
              </div>

              <div className="task-draft-row">
                <label className="task-draft-field grow">
                  <span>{TASK_UI.branchNameLabel}</span>
                  <input
                    className="input"
                    value={branchName}
                    disabled={formLocked}
                    placeholder={TASK_UI.branchNamePlaceholder}
                    onChange={event => onBranchNameChange(event.target.value)}
                  />
                </label>
              </div>
            </>
          ) : null}

          <div className="task-draft-row">
            <label className="task-draft-field grow">
              <span>{TASK_UI.setupCommandLabel}</span>
              <input
                className="input mono"
                value={setupCommand}
                disabled={formLocked}
                placeholder={TASK_UI.setupCommandPlaceholder}
                onChange={event => onSetupCommandChange(event.target.value)}
              />
            </label>
          </div>

          {isGitRemote && onDeliveryModeOverrideChange !== undefined ? (
            <div className="task-draft-row" data-testid="draft-delivery-override-row">
              <div className="task-draft-field grow">
                <span>单任务 PR 交付策略（覆写项目默认）</span>
                <div
                  className="task-engine-chips"
                  role="radiogroup"
                  aria-label="单任务 PR 交付策略"
                  data-testid="draft-delivery-mode"
                >
                  {(
                    [
                      ['inherit', `继承项目（${deliveryModeShortLabel(projectDeliveryMode)}）`],
                      ['autopilot', PROJECT_SCM_UI.deliveryModeAutopilot],
                      ['prompt', PROJECT_SCM_UI.deliveryModePrompt],
                      ['manual', PROJECT_SCM_UI.deliveryModeManual],
                    ] as const
                  ).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      role="radio"
                      aria-checked={deliveryModeOverride === val}
                      className={`chip${deliveryModeOverride === val ? ' on' : ''}`}
                      disabled={formLocked}
                      data-testid={`draft-delivery-mode-${val}`}
                      onClick={() => onDeliveryModeOverrideChange(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {onForceDraftPrChange !== undefined ? (
                  <label className="task-draft-check" style={{ marginTop: 6 }}>
                    <input
                      type="checkbox"
                      data-testid="draft-delivery-force-draft"
                      checked={forceDraftPr}
                      disabled={formLocked}
                      onChange={event => onForceDraftPrChange(event.target.checked)}
                    />
                    <span>强制创建为 Draft PR（禁用自动合并）</span>
                  </label>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  )
}
