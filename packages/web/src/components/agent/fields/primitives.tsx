import type { AgentConfigSecretStatus } from '@starhive/protocol'
import { Suspense, useEffect, useRef, useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { lazyWithRecovery } from '../../../lazy'
import { MODEL_ALIASES } from '../../../state/agent'

const MonacoPane = lazyWithRecovery(() => import('../../editor/MonacoPane'))

export function FieldRow(props: {
  label: ReactNode
  small?: string
  hint?: string
  extra?: ReactNode
  overridden?: boolean
  onReset?: () => void
  children: ReactNode
}): ReactNode {
  return (
    <div className={`fl${props.overridden === true ? ' ov' : ''}`}>
      <div className="lab">
        {props.label}
        {props.small === undefined ? null : <small>{props.small}</small>}
      </div>
      <div>
        {props.children}
        {props.hint === undefined ? null : <div className="hint">{props.hint}</div>}
        {props.extra}
        {props.overridden === true && props.onReset !== undefined ? (
          <button type="button" className="lnk" onClick={props.onReset}>
            {AGENT_UI.override.reset}
          </button>
        ) : null}
      </div>
    </div>
  )
}

export function SegControl<T extends string>(props: {
  value: T
  options: ReadonlyArray<readonly [T, string]>
  onChange: (value: T) => void
  disabled?: boolean
  label?: string
}): ReactNode {
  return (
    <div className="seg" role="group" aria-label={props.label}>
      {props.options.map(([value, label]) => (
        <button
          key={value}
          type="button"
          className={props.value === value ? 'on' : ''}
          aria-pressed={props.value === value}
          disabled={props.disabled}
          onClick={() => props.onChange(value)}
        >
          {label}
        </button>
      ))}
    </div>
  )
}

export function AliasSelect(props: {
  value: string | undefined
  onChange: (value: string | undefined) => void
  disabled?: boolean
  allowEmpty?: boolean
  emptyLabel?: string
  label: string
  options?: ReadonlyArray<{ value: string; label: string }>
}): ReactNode {
  const options =
    props.options !== undefined && props.options.length > 0
      ? props.options
      : MODEL_ALIASES.map(alias => ({ value: alias, label: alias }))
  const current = props.value ?? ''
  const currentOutsideList = current !== '' && !options.some(opt => opt.value === current)
  return (
    <select
      className="sel mono"
      aria-label={props.label}
      value={current}
      disabled={props.disabled}
      onChange={event => props.onChange(event.target.value === '' ? undefined : event.target.value)}
    >
      {props.allowEmpty === true ? (
        <option value="">{props.emptyLabel ?? ''}</option>
      ) : null}
      {currentOutsideList ? (
        <option value={current}>{current}</option>
      ) : null}
      {options.map(option => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  )
}

export function MarkdownField(props: {
  value: string
  onChange: (value: string) => void
  disabled: boolean
  placeholder: string
  label: string
  defaultPreview?: boolean
}): ReactNode {
  const [preview, setPreview] = useState(props.defaultPreview === true)
  const previewable = props.value.trim() !== ''
  return (
    <div className="mdbox">
      <div className="tb">
        <SegControl
          value={preview ? 'preview' : 'edit'}
          options={[
            ['edit', AGENT_UI.common.edit],
            ['preview', AGENT_UI.common.preview],
          ]}
          onChange={value => setPreview(value === 'preview')}
          label={props.label}
        />
        <span className="grow" />
        <span>{AGENT_UI.common.charCount(props.value.length)}</span>
      </div>
      {preview ? (
        <div className="mdprev" aria-label={`${props.label}预览`}>
          {previewable ? renderMarkdown(props.value) : <p className="muted">{AGENT_UI.instructions.empty}</p>}
        </div>
      ) : (
        <div className="mdbox-editor" aria-label={props.label}>
          <Suspense fallback={<div className="md-loading">{AGENT_UI.common.loading}</div>}>
            <MonacoPane
              mode="editor"
              path="agent-config.md"
              value={props.value}
              readOnly={props.disabled}
              active
              onChange={props.onChange}
            />
          </Suspense>
        </div>
      )}
    </div>
  )
}

/** 轻量 Markdown 预览：标题、段落、列表与行内代码，不引入新依赖。 */
function renderMarkdown(text: string): ReactNode {
  const lines = text.split('\n')
  const blocks: ReactNode[] = []
  let list: string[] = []
  const flush = (): void => {
    if (list.length === 0) return
    blocks.push(
      <ul key={`ul-${blocks.length}`}>
        {list.map((item, index) => (
          <li key={`${index}-${item}`}>{inline(item)}</li>
        ))}
      </ul>,
    )
    list = []
  }
  lines.forEach((line, index) => {
    if (line.startsWith('# ')) {
      flush()
      blocks.push(<h3 key={index}>{inline(line.slice(2))}</h3>)
    } else if (/^[-*] /.test(line)) {
      list.push(line.slice(2))
    } else if (line.trim() === '') {
      flush()
    } else {
      flush()
      blocks.push(<p key={index}>{inline(line)}</p>)
    }
  })
  flush()
  return blocks
}

function inline(text: string): ReactNode {
  const parts = text.split(/(`[^`]+`)/g)
  return parts.map((part, index) =>
    part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
      <code key={index}>{part.slice(1, -1)}</code>
    ) : (
      <span key={index}>{part}</span>
    ),
  )
}

export function SecretField(props: {
  secretId: string
  status: AgentConfigSecretStatus | undefined
  editable: boolean
  required?: boolean
  hint?: string
  onSave: (secretId: string, value: string) => Promise<boolean>
  onDelete: (secretId: string) => Promise<boolean>
}): ReactNode {
  const [mode, setMode] = useState<'idle' | 'edit' | 'clear'>('idle')
  const [value, setValue] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)
  const set = props.status?.set === true

  useEffect(() => {
    if (mode === 'edit') inputRef.current?.focus()
  }, [mode])

  const submit = async (): Promise<void> => {
    if (value.trim() === '') {
      setError(AGENT_UI.secrets.valueRequired)
      return
    }
    setBusy(true)
    const ok = await props.onSave(props.secretId, value)
    setBusy(false)
    if (ok) {
      setMode('idle')
      setValue('')
      setError('')
    }
  }

  if (mode === 'edit') {
    return (
      <div className="sec">
        <input
          ref={inputRef}
          className="inp"
          type="password"
          autoComplete="off"
          aria-label={AGENT_UI.secrets.pastePlaceholder}
          placeholder={AGENT_UI.secrets.pastePlaceholder}
          value={value}
          onChange={event => {
            setValue(event.target.value)
            setError('')
          }}
          onKeyDown={event => {
            if (event.key === 'Enter') {
              event.preventDefault()
              void submit()
            }
          }}
        />
        <button type="button" className="btn sm pri" disabled={busy} onClick={() => void submit()}>
          {AGENT_UI.secrets.save}
        </button>
        <button
          type="button"
          className="btn sm"
          onClick={() => {
            setMode('idle')
            setValue('')
            setError('')
          }}
        >
          {AGENT_UI.secrets.cancel}
        </button>
        {error === '' ? null : <div className="ferr">{error}</div>}
      </div>
    )
  }

  if (mode === 'clear') {
    return (
      <div className="sec">
        <span className="small">{AGENT_UI.secrets.clearHint}</span>
        <button
          type="button"
          className="btn sm dang"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void props.onDelete(props.secretId).then(ok => {
              setBusy(false)
              if (ok) setMode('idle')
            })
          }}
        >
          {AGENT_UI.secrets.clearOk}
        </button>
        <button type="button" className="btn sm" onClick={() => setMode('idle')}>
          {AGENT_UI.secrets.cancel}
        </button>
      </div>
    )
  }

  return (
    <div className="sec">
      {set ? (
        <span className="state ok">
          <Icon name="check" />
          {AGENT_UI.secrets.configured(
            props.status?.updatedAt === undefined ? '' : relativeTime(props.status.updatedAt),
          )}
        </span>
      ) : (
        <span className="state miss">
          <Icon name="warn" />
          {props.required === true ? AGENT_UI.secrets.needsValue : AGENT_UI.secrets.notSet}
        </span>
      )}
      {props.editable ? (
        <>
          <button type="button" className="btn sm" onClick={() => setMode('edit')}>
            {set ? AGENT_UI.secrets.replace : AGENT_UI.secrets.fill}
          </button>
          {set ? (
            <button type="button" className="btn sm ghost dang" onClick={() => setMode('clear')}>
              {AGENT_UI.secrets.clear}
            </button>
          ) : null}
        </>
      ) : null}
      {props.hint === undefined ? null : <span className="muted small">{props.hint}</span>}
    </div>
  )
}
