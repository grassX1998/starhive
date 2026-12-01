import type { Subagent } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../../copy'
import { Icon } from '../../../../icons'
import {
  FieldRow,
  MarkdownField,
  OverrideBar,
  SegControl,
  ToolPicker,
} from '../../AgentConfigFields'
import {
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
 * Antigravity（agy）插件独立 Subagents 面板：
 * 对应隔离目录 `agents/<name>.md` 及 ACP 统一指令流引导（支持名称、说明、工具约束与系统 Prompt）。
 */
export function AgySubagentsSection({ ctx }: WebAgentPluginRenderProps): ReactNode {
  const items = subagentsForPlugin(ctx.config, ctx.scope, 'agy')
  const [selectedId, setSelectedId] = useState<string | undefined>(items[0]?.id)
  const current: Subagent | undefined = items.find(item => item.id === selectedId) ?? items[0]

  const handleNew = (): void => {
    let createdId = ''
    ctx.patch(draft => {
      const res = withNewPluginSubagent(draft, ctx.scope, 'agy', 'agy-agent')
      createdId = res.id
      return res.config
    })
    if (createdId !== '') setSelectedId(createdId)
  }

  return (
    <div className="plugin-subagents">
      <div className="ovbar sys-skill-note" role="note">
        <div className="l">
          Antigravity 专属 Subagents（agents/&lt;name&gt;.md + ACP 指令引导）
          <small>
            下发到 Antigravity 隔离配置目录并经 ACP systemPrompt.append 注册角色与工具约束，按需经 define_subagent / invoke_subagent 调用。
          </small>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="plugin-subagent-empty">
          <p className="muted small">当前还没有为 Antigravity 配置 Subagent。</p>
          <button type="button" className="btn sm pri" disabled={!ctx.canWrite} onClick={handleNew}>
            <Icon name="plus" />
            新建 Antigravity Subagent
          </button>
        </div>
      ) : (
        <div className="plugin-subagent-split">
          <div className="plugin-subagent-list">
            <div className="plugin-subagent-lh">
              <b className="small">Antigravity Subagents ({items.length})</b>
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
                    aria-label={`Antigravity Subagent ${AGENT_UI.agents.name}`}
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
                    aria-label={`Antigravity Subagent ${AGENT_UI.agents.description}`}
                    placeholder={AGENT_UI.agents.descriptionPlaceholder}
                    value={description}
                    disabled={!editable}
                    onChange={event => setItemField(ctx, key, 'description', event.target.value)}
                  />
                </FieldRow>
                <FieldRow
                  label={AGENT_UI.agents.tools}
                  small="随 Subagent 定义注入工具约束说明"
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
                  label={`Antigravity Subagent ${AGENT_UI.agents.prompt}`}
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
                        ctx.patch(draft => withoutPluginSubagent(draft, 'agy', current.id))
                        setSelectedId(undefined)
                      }}
                    >
                      从 Antigravity 移除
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
