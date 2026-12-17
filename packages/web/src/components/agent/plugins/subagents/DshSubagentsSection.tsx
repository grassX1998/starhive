import type { Subagent } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../../copy'
import { Icon } from '../../../../icons'
import {
  AliasSelect,
  FieldRow,
  MarkdownField,
  OverrideBar,
  SegControl,
  ToolPicker,
} from '../../AgentConfigFields'
import {
  defaultModelOptionsFor,
  engineAuthInScope,
  fieldValue,
  isFieldOverridden,
  isGlobalScope,
  itemKey,
  listFor,
  nameError,
  subagentsForPlugin,
  textValue,
  withNewPluginSubagent,
  withOverrideMode,
  withoutOverrideField,
  withoutPluginSubagent,
} from '../../../../state/agent'
import { itemEditable, overrideOf, setItemField } from '../../panels/shared'
import type { WebAgentPluginRenderProps } from '../types'

/**
 * DeepSeek Harness (dsh) 插件独立 Subagents 面板：
 * 对应 `agents/<name>.md`（名称、说明、DSH 模型、工具白名单与系统 Prompt）。
 */
export function DshSubagentsSection({ ctx, providers }: WebAgentPluginRenderProps): ReactNode {
  const items = subagentsForPlugin(ctx.config, ctx.scope, 'dsh')
  const [selectedId, setSelectedId] = useState<string | undefined>(items[0]?.id)
  const current: Subagent | undefined =
    items.find(item => item.id === selectedId) ?? items[0]

  const auth = engineAuthInScope(ctx.config, ctx.scope, 'dsh')
  const provider = providers.find(item => item.id === auth.providerId) ?? providers[0]
  const modelOptions = defaultModelOptionsFor({
    mode: auth.mode,
    engine: 'dsh',
    provider,
  }).options

  const handleNew = (): void => {
    let createdId = ''
    ctx.patch(draft => {
      const res = withNewPluginSubagent(draft, ctx.scope, 'dsh', 'dsh-agent')
      createdId = res.id
      return res.config
    })
    if (createdId !== '') setSelectedId(createdId)
  }

  return (
    <div className="plugin-subagents">
      <div className="ovbar sys-skill-note" role="note">
        <div className="l">
          DeepSeek Harness 专属 Subagents（agents/&lt;name&gt;.md）
          <small>
            支持为每个子代理限定工具白名单与独立 DeepSeek Harness 模型；新建或移除仅作用于 DeepSeek Harness 插件。
          </small>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="plugin-subagent-empty">
          <p className="muted small">当前还没有为 DeepSeek Harness 配置 Subagent。</p>
          <button type="button" className="btn sm pri" disabled={!ctx.canWrite} onClick={handleNew}>
            <Icon name="plus" />
            新建 DeepSeek Harness Subagent
          </button>
        </div>
      ) : (
        <div className="plugin-subagent-split">
          <div className="plugin-subagent-list">
            <div className="plugin-subagent-lh">
              <b className="small">DeepSeek Harness Subagents ({items.length})</b>
              <button type="button" className="btn sm" disabled={!ctx.canWrite} onClick={handleNew}>
                <Icon name="plus" />
                新建
              </button>
            </div>
            {items.map(item => (
              <button
                key={item.id}
                type="button"
                className={`it${current?.id === item.id ? ' cur' : ''}`}
                onClick={() => setSelectedId(item.id)}
              >
                <div className="t">
                  <span className="n mono">{item.name}</span>
                  {item.tools !== 'all' ? (
                    <span className="ovtag">{item.tools.length} 工具</span>
                  ) : null}
                </div>
                <div className="d">{item.description || '未填写说明'}</div>
              </button>
            ))}
          </div>

          {current !== undefined ? (() => {
            const key = itemKey('agent', current.id)
            const override = overrideOf(ctx, key)
            const editable = itemEditable(ctx, current, key)
            const name = fieldValue(current, override, 'name')
            const description = fieldValue(current, override, 'description')
            const modelByEngine = fieldValue(current, override, 'modelByEngine') ?? {}
            const model = modelByEngine.dsh ?? fieldValue(current, override, 'model')
            const tools = fieldValue(current, override, 'tools')
            const prompt = textValue(fieldValue(current, override, 'prompt'))
            const error = nameError('agent', name, listFor(ctx.config, 'agent'), current.id, {
              empty: AGENT_UI.skills.nameErrorEmpty,
              format: AGENT_UI.skills.nameErrorFormat,
              duplicate: AGENT_UI.skills.nameErrorDuplicate,
            })
            return (
              <div className="plugin-subagent-card">
                {!isGlobalScope(ctx.scope) && current.onlyDevice === undefined ? (
                  <OverrideBar
                    title={current.name}
                    host={ctx.host}
                    mode={override?.mode ?? 'inherit'}
                    disabled={!ctx.canWrite}
                    onChange={mode =>
                      ctx.patch(draft => withOverrideMode(draft, ctx.scope, key, mode))
                    }
                  />
                ) : null}
                <FieldRow
                  label={AGENT_UI.agents.name}
                  extra={error === '' ? null : <div className="ferr">{error}</div>}
                  overridden={isFieldOverridden(override, 'name')}
                  onReset={() =>
                    ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))
                  }
                >
                  <input
                    className={`inp mono${error === '' ? '' : ' bad'}`}
                    aria-label={`DeepSeek Harness Subagent ${AGENT_UI.agents.name}`}
                    value={name}
                    disabled={!editable}
                    onChange={event => setItemField(ctx, key, 'name', event.target.value)}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.agents.description}
                  overridden={isFieldOverridden(override, 'description')}
                  onReset={() =>
                    ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'description'))
                  }
                >
                  <input
                    className="inp"
                    aria-label={`DeepSeek Harness Subagent ${AGENT_UI.agents.description}`}
                    placeholder={AGENT_UI.agents.descriptionPlaceholder}
                    value={description}
                    disabled={!editable}
                    onChange={event => setItemField(ctx, key, 'description', event.target.value)}
                  />
                </FieldRow>
                <FieldRow label="DeepSeek Harness 模型">
                  <AliasSelect
                    label="DeepSeek Harness Subagent 模型"
                    value={model}
                    options={modelOptions}
                    disabled={!editable}
                    allowEmpty
                    emptyLabel="跟随 DeepSeek Harness 默认模型"
                    onChange={value => {
                      const next = { ...(modelByEngine ?? {}) }
                      if (value === undefined) delete next.dsh
                      else next.dsh = value
                      setItemField(ctx, key, 'modelByEngine', next)
                    }}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.agents.tools}
                  small="DeepSeek Harness 原生 tools frontmatter 限制"
                  overridden={isFieldOverridden(override, 'tools')}
                  onReset={() =>
                    ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'tools'))
                  }
                >
                  <SegControl
                    value={tools === 'all' ? 'all' : 'some'}
                    options={[
                      ['all', AGENT_UI.agents.toolAll],
                      ['some', AGENT_UI.agents.toolSome],
                    ]}
                    disabled={!editable}
                    label={AGENT_UI.agents.tools}
                    onChange={value =>
                      setItemField(ctx, key, 'tools', value === 'all' ? 'all' : ['read', 'search'])
                    }
                  />
                  {tools !== 'all' ? (
                    <div style={{ marginTop: 8 }}>
                      <ToolPicker
                        value={tools}
                        disabled={!editable}
                        onChange={next => setItemField(ctx, key, 'tools', next)}
                      />
                    </div>
                  ) : null}
                </FieldRow>
                <div className="sect">
                  {AGENT_UI.agents.prompt}
                  <span className="grow" />
                </div>
                <MarkdownField
                  label={`DeepSeek Harness Subagent ${AGENT_UI.agents.prompt}`}
                  value={prompt}
                  disabled={!editable}
                  placeholder={AGENT_UI.agents.promptPlaceholder}
                  onChange={value => setItemField(ctx, key, 'prompt', value)}
                />
                {ctx.canWrite && (isGlobalScope(ctx.scope) || current.onlyDevice === ctx.scope) ? (
                  <div className="danger-row" style={{ marginTop: 14 }}>
                    <button
                      type="button"
                      className="btn sm danger"
                      onClick={() => {
                        ctx.patch(draft => withoutPluginSubagent(draft, 'dsh', current.id))
                        setSelectedId(undefined)
                      }}
                    >
                      从 DeepSeek Harness 移除
                    </button>
                  </div>
                ) : null}
              </div>
            )
          })() : null}
        </div>
      )}
    </div>
  )
}
