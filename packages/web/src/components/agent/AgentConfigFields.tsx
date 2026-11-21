import type {
  AgentConfigSecretStatus,
  AgentConfigValue,
  ChatEngine,
  EngineUseMap,
} from '@starhive/protocol'
import { lazy, Suspense, useEffect, useRef, useState, type ReactNode } from 'react'

import { AGENT_UI, basename, relativeTime } from '../../copy'
import { Icon, type IconName } from '../../icons'
import {
  ENGINE_LABEL,
  MODEL_ALIASES,
  TOOL_KEYS,
  type EffectiveMode,
  type KeyValueRow,
} from './agentModel'

const MonacoPane = lazy(() => import('../editor/MonacoPane'))

// ---------------------------------------------------------------------------
// 基础布局
// ---------------------------------------------------------------------------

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
}): ReactNode {
  return (
    <select
      className="sel"
      aria-label={props.label}
      value={props.value ?? ''}
      disabled={props.disabled}
      onChange={event => props.onChange(event.target.value === '' ? undefined : event.target.value)}
    >
      {props.allowEmpty === true ? (
        <option value="">{props.emptyLabel ?? ''}</option>
      ) : null}
      {MODEL_ALIASES.map(alias => (
        <option key={alias} value={alias}>
          {alias}
        </option>
      ))}
    </select>
  )
}

// ---------------------------------------------------------------------------
// Markdown（Monaco markdown + 预览）
// ---------------------------------------------------------------------------

export function MarkdownField(props: {
  value: string
  onChange: (value: string) => void
  disabled: boolean
  placeholder: string
  label: string
}): ReactNode {
  const [preview, setPreview] = useState(false)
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

// ---------------------------------------------------------------------------
// 密钥（只写不回显）
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// 键值表 / 参数 / 附件 / 工具
// ---------------------------------------------------------------------------

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function KeyValueTable(props: {
  rows: KeyValueRow[]
  onChange: (rows: KeyValueRow[]) => void
  secretIdFor: (key: string) => string
  disabled: boolean
  keyPlaceholder: string
  secretStatus: Record<string, AgentConfigSecretStatus>
  onSaveSecret: (secretId: string, value: string) => Promise<boolean>
  onDeleteSecret: (secretId: string) => Promise<boolean>
  label: string
}): ReactNode {
  const update = (index: number, patch: Partial<KeyValueRow>): void => {
    props.onChange(props.rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }
  return (
    <div className="kv" role="group" aria-label={props.label}>
      <div className="r h">
        <span>{AGENT_UI.mcp.name}</span>
        <span>{AGENT_UI.mcp.normal}</span>
        <span>{AGENT_UI.mcp.type}</span>
        <span />
      </div>
      {props.rows.map((row, index) => (
        <div className="r" key={index}>
          <input
            className="inp"
            aria-label={`${props.label}名称 ${index + 1}`}
            placeholder={props.keyPlaceholder}
            value={row.key}
            disabled={props.disabled}
            onChange={event => {
              const key = event.target.value
              const nextSecret =
                row.kind === 'secret' && row.key === '' ? props.secretIdFor(key) : row.secretId
              update(index, { key, secretId: nextSecret })
            }}
          />
          <div>
            {row.kind === 'secret' ? (
              <SecretField
                secretId={row.secretId}
                status={props.secretStatus[row.secretId]}
                editable={!props.disabled}
                required
                onSave={props.onSaveSecret}
                onDelete={props.onDeleteSecret}
              />
            ) : (
              <input
                className="inp"
                aria-label={`${props.label}值 ${index + 1}`}
                value={row.literal}
                disabled={props.disabled}
                onChange={event => update(index, { literal: event.target.value })}
              />
            )}
          </div>
          <select
            className="sel"
            aria-label={`${props.label}类型 ${index + 1}`}
            value={row.kind}
            disabled={props.disabled}
            onChange={event => {
              const kind = event.target.value === 'secret' ? 'secret' : 'literal'
              update(index, {
                kind,
                literal: '',
                secretId:
                  kind === 'secret'
                    ? row.key === ''
                      ? props.secretIdFor('')
                      : props.secretIdFor(row.key)
                    : row.secretId,
              })
            }}
          >
            <option value="literal">{AGENT_UI.mcp.normal}</option>
            <option value="secret">{AGENT_UI.mcp.secret}</option>
          </select>
          <button
            type="button"
            className="ib"
            aria-label={AGENT_UI.mcp.deleteRow}
            title={AGENT_UI.mcp.deleteRow}
            disabled={props.disabled}
            onClick={() => props.onChange(props.rows.filter((_, i) => i !== index))}
          >
            <Icon name="trash" />
          </button>
        </div>
      ))}
      <div className="add">
        <button
          type="button"
          className="btn sm ghost"
          disabled={props.disabled}
          onClick={() =>
            props.onChange([
              ...props.rows,
              { key: '', kind: 'literal', literal: '', secretId: props.secretIdFor('') },
            ])
          }
        >
          <Icon name="plus" />
          {AGENT_UI.mcp.addRow}
        </button>
      </div>
    </div>
  )
}

export function ArgList(props: {
  args: string[]
  onChange: (args: string[]) => void
  disabled: boolean
  label: string
}): ReactNode {
  const [draft, setDraft] = useState('')
  const add = (): void => {
    const value = draft.trim()
    if (value === '') return
    props.onChange([...props.args, value])
    setDraft('')
  }
  return (
    <div className="argl">
      {props.args.map((arg, index) => (
        <span className="arg" key={`${index}-${arg}`}>
          {arg}
          <button
            type="button"
            className="ib"
            aria-label={`${AGENT_UI.mcp.deleteRow} ${arg}`}
            disabled={props.disabled}
            onClick={() => props.onChange(props.args.filter((_, i) => i !== index))}
          >
            <Icon name="x" />
          </button>
        </span>
      ))}
      <input
        className="inp mono"
        style={{ width: 180, height: 24 }}
        aria-label={props.label}
        placeholder={AGENT_UI.mcp.argsPlaceholder}
        value={draft}
        disabled={props.disabled}
        onChange={event => setDraft(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            event.preventDefault()
            add()
          }
        }}
      />
    </div>
  )
}

export function AttachmentList(props: {
  files: ReadonlyArray<{ path: string; size: number; executable: boolean }>
  editable: boolean
  onAdd: (files: FileList) => void
  onRemove: (index: number) => void
  onToggleExecutable: (index: number) => void
}): ReactNode {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="files">
      {props.files.map((file, index) => (
        <div className="file" key={`${file.path}-${index}`}>
          <Icon name="file" />
          <span className="n">{file.path}</span>
          <small>{formatFileSize(file.size)}</small>
          <button
            type="button"
            className={`chip${file.executable ? ' on' : ''}`}
            disabled={!props.editable}
            onClick={() => props.onToggleExecutable(index)}
          >
            {file.executable ? AGENT_UI.skills.script : AGENT_UI.skills.reference}
          </button>
          <button
            type="button"
            className="ib"
            aria-label={`${AGENT_UI.skills.remove} ${file.path}`}
            disabled={!props.editable}
            onClick={() => props.onRemove(index)}
          >
            <Icon name="trash" />
          </button>
        </div>
      ))}
      <div
        className="drop"
        onDragOver={event => {
          if (props.editable) event.preventDefault()
        }}
        onDrop={event => {
          if (!props.editable) return
          event.preventDefault()
          if (event.dataTransfer.files.length > 0) props.onAdd(event.dataTransfer.files)
        }}
      >
        <Icon name="upload" />
        <span className="grow">
          {props.editable ? AGENT_UI.skills.dropHint : AGENT_UI.skills.dropHintLocked}
        </span>
        <input
          ref={inputRef}
          type="file"
          multiple
          aria-label={AGENT_UI.skills.addFile}
          style={{ display: 'none' }}
          onChange={event => {
            if (event.target.files !== null && event.target.files.length > 0) {
              props.onAdd(event.target.files)
            }
            event.target.value = ''
          }}
        />
        <button
          type="button"
          className="btn sm"
          disabled={!props.editable}
          onClick={() => inputRef.current?.click()}
        >
          {AGENT_UI.skills.addFile}
        </button>
      </div>
    </div>
  )
}

export function ToolPicker(props: {
  value: 'all' | string[]
  onChange: (value: 'all' | string[]) => void
  disabled: boolean
}): ReactNode {
  if (props.value === 'all') return null
  const selected = props.value
  return (
    <div className="tools">
      {TOOL_KEYS.map(key => {
        const on = selected.includes(key)
        return (
          <button
            key={key}
            type="button"
            className={`tool${on ? ' on' : ''}`}
            aria-pressed={on}
            disabled={props.disabled}
            onClick={() => {
              const next = on ? selected.filter(item => item !== key) : [...selected, key]
              props.onChange(next)
            }}
          >
            <span className="bx">{on ? <Icon name="check" /> : null}</span>
            {AGENT_UI.tools[key as keyof typeof AGENT_UI.tools] ?? key}
          </button>
        )
      })}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 按引擎兼容
// ---------------------------------------------------------------------------

export interface CompatView {
  level: 'full' | 'partial' | 'off' | 'confirm'
  reasons: string[]
}

export function EngineRow(props: {
  itemKey: string
  engines: EngineUseMap
  compat: Record<ChatEngine, CompatView>
  disabled: boolean
  onToggle: (engine: ChatEngine) => void
}): ReactNode {
  return (
    <div className="engs" role="group" aria-label="在这些引擎中使用">
      {(Object.keys(ENGINE_LABEL) as ChatEngine[]).map(engine => {
        const compat = props.compat[engine]
        const enabled = props.engines[engine].enabled
        const confirmed = props.engines[engine].confirmed === true
        const level =
          compat.level === 'off'
            ? 'off'
            : !enabled
              ? 'unused'
              : compat.level === 'confirm'
                ? confirmed
                  ? 'partial'
                  : 'confirm'
                : compat.level
        const label =
          level === 'full'
            ? AGENT_UI.compat.full
            : level === 'partial'
              ? AGENT_UI.compat.partial
              : level === 'off'
                ? AGENT_UI.compat.off
                : level === 'confirm'
                  ? AGENT_UI.compat.confirm
                  : AGENT_UI.compat.unused
        const cls =
          level === 'partial' || level === 'confirm'
            ? 'part'
            : level === 'off' || level === 'unused'
              ? 'off'
              : ''
        const reason =
          compat.reasons.length > 0
            ? compat.reasons.map(reasonCode => AGENT_UI.compat.reasons[reasonCode] ?? reasonCode).join('；')
            : AGENT_UI.compat.engineHint(ENGINE_LABEL[engine])
        return (
          <button
            key={engine}
            type="button"
            className={`ec ${cls}`}
            title={reason}
            aria-pressed={enabled}
            disabled={props.disabled || compat.level === 'off'}
            onClick={() => props.onToggle(engine)}
          >
            <Icon name={engine} />
            {ENGINE_LABEL[engine]}
            <span className="st">{label}</span>
          </button>
        )
      })}
    </div>
  )
}

export function CompatCard(props: {
  kind: 'skill' | 'mcp' | 'agent'
  compat: Record<ChatEngine, CompatView>
  engines: EngineUseMap
  editable: boolean
  onChoose: (choice: 'instr' | 'off' | 'reset') => void
}): ReactNode {
  const bad = (Object.keys(ENGINE_LABEL) as ChatEngine[]).filter(
    engine => props.compat[engine].level !== 'full',
  )
  if (bad.length === 0) return null
  const allOff = bad.every(engine => props.compat[engine].level === 'off')
  const ask = props.kind === 'agent' && props.compat.codex.level === 'confirm'
  const chosen = ask && props.engines.codex.confirmed === true
  return (
    <div className={`cc${allOff ? ' err' : ''}`}>
      <div className="h">
        <Icon name="warn" />
        {AGENT_UI.compat.cardTitle}
      </div>
      <ul>
        {bad.map(engine => {
          const reasons = props.compat[engine].reasons
            .map(code => AGENT_UI.compat.reasons[code] ?? code)
            .join('；')
          return (
            <li key={engine}>
              <b>{ENGINE_LABEL[engine]}</b>：{reasons}
            </li>
          )
        })}
      </ul>
      {ask ? (
        <div className="ops">
          <button
            type="button"
            className="btn sm"
            disabled={!props.editable}
            onClick={() => props.onChoose('instr')}
          >
            {AGENT_UI.compat.codexInstr}
          </button>
          <button
            type="button"
            className="btn sm"
            disabled={!props.editable}
            onClick={() => props.onChoose('off')}
          >
            {AGENT_UI.compat.codexOff}
          </button>
          {chosen ? (
            <button type="button" className="lnk" onClick={() => props.onChoose('reset')}>
              {AGENT_UI.compat.rechoose}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

// ---------------------------------------------------------------------------
// 范围 / 覆盖 / 列表 / 保存条
// ---------------------------------------------------------------------------

export function OverrideBar(props: {
  title: string
  host: string
  mode: EffectiveMode
  disabled: boolean
  onChange: (mode: 'inherit' | 'custom' | 'off') => void
}): ReactNode {
  const current = props.mode === 'global' || props.mode === 'only' ? 'inherit' : props.mode
  const sub =
    current === 'inherit'
      ? AGENT_UI.override.inheritSub
      : current === 'custom'
        ? AGENT_UI.override.customSub
        : AGENT_UI.override.offSub(props.title, props.host)
  return (
    <div className={`ovbar${current === 'off' ? ' off' : ''}`}>
      <div className="l">
        在 <b>{props.host}</b> 上
        <small>{sub}</small>
      </div>
      <SegControl
        value={current}
        options={[
          ['inherit', AGENT_UI.override.inherit],
          ['custom', AGENT_UI.override.custom],
          ['off', AGENT_UI.override.off],
        ]}
        onChange={props.onChange}
        disabled={props.disabled}
        label={AGENT_UI.override.inherit}
      />
    </div>
  )
}

export interface ItemListRow {
  id: string
  name: string
  description: string
  tags?: ReactNode
  off?: boolean
}

export function ItemList(props: {
  title: string
  newLabel: string
  rows: ItemListRow[]
  selectedId: string | undefined
  disabled: boolean
  onSelect: (id: string) => void
  onNew: () => void
}): ReactNode {
  return (
    <div className="ilist">
      <div className="lh">
        <b>{props.title}</b>
        <span className="muted small">{props.rows.length}</span>
        <span className="grow" />
        <button type="button" className="btn sm" disabled={props.disabled} onClick={props.onNew}>
          <Icon name="plus" />
          {props.newLabel}
        </button>
      </div>
      <div className="lb">
        {props.rows.map(row => (
          <button
            key={row.id}
            type="button"
            className={`it${props.selectedId === row.id ? ' cur' : ''}${row.off === true ? ' off' : ''}`}
            aria-current={props.selectedId === row.id}
            onClick={() => props.onSelect(row.id)}
          >
            <div className="t">
              <span className="n">{row.name}</span>
              {row.tags}
            </div>
            <div className="d">{row.description}</div>
          </button>
        ))}
      </div>
    </div>
  )
}

export interface ScopeOption {
  id: string
  label: string
  online: boolean
  detail: string
}

export function ScopePicker(props: {
  scope: string
  options: ScopeOption[]
  globalDetail: string
  onChange: (scope: string) => void
}): ReactNode {
  const [open, setOpen] = useState(false)
  const selected = props.options.find(option => option.id === props.scope)
  return (
    <div style={{ position: 'relative' }}>
      <button
        type="button"
        className="scope"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={AGENT_UI.scope.label}
        onClick={() => setOpen(value => !value)}
      >
        <span className="k">{AGENT_UI.scope.label}</span>
        {props.scope === 'global' ? (
          <>
            <Icon name="server" />
            <b>{AGENT_UI.scope.global}</b>
          </>
        ) : (
          <>
            <span className={`dot${selected?.online === false ? ' off' : ''}`} />
            <b>{selected?.label ?? props.scope}</b>
          </>
        )}
        <Icon name="chev" />
      </button>
      {open ? (
        <div className="menu" style={{ left: 0, top: 36 }} role="menu">
          <div className="mg">{AGENT_UI.scope.menuTitle}</div>
          <button
            type="button"
            className={`mi${props.scope === 'global' ? ' on' : ''}`}
            role="menuitemradio"
            aria-checked={props.scope === 'global'}
            onClick={() => {
              props.onChange('global')
              setOpen(false)
            }}
          >
            <Icon name="server" />
            {AGENT_UI.scope.global}
            <small>{AGENT_UI.scope.menuGlobalHint}</small>
          </button>
          <div className="msep" />
          <div className="mg">{AGENT_UI.scope.menuDeviceGroup}</div>
          {props.options.map(option => (
            <button
              key={option.id}
              type="button"
              className={`mi${props.scope === option.id ? ' on' : ''}`}
              role="menuitemradio"
              aria-checked={props.scope === option.id}
              onClick={() => {
                props.onChange(option.id)
                setOpen(false)
              }}
            >
              <span className={`dot${option.online ? '' : ' off'}`} />
              {option.label}
              <small>{option.detail}</small>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

export interface SectionNavCounts {
  counts: Record<string, number>
  warnings: Record<string, boolean>
  overrides: Record<string, number>
}

export function SectionNav(props: {
  section: string
  counts: SectionNavCounts
  onSection: (section: string) => void
}): ReactNode {
  const iconFor: Record<string, IconName> = {
    model: 'server',
    instructions: 'book',
    skills: 'flask',
    mcp: 'plug',
    agents: 'agent',
    engines: 'up',
  }
  const entries: Array<[string, string, string]> = [
    ['model', AGENT_UI.sections.model, 'model'],
    ['instructions', AGENT_UI.sections.instructions, 'instructions'],
    ['skills', AGENT_UI.sections.skills, 'skill'],
    ['mcp', AGENT_UI.sections.mcp, 'mcp'],
    ['agents', AGENT_UI.sections.agents, 'agent'],
  ]
  return (
    <nav className="acnav" aria-label={AGENT_UI.title}>
      <div className="grpl">{AGENT_UI.sectionGroups.shared}</div>
      {entries.map(([id, label, countKey]) => (
        <button
          key={id}
          type="button"
          className={`row${props.section === id ? ' sel' : ''}`}
          aria-current={props.section === id}
          onClick={() => props.onSection(id)}
        >
          <Icon name={iconFor[id] ?? 'gear'} />
          <span className="lbl">{label}</span>
          {props.counts.warnings[id] === true ? <span className="wdot" title="有需要处理的项" /> : null}
          {(props.counts.overrides[id] ?? 0) > 0 ? (
            <span className="ovtag c">{props.counts.overrides[id]} 单独</span>
          ) : null}
          {(props.counts.counts[countKey] ?? 0) > 0 ? (
            <span className="cnt">{props.counts.counts[countKey]}</span>
          ) : null}
        </button>
      ))}
      <div className="grpl">{AGENT_UI.sectionGroups.device}</div>
      <button
        type="button"
        className={`row${props.section === 'engines' ? ' sel' : ''}`}
        aria-current={props.section === 'engines'}
        onClick={() => props.onSection('engines')}
      >
        <Icon name="up" />
        <span className="lbl">{AGENT_UI.sections.engines}</span>
        {props.counts.warnings.engines === true ? (
          <span className="wdot" title="有需要处理的项" />
        ) : null}
      </button>
    </nav>
  )
}

export function SaveBar(props: {
  dirty: boolean
  count: number
  saving: boolean
  canWrite: boolean
  hint: string
  onSave: () => void
  onDiscard: () => void
}): ReactNode {
  return (
    <div className={`savebar${props.dirty ? ' dirty' : ''}`}>
      {props.dirty ? <span className="dot warn" /> : null}
      <span className="msg">
        {props.dirty ? AGENT_UI.common.unsaved(props.count) : props.hint}
      </span>
      {props.dirty ? (
        <>
          <button type="button" className="btn" disabled={props.saving} onClick={props.onDiscard}>
            {AGENT_UI.common.discard}
          </button>
          <button
            type="button"
            className="btn pri"
            disabled={props.saving || !props.canWrite}
            onClick={props.onSave}
          >
            {props.saving ? AGENT_UI.common.saving : AGENT_UI.common.save}
          </button>
        </>
      ) : null}
    </div>
  )
}

export function Banner(props: {
  tone?: 'warn' | 'info' | 'err'
  children: ReactNode
  action?: ReactNode
}): ReactNode {
  const tone = props.tone === undefined || props.tone === 'warn' ? '' : ` ${props.tone}`
  return (
    <div className={`banner${tone}`}>
      {props.children}
      <span className="grow" />
      {props.action}
    </div>
  )
}

/** 值 → 行（给 KeyValueTable 用；保留在所有字段组件一处）。 */
export function valueRows(
  value: Record<string, AgentConfigValue> | undefined,
  secretPrefix: string,
): KeyValueRow[] {
  if (value === undefined) return []
  return Object.entries(value).map(([key, item]) =>
    'secret' in item
      ? { key, kind: 'secret' as const, literal: '', secretId: item.secret.secretId }
      : { key, kind: 'literal' as const, literal: item.literal, secretId: `${secretPrefix}:${key}` },
  )
}

export function fileName(path: string): string {
  return basename(path)
}
