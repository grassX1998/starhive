import type { AgentConfigSecretStatus, AgentConfigValue } from '@starhive/protocol'
import { useRef, useState, type ReactNode } from 'react'

import { AGENT_UI, basename } from '../../../copy'
import { Icon } from '../../../icons'
import { TOOL_KEYS, type KeyValueRow } from '../../../state/agent'
import { SecretField } from './primitives'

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
  onRenamePath?: (index: number, nextPath: string) => void
}): ReactNode {
  const inputRef = useRef<HTMLInputElement>(null)
  const folderInputRef = useRef<HTMLInputElement>(null)
  return (
    <div className="files">
      {props.files.map((file, index) => (
        <div className="file" key={`${file.path}-${index}`}>
          <Icon name="file" />
          {props.editable && props.onRenamePath !== undefined ? (
            <input
              className="inp mono n"
              style={{ flex: 1, minWidth: 160, height: 24, padding: '2px 6px' }}
              aria-label={`附件路径 ${index + 1}`}
              placeholder={AGENT_UI.skills.pathPlaceholder}
              defaultValue={file.path}
              key={`${file.path}-${index}`}
              onBlur={event => {
                const trimmed = event.target.value.trim()
                if (trimmed !== '' && trimmed !== file.path) {
                  props.onRenamePath?.(index, trimmed)
                }
              }}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  ;(event.currentTarget as HTMLInputElement).blur()
                }
              }}
            />
          ) : (
            <span className="n">{file.path}</span>
          )}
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
        <input
          ref={folderInputRef}
          type="file"
          multiple
          {...({ webkitdirectory: '' } as Record<string, string>)}
          aria-label={AGENT_UI.skills.addFolder}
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
        <button
          type="button"
          className="btn sm"
          disabled={!props.editable}
          onClick={() => folderInputRef.current?.click()}
        >
          {AGENT_UI.skills.addFolder}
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
