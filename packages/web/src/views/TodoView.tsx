/**
 * `web-todo` — the Todo decision surface (需求#6/#8, docs/21 §3).
 *
 * Todos are grouped by subject kind (device/agent/scenario/project/roadmap/
 * review/system) and, inside a group, segmented by decision state with
 * `proposed` first. Decisions go through `todo/decide`; an accepted Todo gets an
 * explicit dispatch form (`todo/dispatch`) that creates a Task through the
 * acceptance chain.
 *
 * INV-2: `dispatchedTaskIds` is the only Todo→Task link. Deciding on the Todo
 * never cancels a Task; the task facts below each Todo are read-only (`tasks/get`
 * + `audit/list`) and are shown precisely so the two lifecycles stay distinct.
 */
import { useCallback, useEffect, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi, TodoDecisionActionView } from '../api/client'
import type {
  AgentDefinitionView,
  AuditRecordView,
  DeviceView,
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
  device: '设备',
  agent: 'Agent',
  scenario: '场景',
  project: '项目',
  roadmap: 'Roadmap',
  review: 'Review',
  system: '系统',
}

/** `proposed` first (需求#6: 待办需要做主体区分展示). */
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
  deferred: '已推迟',
  rejected: '已拒绝',
  dismissed: '已忽略',
}

const TERMINAL_TASK = new Set(['succeeded', 'failed', 'cancelled'])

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
      return '推迟'
    case 'dismiss':
      return '忽略'
  }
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
  revision,
  onChanged,
  onNotice,
  onError,
}: {
  api: StarhiveApi
  todo: TodoProposalView
  agents: readonly AgentDefinitionView[]
  devices: readonly DeviceView[]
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

  const canAccept = todo.status === 'proposed' || todo.status === 'deferred'

  return (
    <li
      className="sh-row sh-row-task"
      data-starhive-todo={todo.id}
      data-todo-status={todo.status}
      data-todo-subject-kind={todo.subjectKind}
    >
      <span className="sh-row-main">
        <strong>
          {todo.title}{' '}
          <span className={`sh-badge sh-badge-todo-${todo.status}`}>
            {STATUS_LABELS[todo.status]}
          </span>
          {todo.subjectId === undefined ? null : (
            <span className="sh-tag">{shortId(todo.subjectId)}</span>
          )}
        </strong>
        <small>{todo.subject} · {todo.proposedAt}</small>
        <small className="sh-prompt">{todo.body}</small>
        {todo.decidedAt === undefined ? null : (
          <small>decided {todo.decidedAt} by {todo.decidedBy ?? '-'}</small>
        )}
        {todo.promptSupplement === undefined ? null : (
          <small className="sh-prompt">prompt 补充：{todo.promptSupplement}</small>
        )}
      </span>

      <span className="sh-row-actions">
        {canAccept ? (
          <button
            type="button"
            className="sh-button"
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
      </span>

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
                  {device.name}{device.online ? '' : '（离线）'}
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
          <ul className="sh-rows">
            {taskIds.map((taskId) => {
              const view = taskFacts.find((fact) => fact.task.taskId === taskId)
              const task = view?.task
              const terminal = task === undefined ? false : TERMINAL_TASK.has(task.status)
              return (
                <li
                  key={taskId}
                  className="sh-row"
                  data-starhive-todo-task={taskId}
                  data-task-status={task?.status ?? 'unknown'}
                  data-task-delivery={task?.delivery ?? 'unknown'}
                  data-task-cancel-requested={String(task?.cancelRequested ?? false)}
                  data-task-stalled={String(task?.stalled ?? false)}
                >
                  <span className="sh-row-main">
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
                              {attempt.state} · token={attempt.token} · {attempt.createdAt} → {attempt.updatedAt}
                            </li>
                          ))}
                        </ul>
                        <small>审计</small>
                        <ul className="sh-timeline">
                          {(taskAudits[taskId] ?? []).map((record) => (
                            <li key={record.id} data-starhive-audit={record.id}>
                              {record.action} · {record.createdAt}
                              {record.detail === undefined ? '' : ` · ${JSON.stringify(record.detail)}`}
                            </li>
                          ))}
                          {(taskAudits[taskId] ?? []).length === 0 ? <li>无审计记录</li> : null}
                        </ul>
                      </span>
                    ) : null}
                  </span>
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
    </li>
  )
}

export function TodoView({ api }: TodoViewProps) {
  const [todos, setTodos] = useState<readonly TodoProposalView[]>([])
  const [agents, setAgents] = useState<readonly AgentDefinitionView[]>([])
  const [devices, setDevices] = useState<readonly DeviceView[]>([])
  const [revision, setRevision] = useState(0)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [nextTodos, nextAgents, nextDevices] = await Promise.all([
        api.todoList(),
        api.agentsList(),
        api.devicesList(),
      ])
      setTodos(nextTodos)
      setAgents(nextAgents)
      setDevices(nextDevices)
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

  const grouped = SUBJECT_KINDS.map((kind) => {
    const rows = todos.filter((todo) => todo.subjectKind === kind)
    return {
      kind,
      rows: STATUS_ORDER.flatMap((status) =>
        rows
          .filter((todo) => todo.status === status)
          .map((todo) => ({ todo, status })),
      ),
    }
  })

  return (
    <section className="sh-todo" data-starhive-view="todo" aria-labelledby="sh-todo-title">
      <div className="sh-admin-head">
        <div>
          <p className="sh-placeholder-eyebrow">待办 · M2</p>
          <h1 id="sh-todo-title">主体分组与派发</h1>
        </div>
        <button
          type="button"
          className="sh-button"
          data-starhive-action="refresh"
          onClick={() => void refresh()}
          disabled={loading}
        >
          <Icon id="status" size={15} />{loading ? '加载中…' : '刷新'}
        </button>
      </div>

      <p className="sh-conv-note">
        七类主体分组 · 组内按状态分段（待决策在前）。Todo 只做人类决策；派发后的 Task 有独立状态机，
        dismiss Todo 不会取消 Task（INV-2）。
      </p>

      {error !== null ? <p className="sh-notice sh-notice-error" data-starhive-notice="error">{error}</p> : null}
      {notice !== null ? <p className="sh-notice" data-starhive-notice="ok">{notice}</p> : null}

      {grouped.map((group) => (
        <article
          className="sh-card sh-todo-group"
          key={group.kind}
          data-starhive-todo-group={group.kind}
          data-group-count={group.rows.length}
        >
          <header>
            <Icon id="todo" size={17} />
            <h2>{SUBJECT_LABELS[group.kind]}</h2>
            <span className="sh-count">{group.rows.length}</span>
          </header>
          {group.rows.length === 0 ? (
            <p className="sh-empty">无待办</p>
          ) : (
            STATUS_ORDER.map((status) => {
              const rows = group.rows.filter((row) => row.status === status)
              if (rows.length === 0) return null
              return (
                <div className="sh-todo-segment" key={status} data-starhive-todo-status={status}>
                  <h3 className="sh-todo-segment-title">
                    {STATUS_LABELS[status]} <span className="sh-count">{rows.length}</span>
                  </h3>
                  <ul className="sh-rows">
                    {rows.map(({ todo }) => (
                      <TodoRow
                        key={todo.id}
                        api={api}
                        todo={todo}
                        agents={agents}
                        devices={devices}
                        revision={revision}
                        onChanged={refresh}
                        onNotice={onNotice}
                        onError={onError}
                      />
                    ))}
                  </ul>
                </div>
              )
            })
          )}
        </article>
      ))}
    </section>
  )
}
