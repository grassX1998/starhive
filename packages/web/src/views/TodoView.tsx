/**
 * `web-todo` — the v3 single decision surface.
 *
 * Seven subject groups sit as peer chips (roadmap selected by default); inside
 * the selected group rows are segmented by decision state with `proposed`
 * first, and delivered facts form a final read-only segment that never enters
 * the Todo state machine.
 *
 * The roadmap group carries the real Scenario badge and a Flow association
 * badge (only when `flowRef` exists — currently nothing is linked). Scene/Flow
 * chips filter with same-dimension OR and cross-dimension AND, and "清除筛选"
 * resets both.
 *
 * Decisions go through `todo/decide`; an accepted Todo gets an explicit
 * dispatch form (`todo/dispatch`). INV-2: deciding on a Todo never touches the
 * Tasks already dispatched from it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi, TodoDecisionActionView } from '../api/client'
import type {
  AgentDefinitionView,
  AuditRecordView,
  DeviceView,
  ScenarioView,
  TaskView,
  TodoProposalView,
  TodoStatus,
  TodoSubjectKind,
} from '../api/types'

const SUBJECT_KINDS: readonly TodoSubjectKind[] = [
  'device',
  'agent',
  'scenario',
  'project',
  'roadmap',
  'review',
  'system',
]

const SUBJECT_LABELS: Readonly<Record<TodoSubjectKind, string>> = {
  device: 'device',
  agent: 'agent',
  scenario: 'scenario',
  project: 'project',
  roadmap: 'roadmap',
  review: 'review',
  system: 'system',
}

const STATUS_ORDER: readonly TodoStatus[] = [
  'proposed',
  'accepted',
  'deferred',
  'rejected',
  'dismissed',
]

const STATUS_LABELS: Readonly<Record<TodoStatus, string>> = {
  proposed: '待决策',
  accepted: '已接受',
  deferred: '已暂缓',
  rejected: '已拒绝',
  dismissed: '已忽略',
}

const TERMINAL_TASK = new Set(['succeeded', 'failed', 'cancelled'])

type FlowState = 'linked' | 'unlinked'

const FLOW_LABELS: Readonly<Record<FlowState, string>> = {
  unlinked: '未关联 Flow',
  linked: '已关联 Flow',
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value
}

function actionLabel(action: TodoDecisionActionView): string {
  switch (action) {
    case 'accept':
      return '接受'
    case 'reject':
      return '拒绝'
    case 'defer':
      return '暂缓'
    case 'dismiss':
      return '忽略'
  }
}

/** Seed order (`roadmap:2026-10-30:<n>`); non-seed rows keep list order. */
function seedOrder(todo: TodoProposalView): number {
  const last = todo.dedupKey.split(':').pop()
  const parsed = last === undefined ? Number.NaN : Number(last)
  return Number.isFinite(parsed) ? parsed : Number.MAX_SAFE_INTEGER
}

function sortRows(rows: readonly TodoProposalView[]): readonly TodoProposalView[] {
  return [...rows].sort((left, right) => {
    const bySeed = seedOrder(left) - seedOrder(right)
    if (bySeed !== 0) return bySeed
    return left.id.localeCompare(right.id)
  })
}

export interface TodoViewProps {
  readonly api: StarhiveApi
}

/** One Todo row: decisions, dispatch form and read-only task/audit facts. */
function TodoRow({
  api,
  todo,
  agents,
  devices,
  scenarioNames,
  revision,
  onChanged,
  onNotice,
  onError,
}: {
  api: StarhiveApi
  todo: TodoProposalView
  agents: readonly AgentDefinitionView[]
  devices: readonly DeviceView[]
  scenarioNames: ReadonlyMap<string, string>
  /** Parent refresh counter: re-reads Task facts after every list refresh. */
  revision: number
  onChanged: () => Promise<void>
  onNotice: (message: string) => void
  onError: (error: unknown) => void
}) {
  const [supplement, setSupplement] = useState(todo.promptSupplement ?? '')
  const [dispatchPrompt, setDispatchPrompt] = useState('')
  const [agentId, setAgentId] = useState(agents[0]?.id ?? '')
  const [deviceId, setDeviceId] = useState(agents[0]?.deviceId ?? '')
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [taskFacts, setTaskFacts] = useState<readonly TaskView[]>([])
  const [audits, setAudits] = useState<readonly AuditRecordView[]>([])
  const [taskAudits, setTaskAudits] = useState<Readonly<Record<string, readonly AuditRecordView[]>>>({})

  const taskIds = todo.dispatchedTaskIds
  const taskKey = taskIds.join(',')
  const delivered = todo.delivered === true

  useEffect(() => {
    if (taskIds.length === 0) {
      setTaskFacts([])
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const views = await Promise.all(taskIds.map((taskId) => api.tasksGet(taskId)))
        if (!cancelled) setTaskFacts(views.filter((view): view is TaskView => view !== null))
      } catch (error) {
        if (!cancelled) onError(error)
      }
    })()
    return () => {
      cancelled = true
    }
    // `taskKey` captures the id list; `revision` re-reads after a list refresh.
  }, [api, taskKey, revision, onError])

  const selectedAgent = agents.find((agent) => agent.id === agentId)

  const decide = useCallback(
    async (action: TodoDecisionActionView) => {
      setBusy(true)
      try {
        const trimmed = supplement.trim()
        const next = await api.todoDecide(
          todo.id,
          action,
          trimmed.length === 0 ? undefined : trimmed,
        )
        onNotice(`Todo ${shortId(next.id)} → ${STATUS_LABELS[next.status]}`)
        await onChanged()
      } catch (error) {
        onError(error)
      } finally {
        setBusy(false)
      }
    },
    [api, onChanged, onError, onNotice, supplement, todo.id],
  )

  const dispatch = useCallback(async () => {
    if (selectedAgent === undefined || deviceId.length === 0) return
    setBusy(true)
    try {
      const prompt = dispatchPrompt.trim()
      const result = await api.todoDispatch({
        todoId: todo.id,
        agentDefId: selectedAgent.id,
        deviceId,
        version: selectedAgent.version,
        ...(prompt.length === 0 ? {} : { prompt }),
      })
      onNotice(`已派发任务 ${shortId(result.task.task.taskId)}（${result.task.task.status}）`)
      setDispatchPrompt('')
      await onChanged()
    } catch (error) {
      onError(error)
    } finally {
      setBusy(false)
    }
  }, [api, deviceId, dispatchPrompt, onChanged, onError, onNotice, selectedAgent, todo.id])

  const toggleDetails = useCallback(async () => {
    if (expanded) {
      setExpanded(false)
      return
    }
    setExpanded(true)
    try {
      const [todoAudit, ...perTask] = await Promise.all([
        api.auditList({ subject: `todo:${todo.id}` }),
        ...taskIds.map((taskId) => api.auditList({ subject: `task:${taskId}` })),
      ])
      setAudits(todoAudit)
      setTaskAudits(
        Object.fromEntries(taskIds.map((taskId, index) => [taskId, perTask[index] ?? []])),
      )
    } catch (error) {
      onError(error)
    }
  }, [api, expanded, onError, taskIds, todo.id])

  const canAccept = !delivered && (todo.status === 'proposed' || todo.status === 'deferred')

  return (
    <li
      className="sh-todo-row"
      data-starhive-todo={todo.id}
      data-todo-status={todo.status}
      data-todo-subject-kind={todo.subjectKind}
      data-todo-delivered={delivered ? 'true' : undefined}
    >
      <div className="sh-todo-row-head">
        <h3>{todo.title}</h3>
        <span className="sh-badge">{todo.subject}</span>
      </div>

      {todo.subjectKind === 'roadmap' ? (
        <div className="sh-todo-badges" data-starhive-todo-badges>
          {todo.scenarioId === undefined ? null : (
            <span className="sh-badge" data-starhive-todo-scenario={todo.scenarioId}>
              场景 · {scenarioNames.get(todo.scenarioId) ?? todo.scenarioId}
            </span>
          )}
          {todo.flowRef === undefined ? (
            <small data-starhive-todo-flow="unlinked">未关联 Flow</small>
          ) : (
            <span className="sh-badge" data-starhive-todo-flow="linked">
              Flow · {todo.flowRef}
            </span>
          )}
        </div>
      ) : null}

      <p className="sh-todo-meta">
        {todo.subjectKind}:{shortId(todo.id)} · {todo.proposedAt}
        {todo.decidedAt === undefined ? '' : ` · decided ${todo.decidedAt} by ${todo.decidedBy ?? '-'}`}
      </p>
      {delivered ? (
        <p className="sh-todo-body" data-starhive-todo-delivered-note>
          只读交付事实；不是 TodoStatus，不伪造历史 Task ID 或 attempt。
        </p>
      ) : (
        <p className="sh-todo-body">{todo.body}</p>
      )}

      {delivered ? null : (
        <>
          {todo.promptSupplement === undefined ? null : (
            <p className="sh-todo-body">prompt 补充：{todo.promptSupplement}</p>
          )}

          <div className="sh-todo-actions">
            {canAccept ? (
              <button
                type="button"
                className="sh-button sh-button-primary"
                data-starhive-action="todo-accept"
                disabled={busy}
                onClick={() => void decide('accept')}
              >
                {actionLabel('accept')}
              </button>
            ) : null}
            {todo.status === 'proposed' ? (
              <>
                <button
                  type="button"
                  className="sh-button"
                  data-starhive-action="todo-reject"
                  disabled={busy}
                  onClick={() => void decide('reject')}
                >
                  {actionLabel('reject')}
                </button>
                <button
                  type="button"
                  className="sh-button"
                  data-starhive-action="todo-defer"
                  disabled={busy}
                  onClick={() => void decide('defer')}
                >
                  {actionLabel('defer')}
                </button>
              </>
            ) : null}
            {todo.status === 'proposed' || todo.status === 'accepted' ? (
              <button
                type="button"
                className="sh-button"
                data-starhive-action="todo-dismiss"
                disabled={busy}
                onClick={() => void decide('dismiss')}
              >
                {actionLabel('dismiss')}
              </button>
            ) : null}
          </div>

          {canAccept ? (
            <input
              className="sh-input sh-todo-supplement"
              data-starhive-todo-supplement
              value={supplement}
              onChange={(event) => setSupplement(event.target.value)}
              placeholder="接受时可附 prompt 补充（可选）"
              aria-label="prompt 补充"
            />
          ) : null}

          {todo.status === 'accepted' ? (
            <form
              className="sh-dispatch"
              data-starhive-todo-dispatch={todo.id}
              onSubmit={(event) => {
                event.preventDefault()
                void dispatch()
              }}
            >
              <label className="sh-field">
                <span>目标 agent</span>
                <select
                  data-starhive-todo-agent
                  value={agentId}
                  onChange={(event) => {
                    const next = agents.find((agent) => agent.id === event.target.value)
                    setAgentId(event.target.value)
                    if (next !== undefined) setDeviceId(next.deviceId)
                  }}
                >
                  {agents.length === 0 ? <option value="">（无 agent 定义）</option> : null}
                  {agents.map((agent) => (
                    <option key={`${agent.id}@${agent.version}`} value={agent.id}>
                      {agent.name}@{agent.version} · {agent.runtime}
                    </option>
                  ))}
                </select>
              </label>
              <label className="sh-field">
                <span>设备</span>
                <select
                  data-starhive-todo-device
                  value={deviceId}
                  onChange={(event) => setDeviceId(event.target.value)}
                >
                  {devices.length === 0 ? <option value="">（无设备）</option> : null}
                  {devices.map((device) => (
                    <option key={device.id} value={device.id}>
                      {device.name}
                      {device.online ? '' : '（离线）'}
                    </option>
                  ))}
                </select>
              </label>
              <input
                className="sh-input"
                data-starhive-todo-prompt
                value={dispatchPrompt}
                onChange={(event) => setDispatchPrompt(event.target.value)}
                placeholder="派发 prompt（留空则用补充/正文）"
                aria-label="派发 prompt"
              />
              <button
                type="submit"
                className="sh-button sh-button-primary"
                data-starhive-action="todo-dispatch"
                disabled={busy || selectedAgent === undefined || deviceId.length === 0}
              >
                派发
              </button>
            </form>
          ) : null}

          {taskIds.length === 0 ? null : (
            <div className="sh-todo-tasks">
              <div className="sh-todo-tasks-head">
                <span>已派发任务 · {taskIds.length}</span>
                <button
                  type="button"
                  className="sh-link"
                  data-starhive-action="todo-task-detail"
                  onClick={() => void toggleDetails()}
                >
                  {expanded ? '收起详情' : '详情（attempt/时间线/审计）'}
                </button>
              </div>
              <ul className="sh-todo-task-list">
                {taskIds.map((taskId) => {
                  const view = taskFacts.find((fact) => fact.task.taskId === taskId)
                  const task = view?.task
                  const terminal = task === undefined ? false : TERMINAL_TASK.has(task.status)
                  return (
                    <li
                      key={taskId}
                      className="sh-todo-task"
                      data-starhive-todo-task={taskId}
                      data-task-status={task?.status ?? 'unknown'}
                      data-task-delivery={task?.delivery ?? 'unknown'}
                      data-task-cancel-requested={String(task?.cancelRequested ?? false)}
                      data-task-stalled={String(task?.stalled ?? false)}
                    >
                      <strong>
                        {shortId(taskId)}{' '}
                        {task === undefined ? null : (
                          <span className={`sh-badge sh-badge-${task.status}`}>{task.status}</span>
                        )}
                      </strong>
                      <small>
                        {task === undefined
                          ? '读取任务事实中…'
                          : `delivery=${task.delivery} · attempt=${view?.attempt.state ?? '-'} · cancelRequested=${String(task.cancelRequested)} · stalled=${String(task.stalled)}${terminal ? ' · 终态' : ''}`}
                      </small>
                      {expanded && view !== undefined ? (
                        <span className="sh-task-detail" data-starhive-task-detail={taskId}>
                          <small>时间线</small>
                          <ul className="sh-timeline">
                            {view.attempts.map((attempt) => (
                              <li key={attempt.attemptId}>
                                {attempt.state} · token={attempt.token} · {attempt.createdAt} →{' '}
                                {attempt.updatedAt}
                              </li>
                            ))}
                          </ul>
                          <small>审计</small>
                          <ul className="sh-timeline">
                            {(taskAudits[taskId] ?? []).map((record) => (
                              <li key={record.id} data-starhive-audit={record.id}>
                                {record.action} · {record.createdAt}
                                {record.detail === undefined
                                  ? ''
                                  : ` · ${JSON.stringify(record.detail)}`}
                              </li>
                            ))}
                            {(taskAudits[taskId] ?? []).length === 0 ? <li>无审计记录</li> : null}
                          </ul>
                        </span>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </div>
          )}

          {expanded ? (
            <div className="sh-task-detail" data-starhive-todo-audit={todo.id}>
              <small>Todo 审计</small>
              <ul className="sh-timeline">
                {audits.map((record) => (
                  <li key={record.id} data-starhive-audit={record.id}>
                    {record.action} · {record.createdAt}
                    {record.detail === undefined ? '' : ` · ${JSON.stringify(record.detail)}`}
                  </li>
                ))}
                {audits.length === 0 ? <li>无审计记录</li> : null}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </li>
  )
}

export function TodoView({ api }: TodoViewProps) {
  const [todos, setTodos] = useState<readonly TodoProposalView[]>([])
  const [agents, setAgents] = useState<readonly AgentDefinitionView[]>([])
  const [devices, setDevices] = useState<readonly DeviceView[]>([])
  const [scenarios, setScenarios] = useState<readonly ScenarioView[]>([])
  const [group, setGroup] = useState<TodoSubjectKind>('roadmap')
  const [sceneFilter, setSceneFilter] = useState<ReadonlySet<string>>(new Set())
  const [flowFilter, setFlowFilter] = useState<ReadonlySet<FlowState>>(new Set())
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [nextTodos, nextAgents, nextDevices, nextScenarios] = await Promise.all([
        api.todoList(),
        api.agentsList(),
        api.devicesList(),
        api.scenariosList(),
      ])
      setTodos(nextTodos)
      setAgents(nextAgents)
      setDevices(nextDevices)
      setScenarios(nextScenarios)
      setRevision((current) => current + 1)
      setError(null)
    } catch (refreshError) {
      setError(errorMessage(refreshError))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const onNotice = useCallback((message: string) => {
    setNotice(message)
    setError(null)
  }, [])
  const onError = useCallback((failure: unknown) => {
    setError(errorMessage(failure))
    setNotice(null)
  }, [])

  const scenarioNames = useMemo(
    () => new Map(scenarios.map((scenario) => [scenario.id, scenario.name])),
    [scenarios],
  )

  const currentRows = useMemo(
    () => todos.filter((todo) => todo.subjectKind === group),
    [group, todos],
  )

  const sceneOptions = useMemo(() => {
    const ids = new Set<string>()
    for (const todo of currentRows) {
      if (todo.scenarioId !== undefined) ids.add(todo.scenarioId)
    }
    return [...ids]
  }, [currentRows])

  const matching = useMemo(() => {
    if (group !== 'roadmap') return currentRows
    return currentRows.filter((todo) => {
      const sceneOk =
        sceneFilter.size === 0 ||
        (todo.scenarioId !== undefined && sceneFilter.has(todo.scenarioId))
      const flowState: FlowState = todo.flowRef === undefined ? 'unlinked' : 'linked'
      const flowOk = flowFilter.size === 0 || flowFilter.has(flowState)
      return sceneOk && flowOk
    })
  }, [currentRows, flowFilter, group, sceneFilter])

  const toggleScene = (scenarioId: string) => {
    setSceneFilter((current) => {
      const next = new Set(current)
      if (next.has(scenarioId)) next.delete(scenarioId)
      else next.add(scenarioId)
      return next
    })
  }

  const toggleFlow = (state: FlowState) => {
    setFlowFilter((current) => {
      const next = new Set(current)
      if (next.has(state)) next.delete(state)
      else next.add(state)
      return next
    })
  }

  const clearFilters = () => {
    setSceneFilter(new Set())
    setFlowFilter(new Set())
  }

  const deliveredRows = sortRows(matching.filter((todo) => todo.delivered === true))
  const decisionRows = matching.filter((todo) => todo.delivered !== true)
  const filtersActive = sceneFilter.size > 0 || flowFilter.size > 0

  return (
    <section className="sh-todo" data-starhive-view="todo" aria-labelledby="sh-todo-title">
      <p className="sh-eyebrow">WORKSPACE / HUMAN DECISIONS</p>
      <div className="sh-todo-head">
        <h1 id="sh-todo-title">ToDo</h1>
        <button
          type="button"
          className="sh-button"
          data-starhive-action="refresh"
          onClick={() => void refresh()}
          disabled={loading}
        >
          <Icon id="status" size={15} />
          {loading ? '加载中…' : '刷新'}
        </button>
      </div>
      <p className="sh-todo-intro">
        项目推进事项以 ToDo 为唯一决策面，roadmap 是其中承载规划类条目的主体分组。
      </p>

      <nav className="sh-todo-groups" data-starhive-todo-groups aria-label="ToDo 七类主体分组">
        {SUBJECT_KINDS.map((kind) => {
          const count = todos.filter((todo) => todo.subjectKind === kind).length
          return (
            <button
              key={kind}
              type="button"
              className="sh-todo-group-tab"
              data-starhive-todo-group-tab={kind}
              aria-pressed={group === kind}
              onClick={() => {
                setGroup(kind)
                setNotice(null)
              }}
            >
              {SUBJECT_LABELS[kind]} <span className="sh-count">{count}</span>
            </button>
          )
        })}
      </nav>

      <h2 className="sh-todo-group-title">{SUBJECT_LABELS[group]}</h2>

      {error !== null ? (
        <p className="sh-notice sh-notice-error" data-starhive-notice="error" role="alert">
          {error}
        </p>
      ) : null}
      {notice !== null ? (
        <p className="sh-notice" data-starhive-notice="ok" role="status">
          {notice}
        </p>
      ) : null}

      <div
        className="sh-todo-group"
        data-starhive-todo-group={group}
        data-group-count={currentRows.length}
      >
        {group === 'roadmap' ? (
          <>
            <section className="sh-todo-filters" data-starhive-roadmap-filters aria-label="roadmap 筛选">
              <div className="sh-filter-row">
                <span>场景</span>
                {sceneOptions.map((scenarioId) => (
                  <button
                    key={scenarioId}
                    type="button"
                    className="sh-chip"
                    data-starhive-filter-scene={scenarioId}
                    aria-pressed={sceneFilter.has(scenarioId)}
                    onClick={() => toggleScene(scenarioId)}
                  >
                    {scenarioNames.get(scenarioId) ?? scenarioId}
                  </button>
                ))}
              </div>
              <div className="sh-filter-row">
                <span>Flow</span>
                {(['unlinked', 'linked'] as const).map((state) => (
                  <button
                    key={state}
                    type="button"
                    className="sh-chip"
                    data-starhive-filter-flow={state}
                    aria-pressed={flowFilter.has(state)}
                    onClick={() => toggleFlow(state)}
                  >
                    {FLOW_LABELS[state]}
                  </button>
                ))}
              </div>
              <button type="button" className="sh-link" data-starhive-action="clear-filters" onClick={clearFilters}>
                清除筛选
              </button>
              <p className="sh-filter-note">
                同维度多选取并集，场景与 Flow 取交集；无选择表示不限。当前无真实 Flow 关联。
              </p>
            </section>
            <p className="sh-todo-count" data-starhive-todo-count role="status">
              显示 {matching.length} / {currentRows.length} 项 · 规划候选与交付事实一同参与筛选
            </p>
            {filtersActive && matching.length === 0 ? (
              <p className="sh-todo-empty" data-starhive-todo-empty>
                没有匹配条目。当前 20 项均属 starhive 开发，且均未关联 Flow；可清除筛选。
              </p>
            ) : null}
          </>
        ) : null}

        {STATUS_ORDER.map((status) => {
          const rows = sortRows(decisionRows.filter((todo) => todo.status === status))
          if (rows.length === 0) return null
          return (
            <section
              className="sh-todo-segment"
              key={status}
              data-starhive-todo-status={status}
            >
              <h3 className="sh-todo-segment-title">
                {status} / {STATUS_LABELS[status]} · {rows.length}
              </h3>
              <ul className="sh-todo-rows">
                {rows.map((todo) => (
                  <TodoRow
                    key={todo.id}
                    api={api}
                    todo={todo}
                    agents={agents}
                    devices={devices}
                    scenarioNames={scenarioNames}
                    revision={revision}
                    onChanged={refresh}
                    onNotice={onNotice}
                    onError={onError}
                  />
                ))}
              </ul>
            </section>
          )
        })}

        {deliveredRows.length === 0 ? null : (
          <section className="sh-todo-segment" data-starhive-todo-status="delivered">
            <h3 className="sh-todo-segment-title">已交付 / 只读事实 · {deliveredRows.length}</h3>
            <ul className="sh-todo-rows">
              {deliveredRows.map((todo) => (
                <TodoRow
                  key={todo.id}
                  api={api}
                  todo={todo}
                  agents={agents}
                  devices={devices}
                  scenarioNames={scenarioNames}
                  revision={revision}
                  onChanged={refresh}
                  onNotice={onNotice}
                  onError={onError}
                />
              ))}
            </ul>
          </section>
        )}
      </div>
    </section>
  )
}
