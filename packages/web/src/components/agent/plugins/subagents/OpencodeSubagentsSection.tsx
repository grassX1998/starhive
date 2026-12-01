import type { OpencodeOmoAgentOverride, Subagent } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../../copy'
import { Icon } from '../../../../icons'
import { AliasSelect, FieldRow, MarkdownField, OverrideBar, SegControl } from '../../AgentConfigFields'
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

const OMO_BUILTIN_ROLES = new Set(['oracle', 'explorer', 'designer', 'fixer', 'observer'])

function splitCsv(raw: string): string[] {
  return raw
    .split(',')
    .map(item => item.trim())
    .filter(item => item.length > 0)
}

/**
 * OpenCode 插件独立 Subagents 面板：
 * - 开启 oh-my-opencode-slim 时融合编辑编排角色与 skills/mcps/editDeny/orchestratorPrompt；
 * - 未开启时按 OpenCode 原生 `agents/<name>.md` 形态编辑。
 */
export function OpencodeSubagentsSection({ ctx, providers }: WebAgentPluginRenderProps): ReactNode {
  const items = subagentsForPlugin(ctx.config, ctx.scope, 'opencode')
  const [selectedId, setSelectedId] = useState<string | undefined>(items[0]?.id)
  const current: Subagent | undefined =
    items.find(item => item.id === selectedId) ?? items[0]

  const omoEnabled = ctx.config.opencode?.omoSlim?.enabled === true
  const auth = engineAuthInScope(ctx.config, ctx.scope, 'opencode')
  const provider = providers.find(item => item.id === auth.providerId) ?? providers[0]
  const modelOptions = defaultModelOptionsFor({
    mode: auth.mode,
    engine: 'opencode',
    provider,
  }).options

  const handleNew = (): void => {
    let createdId = ''
    ctx.patch(draft => {
      const res = withNewPluginSubagent(draft, ctx.scope, 'opencode', 'opencode-agent')
      createdId = res.id
      return res.config
    })
    if (createdId !== '') setSelectedId(createdId)
  }

  const patchOmoOverride = (
    roleKey: string,
    updater: (cur: OpencodeOmoAgentOverride) => OpencodeOmoAgentOverride,
  ): void => {
    ctx.patch(draft => {
      const currentOmo = draft.opencode?.omoSlim ?? { enabled: true }
      const overrides = { ...(currentOmo.agentOverrides ?? {}) }
      const nextEntry = updater(overrides[roleKey] ?? {})
      const cleaned: OpencodeOmoAgentOverride = {
        ...(nextEntry.skills !== undefined && nextEntry.skills.length > 0
          ? { skills: nextEntry.skills }
          : {}),
        ...(nextEntry.mcps !== undefined && nextEntry.mcps.length > 0
          ? { mcps: nextEntry.mcps }
          : {}),
        ...(nextEntry.editDeny === true ? { editDeny: true } : {}),
        ...(nextEntry.orchestratorPrompt !== undefined &&
        nextEntry.orchestratorPrompt.trim() !== ''
          ? { orchestratorPrompt: nextEntry.orchestratorPrompt }
          : {}),
      }
      if (Object.keys(cleaned).length === 0) delete overrides[roleKey]
      else overrides[roleKey] = cleaned
      const nextOmo = {
        ...currentOmo,
        ...(Object.keys(overrides).length > 0 ? { agentOverrides: overrides } : {}),
      }
      if (Object.keys(overrides).length === 0) delete nextOmo.agentOverrides
      return {
        ...draft,
        opencode: { ...(draft.opencode ?? {}), omoSlim: nextOmo },
      }
    })
  }

  return (
    <div className="plugin-subagents">
      <div className="ovbar sys-skill-note" role="note">
        <div className="l">
          {omoEnabled
            ? 'OpenCode 编排角色（oh-my-opencode-slim）'
            : 'OpenCode 原生 Subagents（agents/<name>.md）'}
          <small>
            {omoEnabled
              ? '已启用 oh-my-opencode-slim：直接在此维护内置角色（oracle/explorer/designer/fixer/observer）与自定义角色的模型、skills/mcps 与只读权限。'
              : '未启用 oh-my-opencode-slim：按 OpenCode 原生 agents/<name>.md 与 opencode.json#agent 下发。'}
          </small>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="plugin-subagent-empty">
          <p className="muted small">当前还没有为 OpenCode 配置 Subagent / 角色。</p>
          <button type="button" className="btn sm pri" disabled={!ctx.canWrite} onClick={handleNew}>
            <Icon name="plus" />
            新建 OpenCode Subagent
          </button>
        </div>
      ) : (
        <div className="plugin-subagent-split">
          <div className="plugin-subagent-list">
            <div className="plugin-subagent-lh">
              <b className="small">
                {omoEnabled ? `编排角色 (${items.length})` : `OpenCode Subagents (${items.length})`}
              </b>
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
                  {omoEnabled && OMO_BUILTIN_ROLES.has(item.name) ? (
                    <span className="ovtag sys">内置角色</span>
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
            const model = modelByEngine.opencode ?? fieldValue(current, override, 'model')
            const prompt = textValue(fieldValue(current, override, 'prompt'))
            const omoKey = name.trim() || current.id
            const omoOverride =
              ctx.config.opencode?.omoSlim?.agentOverrides?.[omoKey] ??
              ctx.config.opencode?.omoSlim?.agentOverrides?.[current.id]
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
                    aria-label={`OpenCode Subagent ${AGENT_UI.agents.name}`}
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
                    aria-label={`OpenCode Subagent ${AGENT_UI.agents.description}`}
                    placeholder={AGENT_UI.agents.descriptionPlaceholder}
                    value={description}
                    disabled={!editable}
                    onChange={event => setItemField(ctx, key, 'description', event.target.value)}
                  />
                </FieldRow>
                <FieldRow label="OpenCode 模型">
                  <AliasSelect
                    label="OpenCode Subagent 模型"
                    value={model}
                    options={modelOptions}
                    disabled={!editable}
                    allowEmpty
                    emptyLabel="跟随 OpenCode 默认模型"
                    onChange={value => {
                      const next = { ...(modelByEngine ?? {}) }
                      if (value === undefined) delete next.opencode
                      else next.opencode = value
                      setItemField(ctx, key, 'modelByEngine', next)
                    }}
                  />
                </FieldRow>

                {omoEnabled && isGlobalScope(ctx.scope) ? (
                  <>
                    <FieldRow
                      label={AGENT_UI.agents.omoSkills}
                      hint={AGENT_UI.agents.omoSkillsHint}
                    >
                      <input
                        className="inp mono"
                        aria-label={AGENT_UI.agents.omoSkills}
                        value={(omoOverride?.skills ?? []).join(', ')}
                        disabled={!ctx.canWrite}
                        onChange={event =>
                          patchOmoOverride(omoKey, cur => ({
                            ...cur,
                            skills: splitCsv(event.target.value),
                          }))
                        }
                      />
                    </FieldRow>
                    <FieldRow label={AGENT_UI.agents.omoMcps} hint={AGENT_UI.agents.omoMcpsHint}>
                      <input
                        className="inp mono"
                        aria-label={AGENT_UI.agents.omoMcps}
                        value={(omoOverride?.mcps ?? []).join(', ')}
                        disabled={!ctx.canWrite}
                        onChange={event =>
                          patchOmoOverride(omoKey, cur => ({
                            ...cur,
                            mcps: splitCsv(event.target.value),
                          }))
                        }
                      />
                    </FieldRow>
                    <FieldRow
                      label={AGENT_UI.agents.omoEditDeny}
                      small={AGENT_UI.agents.omoEditDenyHint}
                    >
                      <SegControl
                        value={omoOverride?.editDeny === true ? 'deny' : 'allow'}
                        options={[
                          ['allow', '允许编辑'],
                          ['deny', '只读禁编辑'],
                        ]}
                        disabled={!ctx.canWrite}
                        label={AGENT_UI.agents.omoEditDeny}
                        onChange={choice =>
                          patchOmoOverride(omoKey, cur => ({
                            ...cur,
                            editDeny: choice === 'deny',
                          }))
                        }
                      />
                    </FieldRow>
                  </>
                ) : null}

                <div className="sect">
                  {AGENT_UI.agents.prompt}
                  <span className="grow" />
                </div>
                <MarkdownField
                  label={`OpenCode Subagent ${AGENT_UI.agents.prompt}`}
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
                        ctx.patch(draft => withoutPluginSubagent(draft, 'opencode', current.id))
                        setSelectedId(undefined)
                      }}
                    >
                      从 OpenCode 移除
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
