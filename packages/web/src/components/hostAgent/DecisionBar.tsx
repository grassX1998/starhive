import type { HostAgentPendingDecision } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import styles from './HostAgentDrawer.module.css'

export interface DecisionBarProps {
  decisions: readonly HostAgentPendingDecision[]
  disabled: boolean
  onAnswerApproval: (
    chatId: string,
    requestId: string,
    decision: 'once' | 'session' | 'reject',
  ) => Promise<boolean>
  onAnswerQuestion: (
    chatId: string,
    requestId: string,
    questionKey: string,
    answerValue: string,
  ) => Promise<boolean>
}

export function DecisionBar(props: DecisionBarProps): ReactNode {
  const [busyId, setBusyId] = useState<string | null>(null)
  const [customReply, setCustomReply] = useState<Record<string, string>>({})

  if (props.decisions.length === 0) return null

  return (
    <div style={{ padding: '8px 16px', borderBottom: '1px solid var(--line)' }}>
      <div className={styles.card}>
        <div className={styles.cardRow}>
          <strong>待你拍板的子任务决策（{props.decisions.length}）</strong>
          <span className={styles.muted}>点击直接转发给对应子任务继续推进</span>
        </div>
        {props.decisions.map(item => {
          const busy = props.disabled || busyId === item.requestId
          const options =
            item.questionOptions ??
            (item.options ?? []).map(label => ({ label, value: label }))
          const questionKey = item.questionKey
          const canQuickAnswerQuestion =
            questionKey !== undefined && item.multiQuestion !== true
          const canCustomInput = canQuickAnswerQuestion && item.allowOther !== false

          return (
            <div key={`${item.chatId}:${item.requestId}`} className={styles.pre}>
              <div className={styles.cardRow}>
                <span>
                  <strong>[{item.kind === 'approval' ? '审批' : '提问'}]</strong> {item.taskTitle}
                </span>
                <span className={styles.muted}>{item.chatId}</span>
              </div>
              <div style={{ margin: '6px 0' }}>{item.summary}</div>
              {item.kind === 'approval' ? (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  {(['once', 'session', 'reject'] as const).map(dec => (
                    <button
                      key={dec}
                      type="button"
                      className={`${styles.btn} ${
                        dec === 'once'
                          ? styles.btnPrimary
                          : dec === 'reject'
                            ? styles.btnDanger
                            : ''
                      }`}
                      disabled={busy}
                      onClick={async () => {
                        setBusyId(item.requestId)
                        try {
                          await props.onAnswerApproval(item.chatId, item.requestId, dec)
                        } finally {
                          setBusyId(null)
                        }
                      }}
                    >
                      {dec === 'once' ? '允许本次' : dec === 'session' ? '本会话信任' : '拒绝'}
                    </button>
                  ))}
                </div>
              ) : !canQuickAnswerQuestion ? (
                <div className={styles.muted}>
                  该子任务包含多题交互提问，请直接对管家说出决定或切换到对应任务会话作答。
                </div>
              ) : (
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                  {options.map(opt => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      disabled={busy}
                      onClick={async () => {
                        setBusyId(item.requestId)
                        try {
                          await props.onAnswerQuestion(
                            item.chatId,
                            item.requestId,
                            questionKey,
                            opt.value,
                          )
                        } finally {
                          setBusyId(null)
                        }
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                  {canCustomInput ? (
                    <>
                      <input
                        aria-label={`自定义回复 ${item.taskTitle}`}
                        className={styles.select}
                        placeholder="或输入自定义决策..."
                        value={customReply[item.requestId] ?? ''}
                        onChange={e =>
                          setCustomReply(prev => ({ ...prev, [item.requestId]: e.target.value }))
                        }
                      />
                      <button
                        type="button"
                        className={styles.btn}
                        disabled={busy || (customReply[item.requestId]?.trim().length ?? 0) === 0}
                        onClick={async () => {
                          const text = customReply[item.requestId]?.trim()
                          if (!text) return
                          setBusyId(item.requestId)
                          try {
                            const ok = await props.onAnswerQuestion(
                              item.chatId,
                              item.requestId,
                              questionKey,
                              text,
                            )
                            if (ok) {
                              setCustomReply(prev => ({ ...prev, [item.requestId]: '' }))
                            }
                          } finally {
                            setBusyId(null)
                          }
                        }}
                      >
                        回复
                      </button>
                    </>
                  ) : null}
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
