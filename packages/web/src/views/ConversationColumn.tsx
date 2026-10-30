/**
 * Permanent conversation column (v3, docs/21 §1.3 `web-conv`).
 *
 * The stock conversation panel is never selected; instead this column reuses
 * the stock `conversation.content` factory in `embedded` variant for the
 * transcript body, and owns the session picker plus the DeepSeek-style
 * composer. Control submission stays on the unified acceptance chain:
 * `conversations/open` → `tasks/submit(entry=direct)`.
 *
 * Historical/remote conversations are additionally projected through
 * `transcript/read`; the visible cursor is control's composite cursor.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ComponentType, FormEvent, ReactNode } from 'react'
import { Icon } from '@starhive/web-icons'
import type { SessionListSnapshot, SessionsService, SlotComponentProps } from '../client-context'
import type { StarhiveApi } from '../api/client'
import { titleFromMessage } from '../conversation-title'
import { randomUuid } from '../uuid'
import type {
  AgentDefinitionView,
  ConversationView as ConversationRecord,
  TaskView,
  TranscriptPageView,
} from '../api/types'

/** Factory-local `views` slot: the stock chat View. */
function ChatViewSeat(props: {
  renderSlot(name: string, props?: Record<string, unknown>): ReactNode
}) {
  return <>{props.renderSlot('conversation.session', { view: 'chat' })}</>
}

export interface ConversationColumnProps {
  readonly api: StarhiveApi
  readonly sessions: SessionsService
  readonly renderFactorySlot: SlotComponentProps['renderFactorySlot']
  /** Incremented by the rail's "new conversation" button. */
  readonly newConversationNonce: number
}

const ORIGIN_LABELS: Readonly<Record<ConversationRecord['origin'], string>> = {
  direct: '直接',
  relayed: '中转',
  agent_message: 'agent 消息',
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function shortId(value: string): string {
  return value.length > 18 ? `${value.slice(0, 12)}…${value.slice(-4)}` : value
}

function formatTime(iso: string): string {
  return iso.length >= 16 ? `${iso.slice(5, 10)} ${iso.slice(11, 16)}` : iso
}

function agentLabel(agent: AgentDefinitionView): string {
  return `${agent.name} · ${agent.modelGroup ?? agent.runtime}`
}

function conversationTitle(conversation: ConversationRecord): string {
  return conversation.title ?? '新会话'
}

function useSessionList(sessions: SessionsService): SessionListSnapshot {
  return useSyncExternalStore(
    sessions.list.subscribe,
    sessions.list.getSnapshot,
    sessions.list.getSnapshot,
  )
}

function transcriptExcerpt(data: unknown): string {
  if (data === undefined || data === null) return ''
  const text = typeof data === 'string' ? data : JSON.stringify(data)
  return text.length > 140 ? `${text.slice(0, 140)}…` : text
}

export function ConversationColumn({
  api,
  sessions,
  renderFactorySlot,
  newConversationNonce,
}: ConversationColumnProps) {
  const sessionList = useSessionList(sessions)
  const [agents, setAgents] = useState<readonly AgentDefinitionView[]>([])
  const [conversations, setConversations] = useState<readonly ConversationRecord[]>([])
  const [selectedConversationId, setSelectedConversationId] = useState<string | null>(null)
  const [selectedAgentId, setSelectedAgentId] = useState<string | undefined>()
  const [topicKey, setTopicKey] = useState<string | undefined>()
  const [prompt, setPrompt] = useState('')
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [lastTask, setLastTask] = useState<TaskView | null>(null)
  const [transcript, setTranscript] = useState<TranscriptPageView | null>(null)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)
  const [renaming, setRenaming] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const pickerRef = useRef<HTMLButtonElement>(null)
  const pillRef = useRef<HTMLButtonElement>(null)
  const renameInputRef = useRef<HTMLInputElement>(null)
  const renameStateRef = useRef<'idle' | 'editing' | 'saving'>('idle')

  const selectedConversation = useMemo(
    () => conversations.find((conversation) => conversation.id === selectedConversationId) ?? null,
    [conversations, selectedConversationId],
  )
  const selectedAgent = useMemo(
    () => agents.find((agent) => agent.id === selectedAgentId),
    [agents, selectedAgentId],
  )
  const currentDraftKey = selectedConversationId ?? '__new__'

  const refreshConversations = useCallback(async (): Promise<readonly ConversationRecord[]> => {
    const list = await api.conversationsList()
    setConversations(list)
    return list
  }, [api])

  // Load AgentDefinitions and the unified history once.
  useEffect(() => {
    let cancelled = false
    void (async () => {
      try {
        const [agentList, conversationList] = await Promise.all([
          api.agentsList(),
          api.conversationsList(),
        ])
        if (cancelled) return
        setAgents(agentList)
        setConversations(conversationList)
        const latest = conversationList[0]
        if (latest !== undefined) {
          setSelectedConversationId(latest.id)
          setSelectedAgentId(latest.agentDefId)
          setTopicKey(latest.topicKey)
        } else {
          const first = agentList.find((agent) => agent.runtime === 'dsh') ?? agentList[0]
          if (first !== undefined) setSelectedAgentId(first.id)
        }
      } catch (loadError) {
        if (!cancelled) setError(errorMessage(loadError))
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api])

  // Retain the active native session so the embedded factory can resolve it.
  const activeSessionId = useMemo(() => {
    const index = selectedConversation?.activeSessionIndex
    if (selectedConversation === null || index === undefined) return undefined
    return selectedConversation.sessionRefs[index]?.nativeSessionId
  }, [selectedConversation])

  useEffect(() => {
    if (activeSessionId === undefined) return
    if (sessionList.phase !== 'ready' || !sessionList.ids.includes(activeSessionId)) return
    const reference = sessions.retain(activeSessionId, { source: 'starhiveChatColumn' })
    return () => reference.release()
  }, [activeSessionId, sessionList, sessions])

  const loadTranscript = useCallback(
    async (conversation: ConversationRecord | null) => {
      if (conversation === null) {
        setTranscript(null)
        return
      }
      const index = conversation.activeSessionIndex
      const sessionId =
        index === undefined ? undefined : conversation.sessionRefs[index]?.nativeSessionId
      if (sessionId === undefined) {
        setTranscript(null)
        return
      }
      try {
        setTranscript(await api.transcriptRead({ conversationId: conversation.id }))
      } catch (transcriptError) {
        setTranscript(null)
        setError(errorMessage(transcriptError))
      }
    },
    [api],
  )

  useEffect(() => {
    void loadTranscript(selectedConversation)
  }, [loadTranscript, selectedConversation])

  const selectConversation = useCallback(
    (conversation: ConversationRecord) => {
      setDrafts((current) => ({ ...current, [currentDraftKey]: prompt }))
      setSelectedConversationId(conversation.id)
      setSelectedAgentId(conversation.agentDefId)
      setTopicKey(conversation.topicKey)
      setPrompt(drafts[conversation.id] ?? '')
      setLastTask(null)
      setNotice(null)
      setError(null)
      setHistoryOpen(false)
      setModelOpen(false)
      pickerRef.current?.focus()
    },
    [currentDraftKey, drafts, prompt],
  )

  /** Rail "new conversation": open a fresh control conversation, then select it. */
  const openNewConversation = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const agent = selectedAgent
      if (agent === undefined) throw new Error('请先选择 agent，再新建会话')
      // No title: the control row stays NULL until the first message succeeds.
      const nextTopicKey = `web-conv:new:${randomUuid()}`
      const opened = await api.conversationsOpen({
        agentDefId: agent.id,
        deviceId: agent.deviceId,
        topicKey: nextTopicKey,
      })
      // Creation succeeded, so only now move the selection and draft.
      setDrafts((current) => ({ ...current, [currentDraftKey]: prompt }))
      setSelectedConversationId(opened.conversation.id)
      setSelectedAgentId(opened.conversation.agentDefId)
      setTopicKey(opened.conversation.topicKey ?? nextTopicKey)
      setPrompt('')
      setTranscript(null)
      setLastTask(null)
      setNotice(null)
      await refreshConversations()
    } catch (openError) {
      setError(errorMessage(openError))
    } finally {
      setBusy(false)
    }
  }, [api, currentDraftKey, prompt, refreshConversations, selectedAgent])

  useEffect(() => {
    if (newConversationNonce === 0) return
    void openNewConversation()
    // The nonce is the trigger; other values are read at click time.
  }, [newConversationNonce])

  // Close the two popups on outside click / Escape (mutually exclusive).
  useEffect(() => {
    if (!historyOpen && !modelOpen) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if (historyOpen) {
        setHistoryOpen(false)
        pickerRef.current?.focus()
      }
      if (modelOpen) {
        setModelOpen(false)
        pillRef.current?.focus()
      }
    }
    const onClick = (event: MouseEvent) => {
      const target = event.target
      if (!(target instanceof Element)) return
      if (historyOpen && target.closest('.sh-chat-head') === null) setHistoryOpen(false)
      if (modelOpen && target.closest('.sh-composer') === null) setModelOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('click', onClick)
    }
  }, [historyOpen, modelOpen])

  const send = async (event: FormEvent) => {
    event.preventDefault()
    const text = prompt.trim()
    const agent = selectedAgent
    if (agent === undefined || text.length === 0 || busy) return
    setBusy(true)
    setError(null)
    setModelOpen(false)
    try {
      // Reuse the server-persisted topic key for an existing conversation. A
      // brand-new conversation gets a per-conversation key so retries cannot
      // collapse two distinct drafts into one conversation.
      let nextTopicKey: string
      if (selectedConversation === null) {
        nextTopicKey = `web-conv:new:${randomUuid()}`
      } else {
        const persistedTopicKey = selectedConversation.topicKey ?? topicKey
        if (persistedTopicKey === undefined) {
          throw new Error('当前会话缺少稳定标识，暂时无法发送')
        }
        nextTopicKey = persistedTopicKey
      }
      const opened = await api.conversationsOpen({
        agentDefId: agent.id,
        deviceId: agent.deviceId,
        topicKey: nextTopicKey,
      })
      const conversation = opened.conversation
      // Creation/selection only moves after the open succeeded.
      setSelectedConversationId(conversation.id)
      setSelectedAgentId(conversation.agentDefId)
      setTopicKey(conversation.topicKey ?? nextTopicKey)
      const submitted = await api.tasksSubmit({
        agentDefId: agent.id,
        version: agent.version,
        deviceId: agent.deviceId,
        prompt: text,
        draftId: randomUuid(),
        conversationId: conversation.id,
      })
      setLastTask(submitted.task)
      setNotice(
        submitted.created
          ? `已受理任务 ${submitted.task.task.taskId}（${submitted.task.task.status}）`
          : `复用已有任务 ${submitted.task.task.taskId}（${submitted.task.task.status}）`,
      )
      setDrafts((current) => ({ ...current, [currentDraftKey]: '', [conversation.id]: '' }))
      setPrompt('')
      if (conversation.title === undefined) {
        try {
          const renamed = await api.conversationsRename({
            conversationId: conversation.id,
            title: titleFromMessage(text),
          })
          setConversations((current) =>
            current.map((item) => (item.id === renamed.id ? renamed : item)),
          )
        } catch {
          // Auto-naming is best-effort; the accepted message is not blocked.
        }
      }
      await refreshConversations()
      await loadTranscript(conversation)
    } catch (sendError) {
      setError(errorMessage(sendError))
      setNotice(null)
    } finally {
      setBusy(false)
    }
  }

  const beginRename = useCallback((conversation: ConversationRecord) => {
    renameStateRef.current = 'editing'
    setRenameValue(conversation.title ?? '')
    setRenaming(true)
    setHistoryOpen(false)
    window.setTimeout(() => renameInputRef.current?.select(), 0)
  }, [])

  const cancelRename = useCallback(() => {
    renameStateRef.current = 'idle'
    setRenaming(false)
  }, [])

  /** Enter/blur commits; empty input or an unchanged title is a no-op. */
  const commitRename = useCallback(async () => {
    if (renameStateRef.current !== 'editing') return
    const conversation = selectedConversation
    renameStateRef.current = 'idle'
    setRenaming(false)
    if (conversation === null) return
    const nextTitle = renameValue.trim()
    if (nextTitle.length === 0 || nextTitle === (conversation.title ?? '')) return

    renameStateRef.current = 'saving'
    try {
      const renamed = await api.conversationsRename({
        conversationId: conversation.id,
        title: nextTitle,
      })
      setConversations((current) =>
        current.map((item) => (item.id === renamed.id ? renamed : item)),
      )
      setError(null)
    } catch (renameError) {
      setError(errorMessage(renameError))
    } finally {
      renameStateRef.current = 'idle'
    }
  }, [api, renameValue, selectedConversation])

  const title = selectedConversation === null ? '新会话' : conversationTitle(selectedConversation)
  const meta =
    selectedConversation === null
      ? `${selectedAgent === undefined ? '未选择 agent' : agentLabel(selectedAgent)} · 新草稿`
      : `${ORIGIN_LABELS[selectedConversation.origin]} · ${selectedAgent?.name ?? selectedConversation.agentDefId} · ${selectedConversation.deviceId} · ${formatTime(selectedConversation.createdAt)}`
  const modelLabel = selectedAgent === undefined ? '未选择 agent' : agentLabel(selectedAgent)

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
    <section className="sh-chat" data-starhive-chat aria-label="常驻对话">
      <header className="sh-chat-head">
        <div className="sh-session-head">
          <button
            type="button"
            ref={pickerRef}
            className="sh-session-picker"
            data-starhive-session-picker
            aria-expanded={historyOpen}
            aria-controls="sh-session-history"
            onClick={() => {
              setModelOpen(false)
              setHistoryOpen((value) => !value)
            }}
          >
            <span>
              <strong>{title}</strong>
              <small>{meta}</small>
            </span>
            <Icon id="chevron-down" size={16} />
          </button>
          {selectedConversation !== null && !renaming ? (
            <button
              type="button"
              className="sh-session-rename"
              data-starhive-action="rename-conversation"
              title="重命名会话"
              aria-label="重命名会话"
              onClick={() => beginRename(selectedConversation)}
            >
              <Icon id="pencil" size={14} />
            </button>
          ) : null}
          {renaming ? (
            <div className="sh-session-rename-form" data-starhive-rename-form>
              <input
                ref={renameInputRef}
                data-starhive-rename-input
                aria-label="会话标题"
                placeholder="新会话"
                value={renameValue}
                onChange={(event) => setRenameValue(event.target.value)}
                onBlur={() => void commitRename()}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') {
                    event.preventDefault()
                    cancelRename()
                  } else if (event.key === 'Enter') {
                    event.preventDefault()
                    void commitRename()
                  }
                }}
              />
            </div>
          ) : null}
        </div>
        {historyOpen ? (
          <div
            id="sh-session-history"
            className="sh-session-history"
            data-starhive-session-history
          >
            <small>历史对话 · {conversations.length}</small>
            {conversations.length === 0 ? (
              <p className="sh-empty">暂无历史会话</p>
            ) : (
              conversations.map((conversation) => {
                const agent = agents.find((item) => item.id === conversation.agentDefId)
                return (
                  <button
                    key={conversation.id}
                    type="button"
                    className="sh-session-option"
                    data-starhive-session-id={conversation.id}
                    aria-current={conversation.id === selectedConversationId ? 'true' : undefined}
                    onClick={() => selectConversation(conversation)}
                  >
                    <strong>{conversationTitle(conversation)}</strong>
                    <small>
                      {ORIGIN_LABELS[conversation.origin]} ·{' '}
                      {agent?.name ?? conversation.agentDefId} · {conversation.deviceId} ·{' '}
                      {formatTime(conversation.createdAt)}
                    </small>
                  </button>
                )
              })
            )}
          </div>
        ) : null}
      </header>

      <div className="sh-chat-body" data-starhive-chat-body>
        <div className="sh-chat-embed" data-starhive-embed="conversation.content">
          {embedded}
          {activeSessionId === undefined ? (
            <p className="sh-chat-embed-empty" data-starhive-embed-empty>
              这个会话还没有开始执行；发送第一条消息后会自动建立执行会话。
            </p>
          ) : null}
        </div>
        {transcript === null ? null : (
          <div className="sh-transcript" data-starhive-transcript>
            <div className="sh-transcript-head">
              <span>消息记录 · 最近 {transcript.events.length} 条</span>
              <button
                type="button"
                className="sh-link"
                data-starhive-action="refresh-transcript"
                onClick={() => void loadTranscript(selectedConversation)}
              >
                刷新
              </button>
            </div>
            <ul className="sh-transcript-events">
              {transcript.events.slice(-20).map((event) => (
                <li
                  key={`${event.streamId}:${event.epoch}:${event.seq}`}
                  data-starhive-transcript-event={event.seq}
                >
                  {formatTime(event.occurredAt)} · {transcriptExcerpt(event.data)}
                </li>
              ))}
              {transcript.events.length === 0 ? <li>暂无消息</li> : null}
            </ul>
          </div>
        )}
      </div>

      <form className="sh-composer" data-starhive-composer onSubmit={(event) => void send(event)}>
        <textarea
          className="sh-composer-input"
          data-starhive-composer-input
          aria-label="消息"
          placeholder="发送消息…"
          value={prompt}
          onChange={(event) => setPrompt(event.target.value)}
        />
        <div className="sh-composer-bottom">
          <button
            type="button"
            ref={pillRef}
            className="sh-model-pill"
            data-starhive-model-pill
            aria-expanded={modelOpen}
            aria-controls="sh-model-menu"
            onClick={() => {
              setHistoryOpen(false)
              setModelOpen((value) => !value)
            }}
          >
            <span>{modelLabel}</span>
            <Icon id="chevron-down" size={12} />
          </button>
          <button
            type="submit"
            className="sh-send"
            data-starhive-send
            aria-label="发送消息"
            title="发送消息"
            disabled={busy || selectedAgent === undefined || prompt.trim().length === 0}
          >
            <Icon id="arrow-up" size={18} />
          </button>
        </div>
        {modelOpen ? (
          <div id="sh-model-menu" className="sh-model-menu" data-starhive-model-menu>
            <small>agent / 模型组 · 纯界面选择</small>
            {agents.length === 0 ? (
              <p className="sh-empty">无 agent 定义</p>
            ) : (
              agents.map((agent) => (
                <button
                  key={`${agent.id}@${agent.version}`}
                  type="button"
                  data-starhive-model-option={agent.id}
                  aria-pressed={agent.id === selectedAgentId}
                  onClick={() => {
                    setSelectedAgentId(agent.id)
                    setTopicKey(undefined)
                    setModelOpen(false)
                    pillRef.current?.focus()
                  }}
                >
                  {agentLabel(agent)}
                </button>
              ))
            )}
          </div>
        ) : null}
      </form>

      {notice !== null ? (
        <p className="sh-notice" data-starhive-notice="ok" role="status">
          {notice}
        </p>
      ) : null}
      {error !== null ? (
        <p className="sh-notice sh-notice-error" data-starhive-notice="error" role="alert">
          {error}
        </p>
      ) : null}
      {lastTask === null ? null : (
        <p className="sh-chat-last-task" data-starhive-last-task={lastTask.task.taskId}>
          最近任务 {shortId(lastTask.task.taskId)} · {lastTask.task.status}
        </p>
      )}
    </section>
  )
}
