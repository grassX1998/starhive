import type { ManagedEngine } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { FieldRow, MarkdownField, OverrideBar, SegControl } from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  ENGINES,
  isGlobalScope,
  textValue,
  withInstructionEngineAppend,
  withInstructions,
  withOverrideMode,
} from '../agentModel'
import { overrideOf, type AgentPanelContext } from './shared'

export function InstructionsPanel(ctx: AgentPanelContext): ReactNode {
  const override = overrideOf(ctx, 'instructions')
  const mode = override?.mode ?? 'global'
  const [tab, setTab] = useState<'common' | ManagedEngine>('common')
  const [showGlobal, setShowGlobal] = useState(false)
  const editable = ctx.canWrite && (isGlobalScope(ctx.scope) || mode === 'custom')
  const operation =
    !isGlobalScope(ctx.scope) && mode === 'custom' && override?.fields?.operation === 'replace'
      ? 'replace'
      : 'append'

  if (mode === 'off') {
    return (
      <>
        <OverrideBar
          title={AGENT_UI.instructions.title}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next =>
            ctx.patch(draft => withOverrideMode(draft, ctx.scope, 'instructions', next))
          }
        />
        <div className="cc err">
          <div className="h">
            <Icon name="warn" />
            {AGENT_UI.instructions.disabledTitle(ctx.host)}
          </div>
          {AGENT_UI.instructions.disabledBody}
        </div>
      </>
    )
  }

  return (
    <>
      <h2>
        <Icon name="book" />
        {AGENT_UI.instructions.title}
      </h2>
      <p className="lead">{AGENT_UI.instructions.lead}</p>
      {isGlobalScope(ctx.scope) ? null : (
        <OverrideBar
          title={AGENT_UI.instructions.title}
          host={ctx.host}
          mode={mode}
          disabled={!ctx.canWrite}
          onChange={next =>
            ctx.patch(draft => withOverrideMode(draft, ctx.scope, 'instructions', next))
          }
        />
      )}
      {!isGlobalScope(ctx.scope) && mode === 'custom' ? (
        <div style={{ marginTop: 12 }}>
          <FieldRow label={AGENT_UI.instructions.method}>
            <SegControl
              value={operation}
              options={[
                ['append', AGENT_UI.instructions.append],
                ['replace', AGENT_UI.instructions.replace],
              ]}
              disabled={!editable}
              label={AGENT_UI.instructions.method}
              onChange={value =>
                ctx.patch(draft => withInstructions(draft, ctx.scope, { operation: value }))
              }
            />
          </FieldRow>
          <MarkdownField
            label={AGENT_UI.instructions.title}
            value={textValue((override?.fields?.text as string | undefined) ?? '')}
            disabled={!editable}
            placeholder={
              operation === 'replace'
                ? AGENT_UI.instructions.replacePlaceholder
                : AGENT_UI.instructions.appendPlaceholder
            }
            onChange={value =>
              ctx.patch(draft => withInstructions(draft, ctx.scope, { text: value }))
            }
          />
          <div className="sect">
            {AGENT_UI.instructions.globalReference}
            <span className="grow" />
            <button type="button" className="lnk" onClick={() => setShowGlobal(v => !v)}>
              {showGlobal ? AGENT_UI.common.collapse : AGENT_UI.common.expand}
            </button>
          </div>
          {showGlobal ? (
            <div className="log">
              {textValue(ctx.config.instructions.text) || AGENT_UI.instructions.empty}
            </div>
          ) : (
            <p className="muted small" style={{ margin: 0 }}>
              {textValue(ctx.config.instructions.text).split('\n')[0] ??
                AGENT_UI.instructions.empty}{' '}
              · {AGENT_UI.common.charCount(textValue(ctx.config.instructions.text).length)}
            </p>
          )}
        </div>
      ) : (
        <div style={{ marginTop: 12 }}>
          <div className="etabs">
            <button
              type="button"
              className={`etab${tab === 'common' ? ' on' : ''}`}
              aria-pressed={tab === 'common'}
              onClick={() => setTab('common')}
            >
              {AGENT_UI.instructions.commonTab}
            </button>
            {ENGINES.map(engine => {
              const append = ctx.config.instructions.byEngine?.[engine]?.append
              return (
                <button
                  key={engine}
                  type="button"
                  className={`etab${tab === engine ? ' on' : ''}`}
                  aria-pressed={tab === engine}
                  onClick={() => setTab(engine)}
                >
                  <Icon name={engine} />
                  {AGENT_UI.instructions.engineAppend(ENGINE_LABEL[engine])}
                  {textValue(append ?? '') !== '' ? <span className="d" title="有内容" /> : null}
                </button>
              )
            })}
          </div>
          <p className="muted small" style={{ margin: '8px 0' }}>
            {tab === 'common'
              ? AGENT_UI.instructions.commonHint
              : AGENT_UI.instructions.engineHint(ENGINE_LABEL[tab])}
          </p>
          <MarkdownField
            key={tab}
            label={
              tab === 'common'
                ? AGENT_UI.instructions.title
                : AGENT_UI.instructions.engineAppend(ENGINE_LABEL[tab])
            }
            value={
              tab === 'common'
                ? textValue(ctx.config.instructions.text)
                : textValue(ctx.config.instructions.byEngine?.[tab]?.append ?? '')
            }
            disabled={!editable}
            placeholder={
              tab === 'common'
                ? AGENT_UI.instructions.commonPlaceholder
                : AGENT_UI.instructions.enginePlaceholder(ENGINE_LABEL[tab])
            }
            onChange={value => {
              if (tab === 'common') {
                ctx.patch(draft => withInstructions(draft, 'global', { text: value }))
              } else {
                ctx.patch(draft => withInstructionEngineAppend(draft, tab, value))
              }
            }}
          />
        </div>
      )}
    </>
  )
}
