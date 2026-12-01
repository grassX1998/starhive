import type {
  ChatEngine,
  ChatPlanSource,
  ChatPlanState,
  ChatTodoState,
  ChatTurnState,
  ChatUsageState,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { CHAT_MODE_LABELS, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import type { ChatApprovalState, ChatToolItem } from '../../state/chatStore'
import { SessionStatusIcon, sessionStatusDetail, sessionStatusOf } from '../chat/SessionStatusIcon'
import {
  effectiveToolDurationMs,
  formatCompactDurationMs,
  groupSubagentsByChildRef,
  subagentDisplayTitle,
  type SubagentActivityStats,
} from '../chat/toolKind'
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
  planState?: ChatPlanState
  latestPlan?: AgentPlanSummary
  planArtifacts?: readonly AgentPlanArtifact[]
  subagents: readonly ChatToolItem[]
  /** 按父 toolId 汇总的子代理嵌套工具步数与当前动作。 */
  subagentStats?: Readonly<Record<string, SubagentActivityStats>>
  bgTasks: readonly ChatToolItem[]
  runningSubagents: number
  runningBgTasks: number
  /** 当前会话是否支持手动停止运行中的后台任务 / 子 Agent。 */
  canStopTask?: boolean
  /** 正在停止中的 toolId 集合。 */
  stoppingToolIds?: readonly string[]
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}k`
  return String(n)
}

const EXPLICIT_STEP_NUMBER_RE =
  /^(?:\d+(?:\.\d+)*[.．、:：)）]|\d+(?:\.\d+)+\s+|[(（](?:\d+|[一二三四五六七八九十]+)[)）]|[一二三四五六七八九十]+[、.．:：)）]|第\s*(?:\d+|[一二三四五六七八九十百]+)\s*[步阶段章节部分条项]|(?:步骤|阶段|任务|里程碑)\s*(?:\d+|[一二三四五六七八九十]+))/
const EXPLICIT_STEP_EN_RE =
  /^(?:step|phase|stage|task|milestone|part)\s*\d+(?:[\s.:：\-—–)）]|$)/i
const EXPLICIT_STEP_ROMAN_RE = /^[IVX]+[.．、)）]\s*/

/** 判断计划步骤标题本身是否已带显式序数/章节编号，避免与 `<ol>` 默认序号叠加出现两列序数。 */
export function hasExplicitStepNumber(step: string): boolean {
  const trimmed = step.trim()
  return (
    EXPLICIT_STEP_NUMBER_RE.test(trimmed) ||
    EXPLICIT_STEP_EN_RE.test(trimmed) ||
    EXPLICIT_STEP_ROMAN_RE.test(trimmed)
  )
}

export interface AgentInspectorPanelProps {
  snapshot: AgentRuntimeSnapshot | null
  onOpenChildSession?: (childRef: string, title: string) => void
  onFocusTool?: (toolId: string) => void
  onStopTask?: (toolId: string, childRef?: string) => void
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
  onStopTask,
  onOpenFile,
}: AgentInspectorPanelProps): ReactNode {
  const [showAllSubagents, setShowAllSubagents] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  const hasTimedActive =
    snapshot !== null &&
    (snapshot.subagents.some(
      item => (item.status === 'running' || item.status === 'started') && item.startedAt !== undefined,
    ) ||
      snapshot.bgTasks.some(
        item => (item.status === 'running' || item.status === 'started') && item.startedAt !== undefined,
      ))

  useEffect(() => {
    if (!hasTimedActive) return
    const timer = setInterval(() => setNowMs(Date.now()), 1_000)
    return () => clearInterval(timer)
  }, [hasTimedActive])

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

  const planTasks = snapshot.planState?.tasks ?? []
  const liveTodoItems = snapshot.todo?.items ?? []
  const inferredStepItems = snapshot.latestPlan?.stepItems ?? []
  const progressSource: 'tasksFile' | 'liveTodo' | 'inferred' | 'none' =
    planTasks.length > 0
      ? 'tasksFile'
      : liveTodoItems.length > 0
        ? 'liveTodo'
        : inferredStepItems.length > 0
          ? 'inferred'
          : 'none'
  const todoItems =
    progressSource === 'tasksFile'
      ? planTasks
      : progressSource === 'liveTodo'
        ? liveTodoItems
        : progressSource === 'inferred'
          ? inferredStepItems
          : []
  const tasksFilePath = progressSource === 'tasksFile' ? snapshot.planState?.tasksFilePath : undefined
  const todoDone = todoItems.filter(item => item.status === 'completed').length
  const todoPercent = todoItems.length > 0 ? Math.round((todoDone / todoItems.length) * 100) : 0
  const activeStepIndex = todoItems.findIndex(item => item.status === 'in_progress')
  const activeStep = activeStepIndex >= 0 ? todoItems[activeStepIndex] : undefined
  const pendingPlan = snapshot.pendingApprovals.find(item => item.request.kind === 'plan')

  interface MergedPlanDoc {
    path: string
    name: string
    title?: string
    summary?: string
    source?: ChatPlanSource
    awaitingFeedback: boolean
    toolId?: string
    steps?: readonly string[]
  }
  const artifactByPath = new Map<string, AgentPlanArtifact>()
  for (const artifact of snapshot.planArtifacts ?? []) {
    artifactByPath.set(artifact.path, artifact)
  }
  const mergedDocs: MergedPlanDoc[] = []
  const seenDocPaths = new Set<string>()
  for (const doc of snapshot.planState?.docs ?? []) {
    seenDocPaths.add(doc.path)
    const matched = artifactByPath.get(doc.path)
    mergedDocs.push({
      path: doc.path,
      name: doc.name,
      ...(doc.title !== undefined ? { title: doc.title } : {}),
      ...(matched?.summary !== undefined ? { summary: matched.summary } : {}),
      source: doc.source,
      awaitingFeedback: matched?.awaitingFeedback === true,
      ...(matched?.toolId !== undefined ? { toolId: matched.toolId } : {}),
      ...(doc.steps !== undefined && doc.steps.length > 0 ? { steps: doc.steps } : {}),
    })
  }
  for (const artifact of snapshot.planArtifacts ?? []) {
    if (seenDocPaths.has(artifact.path)) continue
    seenDocPaths.add(artifact.path)
    mergedDocs.push({
      path: artifact.path,
      name: artifact.name,
      ...(artifact.summary !== undefined ? { summary: artifact.summary } : {}),
      awaitingFeedback: artifact.awaitingFeedback,
      toolId: artifact.toolId,
    })
  }

  const primaryDocWithSteps = mergedDocs.find(
    doc =>
      doc.name.toLowerCase() !== 'task.md' &&
      doc.name.toLowerCase() !== 'tasks.md' &&
      doc.steps !== undefined &&
      doc.steps.length > 0,
  )
  const materializedPlanDoc = (snapshot.planState?.docs ?? []).find(
    doc => doc.name.toLowerCase() !== 'task.md' && doc.name.toLowerCase() !== 'tasks.md',
  )
  const latestPlanBase =
    snapshot.latestPlan ??
    (primaryDocWithSteps !== undefined
      ? {
          toolId: primaryDocWithSteps.toolId ?? '',
          title: primaryDocWithSteps.title ?? primaryDocWithSteps.name,
          steps: [...(primaryDocWithSteps.steps ?? [])],
          status: 'succeeded' as const,
          filePath: primaryDocWithSteps.path,
        }
      : undefined)
  const latestPlan =
    latestPlanBase === undefined
      ? undefined
      : {
          ...latestPlanBase,
          ...(latestPlanBase.filePath === undefined && materializedPlanDoc !== undefined
            ? { filePath: materializedPlanDoc.path }
            : {}),
        }
  const progressFilePath =
    tasksFilePath ?? (progressSource === 'inferred' ? latestPlan?.filePath : materializedPlanDoc?.path)
  const progressHeading =
    progressSource === 'tasksFile' && tasksFilePath !== undefined
      ? `执行清单 · ${tasksFilePath.split('/').pop()}`
      : progressSource === 'liveTodo'
        ? '实时执行步骤'
        : progressSource === 'inferred'
          ? '计划进度 · 自动追踪'
          : undefined

  const planBadge =
    todoItems.length > 0
      ? `${todoDone} / ${todoItems.length}`
      : mergedDocs.length > 0
        ? `${mergedDocs.length} 份文档`
        : latestPlan !== undefined && latestPlan.steps.length > 0
          ? `${latestPlan.steps.length} 步`
          : undefined
  const hasAnyPlan =
    todoItems.length > 0 ||
    pendingPlan !== undefined ||
    latestPlan !== undefined ||
    mergedDocs.length > 0

  const groupedSubagents = groupSubagentsByChildRef(snapshot.subagents)
  const runningSub = groupedSubagents.filter(
    entry => entry.item.status === 'running' || entry.item.status === 'started',
  )
  const finishedSub = groupedSubagents.filter(
    entry => entry.item.status !== 'running' && entry.item.status !== 'started',
  )
  const visibleFinishedSub = showAllSubagents
    ? [...finishedSub].reverse()
    : finishedSub.slice(-6).reverse()
  const hiddenFinishedSubCount = Math.max(0, finishedSub.length - visibleFinishedSub.length)
  const orderedSubagents = [...runningSub, ...visibleFinishedSub]
  const missingRunningSub = Math.max(0, snapshot.runningSubagents - runningSub.length)
  const totalRunningSub = runningSub.length + missingRunningSub

  const canStopTask = snapshot.canStopTask === true && onStopTask !== undefined
  const stoppingSet = new Set(snapshot.stoppingToolIds ?? [])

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
            {progressHeading !== undefined ? (
              <div className="ai-tasks-head">
                <span className="ai-subh" title={progressFilePath ?? latestPlan?.title}>
                  {progressHeading}
                </span>
                {progressFilePath !== undefined && onOpenFile !== undefined ? (
                  <button
                    type="button"
                    className="ai-act"
                    onClick={() => onOpenFile(progressFilePath)}
                  >
                    打开
                  </button>
                ) : null}
                {progressSource === 'inferred' &&
                latestPlan !== undefined &&
                latestPlan.toolId.length > 0 &&
                onFocusTool !== undefined ? (
                  <button
                    type="button"
                    className="ai-act"
                    onClick={() => onFocusTool(latestPlan.toolId)}
                  >
                    定位
                  </button>
                ) : null}
              </div>
            ) : null}
            {activeStep !== undefined ? (
              <div className="ai-banner running" title={activeStep.text}>
                <span className="lbl">
                  当前第 {activeStepIndex + 1}/{todoItems.length} 步 · {activeStep.text}
                </span>
              </div>
            ) : null}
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
              {latestPlan.toolId.length > 0 && onFocusTool !== undefined ? (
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
              <ol
                className={
                  latestPlan.steps.some(hasExplicitStepNumber)
                    ? 'ai-plan-steps plain'
                    : 'ai-plan-steps'
                }
              >
                {latestPlan.steps.map((step, idx) => (
                  <li key={`${idx}-${step}`}>{step}</li>
                ))}
              </ol>
            ) : null}
          </div>
        ) : null}
        {mergedDocs.length > 0 ? (
          <>
            {todoItems.length > 0 || latestPlan !== undefined ? (
              <div className="ai-subh">计划 / 设计文档</div>
            ) : null}
            <div className="ai-list">
              {mergedDocs.map(doc => {
                const displayTitle = doc.title ?? doc.name
                const subline =
                  doc.summary ?? (doc.title !== undefined && doc.title !== doc.name ? doc.name : undefined)
                return (
                  <div key={doc.path} className="ai-item">
                    <Icon name="file" />
                    <div className="ai-item-body">
                      <div className="ai-item-title" title={doc.path}>
                        {displayTitle}
                        {doc.source === 'native' ? (
                          <span className="ai-badge native">原生</span>
                        ) : doc.source === 'shared' ? (
                          <span className="ai-badge shared">会话</span>
                        ) : null}
                        {doc.awaitingFeedback ? (
                          <span className="ai-badge warn">待确认</span>
                        ) : null}
                      </div>
                      {subline === undefined ? null : (
                        <div className="ai-item-meta" title={subline}>
                          {subline}
                        </div>
                      )}
                    </div>
                    {onOpenFile !== undefined ? (
                      <button
                        type="button"
                        className="ai-act"
                        onClick={() => onOpenFile(doc.path)}
                      >
                        打开
                      </button>
                    ) : doc.toolId !== undefined && onFocusTool !== undefined ? (
                      <button
                        type="button"
                        className="ai-act"
                        onClick={() => onFocusTool(doc.toolId!)}
                      >
                        定位
                      </button>
                    ) : null}
                  </div>
                )
              })}
            </div>
          </>
        ) : null}
        {!hasAnyPlan ? <div className="muted small">当前对话暂无计划步骤</div> : null}
      </div>

      <div className="ai-card">
        <div className="ai-card-h">
          <span>子 AGENT</span>
          <span>
            {totalRunningSub > 0
              ? `${totalRunningSub} 运行中`
              : `${groupedSubagents.length} 条`}
          </span>
        </div>
        {orderedSubagents.length === 0 && missingRunningSub === 0 ? (
          <div className="muted small">暂无子 Agent 记录</div>
        ) : (
          <div className="ai-list">
            {orderedSubagents.map(entry => {
              const sub = entry.item
              const active = sub.status === 'running' || sub.status === 'started'
              const dur = formatCompactDurationMs(effectiveToolDurationMs(sub, nowMs))
              const display = subagentDisplayTitle(sub)
              let stepCount = 0
              let activeToolSummary: string | undefined
              let lastToolSummary: string | undefined
              for (const toolId of entry.toolIds) {
                const stat = snapshot.subagentStats?.[toolId]
                if (stat === undefined) continue
                stepCount += stat.stepCount
                if (stat.activeToolSummary !== undefined) activeToolSummary = stat.activeToolSummary
                if (stat.lastToolSummary !== undefined) lastToolSummary = stat.lastToolSummary
              }
              const activity = activeToolSummary ?? lastToolSummary
              const metaParts: string[] = [
                active ? '运行中' : sub.status === 'failed' ? '失败' : '已完成',
              ]
              if (dur !== '') metaParts.push(dur)
              if (stepCount > 0) metaParts.push(`${stepCount} 步`)
              if (entry.runs > 1) metaParts.push(`${entry.runs} 轮`)
              const errorSnippet =
                sub.status === 'failed' && sub.output !== undefined && sub.output.trim() !== ''
                  ? sub.output.trim().split('\n')[0]!.slice(0, 120)
                  : undefined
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
                  <div
                    className={`ai-item-body${onFocusTool !== undefined ? ' clickable' : ''}`}
                    onClick={onFocusTool !== undefined ? () => onFocusTool(sub.toolId) : undefined}
                  >
                    <div className="ai-item-title" title={display.fullTitle}>
                      {display.fullTitle}
                    </div>
                    <div className="ai-item-meta">{metaParts.join(' · ')}</div>
                    {active && activity !== undefined ? (
                      <div className="ai-item-sub" title={activity}>
                        {activity}
                      </div>
                    ) : errorSnippet !== undefined ? (
                      <div className="ai-item-sub err" title={errorSnippet}>
                        {errorSnippet}
                      </div>
                    ) : null}
                  </div>
                  <div className="ai-acts">
                    {sub.childRef !== undefined && onOpenChildSession !== undefined ? (
                      <button
                        type="button"
                        className="ai-act sub"
                        onClick={() => onOpenChildSession(sub.childRef!, display.fullTitle)}
                      >
                        查看
                      </button>
                    ) : onFocusTool !== undefined ? (
                      <button type="button" className="ai-act" onClick={() => onFocusTool(sub.toolId)}>
                        定位
                      </button>
                    ) : null}
                    {active && canStopTask ? (
                      <button
                        type="button"
                        className="ai-act stop"
                        disabled={stoppingSet.has(sub.toolId)}
                        onClick={() => onStopTask(sub.toolId, sub.childRef)}
                      >
                        {stoppingSet.has(sub.toolId) ? '停止中…' : '停止'}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
            {missingRunningSub > 0 ? (
              <div className="ai-item active">
                <span className="sst subrun" aria-hidden="true">
                  <span className="ring" />
                  <span className="core" />
                </span>
                <div className="ai-item-body">
                  <div className="ai-item-title">{missingRunningSub} 个子 Agent 正在后台运行</div>
                  <div className="ai-item-meta">等待同步详情…</div>
                </div>
              </div>
            ) : null}
            {hiddenFinishedSubCount > 0 || (showAllSubagents && finishedSub.length > 6) ? (
              <button
                type="button"
                className="ai-more"
                onClick={() => setShowAllSubagents(value => !value)}
              >
                {showAllSubagents ? '收起历史记录' : `展开其余 ${hiddenFinishedSubCount} 条`}
              </button>
            ) : null}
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
              const dur = formatCompactDurationMs(effectiveToolDurationMs(task, nowMs))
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
                  <div className="ai-acts">
                    {onFocusTool !== undefined ? (
                      <button type="button" className="ai-act" onClick={() => onFocusTool(task.toolId)}>
                        定位
                      </button>
                    ) : null}
                    {active && canStopTask ? (
                      <button
                        type="button"
                        className="ai-act stop"
                        disabled={stoppingSet.has(task.toolId)}
                        onClick={() => onStopTask(task.toolId, task.childRef)}
                      >
                        {stoppingSet.has(task.toolId) ? '停止中…' : '停止'}
                      </button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}
