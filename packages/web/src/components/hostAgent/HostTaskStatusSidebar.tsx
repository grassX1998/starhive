import type { ChatSummary, HostAgentTaskDigest, TaskCiCheck } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import type { AgentRuntimeSnapshot } from '../../state/chat/types'
import type { ChatToolItem } from '../../state/chatStore'
import { AgentInspectorPanel } from '../editor/AgentInspectorPanel'
import styles from './HostTaskPreview.module.css'
import { isTaskCopyApplied, isTaskMerged, secondaryCiBadgeOf } from './taskDigestStatus'
import type { TaskPreviewDiffSummary } from './useTaskPreviewSession'

export interface HostTaskStatusSidebarProps {
  task: HostAgentTaskDigest
  summary: ChatSummary
  runtimeSnapshot: AgentRuntimeSnapshot
  activePrimaryTools: readonly ChatToolItem[]
  diffSummary: TaskPreviewDiffSummary
  canSubscribe: boolean
  onRefreshDiff: () => void
  onFocusTool: (toolId: string) => void
  onOpenChildSession: (childRef: string, title: string) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
}

const DELIVERY_PHASE_LABEL: Record<string, string> = {
  off: '未开启托管',
  watching: '自动托管监听中',
  fixing_ci: '自动修复 CI 中',
  resolving_conflict: '自动解冲突中',
  merging: '自动合并中',
  paused: '托管已暂停',
  merged: '已合入目标分支',
}

const WORKSPACE_MODE_LABEL: Record<string, string> = {
  worktree: '独立 Worktree',
  copy: '隔离副本',
  inplace: '就地工作区',
}

function ciCheckTone(check: TaskCiCheck): 'err' | 'run' | 'ok' | 'neutral' {
  if (check.status !== 'completed') return 'run'
  if (check.conclusion === 'failure' || check.conclusion === 'timed_out') return 'err'
  if (check.conclusion === 'success') return 'ok'
  return 'neutral'
}

function ciCheckSymbol(check: TaskCiCheck): string {
  const tone = ciCheckTone(check)
  if (tone === 'err') return '✕'
  if (tone === 'run') return '◌'
  if (tone === 'ok') return '✓'
  return '·'
}

function sortCiChecks(checks: readonly TaskCiCheck[]): TaskCiCheck[] {
  const rank = (c: TaskCiCheck): number => {
    const tone = ciCheckTone(c)
    if (tone === 'err') return 0
    if (tone === 'run') return 1
    if (tone === 'ok') return 2
    return 3
  }
  return [...checks].sort((a, b) => rank(a) - rank(b))
}

/**
 * 右侧任务预览的「状态与进度」侧栏：
 * - 当前活跃工具 / 执行阶段（点击可定位会话流工具卡）；
 * - 完整复用 AgentInspectorPanel（主 Agent 运行态、模型/上下文、Plan/Tasks 进度、子 Agent 与后台任务）；
 * - PR / CI / 交付托管态势与变更文件摘要。
 */
export function HostTaskStatusSidebar({
  task,
  summary,
  runtimeSnapshot,
  activePrimaryTools,
  diffSummary,
  canSubscribe,
  onRefreshDiff,
  onFocusTool,
  onOpenChildSession,
  onOpenFile,
}: HostTaskStatusSidebarProps): ReactNode {
  const [showAllFiles, setShowAllFiles] = useState(false)

  const wt = summary.worktree
  const remote = summary.remoteStatus
  const pr = remote?.pr
  const ci = remote?.ci
  const delivery = remote?.delivery
  const copyApplied = isTaskCopyApplied(task) && task.prState !== 'merged' && task.mergedLocally !== true
  const merged = isTaskMerged(task) || remote?.mergedIntoBase === true || pr?.state === 'merged'
  const branchText =
    wt !== undefined
      ? `${wt.branch} → ${wt.baseBranch}`
      : remote !== undefined
        ? `${remote.branch} → ${remote.baseBranch}`
        : task.branch
  const ciBadge = secondaryCiBadgeOf(task)
  const deliveryPhaseKey = delivery?.phase ?? task.deliveryPhase
  const deliveryLabel =
    deliveryPhaseKey !== undefined
      ? (DELIVERY_PHASE_LABEL[deliveryPhaseKey] ?? deliveryPhaseKey)
      : undefined
  const autoMergeOn =
    delivery?.policy.autoMerge === true ||
    pr?.autoMergeEnabled === true ||
    task.autoMerge === true
  const workspaceMode = task.workspaceMode ?? summary.workspace?.mode
  const sortedChecks = ci !== undefined && ci.checks.length > 0 ? sortCiChecks(ci.checks) : []
  const shownChecks = sortedChecks.slice(0, 6)
  const visibleFiles = showAllFiles ? diffSummary.files : diffSummary.files.slice(0, 6)
  const diffBaseDir =
    wt?.path ??
    (summary.workspace?.mode === 'copy' ? summary.workspace.rootPath : undefined) ??
    task.projectPath

  return (
    <div className={styles.statusRailScroll} data-testid="host-task-status-sidebar">
      {activePrimaryTools.length > 0 ? (
        <section className={styles.railSection} data-testid="host-task-active-tools">
          <div className="ai-card">
            <div className="ai-card-h">
              <span>当前活跃工具</span>
              <span className="ai-state running">{activePrimaryTools.length} 进行中</span>
            </div>
            <div className="ai-list">
              {activePrimaryTools.map(tool => (
                <button
                  key={tool.toolId}
                  type="button"
                  className={styles.activeToolBtn}
                  onClick={() => onFocusTool(tool.toolId)}
                  title="点击定位到会话流中的该工具调用"
                >
                  <span className={styles.pulseDot} aria-hidden="true" />
                  <span className={styles.activeToolBody}>
                    <span className={styles.activeToolName}>{tool.name}</span>
                    {tool.summary ? (
                      <span className={styles.activeToolSummary}>{tool.summary}</span>
                    ) : null}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </section>
      ) : null}

      <div className={styles.inspectorEmbed}>
        <AgentInspectorPanel
          snapshot={runtimeSnapshot}
          onFocusTool={onFocusTool}
          onOpenChildSession={onOpenChildSession}
          {...(onOpenFile !== undefined
            ? { onOpenFile: path => onOpenFile(path, undefined, diffBaseDir) }
            : {})}
        />
      </div>

      <section className={styles.railSection} data-testid="host-task-delivery-card">
        <div className="ai-card">
          <div className="ai-card-h">
            <span>交付与托管状态</span>
            {merged ? (
              <span className="ai-state done">{copyApplied ? '已回写' : '已合并'}</span>
            ) : deliveryLabel !== undefined ? (
              <span className={`ai-state ${deliveryPhaseKey === 'paused' ? 'waiting' : 'automerge'}`}>
                {deliveryLabel}
              </span>
            ) : null}
          </div>

          <div className="ai-kv">
            <span>项目</span>
            <b title={task.projectPath}>{basename(task.projectPath)}</b>
          </div>

          {workspaceMode !== undefined ? (
            <div className="ai-kv">
              <span>工作区</span>
              <b>{WORKSPACE_MODE_LABEL[workspaceMode] ?? workspaceMode}</b>
            </div>
          ) : null}

          {branchText !== undefined ? (
            <div className="ai-kv">
              <span>分支</span>
              <b className="mono" title={branchText}>
                {branchText}
              </b>
            </div>
          ) : null}

          {pr !== undefined ? (
            <div className="ai-kv">
              <span>PR / MR</span>
              <b>
                <a href={pr.url} target="_blank" rel="noreferrer" className={styles.extLink}>
                  #{pr.number} · {pr.draft ? 'draft' : pr.state}
                </a>
              </b>
            </div>
          ) : task.prNumber !== undefined ? (
            <div className="ai-kv">
              <span>PR / MR</span>
              <b>
                #{task.prNumber} · {task.prDraft ? 'draft' : (task.prState ?? 'open')}
              </b>
            </div>
          ) : null}

          {autoMergeOn && !merged ? (
            <div className="ai-kv">
              <span>自动合并</span>
              <b>
                已开启
                {delivery !== undefined && delivery.ciFixRounds > 0
                  ? ` · CI 修复 ${delivery.ciFixRounds} 轮`
                  : ''}
              </b>
            </div>
          ) : null}

          {delivery?.pausedReason ? (
            <div className={styles.railWarnNote}>托管暂停：{delivery.pausedReason}</div>
          ) : null}

          {ci !== undefined && ci.state !== 'none' ? (
            <>
              <div className="ai-kv">
                <span>CI 检查</span>
                <b>
                  {ci.passed}/{ci.total} 通过
                  {ci.failed > 0 ? ` · ${ci.failed} 失败` : ''}
                  {ci.pending > 0 ? ` · ${ci.pending} 运行中` : ''}
                </b>
              </div>
              {shownChecks.length > 0 ? (
                <ul className={styles.ciList}>
                  {shownChecks.map(check => {
                    const tone = ciCheckTone(check)
                    return (
                      <li key={check.id} className={styles.ciItem}>
                        <span className={`${styles.ciDot} ${styles[`ciTone_${tone}`] ?? ''}`}>
                          {ciCheckSymbol(check)}
                        </span>
                        {check.url ? (
                          <a
                            href={check.url}
                            target="_blank"
                            rel="noreferrer"
                            className={styles.ciName}
                            title={check.name}
                          >
                            {check.name}
                          </a>
                        ) : (
                          <span className={styles.ciName} title={check.name}>
                            {check.name}
                          </span>
                        )}
                      </li>
                    )
                  })}
                </ul>
              ) : null}
            </>
          ) : ciBadge !== null ? (
            <div className="ai-kv">
              <span>CI 状态</span>
              <b>{ciBadge.label}</b>
            </div>
          ) : null}

          {merged ? (
            <div className="ai-banner done">
              <span className="lbl">
                {copyApplied
                  ? '已回写主目录，可在顶部快捷归档回收'
                  : '已合并入基准分支，可在顶部快捷归档回收'}
              </span>
            </div>
          ) : null}
        </div>
      </section>

      {canSubscribe ? (
        <section className={styles.railSection} data-testid="host-task-diff-card">
          <div className="ai-card">
            <div className="ai-card-h">
              <span>变更摘要</span>
              <div className={styles.diffHeadRight}>
                {diffSummary.files.length > 0 ||
                diffSummary.totalAdded > 0 ||
                diffSummary.totalRemoved > 0 ? (
                  <span className={styles.diffStatText}>
                    {diffSummary.files.length} 文件{' '}
                    <span className={styles.diffAdd}>+{diffSummary.totalAdded}</span>{' '}
                    <span className={styles.diffDel}>-{diffSummary.totalRemoved}</span>
                  </span>
                ) : null}
                <button
                  type="button"
                  className="ai-act"
                  disabled={diffSummary.loading}
                  onClick={onRefreshDiff}
                >
                  {diffSummary.loading ? '刷新中…' : '刷新'}
                </button>
              </div>
            </div>

            {diffSummary.error !== null ? (
              <div className="muted small">{diffSummary.error}</div>
            ) : diffSummary.loading && !diffSummary.loadedOnce ? (
              <div className="muted small">正在读取变更摘要…</div>
            ) : diffSummary.files.length === 0 ? (
              <div className="muted small">
                {diffSummary.totalAdded > 0 || diffSummary.totalRemoved > 0
                  ? `累计变更 +${diffSummary.totalAdded} / -${diffSummary.totalRemoved} 行`
                  : '暂无相对基线的代码改动'}
              </div>
            ) : (
              <>
                <ul className={styles.diffFileList}>
                  {visibleFiles.map(file => (
                    <li key={file.path} className={styles.diffFileItem}>
                      {onOpenFile !== undefined ? (
                        <button
                          type="button"
                          className={styles.diffFileBtn}
                          title={file.path}
                          onClick={() => onOpenFile(file.path, undefined, diffBaseDir)}
                        >
                          <span className={styles.diffFilePath}>{file.path}</span>
                          {file.additions !== undefined || file.deletions !== undefined ? (
                            <span className={styles.diffFileNums}>
                              <span className={styles.diffAdd}>+{file.additions ?? 0}</span>
                              <span className={styles.diffDel}>-{file.deletions ?? 0}</span>
                            </span>
                          ) : (
                            <span className="muted">{file.status}</span>
                          )}
                        </button>
                      ) : (
                        <div className={styles.diffFileRow} title={file.path}>
                          <span className={styles.diffFilePath}>{file.path}</span>
                          {file.additions !== undefined || file.deletions !== undefined ? (
                            <span className={styles.diffFileNums}>
                              <span className={styles.diffAdd}>+{file.additions ?? 0}</span>
                              <span className={styles.diffDel}>-{file.deletions ?? 0}</span>
                            </span>
                          ) : (
                            <span className="muted">{file.status}</span>
                          )}
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
                {diffSummary.files.length > 6 ? (
                  <button
                    type="button"
                    className={styles.moreFilesBtn}
                    onClick={() => setShowAllFiles(v => !v)}
                  >
                    {showAllFiles
                      ? '收起文件列表'
                      : `展开其余 ${diffSummary.files.length - 6} 个文件`}
                  </button>
                ) : null}
              </>
            )}
          </div>
        </section>
      ) : null}
    </div>
  )
}
