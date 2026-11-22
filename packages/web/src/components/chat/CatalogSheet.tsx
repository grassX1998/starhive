import type { ChatCatalogMcp, ChatCatalogResponse, ChatCatalogSkill } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

export type CatalogSheetKind = 'mcp' | 'skills'

function mcpState(mcp: ChatCatalogMcp): { label: string; className: string } {
  switch (mcp.state) {
    case 'connected':
      return { label: CHAT_UI.mcpStateConnected, className: 'dot ok' }
    case 'pending':
      return { label: CHAT_UI.mcpStatePending, className: 'spin' }
    case 'failed':
      return { label: CHAT_UI.mcpStateFailed, className: 'dot err' }
    case 'disabled':
      return { label: CHAT_UI.mcpStateDisabled, className: 'dot off' }
  }
}

function skillSource(skill: ChatCatalogSkill): string {
  if (skill.source === 'device') return '仅本设备'
  if (skill.source === 'global') return '全局'
  return ''
}

/** catalog 的 MCP / Skills 只读抽屉（本批不提供断开、重连与配置入口）。 */
export function CatalogSheet({
  kind,
  catalog,
  onClose,
}: {
  kind: CatalogSheetKind | null
  catalog: ChatCatalogResponse
  onClose: () => void
}): ReactNode {
  if (kind === null) return null
  const title = kind === 'mcp' ? CHAT_UI.sheetMcpTitle : CHAT_UI.sheetSkillsTitle
  return (
    <div className="csheet" role="dialog" aria-label={title}>
      <div className="csheet-h">
        <Icon name={kind === 'mcp' ? 'plug' : 'book'} />
        <span className="grow">{title}</span>
        <button type="button" className="ib" aria-label={CHAT_UI.sheetClose} onClick={onClose}>
          <Icon name="x" />
        </button>
      </div>
      <div className="csheet-b">
        {kind === 'mcp' ? (
          <>
            {catalog.mcp.length === 0 ? <div className="cnote muted">{CHAT_UI.mcpEmpty}</div> : null}
            {catalog.mcp.map(mcp => {
              const state = mcpState(mcp)
              return (
                <div className="crow" key={mcp.name}>
                  {state.className === 'spin' ? (
                    <span className="spin" aria-hidden="true" />
                  ) : (
                    <span className={state.className} aria-hidden="true" />
                  )}
                  <span className="l">
                    <b>{mcp.name}</b>{' '}
                    <span className="muted small">
                      · {state.label}
                      {mcp.state === 'connected' && mcp.tools !== undefined
                        ? ` · ${CHAT_UI.mcpTools(mcp.tools)}`
                        : ''}
                    </span>
                    {mcp.error === undefined ? null : <small className="err">{mcp.error}</small>}
                  </span>
                </div>
              )
            })}
            <div className="ccard-note">{CHAT_UI.mcpReadonlyNote}</div>
          </>
        ) : (
          <>
            {catalog.skills.length === 0 ? <div className="cnote muted">{CHAT_UI.skillsEmpty}</div> : null}
            {catalog.skills.map(skill => (
              <div className="crow" key={skill.name}>
                <Icon name="book" />
                <span className="l">
                  <b>{skill.name}</b>
                  {skill.description === undefined ? null : <small>{skill.description}</small>}
                </span>
                <span className="ckind">{skillSource(skill)}</span>
              </div>
            ))}
            <div className="ccard-note">{CHAT_UI.skillsReadonlyNote}</div>
          </>
        )}
      </div>
    </div>
  )
}
