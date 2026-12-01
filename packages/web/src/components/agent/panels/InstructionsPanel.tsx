import { AGENT_PLUGINS, type EngineName } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { FieldRow, MarkdownField, OverrideBar, SegControl } from '../AgentConfigFields'
import {
  composeEffectiveInstructionsPreview,
  ENGINE_LABEL,
  isGlobalScope,
  textValue,
  withInstructionEngineAppend,
  withInstructions,
  withOverrideMode,
} from '../../../state/agent'
import { overrideOf, type AgentPanelContext } from './shared'

export function InstructionsPanel(ctx: AgentPanelContext): ReactNode {
  const override = overrideOf(ctx, 'instructions')
  const mode = override?.mode ?? 'global'
  const [tab, setTab] = useState<'common' | EngineName>('common')
  const [previewEngine, setPreviewEngine] = useState<EngineName>(AGENT_PLUGINS[0]!.id)
  const [showGlobal, setShowGlobal] = useState(false)
  const [showPreview, setShowPreview] = useState(true)
  const editable = ctx.canWrite && (isGlobalScope(ctx.scope) || mode === 'custom')
  const operation =
    !isGlobalScope(ctx.scope) && mode === 'custom' && override?.fields?.operation === 'replace'
      ? 'replace'
      : 'append'

  const previewPlugin = AGENT_PLUGINS.find(p => p.id === previewEngine) ?? AGENT_PLUGINS[0]!
  const preview = composeEffectiveInstructionsPreview(ctx.config, ctx.scope, previewPlugin.id)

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
      <p className="lead">
        单一事实源全局指令。各已注册 Agent 插件（含 Antigravity）按自身契约自动渲染并投递，并自动合成已启用的内置 Skills 引导。
      </p>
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
              统一正文（AGENTS.md）
            </button>
            {AGENT_PLUGINS.map(plugin => {
              const append = ctx.config.instructions.byEngine?.[plugin.id]?.append
              return (
                <button
                  key={plugin.id}
                  type="button"
                  className={`etab${tab === plugin.id ? ' on' : ''}`}
                  aria-pressed={tab === plugin.id}
                  onClick={() => {
                    setTab(plugin.id)
                    setPreviewEngine(plugin.id)
                  }}
                >
                  <Icon name={plugin.id} />
                  {AGENT_UI.instructions.engineAppend(plugin.label)}
                  {textValue(append ?? '') !== '' ? <span className="d" title="有内容" /> : null}
                </button>
              )
            })}
          </div>
          <p className="muted small" style={{ margin: '8px 0' }}>
            {tab === 'common'
              ? AGENT_UI.instructions.commonHint
              : `仅追加到 ${ENGINE_LABEL[tab]} 的统一指令末尾（投递目标：${
                  AGENT_PLUGINS.find(p => p.id === tab)?.capabilities.instructions.targetDisplay ??
                  ''
                }）。`}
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

      <div className="sect">
        各插件实际生效预览
        <span className="grow" />
        <select
          className="sel"
          style={{ width: 220, height: 27 }}
          aria-label="选择预览插件"
          value={previewPlugin.id}
          onChange={event => setPreviewEngine(event.target.value as EngineName)}
        >
          {AGENT_PLUGINS.map(plugin => (
            <option key={plugin.id} value={plugin.id}>
              {plugin.label} ({plugin.capabilities.instructions.targetDisplay})
            </option>
          ))}
        </select>
        <button type="button" className="lnk" onClick={() => setShowPreview(v => !v)}>
          {showPreview ? AGENT_UI.common.collapse : AGENT_UI.common.expand}
        </button>
      </div>
      {showPreview ? (
        <>
          <div className="cap-strip" style={{ marginTop: 4, marginBottom: 8 }}>
            <span className="pill sys">
              投递目标：{previewPlugin.capabilities.instructions.targetDisplay}
            </span>
            <span className="pill na">
              已注入内置 Skills 引导：{preview.activeBuiltinCount} 项
            </span>
          </div>
          <pre className="preview-box">{preview.text || '（当前生效内容为空）'}</pre>
        </>
      ) : null}
    </>
  )
}
