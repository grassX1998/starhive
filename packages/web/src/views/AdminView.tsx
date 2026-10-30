/**
 * `web-admin` — operations projection over control data.
 *
 * Pull-based (mount + 5s poll + manual refresh): devices with derived online
 * state, Task status/delivery/cancelRequested/stalled/attempt, manual
 * resolution of `uncertain` Tasks, Todo proposals, a small command launcher,
 * and the M4 management blocks (review configuration/results, memory queue and
 * watermarks, vault status/credentials/grants).
 *
 * WS push projection is M2; this view never opens its own connection.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Icon } from '@starhive/web-icons'
import type { StarhiveApi } from '../api/client'
import { randomUuid } from '../uuid'
import type {
  AgentDefinitionView,
  DeviceView,
  FlowCatchUpView,
  FlowTriggerView,
  MemoryCandidateView,
  MemoryWatermarkView,
  ReviewListEntryView,
  ReviewResultRecordView,
  ReviewTargetView,
  TaskView,
  TodoProposalView,
  VaultCredentialView,
  VaultGrantView,
  VaultStatusView,
} from '../api/types'

const POLL_MS = 5_000
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
const EMPTY_VAULT: VaultStatusView = {
  unlocked: false,
  credentialCount: 0,
  activeGrants: 0,
  waitingTasks: 0,
  readProbeDetections: 0,
}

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

async function optional<T>(read: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await read()
  } catch {
    return fallback
  }
}

/** Parse `project:<id>` / `repo:<path>` lines (or a bare project id). */
function parseReviewTargets(raw: string): ReviewTargetView[] {
  return raw
    .split(/[\n,]+/)
    .map((value) => value.trim())
    .filter((value) => value.length > 0)
    .map((value): ReviewTargetView => {
      if (value.startsWith('repo:')) {
        return { kind: 'repo', repoPath: value.slice('repo:'.length) }
      }
      const projectId = value.startsWith('project:') ? value.slice('project:'.length) : value
      return { kind: 'project', projectId }
    })
}

function scheduleOf(kind: 'interval' | 'cron' | 'manual', expression: string): FlowTriggerView {
  const catchUp: FlowCatchUpView = 'skip'
  if (kind === 'manual') return { kind: 'manual', catchUp }
  if (kind === 'cron') return { kind: 'cron', cron: expression.trim(), catchUp }
  const intervalMs = Number(expression.trim())
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error('interval 必须是正整数毫秒')
  }
  return { kind: 'interval', intervalMs, catchUp }
}

export interface AdminViewProps {
  readonly api: StarhiveApi
}

export function AdminView({ api }: AdminViewProps) {
  const [devices, setDevices] = useState<readonly DeviceView[]>([])
  const [agents, setAgents] = useState<readonly AgentDefinitionView[]>([])
  const [tasks, setTasks] = useState<readonly TaskView[]>([])
  const [todos, setTodos] = useState<readonly TodoProposalView[]>([])
  const [reviews, setReviews] = useState<readonly ReviewListEntryView[]>([])
  const [reviewResults, setReviewResults] = useState<readonly ReviewResultRecordView[]>([])
  const [candidates, setCandidates] = useState<readonly MemoryCandidateView[]>([])
  const [watermarks, setWatermarks] = useState<readonly MemoryWatermarkView[]>([])
  const [vault, setVault] = useState<VaultStatusView>(EMPTY_VAULT)
  const [credentials, setCredentials] = useState<readonly VaultCredentialView[]>([])
  const [grants, setGrants] = useState<readonly VaultGrantView[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [command, setCommand] = useState('echo')
  const [commandArgs, setCommandArgs] = useState('hello from web')
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [reviewName, setReviewName] = useState('')
  const [reviewTargets, setReviewTargets] = useState('')
  const [reviewScheduleKind, setReviewScheduleKind] = useState<'interval' | 'cron' | 'manual'>('interval')
  const [reviewSchedule, setReviewSchedule] = useState('86400000')
  const [reviewExpertAgent, setReviewExpertAgent] = useState('')
  const [reviewExpertDevice, setReviewExpertDevice] = useState('')
  const [reviewEvidence, setReviewEvidence] = useState('')
  const [vaultPassphrase, setVaultPassphrase] = useState('')

  const refresh = useCallback(async () => {
    try {
      const [
        nextDevices,
        nextAgents,
        nextTasks,
        nextTodos,
        nextReviews,
        nextResults,
        nextCandidates,
        nextWatermarks,
        nextVault,
        nextCredentials,
      ] = await Promise.all([
        api.devicesList(),
        api.agentsList(),
        api.tasksList({ limit: 50 }),
        api.todoList(),
        api.reviewList(),
        api.reviewResults({ limit: 20 }),
        api.memoryQueueList({ status: 'pending' }),
        api.memoryWatermarks(),
        api.vaultStatus(),
        api.vaultList(),
      ])
      const nextGrants = nextVault.unlocked
        ? (await optional(() => api.vaultGrants(), { grants: [] })).grants
        : []
      setDevices(nextDevices)
      setAgents(nextAgents)
      setTasks(nextTasks)
      setTodos(nextTodos)
      setReviews(nextReviews)
      setReviewResults(nextResults)
      setCandidates(nextCandidates)
      setWatermarks(nextWatermarks)
      setVault(nextVault)
      setCredentials(nextCredentials.credentials)
      setGrants(nextGrants)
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
        draftId: randomUuid(),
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

  const submitReview = useCallback(async () => {
    setBusyKey('review-configure')
    try {
      const targets = parseReviewTargets(reviewTargets)
      if (targets.length === 0) throw new Error('至少需要一个评审目标')
      const expertAgentDefId = reviewExpertAgent.trim() || agents[0]?.id
      const expertDeviceId =
        reviewExpertDevice.trim() || agents[0]?.deviceId || devices[0]?.id
      if (expertAgentDefId === undefined || expertDeviceId === undefined) {
        throw new Error('需要 expert agent 与 device')
      }
      const evidenceSources = reviewEvidence
        .split(/[\n,]+/)
        .map((value) => value.trim())
        .filter((value) => value.length > 0)
      await api.reviewConfigure({
        ...(reviewName.trim().length === 0 ? {} : { name: reviewName.trim() }),
        config: {
          targets,
          expertAgentDefId,
          expertDeviceId,
          evidenceSources,
          schedule: scheduleOf(reviewScheduleKind, reviewSchedule),
        },
      })
      setNotice('Review 配置已发布')
      setError(null)
      await refresh()
    } catch (reviewError) {
      setError(errorMessage(reviewError))
      setNotice(null)
    } finally {
      setBusyKey(null)
    }
  }, [
    agents,
    api,
    devices,
    refresh,
    reviewEvidence,
    reviewExpertAgent,
    reviewExpertDevice,
    reviewName,
    reviewSchedule,
    reviewScheduleKind,
    reviewTargets,
  ])

  const decideCandidate = useCallback(
    async (candidateId: string, confirm: boolean) => {
      setBusyKey(`candidate:${candidateId}`)
      try {
        if (confirm) {
          await api.memoryFactsConfirm(candidateId)
          setNotice(`记忆候选 ${shortId(candidateId)} 已确认并重建索引`)
        } else {
          await api.memoryFactsReject(candidateId)
          setNotice(`记忆候选 ${shortId(candidateId)} 已拒绝`)
        }
        setError(null)
        await refresh()
      } catch (candidateError) {
        setError(errorMessage(candidateError))
      } finally {
        setBusyKey(null)
      }
    },
    [api, refresh],
  )

  const rebuildMemoryIndex = useCallback(async () => {
    setBusyKey('memory-index')
    try {
      const entries = await api.memoryIndexRebuild()
      const count = Array.isArray(entries) ? entries.length : 0
      setNotice(`记忆索引已重建（${count} 项）`)
      setError(null)
      await refresh()
    } catch (indexError) {
      setError(errorMessage(indexError))
    } finally {
      setBusyKey(null)
    }
  }, [api, refresh])

  const unlockVault = useCallback(async () => {
    if (vaultPassphrase.trim().length === 0) return
    setBusyKey('vault-unlock')
    try {
      const result = await api.vaultUnlock(vaultPassphrase)
      setVaultPassphrase('')
      setNotice(
        `Vault 已解锁（恢复 ${result.resumed}，失败 ${result.failed}，等待 ${result.remaining}）`,
      )
      setError(null)
      await refresh()
    } catch (unlockError) {
      setError(errorMessage(unlockError))
      setNotice(null)
    } finally {
      setBusyKey(null)
    }
  }, [api, refresh, vaultPassphrase])

  const lockVault = useCallback(async () => {
    setBusyKey('vault-lock')
    try {
      await api.vaultLock()
      setNotice('Vault 已锁定')
      setError(null)
      await refresh()
    } catch (lockError) {
      setError(errorMessage(lockError))
    } finally {
      setBusyKey(null)
    }
  }, [api, refresh])

  return (
    <section className="sh-admin" data-starhive-view="admin" aria-labelledby="sh-admin-title">
      <div className="sh-admin-head">
        <div>
          <p className="sh-placeholder-eyebrow">管理 · M4</p>
          <h1 id="sh-admin-title">设备、任务、Review、Memory 与 Vault</h1>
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

      <div className="sh-cards">
        <article className="sh-card" data-starhive-card="review">
          <header><Icon id="flow" size={17} /><h2>Review 配置</h2><span className="sh-count">{reviews.length}</span></header>
          <form
            className="sh-admin-form"
            onSubmit={(event) => {
              event.preventDefault()
              void submitReview()
            }}
          >
            <label className="sh-field">名称
              <input
                className="sh-input"
                data-starhive-field="review-name"
                value={reviewName}
                onChange={(event) => setReviewName(event.target.value)}
                placeholder="可选"
              />
            </label>
            <label className="sh-field">目标（project:&lt;id&gt; / repo:&lt;path&gt;，逗号或换行分隔）
              <textarea
                className="sh-composer-input"
                data-starhive-field="review-targets"
                value={reviewTargets}
                onChange={(event) => setReviewTargets(event.target.value)}
                rows={2}
                placeholder="project:prj_…"
              />
            </label>
            <div className="sh-admin-form-row">
              <label className="sh-field">调度
                <select
                  data-starhive-field="review-schedule-kind"
                  value={reviewScheduleKind}
                  onChange={(event) => {
                    const value = event.target.value
                    setReviewScheduleKind(value === 'cron' || value === 'manual' ? value : 'interval')
                  }}
                >
                  <option value="interval">interval</option>
                  <option value="cron">cron</option>
                  <option value="manual">manual</option>
                </select>
              </label>
              <label className="sh-field">表达式
                <input
                  className="sh-input"
                  data-starhive-field="review-schedule"
                  value={reviewSchedule}
                  onChange={(event) => setReviewSchedule(event.target.value)}
                  placeholder="intervalMs / cron"
                />
              </label>
            </div>
            <div className="sh-admin-form-row">
              <label className="sh-field">Expert agent
                <input
                  className="sh-input"
                  data-starhive-field="review-expert-agent"
                  value={reviewExpertAgent}
                  onChange={(event) => setReviewExpertAgent(event.target.value)}
                  placeholder={agents[0]?.id ?? 'agt_…'}
                />
              </label>
              <label className="sh-field">Expert device
                <input
                  className="sh-input"
                  data-starhive-field="review-expert-device"
                  value={reviewExpertDevice}
                  onChange={(event) => setReviewExpertDevice(event.target.value)}
                  placeholder={agents[0]?.deviceId ?? devices[0]?.id ?? 'dev_…'}
                />
              </label>
            </div>
            <label className="sh-field">证据源（逗号分隔）
              <input
                className="sh-input"
                data-starhive-field="review-evidence"
                value={reviewEvidence}
                onChange={(event) => setReviewEvidence(event.target.value)}
                placeholder="logs:/var/log/starhive"
              />
            </label>
            <button
              type="submit"
              className="sh-button sh-button-primary"
              data-starhive-action="review-configure"
              disabled={busyKey === 'review-configure'}
            >
              发布 Review
            </button>
          </form>
          <ul className="sh-rows sh-admin-subrows">
            {reviews.map((entry) => (
              <li key={entry.config.definitionId} className="sh-row" data-starhive-review={entry.config.definitionId}>
                <span className="sh-row-main">
                  <strong>{entry.config.name}</strong>
                  <small>
                    {entry.config.config.targets.map((target) =>
                      target.kind === 'project' ? target.projectId : target.repoPath,
                    ).join(', ')} · {entry.config.config.schedule.kind}
                  </small>
                  <small>{entry.config.definitionId}@{entry.config.definitionVersion}</small>
                </span>
              </li>
            ))}
            {reviews.length === 0 ? <li className="sh-empty">尚无 Review 配置</li> : null}
          </ul>
          <p className="sh-todo-segment-title">结果</p>
          <ul className="sh-rows sh-admin-subrows">
            {reviewResults.map((record) => (
              <li
                key={record.resultId}
                className="sh-row"
                data-starhive-review-result={record.resultId}
                data-evidence-sufficient={record.evidenceSufficient}
              >
                <span className="sh-row-main">
                  <strong>{record.conclusion} <span className={`sh-badge sh-badge-${record.evidenceSufficient ? 'succeeded' : 'uncertain'}`}>{record.evidenceSufficient ? '有证据' : '证据不足'}</span></strong>
                  <small>{record.targetKey} · {record.windowKey}</small>
                  <small>findings={record.result.findings.length} · todo={record.todoId ?? '-'}</small>
                </span>
              </li>
            ))}
            {reviewResults.length === 0 ? <li className="sh-empty">尚无 Review 结果</li> : null}
          </ul>
        </article>

        <article className="sh-card" data-starhive-card="memory">
          <header><Icon id="todo" size={17} /><h2>Memory 队列</h2><span className="sh-count">{candidates.length}</span></header>
          <div className="sh-admin-form-row">
            <button
              type="button"
              className="sh-button"
              data-starhive-action="memory-index-rebuild"
              disabled={busyKey === 'memory-index'}
              onClick={() => void rebuildMemoryIndex()}
            >
              重建索引
            </button>
          </div>
          <ul className="sh-rows">
            {candidates.map((candidate) => (
              <li
                key={candidate.id}
                className="sh-row sh-row-task"
                data-starhive-candidate={candidate.id}
                data-candidate-status={candidate.status}
              >
                <span className="sh-row-main">
                  <strong>{candidate.scope}{candidate.scopeId === undefined ? '' : `:${candidate.scopeId}`} <span className="sh-tag">{candidate.kind}</span></strong>
                  <small>{candidate.content}</small>
                  <small>{candidate.conversationId} · seq {candidate.fromSeq ?? '-'}..{candidate.toSeq ?? '-'}</small>
                </span>
                <span className="sh-row-actions">
                  <button
                    type="button"
                    className="sh-button sh-button-primary"
                    data-starhive-action="memory-confirm"
                    disabled={busyKey === `candidate:${candidate.id}`}
                    onClick={() => void decideCandidate(candidate.id, true)}
                  >确认</button>
                  <button
                    type="button"
                    className="sh-button"
                    data-starhive-action="memory-reject"
                    disabled={busyKey === `candidate:${candidate.id}`}
                    onClick={() => void decideCandidate(candidate.id, false)}
                  >拒绝</button>
                </span>
              </li>
            ))}
            {candidates.length === 0 ? <li className="sh-empty">待确认候选为空</li> : null}
          </ul>
          <p className="sh-todo-segment-title">水位</p>
          <ul className="sh-rows sh-admin-subrows">
            {watermarks.map((watermark) => (
              <li key={watermark.conversationId} className="sh-row" data-starhive-watermark={watermark.conversationId}>
                <span className="sh-row-main">
                  <strong>{shortId(watermark.conversationId)}</strong>
                  <small>archivedEventSeq={watermark.archivedEventSeq} · {watermark.extractedAt}</small>
                  <small className="sh-prompt">{watermark.contentHash.slice(0, 16)}…</small>
                </span>
              </li>
            ))}
            {watermarks.length === 0 ? <li className="sh-empty">尚无提取水位</li> : null}
          </ul>
        </article>
      </div>

      <article className="sh-card" data-starhive-card="vault" data-unlocked={vault.unlocked ? 'true' : 'false'}>
        <header><Icon id="manage" size={17} /><h2>Vault</h2>
          <span className={`sh-badge ${vault.unlocked ? 'sh-badge-ok' : 'sh-badge-uncertain'}`} data-starhive-vault-status={vault.unlocked ? 'unlocked' : 'locked'}>
            {vault.unlocked ? '已解锁' : '已锁定'}
          </span>
          <span className="sh-count">凭证 {vault.credentialCount} · Grant {vault.activeGrants} · 等待 {vault.waitingTasks}</span>
        </header>
        <form
          className="sh-admin-form-row"
          onSubmit={(event) => {
            event.preventDefault()
            void unlockVault()
          }}
        >
          <label className="sh-field">口令
            <input
              className="sh-input"
              type="password"
              data-starhive-field="vault-passphrase"
              value={vaultPassphrase}
              onChange={(event) => setVaultPassphrase(event.target.value)}
              placeholder="vault passphrase"
              disabled={vault.unlocked}
            />
          </label>
          <button
            type="submit"
            className="sh-button sh-button-primary"
            data-starhive-action="vault-unlock"
            disabled={vault.unlocked || busyKey === 'vault-unlock'}
          >解锁</button>
          <button
            type="button"
            className="sh-button"
            data-starhive-action="vault-lock"
            disabled={!vault.unlocked || busyKey === 'vault-lock'}
            onClick={() => void lockVault()}
          >锁定</button>
        </form>
        <p className="sh-todo-segment-title">凭证（仅元数据）</p>
        <ul className="sh-rows sh-admin-subrows">
          {credentials.map((credential) => (
            <li key={credential.credId} className="sh-row" data-starhive-credential={credential.credId}>
              <span className="sh-row-main">
                <strong>{credential.label} <span className="sh-tag">{credential.kind}</span></strong>
                <small>{shortId(credential.credId)} · {credential.deliveryForm} · activeGrants={credential.activeGrants ?? 0}</small>
              </span>
            </li>
          ))}
          {credentials.length === 0 ? <li className="sh-empty">尚无凭证</li> : null}
        </ul>
        <p className="sh-todo-segment-title">Grant</p>
        <ul className="sh-rows sh-admin-subrows">
          {grants.map((grant) => (
            <li key={grant.grantId} className="sh-row" data-starhive-grant={grant.grantId}>
              <span className="sh-row-main">
                <strong>{shortId(grant.grantId)} <span className={`sh-badge sh-badge-${grant.status === 'active' ? 'ok' : 'uncertain'}`}>{grant.status}</span></strong>
                <small>{grant.credId} · {grant.usesRemaining}/{grant.maxUses} · {grant.deliveryForm}</small>
                <small>expires {grant.expiresAt}</small>
              </span>
            </li>
          ))}
          {grants.length === 0 ? (
            <li className="sh-empty">{vault.unlocked ? '尚无 Grant' : '解锁后显示 Grant'}</li>
          ) : null}
        </ul>
      </article>
    </section>
  )
}
