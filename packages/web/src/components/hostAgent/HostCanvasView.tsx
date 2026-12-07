import {
  MAX_HOST_MEMORY_CHARS,
  type ChatApprovalDecision,
  type ChatSummary,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type EngineName,
  type HostAgentPendingDecision,
  type HostAgentProjectOverview,
  type HostAgentReplyContext,
  type HostAgentScope,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
  type HostProposal,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { basename, KIND_LABEL } from '../../copy'
import { MarkdownView } from '../chat/MarkdownView'
import { CronPanel } from './CronPanel'
import { decisionKeyOf } from './DecisionDeck'
import { HostCanvasTaskPreview } from './HostCanvasTaskPreview'
import styles from './HostWorkspace.module.css'

export type HostCanvasTabId =
  | 'overview'
  | 'memory'
  | 'crons'
  | `proposal:${string}`
  | `task:${string}`

export interface HostCanvasViewProps {
  projectName: string
  deviceId: string
  deviceHome?: string
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceChats?: readonly ChatSummary[]
  scope: HostAgentScope
  managedProjects?: readonly string[]
  projectOverviews?: readonly HostAgentProjectOverview[]
  focusedProjectPath?: string | null
  onSelectProjectFilter?: (projectPath: string | null) => void
  activeTab: HostCanvasTabId
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations?: readonly HostAgentTaskConfirmation[]
  proposals: readonly HostProposal[]
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  memoryDraft: string
  projectMemories?: Readonly<Record<string, string>>
  initialMemoryProject?: string | null
  disabled: boolean
  onSelectTab: (tab: HostCanvasTabId) => void
  onOpenGovernance: () => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onFocusDecision: (decisionKey: string) => void
  onAnswerApproval?: (
    chatId: string,
    requestId: string,
    decision: ChatApprovalDecision,
    message?: string,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onAnswerQuestion?: (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onCancelQuestion?: (
    chatId: string,
    requestId: string,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onToast?: (message: string) => void
  onApproveProposal: (
    proposalId: string,
    opts: { userNote?: string; engine?: EngineName },
  ) => Promise<void>
  onRejectProposal: (
    proposalId: string,
    opts: { reason?: string; dismissPermanently: boolean },
  ) => Promise<void>
  onMemoryChange: (next: string, projectPath?: string) => void
  onSaveMemory: (projectPath?: string) => Promise<void>
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
}

const ENGINES: readonly EngineName[] = ['claude', 'codex', 'opencode', 'agy']

function viewTitleOf(
  tab: HostCanvasTabId,
  tasks: readonly HostAgentTaskDigest[],
  proposals: readonly HostProposal[],
): string {
  if (tab === 'overview') return '态势总览'
  if (tab === 'memory') return '长期记忆 · memory.md'
  if (tab === 'crons') return '自动化巡检配置'
  if (tab.startsWith('proposal:')) {
    const id = tab.slice('proposal:'.length)
    const p = proposals.find(item => item.id === id)
    return p ? `提案审阅 · ${p.title}` : '提案审阅'
  }
  const chatId = tab.slice('task:'.length)
  const t = tasks.find(item => item.chatId === chatId)
  return t ? `任务进展 · ${t.title}` : '任务进展预览'
}

/**
 * 单预览主画布视图（不堆叠多任务 Tab）：
 * - 在「态势总览」与「当前选中详情预览（任务进展 / 提案审阅 / 分层 memory.md / 巡检配置）」间清爽切换；
 * - 点击任意任务直接替换当前预览内容，顶部提供一键返回「态势总览」。
 */
export function HostCanvasView(props: HostCanvasViewProps): ReactNode {
  const [propNotes, setPropNotes] = useState<Record<string, string>>({})
  const [propEngines, setPropEngines] = useState<Record<string, EngineName>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [memoryMode, setMemoryMode] = useState<'edit' | 'preview' | 'split'>('split')
  const [memoryScopeProj, setMemoryScopeProj] = useState<string>(props.initialMemoryProject ?? '')

  useEffect(() => {
    if (props.initialMemoryProject !== undefined) {
      setMemoryScopeProj(props.initialMemoryProject ?? '')
    }
  }, [props.initialMemoryProject])

  const pendingProposals = props.proposals.filter(p => p.status === 'pending')
  const pendingConfirmations = (props.confirmations ?? []).filter(c => c.state === 'pending')
  const enabledCrons = props.jobs.filter(j => j.enabled).length

  const renderContent = (): ReactNode => {
    if (props.activeTab.startsWith('proposal:')) {
      const id = props.activeTab.slice('proposal:'.length)
      const prop = props.proposals.find(p => p.id === id)
      if (prop === undefined) {
        return (
          <div className={styles.docShell}>
            <div className={styles.emptyCard}>该提案已不存在或已被处理。</div>
          </div>
        )
      }
      const propBaseDir = prop.scope.kind === 'project' ? prop.scope.projectPath : undefined
      const mdProps = {
        imageCacheScope: props.deviceId,
        ...(propBaseDir !== undefined ? { baseDir: propBaseDir } : {}),
        ...(props.onOpenFile !== undefined
          ? { onOpenFile: (path: string, line?: number) => props.onOpenFile?.(path, line, propBaseDir) }
          : {}),
        ...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {}),
      }
      const engine = propEngines[prop.id] ?? prop.suggestedEngine ?? 'claude'
      const busy = props.disabled || busyId === prop.id
      return (
        <div className={styles.docShell} data-testid={`host-canvas-proposal-${prop.id}`}>
          <div className={styles.docHead}>
            <div>
              <h2 className={styles.docTitle}>{prop.title}</h2>
              <div className={styles.docSub}>
                <span className={`${styles.pill} ${prop.status === 'pending' ? styles.pillWarn : styles.pillOk}`}>
                  {prop.status === 'pending' ? '待审提案' : prop.status}
                </span>
                <span className={styles.pill}>
                  {prop.scope.kind === 'project' ? basename(prop.scope.projectPath) : '设备全局'}
                </span>
                <span className={styles.pill}>{prop.severity}</span>
                <span className={styles.pill}>{prop.category}</span>
              </div>
            </div>
          </div>

          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>核心摘要</h4>
            <MarkdownView text={prop.summary} {...mdProps} />
          </div>

          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>背景与诊断上下文</h4>
            <MarkdownView text={prop.context} {...mdProps} />
          </div>

          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>拟定修改方案</h4>
            <MarkdownView text={prop.proposedPlan} {...mdProps} />
          </div>

          {prop.affectedFiles.length > 0 ? (
            <div className={styles.docSec}>
              <h4 className={styles.docSecTitle}>预计涉及文件（{prop.affectedFiles.length}）</h4>
              <ul className={styles.fileList}>
                {prop.affectedFiles.map(file => (
                  <li key={file}>
                    {props.onOpenFile !== undefined ? (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                        style={{ padding: 0, height: 'auto' }}
                        onClick={() => props.onOpenFile?.(file, undefined, propBaseDir)}
                      >
                        <span className={styles.codeInline}>{file}</span>
                      </button>
                    ) : (
                      <span className={styles.codeInline}>{file}</span>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {prop.verificationPlan ? (
            <div className={styles.docSec}>
              <h4 className={styles.docSecTitle}>验证计划</h4>
              <MarkdownView text={prop.verificationPlan} {...mdProps} />
            </div>
          ) : null}

          {prop.status === 'pending' ? (
            <div className={styles.actionDock}>
              <div style={{ fontSize: 12, fontWeight: 600 }}>拍板派发隔离 Worktree 任务</div>
              <div className={styles.actionRow}>
                <select
                  aria-label="选择执行引擎"
                  className={styles.selectSm}
                  value={engine}
                  disabled={busy}
                  onChange={e =>
                    setPropEngines(prev => ({ ...prev, [prop.id]: e.target.value as EngineName }))
                  }
                >
                  {ENGINES.map(eng => (
                    <option key={eng} value={eng}>
                      执行引擎：{KIND_LABEL[eng] ?? eng}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="补充约束或驳回原因"
                  className={styles.inputSm}
                  placeholder="可选：补充约束条件或驳回原因…"
                  value={propNotes[prop.id] ?? ''}
                  disabled={busy}
                  onChange={e => setPropNotes(prev => ({ ...prev, [prop.id]: e.target.value }))}
                />
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  disabled={busy}
                  onClick={async () => {
                    setBusyId(prop.id)
                    try {
                      const reason = propNotes[prop.id]?.trim()
                      await props.onRejectProposal(prop.id, {
                        dismissPermanently: true,
                        ...(reason ? { reason } : {}),
                      })
                    } finally {
                      setBusyId(null)
                    }
                  }}
                >
                  驳回并忽略
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPri}`}
                  disabled={busy}
                  onClick={async () => {
                    setBusyId(prop.id)
                    try {
                      const userNote = propNotes[prop.id]?.trim()
                      await props.onApproveProposal(prop.id, {
                        engine,
                        ...(userNote ? { userNote } : {}),
                      })
                    } finally {
                      setBusyId(null)
                    }
                  }}
                >
                  确认派发执行
                </button>
              </div>
            </div>
          ) : null}
        </div>
      )
    }

    if (props.activeTab.startsWith('task:')) {
      const chatId = props.activeTab.slice('task:'.length)
      const task = props.tasks.find(t => t.chatId === chatId)
      const liveSummary = props.deviceChats?.find(c => c.chatId === chatId)
      const taskDecisions = props.decisions.filter(d => d.chatId === chatId)
      const conf = (props.confirmations ?? []).find(
        c => c.taskRef.chatId === chatId && c.state !== 'resolved',
      )
      return (
        <HostCanvasTaskPreview
          deviceId={props.deviceId}
          {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
          connection={props.connection}
          connectionOpen={props.connectionOpen}
          deviceOnline={props.deviceOnline}
          task={task}
          {...(liveSummary !== undefined ? { liveSummary } : {})}
          decisions={taskDecisions}
          confirmation={conf}
          disabled={props.disabled}
          onFocusDecision={props.onFocusDecision}
          {...(props.onAnswerApproval !== undefined ? { onAnswerApproval: props.onAnswerApproval } : {})}
          {...(props.onAnswerQuestion !== undefined ? { onAnswerQuestion: props.onAnswerQuestion } : {})}
          {...(props.onCancelQuestion !== undefined ? { onCancelQuestion: props.onCancelQuestion } : {})}
          {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
          {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
          onEnterTask={props.onEnterTask}
          {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
          {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
          {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
        />
      )
    }

    if (props.activeTab === 'memory') {
      const isProjectMem = memoryScopeProj.trim().length > 0
      const normProjKey = memoryScopeProj.replace(/[\\/]+$/, '')
      const activeMemoryText = isProjectMem
        ? (props.projectMemories?.[normProjKey] ?? '')
        : props.memoryDraft
      const memBaseDir = isProjectMem ? normProjKey : undefined
      const mdProps = {
        ...(memBaseDir !== undefined ? { baseDir: memBaseDir } : {}),
        ...(props.onOpenFile !== undefined
          ? { onOpenFile: (path: string, line?: number) => props.onOpenFile?.(path, line, memBaseDir) }
          : {}),
        ...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {}),
      }
      const managedList = props.managedProjects ?? []
      return (
        <div
          className={`${styles.docShell} ${memoryMode === 'split' ? styles.docShellWide : ''}`}
          data-testid="host-canvas-memory"
        >
          <div className={styles.docHead}>
            <div>
              <h2 className={styles.docTitle}>
                长期记忆 · {isProjectMem ? `${basename(normProjKey)} 专属记忆` : '设备全局 memory.md'}
              </h2>
              <div className={styles.docSub}>
                <span>
                  {isProjectMem
                    ? '该项目专属记忆将在讨论本项目或执行项目巡检时与设备全局记忆叠加加载。'
                    : '设备全局记忆每轮对话作为高命中缓存前缀加载，支持 Markdown 记录跨项目规范与偏好。'}
                </span>
              </div>
            </div>
            <div className={styles.memHeadActions}>
              {managedList.length > 0 ? (
                <select
                  aria-label="选择记忆层级"
                  data-testid="host-memory-scope-select"
                  className={styles.selectSm}
                  value={memoryScopeProj}
                  onChange={e => setMemoryScopeProj(e.target.value)}
                >
                  <option value="">设备全局 memory.md</option>
                  {managedList.map(p => {
                    const norm = p.replace(/[\\/]+$/, '')
                    const configured = (props.projectMemories?.[norm] ?? '').trim().length > 0
                    return (
                      <option key={norm} value={norm}>
                        项目：{basename(norm)}{configured ? '（已配置）' : ''}
                      </option>
                    )
                  })}
                </select>
              ) : null}
              <div className={styles.seg} role="tablist" aria-label="memory.md 视图模式">
                {(
                  [
                    ['edit', '编辑'],
                    ['preview', '预览'],
                    ['split', '分屏'],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={memoryMode === mode}
                    className={`${styles.segBtn} ${memoryMode === mode ? styles.segBtnOn : ''}`}
                    onClick={() => setMemoryMode(mode)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPri}`}
                disabled={props.disabled}
                onClick={() => void props.onSaveMemory(isProjectMem ? normProjKey : undefined)}
              >
                保存记忆
              </button>
            </div>
          </div>

          <div className={memoryMode === 'split' ? styles.memSplit : undefined}>
            {memoryMode !== 'preview' ? (
              <textarea
                aria-label="编辑长期记忆"
                className={styles.memEditor}
                maxLength={MAX_HOST_MEMORY_CHARS}
                value={activeMemoryText}
                disabled={props.disabled}
                onChange={e =>
                  props.onMemoryChange(e.target.value, isProjectMem ? normProjKey : undefined)
                }
                placeholder="使用 Markdown 记录你的协作偏好、代码规范红线或项目架构约定，Host Agent 每轮对话都会参考。"
              />
            ) : null}
            {memoryMode !== 'edit' ? (
              <div className={styles.memMdPane} data-testid="host-memory-md-preview">
                {activeMemoryText.trim().length > 0 ? (
                  <MarkdownView text={activeMemoryText} {...mdProps} />
                ) : (
                  <span className={styles.cardHint}>暂无内容，切换到编辑或分屏模式输入 Markdown 即可实时预览。</span>
                )}
              </div>
            ) : null}
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between' }} className={styles.cardHint}>
            <span>
              字符上限：{activeMemoryText.length} / {MAX_HOST_MEMORY_CHARS}
            </span>
            <span>保存后立即生效，不中断任何运行中的子任务</span>
          </div>
        </div>
      )
    }

    if (props.activeTab === 'crons') {
      return (
        <div className={styles.docShell} data-testid="host-canvas-crons">
          <div className={styles.docHead}>
            <div>
              <h2 className={styles.docTitle}>自动化巡检配置 · {props.projectName}</h2>
              <div className={styles.docSub}>
                <span>统一管理本设备与所有托管项目的定时/事件触发只读调研任务，结果以 Proposal 沉淀待确认</span>
              </div>
            </div>
          </div>
          <CronPanel
            scope={props.scope}
            {...(props.managedProjects !== undefined ? { managedProjects: props.managedProjects } : {})}
            {...(props.focusedProjectPath !== undefined
              ? { focusedProjectPath: props.focusedProjectPath }
              : {})}
            jobs={props.jobs}
            recentRuns={props.recentRuns}
            disabled={props.disabled}
            onUpsert={props.onUpsertCron}
            onToggle={props.onToggleCron}
            onDelete={props.onDeleteCron}
            onRunNow={props.onRunCronNow}
          />
        </div>
      )
    }

    // 默认：设备态势总览
    const overviews = props.projectOverviews ?? []
    return (
      <div className={styles.docShell} data-testid="host-canvas-overview">
        <div className={styles.docHead}>
          <div>
            <h2 className={styles.docTitle}>{props.projectName} · 设备态势总览</h2>
            <div className={styles.docSub}>
              <span>一屏统筹本机全部托管项目、并行子任务、待确认回复与自动化巡检提案</span>
            </div>
          </div>
        </div>

        <div className={styles.overviewGrid}>
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>待确认 / 阻塞</h4>
            <div
              className={`${styles.overviewBig} ${props.decisions.length + pendingConfirmations.length > 0 ? styles.kpiWarn : ''}`}
            >
              {Math.max(props.decisions.length, pendingConfirmations.length)}
            </div>
            <div className={styles.overviewHint}>可在左侧锚点条或总控面板一键回复</div>
          </div>
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>待审自动化提案</h4>
            <div className={styles.overviewBig}>{pendingProposals.length}</div>
            <div className={styles.overviewHint}>点选提案可在此展开完整 Markdown 方案</div>
          </div>
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>启用中的巡检</h4>
            <div className={`${styles.overviewBig} ${enabledCrons > 0 ? styles.kpiOk : ''}`}>
              {enabledCrons}
            </div>
            <div className={styles.overviewHint}>覆盖本机与各托管项目，提案先行</div>
          </div>
        </div>

        {overviews.length > 0 ? (
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>托管项目健康矩阵（{overviews.length}）</h4>
            <div className={styles.overviewGrid}>
              {overviews.map(item => {
                const isFocused =
                  props.focusedProjectPath !== undefined &&
                  props.focusedProjectPath !== null &&
                  props.focusedProjectPath.replace(/[\\/]+$/, '') ===
                    item.projectPath.replace(/[\\/]+$/, '')
                return (
                  <button
                    key={item.projectPath}
                    type="button"
                    className={`${styles.kpi} ${isFocused ? styles.kpiOn : ''}`}
                    style={{ alignItems: 'flex-start', padding: '10px 12px', textAlign: 'left', minWidth: 0 }}
                    onClick={() =>
                      props.onSelectProjectFilter?.(isFocused ? null : item.projectPath)
                    }
                  >
                    <strong style={{ fontSize: 12.5, color: 'var(--text)', wordBreak: 'break-word' }}>
                      {basename(item.projectPath)}
                    </strong>
                    <span className={styles.overviewHint}>
                      任务 {item.activeTasks} · 待确认 {item.unconfirmedTasks ?? item.blockedDecisions} · 提案{' '}
                      {item.pendingProposals} · 巡检 {item.enabledCrons}
                    </span>
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>快捷入口</h4>
          <div className={styles.actionRow} style={{ marginTop: 6 }}>
            {pendingProposals[0] !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPri}`}
                onClick={() => props.onSelectTab(`proposal:${pendingProposals[0]!.id}`)}
              >
                审阅最新提案
              </button>
            ) : null}
            <button
              type="button"
              className={styles.btn}
              onClick={() => props.onSelectTab('memory')}
            >
              编辑分层长期记忆
            </button>
            <button
              type="button"
              className={styles.btn}
              onClick={() => {
                props.onOpenGovernance()
                props.onSelectTab('crons')
              }}
            >
              配置定时巡检与上下文压缩
            </button>
          </div>
        </div>
      </div>
    )
  }

  return (
    <main className={styles.canvas} data-testid="host-canvas-view">
      {props.activeTab !== 'overview' ? (
        <div className={styles.tabsBar} data-testid="host-canvas-nav-bar">
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
            data-testid="host-canvas-back-overview"
            onClick={() => props.onSelectTab('overview')}
          >
            ← 返回态势总览
          </button>
          <span
            style={{
              fontSize: 12,
              fontWeight: 600,
              color: 'var(--text)',
              marginLeft: 8,
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {viewTitleOf(props.activeTab, props.tasks, props.proposals)}
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
            style={{ marginLeft: 'auto' }}
            aria-label="关闭当前预览"
            onClick={() => props.onSelectTab('overview')}
          >
            ×
          </button>
        </div>
      ) : null}
      <div
        className={
          props.activeTab.startsWith('task:') &&
          props.tasks.some(t => t.chatId === props.activeTab.slice('task:'.length))
            ? styles.canvasBodyFlush
            : styles.canvasBody
        }
      >
        {renderContent()}
      </div>
    </main>
  )
}
