import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon, type IconName } from '../../../icons'
import type { EffectiveMode } from '../../../state/agent'
import { SegControl } from './primitives'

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
  unsubscribed?: boolean
  group?: string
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
  let lastGroup: string | undefined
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
        {props.rows.map(row => {
          const showGroup = row.group !== undefined && row.group !== lastGroup
          if (row.group !== undefined) lastGroup = row.group
          return (
            <div key={row.id}>
              {showGroup ? <div className="it-group">{row.group}</div> : null}
              <button
                type="button"
                className={`it${props.selectedId === row.id ? ' cur' : ''}${row.off === true ? ' off' : ''}${row.unsubscribed === true ? ' unsub' : ''}`}
                aria-current={props.selectedId === row.id}
                onClick={() => props.onSelect(row.id)}
              >
                <div className="t">
                  <span className="n">{row.name}</span>
                  {row.tags}
                </div>
                <div className="d">{row.description}</div>
              </button>
            </div>
          )
        })}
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
    providers: 'server',
    engines: 'agent',
    instructions: 'book',
    skills: 'flask',
    mcp: 'plug',
    usage: 'layers',
  }
  const runtimeEntries: Array<[string, string, string]> = [
    ['providers', AGENT_UI.sections.providers, 'providers'],
    ['engines', AGENT_UI.sections.engines, 'engines'],
  ]
  const sharedEntries: Array<[string, string, string]> = [
    ['instructions', AGENT_UI.sections.instructions, 'instructions'],
    ['skills', AGENT_UI.sections.skills, 'skill'],
    ['mcp', AGENT_UI.sections.mcp, 'mcp'],
  ]
  const renderRow = ([id, label, countKey]: [string, string, string]): ReactNode => (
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
  )
  return (
    <nav className="acnav" aria-label={AGENT_UI.title}>
      <div className="grpl">{AGENT_UI.sectionGroups.runtime}</div>
      {runtimeEntries.map(renderRow)}
      <div className="grpl">{AGENT_UI.sectionGroups.shared}</div>
      {sharedEntries.map(renderRow)}
      <div className="grpl">{AGENT_UI.sectionGroups.usage}</div>
      {renderRow(['usage', AGENT_UI.sections.usage, 'usage'])}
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
