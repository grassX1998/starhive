/**
 * `web-conv` — the real conversation view (M1).
 *
 * Upper block: the stock `conversation.content` factory in `embedded` variant
 * (the M0-admitted reusable unit), bound to the retained main session when the
 * active platform Conversation has one. Its stock composer is hidden because
 * control submission is owned by the starhive composer below it.
 *
 * Composer: `conversations/open` + `tasks/submit(entry=direct)`; the visible
 * text cursor of `transcript/read` is the composite cursor returned by control.
 *
 * M1 uses pull/manual refresh; live event projection is M2.
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { ComponentType, FormEvent, ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'
import type { SessionListSnapshot, SessionsService, SlotComponentProps } from '../client-context'
import type { StarhiveApi } from '../api/client'
import { randomUuid } from '../uuid'
import type {
  AgentDefinitionView,
  ConversationView as ConversationRecord,
  TaskView,
  TranscriptPageView,
} from '../api/types'

/** Factory-local `views` slot: the stock chat View. */
function ChatViewSeat(props: { renderSlot(name: string, props?: Record<string, unknown>): ReactNode }) {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

export interface ConversationViewProps {
  readonly api: StarhiveApi
  readonly sessions: SessionsService
}

function useSessionList(sessions: SessionsService): SessionListSnapshot {
  return useSyncExternalStore(
    sessions.list.subscribe,
    sessions.list.getSnapshot,
    sessions.list.getSnapshot,
  )
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Render one agent selector option label. */
function agentLabel(agent: AgentDefinitionView): string {
  return `${agent.name}@${agent.version} · ${agent.runtime} · ${agent.deviceId}`
}

export function ConversationView({
  api,
  sessions,
  renderFactorySlot,
}: ConversationViewProps & Pick<SlotComponentProps, 'renderFactorySlot'>) {
  const sessionList = useSessionList(sessions)
  const [agents, setAgents] = useState<readonly AgentDefinitionView[]>([])
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>()
  const [conversation, setConversation] = useState<ConversationRecord | null>(null)
  const [prompt, setPrompt] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lastTask, setLastTask] = useState<TaskView | null>(null)
  const [transcript, setTranscript] = useState<TranscriptPageView | null>(null)

  const selectedAgent = useMemo(
    () => agents.find((agent) => agent.id === selectedAgentId),
    [agents, selectedAgentId],
  )

  // Load definitions once, then reuse/open the direct conversation for the pair.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const list = await api.agentsList()
        if (cancelled) return
        setAgents(list)
        const first = list.find((agent) => agent.runtime === 'dsh') ?? list[0]
        if (first !== undefined) setSelectedAgentId(first.id)
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api])

  useEffect(() => {
    if (selectedAgent === undefined) {
      setConversation(null)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const list = await api.conversationsList({
          agentDefId: selectedAgent.id,
          deviceId: selectedAgent.deviceId,
        })
        if (cancelled) return
        setConversation(list[list.length - 1] ?? null)
        setLastTask(null)
        setTranscript(null)
        setError(null)
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api, selectedAgent])

  // Retain the active native session so the factory's session-maybe binding
  // resolves. Node-side sessions are not on this Host in M1, so absence is a
  // normal empty state, not an error.
  const activeSessionId = useMemo(() => {
    const index = conversation?.activeSessionIndex
    if (conversation === null || index === undefined) return undefined
    return conversation.sessionRefs[index]?.nativeSessionId
  }, [conversation])

  useEffect(() => {
    if (activeSessionId === undefined) return
    if (sessionList.phase !== 'ready' || !sessionList.ids.includes(activeSessionId)) return
    const reference = sessions.retain(activeSessionId, { source: 'mainView' })
    return () => reference.release()
  }, [activeSessionId, sessionList, sessions])

  const refreshTranscript = useCallback(async () => {
    if (conversation === null) return
    if (activeSessionId === undefined) {
      setTranscript(null)
      return
    }
    try {
      setTranscript(await api.transcriptRead({ conversationId: conversation.id }))
      setError(null)
    } catch (transcriptError) {
      setTranscript(null)
      setError(errorMessage(transcriptError))
    }
  }, [activeSessionId, api, conversation])

  const send = async (event: FormEvent) => {
    event.preventDefault()
    if (selectedAgent === undefined || prompt.trim().length === 0 || busy) return
    setBusy(true)
    setError(null)
    try {
      let current = conversation
      if (current === null) {
        const opened = await api.conversationsOpen({
          agentDefId: selectedAgent.id,
          deviceId: selectedAgent.deviceId,
          topicKey: `web-conv:${selectedAgent.id}:${selectedAgent.deviceId}`,
          title: `${selectedAgent.name} 对话`,
        })
        current = opened.conversation
        setConversation(current)
      }
      const submitted = await api.tasksSubmit({
        agentDefId: selectedAgent.id,
        version: selectedAgent.version,
        deviceId: selectedAgent.deviceId,
        prompt: prompt.trim(),
        draftId: randomUuid(),
      })
      setLastTask(submitted.task)
      setNotice(
        submitted.created
          ? `已受理任务 ${submitted.task.task.taskId}（${submitted.task.task.status}）`
          : `复用已有任务 ${submitted.task.task.taskId}（${submitted.task.task.status}）`,
      )
      setPrompt('')
      void refreshTranscript()
    } catch (sendError) {
      setError(errorMessage(sendError))
      setNotice(null)
    } finally {
      setBusy(false)
    }
  }

  const embedded = renderFactorySlot(
    'conversation.content',
    {
      variant: 'embedded',
      phase: activeSessionId === undefined ? 'hero' : 'active',
      hero: activeSessionId === undefined,
    },
    { slots: { views: ChatViewSeat as ComponentType<any> } },
  )

  return (
    <section className="sh-conv" data-starhive-view="conv" aria-labelledby="sh-conv-title">
      <div className="sh-conv-head">
        <div>
          <p className="sh-placeholder-eyebrow">子 agent 对话</p>
          <h1 id="sh-conv-title">直接受理</h1>
        </div>
        <label className="sh-field sh-field-inline">
          <span>目标 agent</span>
          <select
            data-starhive-agent-select
            value={selectedAgentId ?? ''}
            onChange={(event) => setSelectedAgentId(event.target.value || undefined)}
          >
            {agents.length === 0 ? <option value="">（无 agent 定义）</option> : null}
            {agents.map((agent) => (
              <option key={`${agent.id}@${agent.version}`} value={agent.id}>
                {agentLabel(agent)}
              </option>
            ))}
          </select>
        </label>
      </div>

      <p className="sh-conv-note" data-starhive-conv-note>
        子 agent 直接对话走统一受理链（conversations.open + tasks.submit）；主对话由 stock conversation 直调本机会话。
      </p>

      <p className="sh-conv-meta" data-starhive-conversation={conversation?.id ?? ''}>
        <Icon id="chat" size={14} />
        <span>
          {conversation === null
            ? '尚未打开会话；发送后由 conversations/open 建立'
            : `会话 ${conversation.id} · 原生 session ${activeSessionId ?? '（未绑定）'}`}
        </span>
        {transcript !== null ? (
          <span className="sh-conv-cursor" data-starhive-cursor={transcript.nextCursor ?? ''}>
            游标 nextSeq={transcript.nextSeq} · events={transcript.events.length}
          </span>
        ) : null}
        <button type="button" className="sh-link" onClick={() => void refreshTranscript()} disabled={conversation === null}>
          刷新 transcript
        </button>
      </p>

      <div className="sh-conv-embed" data-starhive-embed="conversation.content">
        {embedded}
        {activeSessionId === undefined ? (
          <p className="sh-conv-empty" data-starhive-embed-empty>
            当前会话尚未绑定原生 session；node 执行侧接入后由 sessionRefs 绑定。
          </p>
        ) : null}
      </div>

      <form className="sh-composer" data-starhive-conv-composer onSubmit={(event) => void send(event)}>
        <textarea
          className="sh-composer-input"
          data-starhive-conv-input
          value={prompt}
          placeholder="向选中的子 agent 发送任务（entry=direct）"
          onChange={(event) => setPrompt(event.target.value)}
          rows={3}
        />
        <div className="sh-composer-foot">
          <span className="sh-composer-hint">
            {lastTask === null
              ? '提交后可在「管理」页查看任务状态'
              : `最近任务 ${lastTask.task.taskId} · ${lastTask.task.status}`}
          </span>
          <button
            type="submit"
            className="sh-button sh-button-primary"
            data-starhive-action="send-prompt"
            disabled={busy || selectedAgent === undefined || prompt.trim().length === 0}
          >
            {busy ? '提交中…' : '发送任务'}
          </button>
        </div>
      </form>

      {notice !== null ? <p className="sh-notice" data-starhive-notice="ok">{notice}</p> : null}
      {error !== null ? <p className="sh-notice sh-notice-error" data-starhive-notice="error">{error}</p> : null}
    </section>
  )
}
