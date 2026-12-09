import {
  isSkillSourceSubscribedOnDevice,
  skillTargetDevices,
  type Skill,
  type SkillRepoSource,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { DeviceMultiSelect, FieldRow, SegControl } from '../AgentConfigFields'
import {
  isGlobalScope,
  skillOverriddenDevices,
  withSkillOnlyDevices,
  withSubscribeDeviceToSkill,
} from '../../../state/agent'
import { deviceHost, type AgentPanelContext } from './shared'

export function SkillUnsubscribedBanner(props: {
  ctx: AgentPanelContext
  skill: Skill
  linkedRepoSource: SkillRepoSource | undefined
}): ReactNode {
  const { ctx, skill, linkedRepoSource } = props
  if (isGlobalScope(ctx.scope)) return null
  const excludedBySource =
    linkedRepoSource !== undefined && !isSkillSourceSubscribedOnDevice(linkedRepoSource, ctx.scope)
  const targets = skillTargetDevices(skill)
  const excludedBySkill = targets !== undefined && !targets.includes(ctx.scope)
  if (!excludedBySource && !excludedBySkill) return null

  const sourceName = linkedRepoSource?.name ?? skill.source?.sourceId ?? ''
  const reason =
    excludedBySource && excludedBySkill
      ? AGENT_UI.skills.unsubscribedByBoth(sourceName)
      : excludedBySource
        ? AGENT_UI.skills.unsubscribedBySource(sourceName)
        : AGENT_UI.skills.unsubscribedBySkill

  return (
    <div className="ovbar warn" role="note">
      <Icon name="warn" />
      <div className="l">
        {AGENT_UI.skills.unsubscribedBannerTitle(ctx.host)}
        <small>{reason}</small>
      </div>
      <button
        type="button"
        className="btn sm pri"
        disabled={!ctx.canWrite}
        onClick={() => {
          ctx.patch(draft => withSubscribeDeviceToSkill(draft, skill.id, ctx.scope))
          ctx.onToast(`已将 ${ctx.host} 加入订阅，保存后生效`)
        }}
      >
        {AGENT_UI.skills.subscribeDeviceNow(ctx.host)}
      </button>
    </div>
  )
}

export function SkillScopeSection(props: {
  ctx: AgentPanelContext
  skill: Skill
  linkedRepoSource: SkillRepoSource | undefined
  onGoToSources: () => void
}): ReactNode {
  const { ctx, skill, linkedRepoSource, onGoToSources } = props
  if (!isGlobalScope(ctx.scope)) return null

  const targets = skillTargetDevices(skill)
  const [explicitSelected, setExplicitSelected] = useState(targets !== undefined)
  const selectedMode: 'all' | 'selected' =
    targets !== undefined || explicitSelected ? 'selected' : 'all'
  const repoManaged = skill.source !== undefined

  if (repoManaged) {
    const sourceDevices = linkedRepoSource?.devices
    const sourcePaused = sourceDevices !== undefined && sourceDevices.length === 0
    const sourceName = linkedRepoSource?.name ?? skill.source?.sourceId ?? ''

    return (
      <>
        <div className="sect">
          {AGENT_UI.skills.scopeSectionTitle}
          <span className="grow" />
          <button type="button" className="btn sm ghost" onClick={onGoToSources}>
            <Icon name="git" />
            {AGENT_UI.skills.scopeGoToSource}
          </button>
        </div>
        <FieldRow label={AGENT_UI.skills.scopeInheritedFromSource(sourceName)}>
          {sourcePaused ? (
            <div className="ovbar warn" role="note" style={{ marginTop: 0 }}>
              <Icon name="warn" />
              <div className="l">{AGENT_UI.skills.scopeSourcePaused}</div>
            </div>
          ) : sourceDevices === undefined ? (
            <div className="device-pills">
              <span className="device-pill">
                <Icon name="server" />
                {AGENT_UI.skills.scopeAllDevices}
              </span>
            </div>
          ) : (
            <div className="device-pills">
              {sourceDevices.map(id => {
                const dev = ctx.devices.find(d => d.deviceId === id)
                return (
                  <span
                    className={`device-pill${dev === undefined ? ' removed' : ''}`}
                    key={id}
                  >
                    {dev !== undefined ? (
                      <span className={`dot${dev.status === 'online' ? '' : ' off'}`} />
                    ) : (
                      <Icon name="warn" />
                    )}
                    {dev?.hostname ?? AGENT_UI.skills.deviceRemovedLabel(id)}
                  </span>
                )
              })}
            </div>
          )}
        </FieldRow>
        {!sourcePaused ? (
          <FieldRow label="单 Skill 范围缩窄">
            <SegControl
              value={selectedMode}
              options={[
                ['all', AGENT_UI.skills.scopeInheritSource],
                ['selected', AGENT_UI.skills.scopeNarrowSource],
              ]}
              disabled={!ctx.canWrite}
              label="仓库 Skill 范围缩窄"
              onChange={choice => {
                if (choice === 'all') {
                  setExplicitSelected(false)
                  ctx.patch(draft => withSkillOnlyDevices(draft, skill.id, undefined))
                } else {
                  setExplicitSelected(true)
                  if (targets === undefined) {
                    const initial =
                      sourceDevices !== undefined
                        ? sourceDevices.slice(0, 1)
                        : ctx.devices.slice(0, 1).map(d => d.deviceId)
                    if (initial.length > 0) {
                      ctx.patch(draft => withSkillOnlyDevices(draft, skill.id, initial))
                    }
                  }
                }
              }}
            />
            {selectedMode === 'selected' ? (
              <DeviceMultiSelect
                devices={ctx.devices}
                selectedIds={targets ?? []}
                disabled={!ctx.canWrite}
                label="缩窄 Skill 生效设备"
                {...(sourceDevices !== undefined ? { allowedIds: sourceDevices } : {})}
                {...(ctx.deviceRoles !== undefined ? { roles: ctx.deviceRoles } : {})}
                onChange={nextIds =>
                  ctx.patch(draft => withSkillOnlyDevices(draft, skill.id, nextIds))
                }
              />
            ) : null}
          </FieldRow>
        ) : null}
      </>
    )
  }

  return (
    <>
      <div className="sect">
        {AGENT_UI.skills.scopeSectionTitle}
        <span className="grow" />
      </div>
      <FieldRow
        label={AGENT_UI.skills.scopeSectionTitle}
        hint={
          selectedMode === 'selected' && (targets === undefined || targets.length === 0)
            ? AGENT_UI.skills.scopeNeedOneDeviceHint
            : undefined
        }
      >
        <SegControl
          value={selectedMode}
          options={[
            ['all', AGENT_UI.skills.scopeAllDevices],
            ['selected', AGENT_UI.skills.scopeSelectedDevices],
          ]}
          disabled={!ctx.canWrite}
          label={AGENT_UI.skills.scopeSectionTitle}
          onChange={choice => {
            if (choice === 'all') {
              setExplicitSelected(false)
              ctx.patch(draft => withSkillOnlyDevices(draft, skill.id, undefined))
            } else {
              setExplicitSelected(true)
              if (targets === undefined && ctx.devices.length > 0) {
                ctx.patch(draft =>
                  withSkillOnlyDevices(draft, skill.id, [ctx.devices[0]!.deviceId]),
                )
              }
            }
          }}
        />
        {selectedMode === 'selected' ? (
          <DeviceMultiSelect
            devices={ctx.devices}
            selectedIds={targets ?? []}
            disabled={!ctx.canWrite}
            label="选择 Skill 生效设备"
            {...(ctx.deviceRoles !== undefined ? { roles: ctx.deviceRoles } : {})}
            onChange={nextIds =>
              ctx.patch(draft => withSkillOnlyDevices(draft, skill.id, nextIds))
            }
          />
        ) : null}
      </FieldRow>
    </>
  )
}

export function SkillOverriddenDevicesFooter(props: {
  ctx: AgentPanelContext
  skill: Skill
}): ReactNode {
  const { ctx, skill } = props
  if (!isGlobalScope(ctx.scope)) return null
  const overridden = skillOverriddenDevices(ctx.config, skill.id)
  if (overridden.length === 0) return null

  return (
    <>
      <div className="sect">
        {AGENT_UI.skills.scopeDeviceOverridesTitle}
        <span className="grow" />
      </div>
      <div className="device-pills">
        {overridden.map(entry => {
          const dev = ctx.devices.find(d => d.deviceId === entry.deviceId)
          return (
            <button
              key={entry.deviceId}
              type="button"
              className="device-pill clickable"
              onClick={() => ctx.onChangeScope?.(entry.deviceId)}
            >
              <span className={`dot${dev?.status === 'online' ? '' : ' off'}`} />
              <span>{deviceHost(ctx, entry.deviceId)}</span>
              <span className={`ovtag ${entry.mode === 'off' ? 'x' : 'c'}`}>
                {entry.mode === 'off' ? AGENT_UI.override.offTag : AGENT_UI.override.customTag}
              </span>
            </button>
          )
        })}
      </div>
    </>
  )
}
