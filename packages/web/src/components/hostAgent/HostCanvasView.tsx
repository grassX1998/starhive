import {
  MAX_HOST_MEMORY_CHARS,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type EngineName,
  type HostAgentPendingDecision,
  type HostAgentScope,
  type HostAgentTaskDigest,
  type HostProposal,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { KIND_LABEL } from '../../copy'
import { MarkdownView } from '../chat/MarkdownView'
import { CronPanel } from './CronPanel'
import { decisionKeyOf } from './DecisionDeck'
import styles from './HostWorkspace.module.css'

export type HostCanvasTabId =
  | 'overview'
  | 'memory'
  | 'crons'
  | `proposal:${string}`
  | `task:${string}`

export interface HostCanvasViewProps {
  projectName: string
  scope: HostAgentScope
  activeTab: HostCanvasTabId
  openTabs: readonly HostCanvasTabId[]
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  proposals: readonly HostProposal[]
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  memoryDraft: string
  disabled: boolean
  onSelectTab: (tab: HostCanvasTabId) => void
  onCloseTab: (tab: HostCanvasTabId) => void
  onOpenGovernance: () => void
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onFocusDecision: (decisionKey: string) => void
  onEnterTask: (chatId: string, projectPath: string) => void
  onApproveProposal: (
    proposalId: string,
    opts: { userNote?: string; engine?: EngineName },
  ) => Promise<void>
  onRejectProposal: (
    proposalId: string,
    opts: { reason?: string; dismissPermanently: boolean },
  ) => Promise<void>
  onMemoryChange: (next: string) => void
  onSaveMemory: () => Promise<void>
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
}

const ENGINES: readonly EngineName[] = ['claude', 'codex', 'opencode', 'agy']

function tabLabelOf(
  tab: HostCanvasTabId,
  tasks: readonly HostAgentTaskDigest[],
  proposals: readonly HostProposal[],
): string {
  if (tab === 'overview') return '项目态势总览'
  if (tab === 'memory') return 'memory.md'
  if (tab === 'crons') return '自动化巡检配置'
  if (tab.startsWith('proposal:')) {
    const id = tab.slice('proposal:'.length)
    const p = proposals.find(item => item.id === id)
    return p ? `提案 · ${p.title.slice(0, 18)}${p.title.length > 18 ? '…' : ''}` : '提案审阅'
  }
  const chatId = tab.slice('task:'.length)
  const t = tasks.find(item => item.chatId === chatId)
  return t ? `进展 · ${t.title.slice(0, 18)}${t.title.length > 18 ? '…' : ''}` : '任务进展'
}

export function HostCanvasView(props: HostCanvasViewProps): ReactNode {
  const [propNotes, setPropNotes] = useState<Record<string, string>>({})
  const [propEngines, setPropEngines] = useState<Record<string, EngineName>>({})
  const [busyId, setBusyId] = useState<string | null>(null)
  const [memoryMode, setMemoryMode] = useState<'edit' | 'preview' | 'split'>('split')

  const baseDir = props.scope.kind === 'project' ? props.scope.projectPath : undefined
  const mdProps = {
    ...(baseDir !== undefined ? { baseDir } : {}),
    ...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {}),
    ...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {}),
  }

  const pendingProposals = props.proposals.filter(p => p.status === 'pending')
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
                <span className={styles.pill}>{prop.category}</span>
                <span className={styles.pill}>级别：{prop.severity}</span>
              </div>
            </div>
            <span className={styles.cardHint}>Proposal-First</span>
          </div>

          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>问题摘要与诊断上下文</h4>
            <MarkdownView text={prop.summary} {...mdProps} />
            {prop.context.trim().length > 0 ? (
              <div className={styles.docDivider}>
                <MarkdownView text={prop.context} {...mdProps} />
              </div>
            ) : null}
          </div>

          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>建议修改方案</h4>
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
                        onClick={() => props.onOpenFile?.(file)}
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
      if (task === undefined) {
        return (
          <div className={styles.docShell}>
            <div className={styles.emptyCard}>该任务已归档或不在当前活跃列表中。</div>
          </div>
        )
      }
      const decision = props.decisions.find(d => d.chatId === task.chatId)
      return (
        <div className={styles.docShell} data-testid={`host-canvas-task-${task.chatId}`}>
          <div className={styles.docHead}>
            <div>
              <h2 className={styles.docTitle}>{task.title}</h2>
              <div className={styles.docSub}>
                <span className={styles.pill}>{KIND_LABEL[task.engine] ?? task.engine}</span>
                {task.branch ? <span className={styles.codeInline}>{task.branch}</span> : null}
                {task.prNumber !== undefined ? (
                  <span className={`${styles.pill} ${task.prState === 'merged' ? styles.pillOk : ''}`}>
                    PR #{task.prNumber} · {task.prState ?? 'open'}
                  </span>
                ) : null}
                {task.ciState ? <span className={styles.pill}>CI: {task.ciState}</span> : null}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 6 }}>
              {decision !== undefined ? (
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnWarn}`}
                  onClick={() => props.onFocusDecision(decisionKeyOf(decision))}
                >
                  左侧去拍板
                </button>
              ) : null}
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPri}`}
                onClick={() => props.onEnterTask(task.chatId, task.projectPath)}
              >
                进入任务会话 ↗
              </button>
            </div>
          </div>

          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>运行与交付态势（只读预览 · 不切离 Host Agent）</h4>
            <p className={styles.docText}>
              当前轮次状态：{task.turnState}
              {task.deliveryPhase ? ` · 交付阶段：${task.deliveryPhase}` : ''}
            </p>
            {task.blockedSummary ? (
              <div className={styles.blockedBox} style={{ marginTop: 8 }}>
                {task.blockedKind === 'approval' ? '等待审批：' : '等待提问作答：'}
                {task.blockedSummary}
              </div>
            ) : null}
          </div>
        </div>
      )
    }

    if (props.activeTab === 'memory') {
      return (
        <div
          className={`${styles.docShell} ${memoryMode === 'split' ? styles.docShellWide : ''}`}
          data-testid="host-canvas-memory"
        >
          <div className={styles.docHead}>
            <div>
              <h2 className={styles.docTitle}>长期记忆 · memory.md</h2>
              <div className={styles.docSub}>
                <span>
                  此项目 Host Agent 每轮对话都会作为高命中缓存前缀加载，支持 Markdown 记录架构约束与协作偏好。
                </span>
              </div>
            </div>
            <div className={styles.memHeadActions}>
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
                onClick={() => void props.onSaveMemory()}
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
                value={props.memoryDraft}
                disabled={props.disabled}
                onChange={e => props.onMemoryChange(e.target.value)}
                placeholder="使用 Markdown 记录你的协作偏好、代码规范红线或项目架构约定，Host Agent 每轮对话都会参考。"
              />
            ) : null}
            {memoryMode !== 'edit' ? (
              <div className={styles.memMdPane} data-testid="host-memory-md-preview">
                {props.memoryDraft.trim().length > 0 ? (
                  <MarkdownView text={props.memoryDraft} {...mdProps} />
                ) : (
                  <span className={styles.cardHint}>暂无内容，切换到编辑或分屏模式输入 Markdown 即可实时预览。</span>
                )}
              </div>
            ) : null}
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between' }} className={styles.cardHint}>
            <span>
              字符上限：{props.memoryDraft.length} / {MAX_HOST_MEMORY_CHARS}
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
                <span>管理定时与事件触发的只读调研任务，结果以 Proposal 沉淀等待你确认</span>
              </div>
            </div>
          </div>
          <CronPanel
            scope={props.scope}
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

    // 默认项目态势总览
    return (
      <div className={styles.docShell} data-testid="host-canvas-overview">
        <div className={styles.docHead}>
          <div>
            <h2 className={styles.docTitle}>{props.projectName} · 项目态势总览</h2>
            <div className={styles.docSub}>
              <span>一屏掌握并行子任务、待拍板阻塞与自动化巡检提案</span>
            </div>
          </div>
        </div>

        <div className={styles.overviewGrid}>
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>待拍板阻塞</h4>
            <div
              className={`${styles.overviewBig} ${props.decisions.length > 0 ? styles.kpiWarn : ''}`}
            >
              {props.decisions.length}
            </div>
            <div className={styles.cardHint} style={{ marginTop: 4 }}>
              可在左侧待拍板工作台直接批复
            </div>
          </div>
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>待审自动化提案</h4>
            <div className={styles.overviewBig}>{pendingProposals.length}</div>
            <div className={styles.cardHint} style={{ marginTop: 4 }}>
              点击左侧提案可在此展开完整方案
            </div>
          </div>
          <div className={styles.docSec}>
            <h4 className={styles.docSecTitle}>启用中的巡检</h4>
            <div className={`${styles.overviewBig} ${enabledCrons > 0 ? styles.kpiOk : ''}`}>
              {enabledCrons}
            </div>
            <div className={styles.cardHint} style={{ marginTop: 4 }}>
              夜间调研诊断，提案先行
            </div>
          </div>
        </div>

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
              编辑长期记忆 memory.md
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
      <div className={styles.tabsBar} role="tablist" aria-label="Host 控制面视图标签">
        {props.openTabs.map(tab => (
          <div key={tab} style={{ display: 'inline-flex', alignItems: 'stretch' }}>
            <button
              type="button"
              role="tab"
              aria-selected={props.activeTab === tab}
              className={`${styles.cTab} ${props.activeTab === tab ? styles.cTabOn : ''}`}
              onClick={() => props.onSelectTab(tab)}
            >
              <span>{tabLabelOf(tab, props.tasks, props.proposals)}</span>
              {tab !== 'overview' ? (
                <span
                  aria-label="关闭标签"
                  style={{ opacity: 0.6, marginLeft: 2 }}
                  onClick={e => {
                    e.stopPropagation()
                    props.onCloseTab(tab)
                  }}
                >
                  ×
                </span>
              ) : null}
            </button>
          </div>
        ))}
      </div>
      <div className={styles.canvasBody}>{renderContent()}</div>
    </main>
  )
}
