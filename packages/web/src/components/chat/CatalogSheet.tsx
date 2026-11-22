import type {
  ChatCatalogFeature,
  ChatCatalogMcp,
  ChatCatalogResponse,
  ChatCatalogSkill,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

export type CatalogSheetKind = 'mcp' | 'skills' | 'changes'

export interface ChangesDiffData {
  patch: string
  added: number
  removed: number
  loading: boolean
  error?: boolean
}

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

function renderDiffLines(patch: string): ReactNode {
  const lines = patch.split('\n')
  return (
    <pre>
      {lines.map((line, index) => {
        const kind =
          line.startsWith('@@') ||
          line.startsWith('+++') ||
          line.startsWith('---') ||
          line.startsWith('diff ')
            ? 'meta'
            : line.startsWith('+')
              ? 'add'
              : line.startsWith('-')
                ? 'del'
                : 'same'
        const prefix = kind === 'add' ? '+' : kind === 'del' ? '-' : ' '
        const body = kind === 'add' || kind === 'del' ? line.slice(1) : line
        return (
          <div key={`${index}-${kind}`} className={`cdl ${kind}`}>
            <i>{prefix}</i>
            {body}
          </div>
        )
      })}
    </pre>
  )
}

/** catalog 的 MCP / Skills / 改动与导出抽屉。 */
export function CatalogSheet({
  kind,
  catalog,
  features,
  onMcpAction,
  changesScope = 'chat',
  changesDiff,
  onChangesScope,
  onExport,
  onClose,
}: {
  kind: CatalogSheetKind | null
  catalog: ChatCatalogResponse
  features?: ReadonlySet<ChatCatalogFeature>
  onMcpAction?: (op: 'toggle' | 'reconnect', name: string, enabled?: boolean) => void
  changesScope?: 'turn' | 'chat'
  changesDiff?: ChangesDiffData
  onChangesScope?: (scope: 'turn' | 'chat') => void
  onExport?: (format: 'markdown' | 'json') => void
  onClose: () => void
}): ReactNode {
  if (kind === null) return null
  const title =
    kind === 'mcp'
      ? CHAT_UI.sheetMcpTitle
      : kind === 'skills'
        ? CHAT_UI.sheetSkillsTitle
        : CHAT_UI.sheetChangesTitle
  const canMcpControl = features?.has('mcpControl') === true && onMcpAction !== undefined
  const canExport = features?.has('export') === true && onExport !== undefined

  return (
    <div className="csheet" role="dialog" aria-label={title}>
      <div className="csheet-h">
        <Icon name={kind === 'mcp' ? 'plug' : kind === 'skills' ? 'book' : 'diff'} />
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
                  {canMcpControl ? (
                    <span className="ccard-acts">
                      {mcp.state === 'failed' ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onMcpAction('reconnect', mcp.name)}
                        >
                          {CHAT_UI.mcpReconnect}
                        </button>
                      ) : null}
                      {mcp.state === 'disabled' ? (
                        <button
                          type="button"
                          className="btn sm"
                          onClick={() => onMcpAction('toggle', mcp.name, true)}
                        >
                          {CHAT_UI.mcpConnect}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn sm ghost"
                          onClick={() => onMcpAction('toggle', mcp.name, false)}
                        >
                          {CHAT_UI.mcpDisconnect}
                        </button>
                      )}
                    </span>
                  ) : null}
                </div>
              )
            })}
            <div className="ccard-note">
              {canMcpControl ? CHAT_UI.mcpControlNote : CHAT_UI.mcpReadonlyNote}
            </div>
          </>
        ) : kind === 'skills' ? (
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
        ) : (
          <>
            <div className="ccard-acts" style={{ padding: '4px 4px 6px' }}>
              <span className="cseg">
                <button
                  type="button"
                  className={changesScope === 'turn' ? 'on' : ''}
                  onClick={() => onChangesScope?.('turn')}
                >
                  {CHAT_UI.changesScopeTurn}
                </button>
                <button
                  type="button"
                  className={changesScope === 'chat' ? 'on' : ''}
                  onClick={() => onChangesScope?.('chat')}
                >
                  {CHAT_UI.changesScopeChat}
                </button>
              </span>
              {changesDiff !== undefined && !changesDiff.loading ? (
                <span className="cdiff-stat">
                  <span className="add">+{changesDiff.added}</span>
                  <span className="del">-{changesDiff.removed}</span>
                </span>
              ) : null}
              <span className="grow" />
              {canExport ? (
                <>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onExport('markdown')}
                  >
                    {CHAT_UI.exportMarkdown}
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => onExport('json')}
                  >
                    {CHAT_UI.exportJson}
                  </button>
                </>
              ) : null}
            </div>
            {changesDiff?.loading === true ? (
              <div className="cnote muted">{CHAT_UI.changesLoading}</div>
            ) : changesDiff?.error === true ? (
              <div className="cnote err">{CHAT_UI.changesFailed}</div>
            ) : changesDiff === undefined || changesDiff.patch.trim() === '' ? (
              <div className="cnote muted">{CHAT_UI.changesEmpty}</div>
            ) : (
              <div className="cdiff">
                <div className="cdiff-body">{renderDiffLines(changesDiff.patch)}</div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}
