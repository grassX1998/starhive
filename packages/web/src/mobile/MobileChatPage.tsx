import { isSubtaskSummary, type ChatSummary } from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import {
  delegationBadgeLabel,
  delegationCategoryOf,
  formatCompactId,
  isDelegationToolItem,
  parseDelegationPayload,
} from '../components/chat/delegationTool'
import {
  formatSendMessageRecipient,
  isSendMessageToolName,
  parseSendMessageTool,
  sendMessageBadgeLabel,
} from '../components/chat/sendMessageTool'
import { MarkdownView } from '../components/chat/MarkdownView'
import { TaskPlanReviewPanel } from '../components/chat/TaskStagingDrafts'
import { useChatSubscription } from '../components/chat/useChatSubscription'
import type { UiConnection } from '../conn/UiConnection'
import { DELEGATION_UI, SEND_MESSAGE_UI } from '../copy'
import { getClientBridge } from '../lib/clientBridge'
import { chatTitle } from '../state/chatStore'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileDiffSheet } from './MobileDiffSheet'
import { MobileInteractionDock } from './MobileInteractionDock'

export interface MobileChatPageProps {
  connection: UiConnection | null
  deviceId: string
  deviceHostname: string
  projectPath: string
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  onBack: () => void
  onOpenTerminal: () => void
  onToast: (message: string) => void
}

/**
 * Android / 移动端全屏单栏对话详情页：
 * - 复用 `useChatSubscription` 实时订阅消息流，默认折叠工具组为单行胶囊；
 * - 未决审批/提问自动吸底停靠在输入栏正上方（`MobileInteractionDock`）；
 * - 顶部提供 Plan / Diff / 更多 Bottom Sheet 快捷入口；
 * - 监听 `window.visualViewport` 动态贴合软键盘顶缘。
 */
export function MobileChatPage(props: MobileChatPageProps): ReactNode {
  const bridge = useMemo(() => getClientBridge(), [])
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [sheet, setSheet] = useState<'none' | 'plan' | 'diff' | 'more'>('none')
  const [keyboardOffset, setKeyboardOffset] = useState(0)
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const pinnedToBottomRef = useRef(true)

  const { state } = useChatSubscription({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.summary.chatId,
    connectionOpen: props.connectionOpen,
    deviceOnline: props.deviceOnline,
    engine: props.summary.engine,
    summary: props.summary,
    onNotice: props.onToast,
  })

  const planTasks = state.plan?.tasks ?? []
  const isRunning = state.turnState === 'running'

  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const sync = (): void => {
      const gap = Math.max(0, window.innerHeight - vv.height - vv.offsetTop)
      setKeyboardOffset(gap)
    }
    vv.addEventListener('resize', sync)
    vv.addEventListener('scroll', sync)
    return () => {
      vv.removeEventListener('resize', sync)
      vv.removeEventListener('scroll', sync)
    }
  }, [])

  const handleScroll = (): void => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const atBottom = distance <= 48
    pinnedToBottomRef.current = atBottom
    setShowScrollBottom(prev => (prev === !atBottom ? prev : !atBottom))
  }

  const scrollToBottom = (): void => {
    const el = scrollRef.current
    if (!el) return
    pinnedToBottomRef.current = true
    setShowScrollBottom(false)
    el.scrollTop = el.scrollHeight
  }

  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight
    }
  }, [state.items])

  const handleSend = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || props.connection === null || busy) return
    setBusy(true)
    try {
      await props.connection.sendChat(props.deviceId, props.summary.chatId, text)
      setDraft('')
      bridge.haptic('light')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleStop = async (): Promise<void> => {
    if (props.connection === null) return
    bridge.haptic('warning')
    try {
      await props.connection.interruptChat(props.deviceId, props.summary.chatId)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    }
  }

  const handleApprove = async (
    requestId: string,
    decision: 'once' | 'session' | 'reject',
  ): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.approveChat(props.deviceId, props.summary.chatId, requestId, decision)
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const handleAnswer = async (
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ): Promise<void> => {
    if (props.connection === null) return
    setBusy(true)
    try {
      await props.connection.chatAnswer(props.deviceId, props.summary.chatId, requestId, answer)
      bridge.haptic('success')
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const title = chatTitle(state) || props.summary.title?.trim() || `${props.summary.engine} 对话`

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, paddingBottom: keyboardOffset }}
      data-testid="mobile-chat-page"
    >
      <header className="m-appbar">
        <button type="button" className="m-icon-btn" aria-label="返回" onClick={props.onBack}>
          ←
        </button>
        <div className="m-appbar-title">
          <strong>{title}</strong>
          <small>
            {props.deviceHostname} ·{' '}
            {props.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? props.projectPath}
          </small>
        </div>
        <button type="button" className="m-icon-btn" onClick={() => setSheet('plan')}>
          Plan
        </button>
        <button type="button" className="m-icon-btn" onClick={() => setSheet('diff')}>
          Diff
        </button>
        <button type="button" className="m-icon-btn" aria-label="更多操作" onClick={() => setSheet('more')}>
          ⋯
        </button>
      </header>

      <div
        ref={scrollRef}
        className="m-scroll"
        data-testid="mobile-chat-scroll"
        onScroll={handleScroll}
        style={{ position: 'relative' }}
      >
        {props.summary.kind === 'task' ? (
          <TaskPlanReviewPanel
            connection={props.connection}
            connectionOpen={props.connectionOpen}
            deviceOnline={props.deviceOnline}
            deviceId={props.deviceId}
            chat={props.summary}
            onNotice={props.onToast}
          />
        ) : null}
        {state.items.length === 0 ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 28 }}>
            暂无消息，在下方输入指令开始对话。
          </div>
        ) : (
          state.items.map(item => {
            if (item.kind === 'user') {
              return (
                <div key={item.id} style={{ marginBottom: 10, marginLeft: 32, padding: '10px 12px', borderRadius: 12, background: 'var(--accent, #3b82f6)', color: '#fff', fontSize: 14, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                  {item.text}
                </div>
              )
            }
            if (item.kind === 'assistant') {
              return (
                <div
                  key={item.id}
                  className="m-md"
                  data-testid="mobile-assistant-msg"
                  style={{
                    marginBottom: 10,
                    padding: '10px 12px',
                    borderRadius: 12,
                    background: 'var(--bg-2, #151820)',
                    border: '1px solid var(--line, rgba(255,255,255,0.08))',
                    fontSize: 14,
                    wordBreak: 'break-word',
                    overflowWrap: 'anywhere',
                  }}
                >
                  <MarkdownView text={item.text} />
                </div>
              )
            }
            if (item.kind === 'tool') {
              if (item.toolKind === 'message' || isSendMessageToolName(item.name)) {
                const payload = parseSendMessageTool(item)
                const badge = sendMessageBadgeLabel(item.name, payload)
                const recipient =
                  payload.recipient !== undefined
                    ? formatSendMessageRecipient(payload.recipient)
                    : undefined
                return (
                  <div
                    key={item.id}
                    data-tool-kind="message"
                    style={{
                      marginBottom: 10,
                      padding: '8px 10px',
                      borderRadius: 10,
                      border: '1px solid rgba(124, 58, 237, 0.35)',
                      borderLeft: '3px solid var(--subrun, #7c3aed)',
                      background: 'rgba(124, 58, 237, 0.08)',
                      fontSize: 13,
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        flexWrap: 'wrap',
                        marginBottom: payload.body ? 6 : 0,
                        fontSize: 12,
                      }}
                    >
                      <strong style={{ color: 'var(--subrun, #a78bfa)' }}>{badge}</strong>
                      {recipient !== undefined ? (
                        <span className="muted">
                          {SEND_MESSAGE_UI.toPrefix} {recipient}
                        </span>
                      ) : null}
                      <span className="muted" style={{ marginLeft: 'auto' }}>
                        {item.status === 'failed'
                          ? SEND_MESSAGE_UI.statusFailed
                          : item.status === 'succeeded'
                            ? SEND_MESSAGE_UI.statusSent
                            : SEND_MESSAGE_UI.statusSending}
                      </span>
                    </div>
                    {payload.body ? (
                      <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                        {payload.body}
                      </div>
                    ) : item.summary ? (
                      <div className="muted">{item.summary}</div>
                    ) : null}
                  </div>
                )
              }
              if (isDelegationToolItem(item, true)) {
                const category = delegationCategoryOf(item)
                const badge = delegationBadgeLabel(item.name, category)
                const payload = parseDelegationPayload(item.input, item.output, item.detail)
                const isFailed = item.status === 'failed'
                const isRunningTool = item.status === 'running' || item.status === 'started'
                const accent = isFailed
                  ? 'var(--err, #ef4444)'
                  : isRunningTool
                    ? 'var(--run, #3b82f6)'
                    : 'var(--automerge, #0f766e)'
                return (
                  <details
                    key={item.id}
                    data-tool-id={item.toolId}
                    data-tool-kind="delegation"
                    open={isFailed}
                    style={{
                      marginBottom: 10,
                      padding: '8px 10px',
                      borderRadius: 10,
                      border: `1px solid color-mix(in srgb, ${accent} 35%, transparent)`,
                      borderLeft: `3px solid ${accent}`,
                      background: `color-mix(in srgb, ${accent} 8%, transparent)`,
                      fontSize: 13,
                    }}
                  >
                    <summary
                      style={{
                        cursor: 'pointer',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 6,
                        flexWrap: 'wrap',
                        fontSize: 12,
                      }}
                    >
                      <strong style={{ color: accent }}>{badge}</strong>
                      <span>{payload.title ?? item.summary ?? item.name}</span>
                      {payload.projectName !== undefined ? (
                        <span className="muted">· {payload.projectName}</span>
                      ) : null}
                      {payload.targetChatId !== undefined ? (
                        <span className="muted">#{formatCompactId(payload.targetChatId)}</span>
                      ) : null}
                      <span className="muted" style={{ marginLeft: 'auto' }}>
                        {isFailed
                          ? DELEGATION_UI.statusFailed
                          : isRunningTool
                            ? DELEGATION_UI.statusRunning
                            : DELEGATION_UI.statusSucceeded}
                      </span>
                    </summary>
                    {payload.instruction ? (
                      <pre
                        style={{
                          margin: '6px 0 0',
                          padding: '6px 8px',
                          borderRadius: 6,
                          background: 'var(--card, #fff)',
                          border: '1px solid var(--line, rgba(148,163,184,0.25))',
                          color: 'var(--text)',
                          fontFamily: 'var(--mono, ui-monospace, monospace)',
                          fontSize: 12,
                          lineHeight: 1.5,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {payload.instruction}
                      </pre>
                    ) : null}
                    {payload.prettyOutput ? (
                      <pre
                        style={{
                          margin: '6px 0 0',
                          padding: '6px 8px',
                          borderRadius: 6,
                          background: 'var(--card, #fff)',
                          border: '1px solid var(--line, rgba(148,163,184,0.25))',
                          color: isFailed ? 'var(--err, #b3362c)' : 'var(--text)',
                          fontFamily: 'var(--mono, ui-monospace, monospace)',
                          fontSize: 12,
                          lineHeight: 1.5,
                          whiteSpace: 'pre-wrap',
                          wordBreak: 'break-word',
                        }}
                      >
                        {payload.prettyOutput}
                      </pre>
                    ) : null}
                  </details>
                )
              }
              return (
                <details key={item.id} style={{ marginBottom: 8, padding: '8px 10px', borderRadius: 10, background: 'rgba(148,163,184,0.08)', fontSize: 12 }}>
                  <summary style={{ cursor: 'pointer' }}>{item.name} · {item.status}</summary>
                  {item.summary ? <pre className="m-diff-pre" style={{ marginTop: 6 }}>{item.summary}</pre> : null}
                </details>
              )
            }
            if (item.kind === 'notice') {
              return (
                <div
                  key={item.id}
                  role={item.tone === 'error' ? 'alert' : 'status'}
                  className={item.tone === 'error' ? 'mark-err small' : 'muted small'}
                  style={{ marginBottom: 8, padding: '8px 10px', borderRadius: 8 }}
                >
                  {item.text}
                </div>
              )
            }
            if (item.kind === 'reasoning') {
              return (
                <details
                  key={item.id}
                  style={{ marginBottom: 8, padding: '6px 10px', borderRadius: 8, fontSize: 12 }}
                >
                  <summary className="muted" style={{ cursor: 'pointer' }}>
                    思考过程{item.draft ? '（生成中…）' : ''}
                  </summary>
                  <div className="muted" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>
                    {item.text}
                  </div>
                </details>
              )
            }
            if (item.kind === 'diff') {
              return (
                <div
                  key={item.id}
                  className="muted small"
                  style={{ marginBottom: 8, padding: '6px 10px', borderRadius: 8 }}
                >
                  变更文件：{item.path}（+{item.added} / -{item.removed}）
                </div>
              )
            }
            return null
          })
        )}
        {state.error !== undefined ? (
          <div className="mark-err small" role="alert" style={{ padding: '8px 10px' }}>
            对话错误：{state.error.message}
          </div>
        ) : null}
      </div>

      {showScrollBottom ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0', flexShrink: 0 }}>
          <button
            type="button"
            className="m-chip"
            data-testid="mobile-scroll-bottom-btn"
            style={{ minHeight: 30, fontSize: 12 }}
            onClick={scrollToBottom}
          >
            ↓ 回到底部
          </button>
        </div>
      ) : null}

      {(() => {
        const readOnlySubtask = isSubtaskSummary(props.summary)
        if (readOnlySubtask) {
          return (
            <div
              className="m-composer muted small"
              data-testid="mobile-subtask-readonly-banner"
              style={{ justifyContent: 'center', padding: '10px 12px', textAlign: 'center' }}
            >
              跨项目只读子任务（由父任务托管），不支持直接输入或审批操作
            </div>
          )
        }
        return (
          <>
            <MobileInteractionDock
              approvals={state.approvals}
              {...(state.questions !== undefined ? { questions: state.questions } : {})}
              busy={busy || !props.connectionOpen || !props.deviceOnline}
              onApprove={(id, dec) => void handleApprove(id, dec)}
              onAnswer={(id, ans) => void handleAnswer(id, ans)}
            />

            <div className="m-composer">
              <textarea
                aria-label="输入消息"
                rows={1}
                value={draft}
                disabled={!props.connectionOpen || !props.deviceOnline}
                onChange={e => setDraft(e.target.value)}
                placeholder={props.deviceOnline ? '给 Agent 发送指令…' : '目标设备已离线'}
              />
              {isRunning ? (
                <Button
                  size="sm"
                  disabled={!props.connectionOpen || !props.deviceOnline}
                  style={{ minHeight: 40, background: 'var(--err, #ef4444)', color: '#fff' }}
                  onClick={() => void handleStop()}
                >
                  停止
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  style={{ minHeight: 40 }}
                  disabled={!draft.trim() || busy || !props.connectionOpen || !props.deviceOnline}
                  onClick={() => void handleSend()}
                >
                  发送
                </Button>
              )}
            </div>
          </>
        )
      })()}

      <MobileBottomSheet open={sheet === 'plan'} title="计划进度 (Plan)" onClose={() => setSheet('none')}>
        {planTasks.length > 0 ? (
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {planTasks.map((task, i) => (
              <li
                key={i}
                style={{
                  padding: '8px 0',
                  borderBottom: '1px solid var(--line, rgba(255,255,255,0.08))',
                  fontSize: 13,
                }}
              >
                {task.status === 'completed' ? '✅' : task.status === 'in_progress' ? '🔄' : '⬜'}{' '}
                {task.text}
              </li>
            ))}
          </ul>
        ) : (
          <div className="muted small">当前对话尚未生成结构化计划步骤。</div>
        )}
      </MobileBottomSheet>

      <MobileDiffSheet
        open={sheet === 'diff'}
        deviceId={props.deviceId}
        projectPath={props.projectPath}
        connection={props.connection}
        onClose={() => setSheet('none')}
      />

      <MobileBottomSheet open={sheet === 'more'} title="对话操作" onClose={() => setSheet('none')}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <Button
            style={{ minHeight: 44 }}
            onClick={() => {
              setSheet('none')
              props.onOpenTerminal()
            }}
          >
            打开该项目终端
          </Button>
        </div>
      </MobileBottomSheet>
    </div>
  )
}
