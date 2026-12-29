import { ENGINE_NAMES, type EngineName, type EngineUseMap } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { ENGINE_LABEL } from '../../../state/agent'

export interface CompatView {
  level: 'full' | 'partial' | 'off' | 'confirm'
  reasons: string[]
}

/** 判断某条配置在指定引擎下当前展示的启用态（agy 缺省时：MCP 兼容派生，其余为 false）。 */
export function isEngineEnabledInMap(
  engines: EngineUseMap,
  engine: EngineName,
  kind?: 'skill' | 'mcp',
): boolean {
  const entry = engines[engine]
  if (entry !== undefined) return entry.enabled
  if (engine === 'agy' && kind === 'mcp') {
    return engines.codex?.enabled === true || engines.dsh?.enabled === true
  }
  return false
}

export function EngineRow(props: {
  itemKey: string
  kind?: 'skill' | 'mcp'
  engines: EngineUseMap
  compat: Record<EngineName, CompatView>
  disabled: boolean
  onToggle: (engine: EngineName) => void
}): ReactNode {
  return (
    <div className="engs" role="group" aria-label="在这些引擎中使用">
      {ENGINE_NAMES.map(engine => {
        const compat = props.compat[engine]
        const enabled = isEngineEnabledInMap(props.engines, engine, props.kind)
        const confirmed = props.engines[engine]?.confirmed === true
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
            ? compat.reasons
                .map(reasonCode => AGENT_UI.compat.reasons[reasonCode] ?? reasonCode)
                .join('；')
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
  kind: 'skill' | 'mcp'
  compat: Record<EngineName, CompatView>
  engines: EngineUseMap
  editable: boolean
  onChoose: (choice: 'instr' | 'off' | 'reset') => void
}): ReactNode {
  const bad = ENGINE_NAMES.filter(engine => props.compat[engine].level !== 'full')
  if (bad.length === 0) return null
  const allOff = bad.every(engine => props.compat[engine].level === 'off')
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
    </div>
  )
}
