import type { Subagent } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../../copy'
import { Icon } from '../../../../icons'
import { AliasSelect, FieldRow, MarkdownField, OverrideBar } from '../../AgentConfigFields'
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
 * Codex 插件独立 Subagents 面板：
 * 对应 `CODEX_HOME/agents/<name>.toml`（名称、说明、模型与 developer_instructions）。
 * 不展示 Codex 原生不支持的工具白名单字段。
 */
export function CodexSubagentsSection({ ctx, providers }: WebAgentPluginRenderProps): ReactNode {
  const items = subagentsForPlugin(ctx.config, ctx.scope, 'codex')
  const [selectedId, setSelectedId] = useState<string | undefined>(items[0]?.id)
  const current: Subagent | undefined =
    items.find(item => item.id === selectedId) ?? items[0]

  const auth = engineAuthInScope(ctx.config, ctx.scope, 'codex')
  const provider = providers.find(item => item.id === auth.providerId) ?? providers[0]
  const modelOptions = defaultModelOptionsFor({
    mode: auth.mode,
    engine: 'codex',
    provider,
  }).options

  const handleNew = (): void => {
    let createdId = ''
    ctx.patch(draft => {
      const res = withNewPluginSubagent(draft, ctx.scope, 'codex', 'codex-agent')
      createdId = res.id
      return res.config
    })
    if (createdId !== '') setSelectedId(createdId)
  }

  return (
    <div className="plugin-subagents">
      <div className="ovbar sys-skill-note" role="note">
        <div className="l">
          Codex 专属 Subagents（agents/&lt;name&gt;.toml）
          <small>
            Codex 子代理原生使用 TOML 格式（name / description / developer_instructions），无额外工具限制字段。
          </small>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="plugin-subagent-empty">
          <p className="muted small">当前还没有为 Codex 配置 Subagent。</p>
          <button type="button" className="btn sm pri" disabled={!ctx.canWrite} onClick={handleNew}>
            <Icon name="plus" />
            新建 Codex Subagent
          </button>
        </div>
      ) : (
        <div className="plugin-subagent-split">
          <div className="plugin-subagent-list">
            <div className="plugin-subagent-lh">
              <b className="small">Codex Subagents ({items.length})</b>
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
                  <span className="ovtag">TOML</span>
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
            const model = modelByEngine.codex ?? fieldValue(current, override, 'model')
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
                    aria-label={`Codex Subagent ${AGENT_UI.agents.name}`}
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
                    aria-label={`Codex Subagent ${AGENT_UI.agents.description}`}
                    placeholder={AGENT_UI.agents.descriptionPlaceholder}
                    value={description}
                    disabled={!editable}
                    onChange={event => setItemField(ctx, key, 'description', event.target.value)}
                  />
                </FieldRow>
                <FieldRow label="Codex 模型">
                  <AliasSelect
                    label="Codex Subagent 模型"
                    value={model}
                    options={modelOptions}
                    disabled={!editable}
                    allowEmpty
                    emptyLabel="跟随 Codex 默认模型"
                    onChange={value => {
                      const next = { ...(modelByEngine ?? {}) }
                      if (value === undefined) delete next.codex
                      else next.codex = value
                      setItemField(ctx, key, 'modelByEngine', next)
                    }}
                  />
                </FieldRow>
                <div className="sect">
                  developer_instructions
                  <span className="grow" />
                </div>
                <MarkdownField
                  label="Codex developer_instructions"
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
                        ctx.patch(draft => withoutPluginSubagent(draft, 'codex', current.id))
                        setSelectedId(undefined)
                      }}
                    >
                      从 Codex 移除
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
