import type { ChatQuestion, HostAgentPendingDecision } from '@starhive/protocol'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'

import styles from './DecisionDeck.module.css'

const BODY_BASE_PAD_X = 12
const BODY_MIN_PAD_RIGHT = 4

/**
 * 监测可滚动内容区的真实滚动条占位宽度，自动收缩右侧 padding 以抵消滚动条宽度，
 * 保证内容项右边缘在「未滚动 / 滚动中」两种状态下均与顶栏/底栏严格对齐。
 */
export function useAlignedScrollBody(
  revisionKey: string,
): { ref: RefObject<HTMLDivElement>; paddingRight: number | undefined } {
  const ref = useRef<HTMLDivElement>(null)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)

  useLayoutEffect(() => {
    const el = ref.current
    if (el === null) return
    const measure = (): void => {
      const sbw = Math.max(0, el.offsetWidth - el.clientWidth)
      setScrollbarWidth(prev => (prev === sbw ? prev : sbw))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [revisionKey])

  return {
    ref,
    paddingRight:
      scrollbarWidth > 0 ? Math.max(BODY_MIN_PAD_RIGHT, BODY_BASE_PAD_X - scrollbarWidth) : undefined,
  }
}

export interface QuestionDraft {
  selected: Record<string, string[]>
  otherOn: Record<string, boolean>
  otherText: Record<string, string>
}

export function resolveDecisionQuestions(
  item: HostAgentPendingDecision,
): readonly ChatQuestion[] {
  if (item.questions !== undefined && item.questions.length > 0) {
    return item.questions
  }
  const options = (
    item.questionOptions ?? (item.options ?? []).map(label => ({ label, value: label }))
  ).map(o => ({ label: o.label, value: o.value }))
  return [
    {
      key: item.questionKey ?? 'q1',
      question: item.summary,
      multiSelect: false,
      allowOther: item.allowOther !== false || options.length === 0,
      required: true,
      options,
    },
  ]
}

function splitRecommended(label: string): { text: string; recommended: boolean } {
  const prefixMatch = /^\s*(?:\(Recommended\)|（推荐）|\[推荐\])\s*/i.exec(label)
  if (prefixMatch !== null) {
    return { text: label.slice(prefixMatch[0].length).trim() || label, recommended: true }
  }
  const suffixMatch = /\s*(?:\(Recommended\)|（推荐）|\[推荐\])\s*$/i.exec(label)
  if (suffixMatch !== null) {
    return { text: label.slice(0, suffixMatch.index).trim() || label, recommended: true }
  }
  return { text: label, recommended: false }
}

function isQuestionAnswered(question: ChatQuestion, draft: QuestionDraft): boolean {
  const sel = draft.selected[question.key] ?? []
  const other = draft.otherOn[question.key] === true ? (draft.otherText[question.key] ?? '').trim() : ''
  return sel.length > 0 || other.length > 0
}

function collectQuestionAnswers(question: ChatQuestion, draft: QuestionDraft): string[] {
  const vals = [...(draft.selected[question.key] ?? [])]
  const other = draft.otherOn[question.key] === true ? (draft.otherText[question.key] ?? '').trim() : ''
  if (other.length > 0) vals.push(other)
  return vals
}

export interface DecisionQuestionFormProps {
  item: HostAgentPendingDecision
  questions: readonly ChatQuestion[]
  busy: boolean
  onSubmit: (answers: Record<string, string[]>) => Promise<void>
  onCancel: () => Promise<void>
}

export function DecisionQuestionForm(props: DecisionQuestionFormProps): ReactNode {
  const { questions, busy } = props
  const [qIdx, setQIdx] = useState(0)
  const [draft, setDraft] = useState<QuestionDraft>({ selected: {}, otherOn: {}, otherText: {} })
  const otherInputRef = useRef<HTMLInputElement>(null)
  const advanceTimerRef = useRef<number | null>(null)
  const focusTimerRef = useRef<number | null>(null)

  useEffect(() => {
    return () => {
      if (advanceTimerRef.current !== null) {
        window.clearTimeout(advanceTimerRef.current)
        advanceTimerRef.current = null
      }
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current)
        focusTimerRef.current = null
      }
    }
  }, [])

  const safeIdx = Math.min(qIdx, questions.length - 1)
  const currentQ = questions[safeIdx]
  const currentKey = currentQ?.key ?? ''
  const hasOptions = (currentQ?.options.length ?? 0) > 0
  const otherOn = currentKey !== '' && (draft.otherOn[currentKey] === true || !hasOptions)
  const alignedBody = useAlignedScrollBody(
    `${currentKey}:${currentQ?.options.length ?? 0}:${otherOn ? '1' : '0'}:${questions.length}`,
  )
  if (currentQ === undefined) return null

  const selected = draft.selected[currentQ.key] ?? []
  const showOther = currentQ.allowOther || !hasOptions
  const effectiveDraft: QuestionDraft = hasOptions
    ? draft
    : { ...draft, otherOn: { ...draft.otherOn, [currentQ.key]: true } }
  const answeredCount = questions.filter(q => isQuestionAnswered(q, effectiveDraft)).length
  const requiredLeft = questions.filter(q => q.required && !isQuestionAnswered(q, effectiveDraft)).length
  const canSubmit = requiredLeft === 0 && !busy

  const pickOption = (value: string): void => {
    setDraft(cur => {
      const list = cur.selected[currentQ.key] ?? []
      if (currentQ.multiSelect) {
        return {
          ...cur,
          selected: {
            ...cur.selected,
            [currentQ.key]: list.includes(value) ? list.filter(v => v !== value) : [...list, value],
          },
        }
      }
      return {
        ...cur,
        selected: { ...cur.selected, [currentQ.key]: [value] },
        otherOn: { ...cur.otherOn, [currentQ.key]: false },
      }
    })
    if (!currentQ.multiSelect && safeIdx < questions.length - 1) {
      const fromIdx = safeIdx
      if (advanceTimerRef.current !== null) window.clearTimeout(advanceTimerRef.current)
      advanceTimerRef.current = window.setTimeout(() => {
        advanceTimerRef.current = null
        setQIdx(cur => (cur === fromIdx ? fromIdx + 1 : cur))
      }, 180)
    }
  }

  const handleSubmit = async (): Promise<void> => {
    if (!canSubmit) return
    const answers: Record<string, string[]> = {}
    for (const q of questions) {
      const vals = collectQuestionAnswers(q, effectiveDraft)
      if (vals.length > 0) answers[q.key] = vals
    }
    await props.onSubmit(answers)
  }

  return (
    <>
      <div
        ref={alignedBody.ref}
        className={styles.body}
        data-testid="decision-question-body"
        style={
          alignedBody.paddingRight !== undefined
            ? { paddingRight: alignedBody.paddingRight }
            : undefined
        }
      >
        {questions.length > 1 ? (
          <div className={styles.steps}>
            {questions.map((q, idx) => {
              const done = isQuestionAnswered(q, draft)
              return (
                <button
                  key={q.key}
                  type="button"
                  className={`${styles.step} ${idx === safeIdx ? styles.stepOn : ''} ${done ? styles.stepDone : ''}`}
                  disabled={busy}
                  onClick={() => setQIdx(idx)}
                >
                  <span>{done ? '✓' : idx + 1}</span>
                  <span>{q.header ?? `问题 ${idx + 1}`}</span>
                </button>
              )
            })}
            <span className={styles.progress}>
              已答 {answeredCount}/{questions.length}
            </span>
          </div>
        ) : null}

        <div>
          <div className={styles.qTitle}>{currentQ.question}</div>
          <div className={styles.qSub}>
            {currentQ.multiSelect ? '可多选' : '单选'} · {currentQ.required ? '必答' : '可选'}
          </div>
        </div>

        <div className={styles.opts}>
          {currentQ.options.map(opt => {
            const on = selected.includes(opt.value)
            const parsed = splitRecommended(opt.label)
            return (
              <button
                key={opt.value}
                type="button"
                className={`${styles.opt} ${on ? styles.optOn : ''}`}
                disabled={busy}
                aria-pressed={on}
                onClick={() => pickOption(opt.value)}
              >
                <span
                  className={`${styles.optCtrl} ${currentQ.multiSelect ? styles.optCheck : styles.optRadio}`}
                  aria-hidden="true"
                >
                  {on ? '✓' : ''}
                </span>
                <span className={styles.optText}>
                  <span className={styles.optLabelRow}>
                    <span className={styles.optLabel}>{parsed.text}</span>
                    {parsed.recommended ? <span className={styles.recTag}>推荐</span> : null}
                  </span>
                  {opt.description ? <div className={styles.optDesc}>{opt.description}</div> : null}
                </span>
              </button>
            )
          })}

          {showOther ? (
            <div className={`${styles.otherWrap} ${otherOn ? styles.otherWrapOn : ''}`}>
              {hasOptions ? (
                <button
                  type="button"
                  className={styles.otherHead}
                  disabled={busy}
                  aria-pressed={otherOn}
                  onClick={() => {
                    setDraft(cur => {
                      const nextOn = cur.otherOn[currentQ.key] !== true
                      return {
                        ...cur,
                        otherOn: { ...cur.otherOn, [currentQ.key]: nextOn },
                        ...(nextOn && !currentQ.multiSelect
                          ? { selected: { ...cur.selected, [currentQ.key]: [] } }
                          : {}),
                      }
                    })
                    if (focusTimerRef.current !== null) {
                      window.clearTimeout(focusTimerRef.current)
                    }
                    focusTimerRef.current = window.setTimeout(() => {
                      focusTimerRef.current = null
                      otherInputRef.current?.focus()
                    }, 10)
                  }}
                >
                  <span
                    className={`${styles.optCtrl} ${currentQ.multiSelect ? styles.optCheck : styles.optRadio}`}
                    aria-hidden="true"
                  >
                    {otherOn ? '✓' : ''}
                  </span>
                  <span className={styles.optText}>
                    <span className={styles.optLabel}>其他（自定义说明）</span>
                    <div className={styles.optDesc}>直接输入你的具体要求，转发给子任务执行</div>
                  </span>
                </button>
              ) : null}
              {otherOn ? (
                <div className={hasOptions ? styles.otherInputBox : styles.otherInputBoxBare}>
                  <input
                    ref={otherInputRef}
                    aria-label={`自定义回复 ${currentQ.question}`}
                    className={styles.textInput}
                    placeholder="输入自定义回答内容，按 Enter 或点击「提交回答」…"
                    value={draft.otherText[currentQ.key] ?? ''}
                    disabled={busy}
                    onChange={e =>
                      setDraft(cur => ({
                        ...cur,
                        otherOn: { ...cur.otherOn, [currentQ.key]: true },
                        otherText: { ...cur.otherText, [currentQ.key]: e.target.value },
                      }))
                    }
                    onKeyDown={e => {
                      if (e.key === 'Enter' && canSubmit) {
                        e.preventDefault()
                        void handleSubmit()
                      }
                    }}
                  />
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      <div className={styles.foot}>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnGhost}`}
          disabled={busy}
          onClick={() => void props.onCancel()}
        >
          跳过提问
        </button>
        <span className={styles.footHint}>
          {requiredLeft > 0 ? `还有 ${requiredLeft} 题必答` : ''}
        </span>
        {questions.length > 1 && safeIdx > 0 ? (
          <button
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={() => setQIdx(i => Math.max(0, i - 1))}
          >
            上一题
          </button>
        ) : null}
        {questions.length > 1 && safeIdx < questions.length - 1 ? (
          <button
            type="button"
            className={styles.btn}
            disabled={busy}
            onClick={() => setQIdx(i => Math.min(questions.length - 1, i + 1))}
          >
            下一题
          </button>
        ) : null}
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPri}`}
          data-testid="decision-submit-answer"
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
        >
          {busy
            ? '提交中…'
            : questions.length > 1
              ? `提交 ${questions.length} 项回答`
              : '提交回答'}
        </button>
      </div>
    </>
  )
}
