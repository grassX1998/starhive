import type {
  ChatEngine,
  ChatTodoState,
  ChatTurnState,
  ChatUsageState,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_MODE_LABELS, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import type { ChatApprovalState, ChatToolItem } from '../../state/chatStore'
import { SessionStatusIcon, sessionStatusDetail, sessionStatusOf } from '../chat/SessionStatusIcon'
import type { AgentPlanArtifact, AgentPlanSummary } from './agentPlan'

export interface AgentRuntimeSnapshot {
  deviceId: string
  chatId: string
  engine: ChatEngine
  title: string
  turnState: ChatTurnState
  mode: string
  modelLabel?: string
  effortLabel?: string
  usage?: ChatUsageState
  contextLimit?: number
  pendingApprovals: readonly ChatApprovalState[]
  pendingQuestionsCount: number
  todo?: ChatTodoState
  latestPlan?: AgentPlanSummary
  planArtifacts?: readonly AgentPlanArtifact[]
  subagents: readonly ChatToolItem[]
  bgTasks: readonly ChatToolItem[]
  runningSubagents: number
  runningBgTasks: number
}

function formatDurationMs(durationMs?: number): string {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return ''
  const sec = Math.max(0, Math.round(durationMs / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  return `${min}m${sec % 60}s`
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

export interface AgentInspectorPanelProps {
  snapshot: AgentRuntimeSnapshot | null
  onOpenChildSession?: (childRef: string, title: string) => void
  onFocusTool?: (toolId: string) => void
  onOpenFile?: (path: string) => void
}

/**
 * 右侧工作区「Agent 状态」面板：
 * 集中展示当前活跃会话的 Processing 运行态、Plan / Todo 进度、子 Agent 与后台任务。
 */
export function AgentInspectorPanel({
  snapshot,
  onOpenChildSession,
  onFocusTool,
  onOpenFile,
}: AgentInspectorPanelProps): ReactNode {
  if (snapshot === null) {
    return (
      <div className="agent-insp empty">
        <Icon name="agent" />
        <p className="muted small">打开或新建一个对话后，这里会实时显示 Agent 状态、计划进度、子 Agent 与后台任务。</p>
      </div>
    )
  }

  const totalPending = snapshot.pendingApprovals.length + snapshot.pendingQuestionsCount
  const statusInput = {
    turnState: snapshot.turnState,
    pendingApprovals: totalPending,
    runningSubagents: snapshot.runningSubagents,
    runningBgTasks: snapshot.runningBgTasks,
  }
  const status = sessionStatusOf(statusInput)
  const statusLabel = sessionStatusDetail(statusInput)
  const modeLabel = CHAT_MODE_LABELS[snapshot.engine]?.[snapshot.mode] ?? snapshot.mode
  const usedTokens = snapshot.usage?.context?.usedTokens ?? snapshot.usage?.turn?.totalTokens
  const limitTokens = snapshot.usage?.context?.limitTokens ?? snapshot.contextLimit
  const contextText =
    usedTokens === undefined
      ? undefined
      : limitTokens !== undefined && limitTokens > 0
        ? `${formatTokens(usedTokens)} / ${formatTokens(limitTokens)} (${Math.min(100, Math.round((usedTokens / limitTokens) * 100))}%)`
        : `${formatTokens(usedTokens)} tokens`

  const todoItems = snapshot.todo?.items ?? []
  const todoDone = todoItems.filter(item => item.status === 'completed').length
  const todoPercent = todoItems.length > 0 ? Math.round((todoDone / todoItems.length) * 100) : 0
  const pendingPlan = snapshot.pendingApprovals.find(item => item.request.kind === 'plan')
  const latestPlan = snapshot.latestPlan
  const planArtifacts = snapshot.planArtifacts ?? []
  const planBadge =
    todoItems.length > 0
      ? `${todoDone} / ${todoItems.length}`
      : planArtifacts.length > 0
        ? `${planArtifacts.length} 份文档`
        : latestPlan !== undefined && latestPlan.steps.length > 0
          ? `${latestPlan.steps.length} 步`
          : undefined
  const hasAnyPlan =
    todoItems.length > 0 ||
    pendingPlan !== undefined ||
    latestPlan !== undefined ||
    planArtifacts.length > 0

  const runningSub = snapshot.subagents.filter(
    item => item.status === 'running' || item.status === 'started',
  )
  const finishedSub = snapshot.subagents.filter(
    item => item.status !== 'running' && item.status !== 'started',
  )
  const orderedSubagents = [...runningSub, ...finishedSub.slice(-6).reverse()]

  const runningBg = snapshot.bgTasks.filter(
    item => item.status === 'running' || item.status === 'started',
  )
  const finishedBg = snapshot.bgTasks.filter(
    item => item.status !== 'running' && item.status !== 'started',
  )
  const orderedBg = [...runningBg, ...finishedBg.slice(-6).reverse()]

  return (
    <div className="agent-insp" aria-label="Agent 运行状态">
      <div className="ai-card">
        <div className="ai-card-h">
          <span>PROCESSING 状态</span>
          <span className={`ai-state ${status}`}>{KIND_LABEL[snapshot.engine]}</span>
        </div>
        <div className={`ai-banner ${status}`}>
          <SessionStatusIcon chat={statusInput} />
          <span className="lbl">{statusLabel}</span>
        </div>
        <div className="ai-kv">
          <span>对话</span>
          <b title={snapshot.title}>{snapshot.title}</b>
        </div>
        {snapshot.modelLabel === undefined ? null : (
          <div className="ai-kv">
            <span>模型</span>
            <b title={snapshot.modelLabel}>
              {snapshot.modelLabel}
              {snapshot.effortLabel === undefined ? '' : ` · ${snapshot.effortLabel}`}
            </b>
          </div>
        )}
        <div className="ai-kv">
          <span>模式</span>
          <b>{modeLabel}</b>
        </div>
        {contextText === undefined ? null : (
          <div className="ai-kv">
            <span>上下文</span>
            <b>{contextText}</b>
          </div>
        )}
      </div>

      <div className="ai-card">
        <div className="ai-card-h">
          <span>PLAN / 计划进度</span>
          {planBadge === undefined ? null : <span>{planBadge}</span>}
        </div>
        {pendingPlan === undefined ? null : (
          <div className="ai-plan-wait">
            <Icon name="alert" />
            <span>存在待审阅的计划提案，请在对话中确认</span>
          </div>
        )}
        {todoItems.length > 0 ? (
          <>
            <div className="ai-pbar" aria-hidden="true">
              <i style={{ width: `${todoPercent}%` }} />
            </div>
            <ul className="ai-todos">
              {todoItems.map((item, idx) => (
                <li key={item.id ?? `${idx}-${item.text}`} className={item.status}>
                  <span className="ai-todo-mark" aria-hidden="true">
                    {item.status === 'completed' ? '✓' : item.status === 'in_progress' ? '●' : '○'}
                  </span>
                  <span>{item.text}</span>
                </li>
              ))}
            </ul>
          </>
        ) : latestPlan !== undefined ? (
          <div className="ai-plan-box">
            <div className="ai-plan-head">
              <span className="ai-plan-title" title={latestPlan.title}>
                {latestPlan.title}
              </span>
              {latestPlan.filePath !== undefined && onOpenFile !== undefined ? (
                <button
                  type="button"
                  className="ai-act"
                  onClick={() => onOpenFile(latestPlan.filePath!)}
                >
                  打开
                </button>
              ) : null}
              {onFocusTool !== undefined ? (
                <button
                  type="button"
                  className="ai-act"
                  onClick={() => onFocusTool(latestPlan.toolId)}
                >
                  定位
                </button>
              ) : null}
            </div>
            {latestPlan.steps.length > 0 ? (
              <ol className="ai-plan-steps">
                {latestPlan.steps.map((step, idx) => (
                  <li key={`${idx}-${step}`}>{step}</li>
                ))}
              </ol>
            ) : null}
          </div>
        ) : null}
        {planArtifacts.length > 0 ? (
          <>
            {todoItems.length > 0 || latestPlan !== undefined ? (
              <div className="ai-subh">计划 / 设计文档</div>
            ) : null}
            <div className="ai-list">
              {planArtifacts.map(artifact => (
                <div key={artifact.path} className="ai-item">
                  <Icon name="file" />
                  <div className="ai-item-body">
                    <div className="ai-item-title" title={artifact.path}>
                      {artifact.name}
                      {artifact.awaitingFeedback ? (
                        <span className="ai-badge warn">待确认</span>
                      ) : null}
                    </div>
                    {artifact.summary === undefined ? null : (
                      <div className="ai-item-meta" title={artifact.summary}>
                        {artifact.summary}
                      </div>
                    )}
                  </div>
                  {onOpenFile !== undefined ? (
                    <button
                      type="button"
                      className="ai-act"
                      onClick={() => onOpenFile(artifact.path)}
                    >
                      打开
                    </button>
                  ) : onFocusTool !== undefined ? (
                    <button
                      type="button"
                      className="ai-act"
                      onClick={() => onFocusTool(artifact.toolId)}
                    >
                      定位
                    </button>
                  ) : null}
                </div>
              ))}
            </div>
          </>
        ) : null}
        {!hasAnyPlan ? <div className="muted small">当前对话暂无计划步骤</div> : null}
      </div>

      <div className="ai-card">
        <div className="ai-card-h">
          <span>子 AGENT</span>
          <span>
            {runningSub.length > 0 ? `${runningSub.length} 运行中` : `${snapshot.subagents.length} 条`}
          </span>
        </div>
        {orderedSubagents.length === 0 ? (
          <div className="muted small">暂无子 Agent 记录</div>
        ) : (
          <div className="ai-list">
            {orderedSubagents.map(sub => {
              const active = sub.status === 'running' || sub.status === 'started'
              const dur = formatDurationMs(sub.durationMs)
              return (
                <div key={sub.id} className={`ai-item${active ? ' active' : ''}`}>
                  {active ? (
                    <span className="sst subrun" aria-hidden="true">
                      <span className="ring" />
                      <span className="core" />
                    </span>
                  ) : sub.status === 'failed' ? (
                    <Icon name="alert" className="err" />
                  ) : (
                    <Icon name="check" className="ok" />
                  )}
                  <div className="ai-item-body">
                    <div className="ai-item-title" title={sub.summary}>
                      {sub.summary}
                    </div>
                    <div className="ai-item-meta">
                      {active ? '运行中' : sub.status === 'failed' ? '失败' : '已完成'}
                      {active || dur === '' ? '' : ` · ${dur}`}
                    </div>
                  </div>
                  {sub.childRef !== undefined && onOpenChildSession !== undefined ? (
                    <button
                      type="button"
                      className="ai-act sub"
                      onClick={() => onOpenChildSession(sub.childRef!, sub.summary)}
                    >
                      查看
                    </button>
                  ) : onFocusTool !== undefined ? (
                    <button type="button" className="ai-act" onClick={() => onFocusTool(sub.toolId)}>
                      定位
                    </button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>

      <div className="ai-card">
        <div className="ai-card-h">
          <span>后台任务</span>
          <span>
            {runningBg.length > 0 ? `${runningBg.length} 运行中` : `${snapshot.bgTasks.length} 条`}
          </span>
        </div>
        {orderedBg.length === 0 ? (
          <div className="muted small">暂无后台任务</div>
        ) : (
          <div className="ai-list">
            {orderedBg.map(task => {
              const active = task.status === 'running' || task.status === 'started'
              const dur = formatDurationMs(task.durationMs)
              return (
                <div key={task.id} className={`ai-item${active ? ' active' : ''}`}>
                  {active ? (
                    <span className="sst run" aria-hidden="true">
                      <span className="ring" />
                    </span>
                  ) : task.status === 'failed' ? (
                    <Icon name="alert" className="err" />
                  ) : (
                    <Icon name="check" className="ok" />
                  )}
                  <div className="ai-item-body">
                    <div className="ai-item-title" title={task.summary}>
                      {task.summary}
                    </div>
                    <div className="ai-item-meta">
                      {active ? '运行中' : task.status === 'failed' ? '失败' : '已完成'}
                      {dur === '' ? '' : ` · ${dur}`}
                    </div>
                  </div>
                  {onFocusTool !== undefined ? (
                    <button type="button" className="ai-act" onClick={() => onFocusTool(task.toolId)}>
                      定位
                    </button>
                  ) : null}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
