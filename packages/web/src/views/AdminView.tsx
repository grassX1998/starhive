/**
 * `web-admin` — M1 operations projection over control data.
 *
 * Pull-based (mount + 5s poll + manual refresh): devices with derived online
 * state, Task status/delivery/cancelRequested/stalled/attempt, manual
 * resolution of `uncertain` Tasks, Todo proposals, and a small command
 * launcher that submits a real command Task through the same direct entry.
 *
 * WS push projection is M2; this view never opens its own connection.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../api/client'
import type {
  AgentDefinitionView,
  DeviceView,
  TaskView,
  TodoProposalView,
} from '../api/types'

const POLL_MS = 5_000
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value
}

function capabilitiesOf(device: DeviceView): string {
  const entries = Object.entries(device.capabilities)
  if (entries.length === 0) return '无能力上报'
  return entries.map(([key, value]) => `${key}=${String(value)}`).join(' · ')
}

export interface AdminViewProps {
  readonly api: StarhiveApi
}

export function AdminView({ api }: AdminViewProps) {
  const [devices, setDevices] = useState<readonly DeviceView[]>([])
  const [agents, setAgents] = useState<readonly AgentDefinitionView[]>([])
  const [tasks, setTasks] = useState<readonly TaskView[]>([])
  const [todos, setTodos] = useState<readonly TodoProposalView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [command, setCommand] = useState('echo')
  const [commandArgs, setCommandArgs] = useState('hello from web')
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    try {
      const [nextDevices, nextAgents, nextTasks, nextTodos] = await Promise.all([
        api.devicesList(),
        api.agentsList(),
        api.tasksList({ limit: 50 }),
        api.todoList(),
      ])
      setDevices(nextDevices)
      setAgents(nextAgents)
      setTasks(nextTasks)
      setTodos(nextTodos)
      setError(null)
    } catch (refreshError) {
      setError(errorMessage(refreshError))
    } finally {
      setLoading(false)
    }
  }, [api])

  useEffect(() => {
    void refresh()
    const timer = window.setInterval(() => void refresh(), POLL_MS)
    return () => window.clearInterval(timer)
  }, [refresh])

  const commandAgent = useMemo(
    () => agents.find((agent) => agent.runtime === 'dsh') ?? agents[0],
    [agents],
  )

  const runCommand = useCallback(async () => {
    if (commandAgent === undefined || command.trim().length === 0) return
    const args = commandArgs.trim().length === 0 ? [] : commandArgs.trim().split(/\s+/)
    try {
      const submitted = await api.tasksSubmit({
        agentDefId: commandAgent.id,
        version: commandAgent.version,
        deviceId: commandAgent.deviceId,
        prompt: `command: ${command.trim()} ${args.join(' ')}`.trim(),
        draftId: globalThis.crypto.randomUUID(),
        command: { command: command.trim(), args },
      })
      setNotice(`已派发命令任务 ${submitted.task.task.taskId}`)
      setError(null)
      await refresh()
    } catch (runError) {
      setError(errorMessage(runError))
      setNotice(null)
    }
  }, [api, command, commandAgent, commandArgs, refresh])

  const cancelTask = useCallback(
    async (taskId: string) => {
      setBusyTaskId(taskId)
      try {
        const result = await api.tasksCancel(taskId, 'web admin cancel')
        setNotice(`取消请求已受理：${result.status}（cancelRequested=${String(result.cancelRequested)}）`)
        await refresh()
      } catch (cancelError) {
        setError(errorMessage(cancelError))
      } finally {
        setBusyTaskId(null)
      }
    },
    [api, refresh],
  )

  const resolveTask = useCallback(
    async (taskId: string, to: 'succeeded' | 'failed' | 'cancelled') => {
      setBusyTaskId(taskId)
      try {
        const resolved = await api.tasksResolve({
          taskId,
          to,
          by: 'human',
          rationale: 'web admin manual resolution',
        })
        setNotice(`任务 ${taskId} 已人工判定为 ${resolved.task.status}`)
        await refresh()
      } catch (resolveError) {
        setError(errorMessage(resolveError))
      } finally {
        setBusyTaskId(null)
      }
    },
    [api, refresh],
  )

  return (
    <section className="sh-admin" data-starhive-view="admin" aria-labelledby="sh-admin-title">
      <div className="sh-admin-head">
        <div>
          <p className="sh-placeholder-eyebrow">管理 · M1</p>
          <h1 id="sh-admin-title">设备、任务与待办</h1>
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

      {error !== null ? <p className="sh-notice sh-notice-error" data-starhive-notice="error">{error}</p> : null}
      {notice !== null ? <p className="sh-notice" data-starhive-notice="ok">{notice}</p> : null}

      <div className="sh-cards">
        <article className="sh-card" data-starhive-card="devices">
          <header><Icon id="device" size={17} /><h2>设备</h2><span className="sh-count">{devices.length}</span></header>
          <ul className="sh-rows">
            {devices.map((device) => (
              <li key={device.id} className="sh-row" data-starhive-device={device.id} data-online={device.online}>
                <span className={device.online ? 'sh-dot sh-dot-on' : 'sh-dot'} />
                <span className="sh-row-main">
                  <strong>{device.name}</strong>
                  <small>{shortId(device.id)} · {capabilitiesOf(device)}</small>
                </span>
                <span className={device.online ? 'sh-badge sh-badge-ok' : 'sh-badge'}>
                  {device.online ? '在线' : '离线'}
                </span>
              </li>
            ))}
            {devices.length === 0 ? <li className="sh-empty">尚无设备注册</li> : null}
          </ul>
        </article>

        <article className="sh-card" data-starhive-card="agents">
          <header><Icon id="agent" size={17} /><h2>Agent 定义</h2><span className="sh-count">{agents.length}</span></header>
          <ul className="sh-rows">
            {agents.map((agent) => (
              <li key={`${agent.id}@${agent.version}`} className="sh-row" data-starhive-agent={agent.id}>
                <span className="sh-row-main">
                  <strong>{agent.name} <span className="sh-tag">{agent.runtime}</span></strong>
                  <small>{shortId(agent.id)}@{agent.version} · {agent.deviceId}</small>
                </span>
              </li>
            ))}
            {agents.length === 0 ? <li className="sh-empty">尚无 agent 定义</li> : null}
          </ul>
        </article>
      </div>

      <article className="sh-card" data-starhive-card="tasks">
        <header><Icon id="status" size={17} /><h2>任务</h2><span className="sh-count">{tasks.length}</span></header>
        <form
          className="sh-command"
          onSubmit={(event) => {
            event.preventDefault()
            void runCommand()
          }}
        >
          <input
            className="sh-input"
            data-starhive-command
            value={command}
            onChange={(event) => setCommand(event.target.value)}
            placeholder="command"
            aria-label="命令"
          />
          <input
            className="sh-input"
            data-starhive-command-args
            value={commandArgs}
            onChange={(event) => setCommandArgs(event.target.value)}
            placeholder="args（空格分隔）"
            aria-label="命令参数"
          />
          <button
            type="submit"
            className="sh-button sh-button-primary"
            data-starhive-action="run-command"
            disabled={commandAgent === undefined || command.trim().length === 0}
          >
            运行命令
          </button>
        </form>
        <ul className="sh-rows">
          {tasks.map((view) => {
            const task = view.task
            const terminal = TERMINAL.has(task.status)
            return (
              <li
                key={task.taskId}
                className="sh-row sh-row-task"
                data-starhive-task={task.taskId}
                data-task-status={task.status}
                data-task-delivery={task.delivery}
                data-task-attempt={view.attempt.state}
                data-task-cancel-requested={task.cancelRequested}
                data-task-stalled={task.stalled}
              >
                <span className="sh-row-main">
                  <strong>
                    {shortId(task.taskId)} <span className={`sh-badge sh-badge-${task.status}`}>{task.status}</span>
                  </strong>
                  <small>
                    delivery={task.delivery} · attempt={view.attempt.state} · cancelRequested={String(task.cancelRequested)} · stalled={String(task.stalled)}
                  </small>
                  <small className="sh-prompt">{task.prompt}</small>
                </span>
                <span className="sh-row-actions">
                  {task.status === 'uncertain' ? (
                    <>
                      <button type="button" className="sh-button" data-starhive-action="resolve" data-resolve-to="succeeded" disabled={busyTaskId === task.taskId} onClick={() => void resolveTask(task.taskId, 'succeeded')}>判成功</button>
                      <button type="button" className="sh-button" data-starhive-action="resolve" data-resolve-to="failed" disabled={busyTaskId === task.taskId} onClick={() => void resolveTask(task.taskId, 'failed')}>判失败</button>
                      <button type="button" className="sh-button" data-starhive-action="resolve" data-resolve-to="cancelled" disabled={busyTaskId === task.taskId} onClick={() => void resolveTask(task.taskId, 'cancelled')}>判取消</button>
                    </>
                  ) : terminal ? null : (
                    <button type="button" className="sh-button" data-starhive-action="cancel" disabled={busyTaskId === task.taskId} onClick={() => void cancelTask(task.taskId)}>请求取消</button>
                  )}
                </span>
              </li>
            )
          })}
          {tasks.length === 0 ? <li className="sh-empty">尚无任务；上方运行一条命令或从「对话」发送</li> : null}
        </ul>
      </article>

      <article className="sh-card" data-starhive-card="todos">
        <header><Icon id="todo" size={17} /><h2>Todo 提案</h2><span className="sh-count">{todos.length}</span></header>
        <ul className="sh-rows">
          {todos.map((todo) => (
            <li key={todo.id} className="sh-row" data-starhive-todo={todo.id}>
              <span className="sh-row-main">
                <strong>{todo.title}</strong>
                <small>{todo.subject} · {todo.proposedAt}</small>
                <small className="sh-prompt">{todo.body}</small>
              </span>
            </li>
          ))}
          {todos.length === 0 ? <li className="sh-empty">尚无 Todo 提案</li> : null}
        </ul>
      </article>
    </section>
  )
}
