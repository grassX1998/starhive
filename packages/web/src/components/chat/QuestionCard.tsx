import type { ChatQuestionRequestEvent } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

export interface QuestionCardProps {
  request: ChatQuestionRequestEvent
  engineLabel: string
  /** 连接 / 设备不可用或对账未完成时整体禁用。 */
  disabled: boolean
  submitting?: boolean
  onAnswer: (answers: Record<string, string[]>) => void
  onCancel: () => void
}

interface Draft {
  /** key → 已选 option.value 列表。 */
  selected: Record<string, string[]>
  /** key → 「其他」是否开启。 */
  otherOn: Record<string, boolean>
  /** key → 「其他」输入内容。 */
  otherText: Record<string, string>
}

function answered(question: ChatQuestionRequestEvent['questions'][number], draft: Draft): boolean {
  const selected = draft.selected[question.key] ?? []
  const other = draft.otherOn[question.key] === true ? (draft.otherText[question.key] ?? '').trim() : ''
  return selected.length > 0 || other !== ''
}

function answerValues(question: ChatQuestionRequestEvent['questions'][number], draft: Draft): string[] {
  const values = [...(draft.selected[question.key] ?? [])]
  const other = draft.otherOn[question.key] === true ? (draft.otherText[question.key] ?? '').trim() : ''
  if (other !== '') values.push(other)
  return values
}

/**
 * chat.v3 问题卡（V4 / 门控 `question`）。
 * 多题向导、单选自动进入下一题、多选、allowOther、必答校验与取消回答。
 */
export function QuestionCard(props: QuestionCardProps): ReactNode {
  const [index, setIndex] = useState(0)
  const [draft, setDraft] = useState<Draft>({ selected: {}, otherOn: {}, otherText: {} })
  const otherInput = useRef<HTMLInputElement>(null)
  const questions = props.request.questions
  const current = questions[index] ?? questions[0]
  const requiredLeft = questions.filter(question => question.required && !answered(question, draft)).length
  const answeredCount = questions.filter(question => answered(question, draft)).length
  const last = index === questions.length - 1

  useEffect(() => {
    if (draft.otherOn[current?.key ?? ''] !== true) return
    otherInput.current?.focus()
  }, [current?.key, draft.otherOn])

  if (current === undefined) return null
  const selected = draft.selected[current.key] ?? []
  const otherOn = draft.otherOn[current.key] === true
  const multi = current.multiSelect
  const canSubmit = requiredLeft === 0 && !props.disabled && props.submitting !== true

  const pick = (value: string): void => {
    setDraft(state => {
      const list = state.selected[current.key] ?? []
      if (multi) {
        return {
          ...state,
          selected: {
            ...state.selected,
            [current.key]: list.includes(value) ? list.filter(item => item !== value) : [...list, value],
          },
        }
      }
      return {
        ...state,
        selected: { ...state.selected, [current.key]: [value] },
        otherOn: { ...state.otherOn, [current.key]: false },
      }
    })
    if (!multi && index < questions.length - 1) {
      const target = index
      window.setTimeout(() => setIndex(value => (value === target ? value + 1 : value)), 180)
    }
  }

  const toggleOther = (): void => {
    setDraft(state => {
      const nextOn = state.otherOn[current.key] !== true
      return {
        ...state,
        otherOn: { ...state.otherOn, [current.key]: nextOn },
        ...(nextOn && !multi
          ? { selected: { ...state.selected, [current.key]: [] } }
          : {}),
      }
    })
  }

  const submit = (): void => {
    if (!canSubmit) return
    const answers: Record<string, string[]> = {}
    for (const question of questions) {
      const values = answerValues(question, draft)
      if (values.length > 0) answers[question.key] = values
    }
    props.onAnswer(answers)
  }

  return (
    <div className="ccard ccard-question" role="region" aria-label={CHAT_UI.questionTitle(props.engineLabel, questions.length)}>
      <div className="ccard-h">
        <Icon name="q" />
        <b>{CHAT_UI.questionTitle(props.engineLabel, questions.length)}</b>
        <span className="grow" />
        <span className="faint small">{CHAT_UI.questionProgress(answeredCount, questions.length)}</span>
      </div>
      <div className="cqtabs">
        {questions.map((question, tab) => {
          const done = answered(question, draft)
          return (
            <button
              key={question.key}
              type="button"
              className={`cqtab${tab === index ? ' on' : ''}${done ? ' done' : ''}`}
              disabled={props.disabled}
              onClick={() => setIndex(tab)}
            >
              {done ? <Icon name="check" className="ok" /> : tab + 1} {question.header ?? CHAT_UI.questionFallbackTitle(tab + 1)}
            </button>
          )
        })}
      </div>
      <div className="cqbody" data-testid="question-card-body">
        <div>
          <div className="cq">{current.question}</div>
          <div className="ccard-note">{multi ? CHAT_UI.questionMulti : CHAT_UI.questionSingle}</div>
        </div>
        <div className="copts">
          {current.options.map(option => {
            const on = selected.includes(option.value)
            return (
              <button
                key={option.value}
                type="button"
                className={`copt${on ? ' on' : ''}`}
                disabled={props.disabled}
                aria-pressed={on}
                onClick={() => pick(option.value)}
              >
                <span className={`bx ${multi ? 'c' : 'r'}`} aria-hidden="true">
                  {on ? <Icon name="check" /> : null}
                </span>
                <span className="grow">
                  <b>{option.label}</b>
                  {option.description === undefined ? null : <small>{option.description}</small>}
                </span>
              </button>
            )
          })}
          {current.allowOther ? (
            <div className={`copt${otherOn ? ' on' : ''}`}>
              <button
                type="button"
                className="copt-other"
                disabled={props.disabled}
                aria-pressed={otherOn}
                onClick={toggleOther}
              >
                <span className={`bx ${multi ? 'c' : 'r'}`} aria-hidden="true">
                  {otherOn ? <Icon name="check" /> : null}
                </span>
                <span className="grow">
                  <b>{CHAT_UI.questionOther}</b>
                  <small>{CHAT_UI.questionOtherHint}</small>
                </span>
              </button>
              {otherOn ? (
                <input
                  ref={otherInput}
                  value={draft.otherText[current.key] ?? ''}
                  placeholder={CHAT_UI.questionOtherPlaceholder}
                  disabled={props.disabled}
                  onChange={event =>
                    setDraft(state => ({
                      ...state,
                      otherText: { ...state.otherText, [current.key]: event.target.value },
                    }))
                  }
                />
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      <div className="ccard-foot">
        <div className="ccard-acts">
          <button type="button" className="btn sm ghost" disabled={props.disabled || props.submitting} onClick={props.onCancel}>
            {CHAT_UI.questionCancel}
          </button>
          <span className="grow" />
          {index > 0 ? (
            <button type="button" className="btn sm" disabled={props.disabled} onClick={() => setIndex(value => value - 1)}>
              上一题
            </button>
          ) : null}
          {last ? null : (
            <button type="button" className="btn sm" disabled={props.disabled} onClick={() => setIndex(value => value + 1)}>
              下一题
            </button>
          )}
          <button type="button" className="btn sm pri" disabled={!canSubmit} onClick={submit}>
            {props.submitting === true ? CHAT_UI.approvalSubmitting : CHAT_UI.questionSubmit}
          </button>
        </div>
        <div className="ccard-note">
          {requiredLeft > 0 ? CHAT_UI.questionLeft(requiredLeft) : CHAT_UI.questionReady}
        </div>
      </div>
    </div>
  )
}
