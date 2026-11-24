import type { Subagent } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import {
  AliasSelect,
  FieldRow,
  MarkdownField,
  SegControl,
  ToolPicker,
} from '../AgentConfigFields'
import {
  defaultModelOptionsFor,
  ENGINE_LABEL,
  engineAuthInScope,
  ENGINES,
  fieldValue,
  isFieldOverridden,
  isGlobalScope,
  listFor,
  nameError,
  providersOf,
  textValue,
  withoutOverrideField,
  type DefaultModelOption,
} from '../agentModel'
import {
  deleteButton,
  engineSection,
  itemEditable,
  ListPanel,
  overrideOf,
  setItemField,
  type AgentPanelContext,
} from './shared'

export function SubagentsPanel(ctx: AgentPanelContext): ReactNode {
  const providers = providersOf(ctx.config)
  const optionsByEngine = Object.fromEntries(
    ENGINES.map(engine => {
      const auth = engineAuthInScope(ctx.config, ctx.scope, engine)
      const provider = providers.find(item => item.id === auth.providerId) ?? providers[0]
      return [
        engine,
        defaultModelOptionsFor({
          mode: auth.mode,
          engine,
          provider,
        }).options,
      ]
    }),
  ) as Record<(typeof ENGINES)[number], DefaultModelOption[]>
  const sharedModelOptions: DefaultModelOption[] = []
  const seenShared = new Set<string>()
  for (const engine of ENGINES) {
    for (const option of optionsByEngine[engine]) {
      if (seenShared.has(option.value)) continue
      seenShared.add(option.value)
      sharedModelOptions.push(option)
    }
  }
  return (
    <ListPanel
      ctx={ctx}
      kind="agent"
      title={AGENT_UI.agents.title}
      newLabel={AGENT_UI.agents.newAgent}
      baseId="new-agent"
      icon="agent"
      emptyIcon="agent"
      emptyTitle={AGENT_UI.agents.emptyTitle}
      emptyBody={AGENT_UI.agents.emptyBody}
      description={item => (item as Subagent).description}
      render={(raw, key) => {
        const item = raw as Subagent
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
        const name = fieldValue(item, override, 'name')
        const description = fieldValue(item, override, 'description')
        const model = fieldValue(item, override, 'model')
        const modelByEngine = fieldValue(item, override, 'modelByEngine') ?? {}
        const tools = fieldValue(item, override, 'tools')
        const prompt = textValue(fieldValue(item, override, 'prompt'))
        const perEngineSet = ENGINES.some(engine => modelByEngine?.[engine] !== undefined)
        const error = nameError('agent', name, listFor(ctx.config, 'agent'), item.id, {
          empty: AGENT_UI.skills.nameErrorEmpty,
          format: AGENT_UI.skills.nameErrorFormat,
          duplicate: AGENT_UI.skills.nameErrorDuplicate,
        })
        return (
          <>
            {engineSection(ctx, 'agent', item)}
            <div className="sect">
              基本信息
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.agents.name}
              extra={error === '' ? null : <div className="ferr">{error}</div>}
              overridden={isFieldOverridden(override, 'name')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))}
            >
              <input
                className={`inp mono${error === '' ? '' : ' bad'}`}
                aria-label={AGENT_UI.agents.name}
                value={name}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'name', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.agents.description}
              hint={AGENT_UI.agents.descriptionHint}
              overridden={isFieldOverridden(override, 'description')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'description'))
              }
            >
              <input
                className="inp"
                aria-label={AGENT_UI.agents.description}
                placeholder={AGENT_UI.agents.descriptionPlaceholder}
                value={description}
                disabled={!editable}
                onChange={event => setItemField(ctx, key, 'description', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.agents.model}
              overridden={isFieldOverridden(override, 'model')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'model'))
              }
              extra={
                <>
                  <div style={{ marginTop: 8, display: 'grid', gap: 6 }}>
                    {ENGINES.map(engine => (
                      <div
                        key={engine}
                        style={{
                          display: 'grid',
                          gridTemplateColumns: '110px 1fr',
                          gap: 8,
                          alignItems: 'center',
                        }}
                      >
                        <span className="small">
                          <Icon name={engine} /> {ENGINE_LABEL[engine]}
                        </span>
                        <AliasSelect
                          label={`${ENGINE_LABEL[engine]} ${AGENT_UI.agents.model}`}
                          value={modelByEngine?.[engine]}
                          options={optionsByEngine[engine]}
                          disabled={!editable}
                          allowEmpty
                          emptyLabel={AGENT_UI.agents.modelByEngineSame}
                          onChange={value => {
                            const next = { ...(modelByEngine ?? {}) }
                            if (value === undefined) delete next[engine]
                            else next[engine] = value
                            setItemField(ctx, key, 'modelByEngine', next)
                          }}
                        />
                      </div>
                    ))}
                  </div>
                  {perEngineSet ? <div className="hint">{AGENT_UI.agents.modelByEngineSet}</div> : null}
                </>
              }
            >
              <AliasSelect
                label={AGENT_UI.agents.model}
                value={model}
                options={sharedModelOptions}
                disabled={!editable}
                allowEmpty
                emptyLabel={AGENT_UI.agents.modelFollow}
                onChange={value => setItemField(ctx, key, 'model', value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.agents.tools}
              small={AGENT_UI.agents.toolsSub}
              hint={tools !== 'all' ? AGENT_UI.agents.toolsLimitHint : undefined}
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
                  setItemField(ctx, key, 'tools', value === 'all' ? 'all' : [])
                }
              />
              <ToolPicker
                value={tools}
                disabled={!editable}
                onChange={value => setItemField(ctx, key, 'tools', value)}
              />
            </FieldRow>
            <div className="sect">
              {AGENT_UI.agents.prompt}
              <span className="grow" />
            </div>
            <MarkdownField
              label={AGENT_UI.agents.prompt}
              value={prompt}
              disabled={!editable}
              placeholder={AGENT_UI.agents.promptPlaceholder}
              onChange={value => setItemField(ctx, key, 'prompt', value)}
            />
            {isGlobalScope(ctx.scope) &&
            ctx.config.opencode?.omoSlim?.enabled === true &&
            item.engines.opencode.enabled ? (() => {
              const omo = ctx.config.opencode.omoSlim
              const roleKey = name.trim() || item.id
              const roleCfg = omo.agentOverrides?.[roleKey] ?? omo.agentOverrides?.[item.id] ?? {}
              const splitList = (raw: string): string[] =>
                raw
                  .split(',')
                  .map(s => s.trim())
                  .filter(s => s.length > 0)
              const patchRole = (patch: Partial<typeof roleCfg>): void => {
                ctx.patch(draft => {
                  const curOmo = draft.opencode?.omoSlim
                  if (curOmo === undefined) return draft
                  const nextMap = { ...(curOmo.agentOverrides ?? {}) }
                  const merged = { ...(nextMap[roleKey] ?? nextMap[item.id] ?? {}), ...patch }
                  if (merged.skills !== undefined && merged.skills.length === 0) delete merged.skills
                  if (merged.mcps !== undefined && merged.mcps.length === 0) delete merged.mcps
                  if (merged.editDeny !== true) delete merged.editDeny
                  if (Object.keys(merged).length === 0) {
                    delete nextMap[roleKey]
                    delete nextMap[item.id]
                  } else {
                    if (roleKey !== item.id) delete nextMap[item.id]
                    nextMap[roleKey] = merged
                  }
                  const nextOmo = { ...curOmo }
                  if (Object.keys(nextMap).length === 0) delete nextOmo.agentOverrides
                  else nextOmo.agentOverrides = nextMap
                  return {
                    ...draft,
                    opencode: { ...(draft.opencode ?? {}), omoSlim: nextOmo },
                  }
                })
              }
              return (
                <>
                  <div className="sect">
                    {AGENT_UI.agents.omoSection}
                    <span className="grow" />
                  </div>
                  <FieldRow label={AGENT_UI.agents.omoSkills} hint={AGENT_UI.agents.omoSkillsHint}>
                    <input
                      className="inp mono"
                      aria-label={AGENT_UI.agents.omoSkills}
                      value={(roleCfg.skills ?? []).join(', ')}
                      disabled={!editable}
                      onChange={event => patchRole({ skills: splitList(event.target.value) })}
                    />
                  </FieldRow>
                  <FieldRow label={AGENT_UI.agents.omoMcps} hint={AGENT_UI.agents.omoMcpsHint}>
                    <input
                      className="inp mono"
                      aria-label={AGENT_UI.agents.omoMcps}
                      value={(roleCfg.mcps ?? []).join(', ')}
                      disabled={!editable}
                      onChange={event => patchRole({ mcps: splitList(event.target.value) })}
                    />
                  </FieldRow>
                  <FieldRow label={AGENT_UI.agents.omoEditDeny} hint={AGENT_UI.agents.omoEditDenyHint}>
                    <SegControl
                      value={roleCfg.editDeny === true ? 'on' : 'off'}
                      options={[
                        ['off', AGENT_UI.engines.autoOff],
                        ['on', AGENT_UI.engines.autoOn],
                      ]}
                      disabled={!editable}
                      label={AGENT_UI.agents.omoEditDeny}
                      onChange={choice => patchRole({ editDeny: choice === 'on' })}
                    />
                  </FieldRow>
                </>
              )
            })() : null}
            {deleteButton(ctx, 'agent', item)}
          </>
        )
      }}
    />
  )
}
