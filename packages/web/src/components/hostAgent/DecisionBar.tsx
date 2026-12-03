import type { HostAgentPendingDecision, HostAgentPendingQuestion } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import styles from './HostAgentView.module.css'

export interface DecisionBarProps {
  decisions: readonly HostAgentPendingDecision[]
  disabled: boolean
  onOpenTask?: (chatId: string, projectPath: string) => void
  onAnswerApproval: (
    chatId: string,
    requestId: string,
    decision: 'once' | 'session' | 'reject',
  ) => Promise<boolean>
  onAnswerQuestion: (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
  ) => Promise<boolean>
}

interface QuestionDraft {
  selected: Record<string, string[]>
  custom: Record<string, string>
}

const EMPTY_DRAFT: QuestionDraft = { selected: {}, custom: {} }

function normalizeQuestions(item: HostAgentPendingDecision): HostAgentPendingQuestion[] {
  if (item.questions !== undefined && item.questions.length > 0) {
    return item.questions
  }
  if (item.questionKey !== undefined && item.multiQuestion !== true) {
    const options =
      item.questionOptions ??
      (item.options ?? []).map(label => ({ label, value: label }))
    return [
      {
        key: item.questionKey,
        question: item.summary,
        options,
        ...(item.allowOther !== undefined ? { allowOther: item.allowOther } : {}),
        required: true,
      },
    ]
  }
  return []
}

function answerValuesFor(q: HostAgentPendingQuestion, draft: QuestionDraft): string[] {
  const values = [...(draft.selected[q.key] ?? [])]
  const custom = (draft.custom[q.key] ?? '').trim()
  if (custom.length > 0 && !values.includes(custom)) values.push(custom)
  return values
}

export function DecisionBar(props: DecisionBarProps): ReactNode {
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Record<string, QuestionDraft>>({})

  if (props.decisions.length === 0) return null

  const updateDraft = (cardKey: string, updater: (prev: QuestionDraft) => QuestionDraft): void => {
    setDrafts(prev => ({
      ...prev,
      [cardKey]: updater(prev[cardKey] ?? EMPTY_DRAFT),
    }))
  }

  const clearDraft = (cardKey: string): void => {
    setDrafts(prev => {
      if (!(cardKey in prev)) return prev
      const next = { ...prev }
      delete next[cardKey]
      return next
    })
  }

  return (
    <div className={styles.card} data-testid="host-agent-decision-bar">
      <div className={styles.cardRow}>
        <strong>待拍板决策（{props.decisions.length}）</strong>
        <span className={styles.muted}>作答后直接转发给对应子任务</span>
      </div>
      {props.decisions.map(item => {
        const cardKey = `${item.chatId}:${item.requestId}`
        const busy = props.disabled || busyKey === cardKey
        const draft = drafts[cardKey] ?? EMPTY_DRAFT
        const questions = item.kind === 'question' ? normalizeQuestions(item) : []
        const isFastSingleQuestion =
          questions.length === 1 && questions[0]!.multiSelect !== true

        return (
          <div
            key={cardKey}
            className={styles.decisionItem}
            data-testid={`host-agent-decision-${item.requestId}`}
          >
            <div className={styles.decisionHead}>
              <span className={styles.decisionTitle} title={item.taskTitle}>
                <span className={styles.decisionKindTag}>
                  {item.kind === 'approval' ? '审批' : '提问'}
                </span>
                <strong>{item.taskTitle}</strong>
              </span>
              {props.onOpenTask !== undefined ? (
                <button
                  type="button"
                  className={styles.decisionLink}
                  title={`切换到任务 ${item.chatId}`}
                  onClick={() => props.onOpenTask?.(item.chatId, item.projectPath)}
                >
                  打开任务 ↗
                </button>
              ) : (
                <span className={styles.decisionChatId}>{item.chatId}</span>
              )}
            </div>

            {item.kind === 'approval' ? (
              <>
                <div className={styles.decisionSummary}>{item.summary}</div>
                <div className={styles.optionRow}>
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
                        setBusyKey(cardKey)
                        try {
                          await props.onAnswerApproval(item.chatId, item.requestId, dec)
                        } finally {
                          setBusyKey(null)
                        }
                      }}
                    >
                      {dec === 'once' ? '允许本次' : dec === 'session' ? '本会话信任' : '拒绝'}
                    </button>
                  ))}
                </div>
              </>
            ) : questions.length === 0 ? (
              <>
                <div className={styles.decisionSummary}>{item.summary}</div>
                <div className={styles.decisionFallback}>
                  <span className={styles.muted}>
                    该子任务包含多题交互提问，可直接告诉 Host Agent 你的决定，或切换到对应任务会话作答。
                  </span>
                  {props.onOpenTask !== undefined ? (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => props.onOpenTask?.(item.chatId, item.projectPath)}
                    >
                      前往任务作答
                    </button>
                  ) : null}
                </div>
              </>
            ) : isFastSingleQuestion ? (
              (() => {
                const q = questions[0]!
                const customVal = draft.custom[q.key] ?? ''
                return (
                  <>
                    <div className={styles.decisionSummary}>{q.question}</div>
                    <div className={styles.optionRow}>
                      {q.options.map(opt => (
                        <button
                          key={opt.value}
                          type="button"
                          className={`${styles.btn} ${styles.btnPrimary}`}
                          title={opt.description}
                          disabled={busy}
                          onClick={async () => {
                            setBusyKey(cardKey)
                            try {
                              await props.onAnswerQuestion(item.chatId, item.requestId, {
                                [q.key]: [opt.value],
                              })
                            } finally {
                              setBusyKey(null)
                            }
                          }}
                        >
                          {opt.label}
                        </button>
                      ))}
                      {q.allowOther !== false ? (
                        <>
                          <input
                            aria-label={`自定义回复 ${item.taskTitle}`}
                            className={styles.select}
                            placeholder="或输入自定义决策..."
                            value={customVal}
                            onChange={e =>
                              updateDraft(cardKey, prev => ({
                                ...prev,
                                custom: { ...prev.custom, [q.key]: e.target.value },
                              }))
                            }
                          />
                          <button
                            type="button"
                            className={styles.btn}
                            disabled={busy || customVal.trim().length === 0}
                            onClick={async () => {
                              const text = customVal.trim()
                              if (!text) return
                              setBusyKey(cardKey)
                              try {
                                const ok = await props.onAnswerQuestion(
                                  item.chatId,
                                  item.requestId,
                                  { [q.key]: [text] },
                                )
                                if (ok) clearDraft(cardKey)
                              } finally {
                                setBusyKey(null)
                              }
                            }}
                          >
                            回复
                          </button>
                        </>
                      ) : null}
                    </div>
                  </>
                )
              })()
            ) : (
              (() => {
                const answeredCount = questions.filter(
                  q => answerValuesFor(q, draft).length > 0,
                ).length
                const missingRequired = questions.some(
                  q => q.required !== false && answerValuesFor(q, draft).length === 0,
                )
                const canSubmit = !busy && !missingRequired && answeredCount > 0

                return (
                  <div className={styles.questionList}>
                    {questions.map((q, idx) => {
                      const selected = draft.selected[q.key] ?? []
                      const multi = q.multiSelect === true
                      const customVal = draft.custom[q.key] ?? ''
                      return (
                        <div key={q.key} className={styles.questionBlock}>
                          <div className={styles.questionPrompt}>
                            {questions.length > 1 ? `${idx + 1}. ` : ''}
                            {q.question}
                            {multi ? <span className={styles.questionHint}>（多选）</span> : null}
                            {q.required === false ? (
                              <span className={styles.questionHint}>（可选）</span>
                            ) : null}
                          </div>
                          <div className={styles.optionRow}>
                            {q.options.map(opt => {
                              const active = selected.includes(opt.value)
                              return (
                                <button
                                  key={opt.value}
                                  type="button"
                                  aria-pressed={active}
                                  title={opt.description}
                                  disabled={busy}
                                  className={`${styles.optionChip} ${active ? styles.optionChipSelected : ''}`}
                                  onClick={() =>
                                    updateDraft(cardKey, prev => {
                                      const cur = prev.selected[q.key] ?? []
                                      if (multi) {
                                        const nextList = cur.includes(opt.value)
                                          ? cur.filter(v => v !== opt.value)
                                          : [...cur, opt.value]
                                        return {
                                          ...prev,
                                          selected: { ...prev.selected, [q.key]: nextList },
                                        }
                                      }
                                      return {
                                        ...prev,
                                        selected: {
                                          ...prev.selected,
                                          [q.key]: active ? [] : [opt.value],
                                        },
                                        custom: { ...prev.custom, [q.key]: '' },
                                      }
                                    })
                                  }
                                >
                                  {active ? '✓ ' : ''}
                                  {opt.label}
                                </button>
                              )
                            })}
                          </div>
                          {q.allowOther !== false ? (
                            <input
                              aria-label={`自定义回复 ${q.question}`}
                              className={styles.questionCustomInput}
                              placeholder="或输入其他回复…"
                              disabled={busy}
                              value={customVal}
                              onChange={e => {
                                const val = e.target.value
                                updateDraft(cardKey, prev => ({
                                  ...prev,
                                  custom: { ...prev.custom, [q.key]: val },
                                  ...(!multi && val.trim().length > 0
                                    ? { selected: { ...prev.selected, [q.key]: [] } }
                                    : {}),
                                }))
                              }}
                            />
                          ) : null}
                        </div>
                      )
                    })}
                    <div className={styles.questionFooter}>
                      <span className={styles.muted}>
                        已答 {answeredCount}/{questions.length} 题
                      </span>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnPrimary}`}
                        disabled={!canSubmit}
                        onClick={async () => {
                          const answers: Record<string, string[]> = {}
                          for (const q of questions) {
                            const vals = answerValuesFor(q, draft)
                            if (vals.length > 0) answers[q.key] = vals
                          }
                          if (Object.keys(answers).length === 0) return
                          setBusyKey(cardKey)
                          try {
                            const ok = await props.onAnswerQuestion(
                              item.chatId,
                              item.requestId,
                              answers,
                            )
                            if (ok) clearDraft(cardKey)
                          } finally {
                            setBusyKey(null)
                          }
                        }}
                      >
                        提交答复
                      </button>
                    </div>
                  </div>
                )
              })()
            )}
          </div>
        )
      })}
    </div>
  )
}
