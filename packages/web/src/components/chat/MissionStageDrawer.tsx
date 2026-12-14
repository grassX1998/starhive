import { isMissionStageSatisfied, type MissionStage } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { MarkdownView } from './MarkdownView'
import {
  effectiveVisualStatus,
  formatStageDuration,
  formatStageTimeShort,
  missionVisualStatusLabel,
  stageNodeBadge,
  type MissionBadgeTone,
} from './missionDagLayout'
import styles from './MissionStageDrawer.module.css'
import { MissionStatusIcon } from './MissionStatusIcon'

export interface MissionStageDrawerProps {
  stage: MissionStage
  allStages: readonly MissionStage[]
  isTerminalMission: boolean
  ready: boolean
  busyAction: string | null
  /** 当前活跃会话 ID 集合；传入后用于准确判断子任务是否已归档，防止点击后落回草稿页。 */
  activeChatIds?: ReadonlySet<string>
  /** 若外层支持原地预览已归档会话流（如 BotSubtaskModal），则允许打开归档历史。 */
  allowArchivedStageOpen?: boolean
  onClose: () => void
  onSelectStage: (stageId: string) => void
  onOpenStageTask?: (target: { chatId: string; projectPath: string; deviceId?: string }) => void
  onSkipStage: (stageId: string) => void
  onRetryStage: (stageId: string) => void
  onNotice?: (message: string) => void
}

const PILL_CLASS: Record<MissionBadgeTone, string> = {
  ok: `${styles.pill} ${styles.pillOk}`,
  run: `${styles.pill} ${styles.pillRun}`,
  draft: `${styles.pill} ${styles.pillDraft}`,
  err: `${styles.pill} ${styles.pillErr}`,
  warn: `${styles.pill} ${styles.pillWarn}`,
  neutral: styles.pill ?? '',
}

export function MissionStageDrawer({
  stage,
  allStages,
  isTerminalMission,
  ready,
  busyAction,
  activeChatIds,
  allowArchivedStageOpen = false,
  onClose,
  onSelectStage,
  onOpenStageTask,
  onSkipStage,
  onRetryStage,
  onNotice,
}: MissionStageDrawerProps): ReactNode {
  const [archivedDetailOpen, setArchivedDetailOpen] = useState(false)

  useEffect(() => {
    setArchivedDetailOpen(false)
  }, [stage.id])

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  const vs = effectiveVisualStatus(stage)
  const badge = stageNodeBadge(stage)
  const art = stage.artifacts
  const branch = art?.branch ?? stage.branch
  const summaryText = stage.summary ?? art?.summary ?? ''
  const byId = new Map<string, MissionStage>(allStages.map(s => [s.id, s]))
  const downstreamStages = allStages.filter(s => s.dependsOn.includes(stage.id))

  const canSkip =
    !isTerminalMission &&
    !isMissionStageSatisfied(stage) &&
    (stage.status === 'failed' || stage.status === 'paused' || stage.status === 'pending')
  const canRetry = !isTerminalMission && (stage.status === 'failed' || stage.status === 'paused')

  const duration = formatStageDuration(stage)
  const startLabel = formatStageTimeShort(stage.startedAt)
  const endLabel = formatStageTimeShort(stage.completedAt)
  const timeRange =
    startLabel !== null ? `（${startLabel}${endLabel !== null ? ` → ${endLabel}` : ' 起'}）` : ''

  const hasChat = stage.chatId !== undefined
  const isChatArchived =
    hasChat && activeChatIds !== undefined ? !activeChatIds.has(stage.chatId!) : false
  const canOpenChatDirectly = hasChat && (!isChatArchived || allowArchivedStageOpen)

  const handleCopyBranch = (): void => {
    if (!branch) return
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined) {
      void navigator.clipboard.writeText(branch).catch(() => undefined)
    }
    onNotice?.(`已复制分支名：${branch}`)
  }

  return (
    <aside
      className={styles.drawer}
      data-testid="mission-stage-drawer"
      data-stage-id={stage.id}
      aria-label={`阶段详情：${stage.title}`}
    >
      <div className={styles.drawerHead}>
        <div className={styles.drawerTitleWrap}>
          <span className={styles.drawerTitleIcon}>
            <MissionStatusIcon status={vs} />
          </span>
          <div className={styles.drawerTitleInner}>
            <h2 className={styles.drawerTitle}>{stage.title}</h2>
            <div className={styles.drawerSubRow}>
              <span className={PILL_CLASS[badge.tone]}>{missionVisualStatusLabel(vs)}</span>
              <span className={styles.codeChip} data-testid="mission-drawer-stage-id">
                {stage.id}
              </span>
            </div>
          </div>
        </div>
        <button
          type="button"
          className="ib"
          data-testid="mission-drawer-close"
          title="关闭详情"
          aria-label="关闭详情"
          onClick={onClose}
        >
          ✕
        </button>
      </div>

      <div className={styles.drawerBody}>
        {stage.errorReason ? (
          <div className={styles.section}>
            <div className={styles.sectionTitle}>
              <span>
                {stage.status === 'failed'
                  ? '失败原因'
                  : stage.status === 'skipped'
                    ? '跳过说明'
                    : '暂停原因'}
              </span>
              {stage.failureCount > 0 ? (
                <span className={`${styles.pill} ${styles.pillErr}`}>
                  失败 {stage.failureCount} 次
                </span>
              ) : null}
            </div>
            <div
              className={`${styles.reasonBox} ${
                stage.status === 'failed'
                  ? styles.reasonErr
                  : stage.status === 'paused'
                    ? styles.reasonWarn
                    : styles.reasonNeutral
              }`}
              data-testid="mission-drawer-reason"
            >
              {stage.errorReason}
            </div>
          </div>
        ) : null}

        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            <span>执行摘要</span>
          </div>
          <div className={styles.summaryBox} data-testid="mission-drawer-summary">
            {summaryText.trim().length > 0 ? (
              <MarkdownView text={summaryText} baseDir={stage.projectPath} />
            ) : (
              <span className={styles.mutedText}>暂无阶段摘要。</span>
            )}
          </div>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            <span>基本配置</span>
          </div>
          <div className={styles.kvGrid}>
            <span className={styles.kvKey}>所属项目</span>
            <span className={styles.kvVal}>
              <strong>{basename(stage.projectPath)}</strong>
              <span className={styles.pathFaint}>{stage.projectPath}</span>
            </span>
            <span className={styles.kvKey}>推进方式</span>
            <span className={styles.kvVal}>
              {stage.advanceOn === 'pr_merged' ? 'PR 合并后推进' : '任务完成后推进'}
            </span>
            <span className={styles.kvKey}>执行引擎</span>
            <span className={styles.kvVal}>
              <span className={styles.codeChip}>{stage.engine ?? 'default'}</span>
              {stage.model ? <span className={styles.mutedText}>{stage.model}</span> : null}
            </span>
            <span className={styles.kvKey}>耗时 / 时间</span>
            <span className={styles.kvVal}>
              {duration}
              {timeRange}
            </span>
          </div>
        </div>

        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            <span>Git 与 PR 交付</span>
          </div>
          {branch || art?.prNumber !== undefined ? (
            <>
              <div className={styles.prCard}>
                <div className={styles.cardMain}>
                  {art?.prNumber !== undefined ? (
                    art.prUrl ? (
                      <a
                        className={styles.prLink}
                        href={art.prUrl}
                        target="_blank"
                        rel="noreferrer"
                        data-testid="mission-drawer-pr-link"
                      >
                        PR #{art.prNumber} · {vs === 'draft' ? 'Draft' : (art.prState ?? 'open')} ↗
                      </a>
                    ) : (
                      <span className={styles.mutedText}>
                        PR #{art.prNumber} · {vs === 'draft' ? 'Draft' : (art.prState ?? 'open')}
                      </span>
                    )
                  ) : (
                    <span className={styles.mutedText}>尚未创建 PR</span>
                  )}
                  {branch ? (
                    <span className={styles.codeChip} data-testid="mission-drawer-branch">
                      {branch}
                    </span>
                  ) : null}
                </div>
                {branch ? (
                  <button type="button" className="btn sm" onClick={handleCopyBranch}>
                    复制分支
                  </button>
                ) : null}
              </div>
              {art?.changedFiles !== undefined && art.changedFiles.length > 0 ? (
                <div className={styles.changedFiles}>
                  <span>变更文件（{art.changedFiles.length}）：</span>
                  {art.changedFiles.map(file => (
                    <code key={file} className={styles.changedFileItem}>
                      {file}
                    </code>
                  ))}
                </div>
              ) : null}
            </>
          ) : (
            <div className={styles.mutedText}>尚未产生分支或 PR 交付物。</div>
          )}
        </div>

        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            <span>关联子任务</span>
          </div>
          {hasChat ? (
            <>
              <div className={styles.subtaskCard} data-testid="mission-drawer-subtask-card">
                <div className={styles.cardMain}>
                  <div className={styles.cardRow}>
                    <span className={styles.codeChip}>{stage.chatId}</span>
                    <span
                      className={`${styles.pill} ${isChatArchived ? '' : styles.pillRun}`}
                      data-testid="mission-drawer-subtask-state"
                    >
                      {isChatArchived ? '已归档' : '活跃中'}
                    </span>
                  </div>
                  <span className={styles.mutedText}>
                    {isChatArchived
                      ? '该子任务已归档，不在活跃会话列表中'
                      : '实时查看 Agent 对话流与代码变更'}
                  </span>
                </div>
                <div className={styles.cardActions}>
                  {canOpenChatDirectly ? (
                    <button
                      type="button"
                      className={isChatArchived ? 'btn sm' : 'btn sm pri'}
                      data-testid={`mission-stage-open-task-${stage.id}`}
                      onClick={() =>
                        onOpenStageTask?.({
                          chatId: stage.chatId!,
                          projectPath: stage.projectPath,
                          ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
                        })
                      }
                    >
                      {isChatArchived ? '查看历史 ↗' : '打开子任务 ↗'}
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn sm"
                        data-testid={`mission-stage-archived-detail-btn-${stage.id}`}
                        onClick={() => setArchivedDetailOpen(v => !v)}
                      >
                        {archivedDetailOpen ? '收起归档详情' : '查看归档详情'}
                      </button>
                      {art?.prUrl ? (
                        <a
                          className="btn sm pri"
                          href={art.prUrl}
                          target="_blank"
                          rel="noreferrer"
                          data-testid={`mission-stage-archived-pr-${stage.id}`}
                        >
                          查看 PR #{art.prNumber ?? ''} ↗
                        </a>
                      ) : null}
                    </>
                  )}
                </div>
              </div>
              {isChatArchived && !allowArchivedStageOpen && archivedDetailOpen ? (
                <div
                  className={styles.archivedDetail}
                  data-testid="mission-drawer-archived-history"
                >
                  <div>
                    <strong>归档任务快照</strong> · <code>{stage.chatId}</code>
                  </div>
                  <div>
                    最终状态：{missionVisualStatusLabel(vs)}
                    {duration !== '—' ? ` · 耗时 ${duration}` : ''}
                    {timeRange}
                  </div>
                  {branch ? (
                    <div>
                      交付分支：<code>{branch}</code>
                    </div>
                  ) : null}
                  {art?.changedFiles !== undefined && art.changedFiles.length > 0 ? (
                    <div>变更文件：{art.changedFiles.length} 个（详见上方 Git 与 PR 交付）</div>
                  ) : null}
                  <div>完整执行摘要已在上方「执行摘要」中展示。</div>
                </div>
              ) : null}
            </>
          ) : (
            <div className={styles.mutedText}>
              等待上游依赖全部满足后，由 MissionRunner 自动派发子任务。
            </div>
          )}
        </div>

        <div className={styles.section}>
          <div className={styles.sectionTitle}>
            <span>依赖拓扑（点击可跳转）</span>
          </div>
          <div className={styles.depGroup}>
            <span className={styles.depLabel}>上游依赖（{stage.dependsOn.length}）</span>
            <div className={styles.depChips}>
              {stage.dependsOn.length > 0 ? (
                stage.dependsOn.map(depId => {
                  const dep = byId.get(depId)
                  if (!dep) return null
                  return (
                    <button
                      key={dep.id}
                      type="button"
                      className={styles.depChip}
                      data-testid={`mission-drawer-jump-${dep.id}`}
                      onClick={() => onSelectStage(dep.id)}
                    >
                      <MissionStatusIcon status={effectiveVisualStatus(dep)} size={14} />
                      <span className={styles.depChipText}>{dep.title}</span>
                    </button>
                  )
                })
              ) : (
                <span className={styles.mutedText}>无（入口阶段）</span>
              )}
            </div>
          </div>
          <div className={styles.depGroup}>
            <span className={styles.depLabel}>下游阶段（{downstreamStages.length}）</span>
            <div className={styles.depChips}>
              {downstreamStages.length > 0 ? (
                downstreamStages.map(child => (
                  <button
                    key={child.id}
                    type="button"
                    className={styles.depChip}
                    data-testid={`mission-drawer-jump-${child.id}`}
                    onClick={() => onSelectStage(child.id)}
                  >
                    <MissionStatusIcon status={effectiveVisualStatus(child)} size={14} />
                    <span className={styles.depChipText}>{child.title}</span>
                  </button>
                ))
              ) : (
                <span className={styles.mutedText}>无（终态汇聚阶段）</span>
              )}
            </div>
          </div>
        </div>
      </div>

      {canSkip || canRetry ? (
        <div className={styles.drawerFoot}>
          {canSkip ? (
            <button
              type="button"
              className="btn sm"
              data-testid={`mission-stage-skip-${stage.id}`}
              disabled={!ready || busyAction !== null}
              onClick={() => onSkipStage(stage.id)}
            >
              {busyAction === `skip_stage:${stage.id}` ? '跳过中…' : '跳过此阶段'}
            </button>
          ) : null}
          {canRetry ? (
            <button
              type="button"
              className="btn sm pri"
              data-testid={`mission-stage-retry-${stage.id}`}
              disabled={!ready || busyAction !== null}
              onClick={() => onRetryStage(stage.id)}
            >
              {busyAction === `resume:${stage.id}` ? '重试中…' : '重试此阶段'}
            </button>
          ) : null}
        </div>
      ) : null}
    </aside>
  )
}
