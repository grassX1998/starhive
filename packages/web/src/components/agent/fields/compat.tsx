import type { EngineUseMap, ManagedEngine } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ENGINE_LABEL, ENGINES } from '../agentModel'

export interface CompatView {
  level: 'full' | 'partial' | 'off' | 'confirm'
  reasons: string[]
}

export function EngineRow(props: {
  itemKey: string
  engines: EngineUseMap
  compat: Record<ManagedEngine, CompatView>
  disabled: boolean
  onToggle: (engine: ManagedEngine) => void
}): ReactNode {
  return (
    <div className="engs" role="group" aria-label="在这些引擎中使用">
      {ENGINES.map(engine => {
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
  compat: Record<ManagedEngine, CompatView>
  engines: EngineUseMap
  editable: boolean
  onChoose: (choice: 'instr' | 'off' | 'reset') => void
}): ReactNode {
  const bad = ENGINES.filter(engine => props.compat[engine].level !== 'full')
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
