import {
  AGENT_PLUGINS,
  ENGINE_NAMES,
  SYSTEM_SKILLS,
  isSkillSubscribedOnDevice,
  renderSystemSkillBrief,
  skillTargetDevices,
  type EngineName,
  type Skill,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { fileToBase64 } from '../../../lib/fileEncoding'
import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import {
  AttachmentList,
  FieldRow,
  ItemList,
  MarkdownField,
  OverrideBar,
  SegControl,
  type ItemListRow,
} from '../AgentConfigFields'
import {
  builtinSkillStateInScope,
  fieldValue,
  findItem,
  inferSkillRelativePath,
  isFieldOverridden,
  isGlobalScope,
  isLikelyExecutableSkillFile,
  isValidSkillRelativePath,
  listFor,
  nameError,
  nextItemId,
  textValue,
  withBuiltinSkillDeviceMode,
  withBuiltinSkillToggle,
  withNewItem,
  withOverrideMode,
  withoutOverrideField,
} from '../../../state/agent'
import { SkillEnvSection } from './SkillEnvSection'
import {
  SkillOverriddenDevicesFooter,
  SkillScopeSection,
  SkillUnsubscribedBanner,
} from './SkillScopeSection'
import { SkillSourcesSection } from './SkillSourcesSection'
import {
  compatFor,
  deleteButton,
  deviceHost,
  engineSection,
  itemEditable,
  itemMode,
  overrideOf,
  setItemField,
  type AgentPanelContext,
} from './shared'

const SYSTEM_SKILL_PREFIX = 'system:'
const SKILL_SOURCES_SPECIAL_ID = '__skill_sources__'

function buildSkillTags(ctx: AgentPanelContext, skill: Skill, subscribed: boolean): ReactNode {
  const key = `skill:${skill.id}`
  const mode = itemMode(ctx, skill, key)
  const compat = mode === 'off' ? undefined : compatFor('skill', skill, overrideOf(ctx, key))
  const tags: ReactNode[] = []
  if (skill.source !== undefined) {
    tags.push(
      <span className="ovtag sys" key="repo">
        {AGENT_UI.skills.repoManagedTag}
      </span>,
    )
  }
  if (!isGlobalScope(ctx.scope) && !subscribed) {
    tags.push(
      <span className="ovtag unsub" key="unsub">
        {AGENT_UI.skills.unsubscribedTag}
      </span>,
    )
  } else {
    const targets = skillTargetDevices(skill)
    if (targets !== undefined && targets.length === 1) {
      tags.push(
        <span className="ovtag only" key="only">
          {AGENT_UI.override.onlyTag(deviceHost(ctx, targets[0]!))}
        </span>,
      )
    } else if (targets !== undefined && targets.length > 1) {
      tags.push(
        <span className="ovtag only" key="only-multi">
          {`${targets.length} 台设备`}
        </span>,
      )
    } else if (mode === 'custom') {
      tags.push(
        <span className="ovtag c" key="custom">
          {AGENT_UI.override.customTag}
        </span>,
      )
    } else if (mode === 'off') {
      tags.push(
        <span className="ovtag x" key="off">
          {AGENT_UI.override.offTag}
        </span>,
      )
    }
  }
  if (compat !== undefined) {
    for (const engine of ENGINE_NAMES) {
      const level = compat[engine].level
      if (level === 'full') continue
      tags.push(
        <span
          className={`em ${level === 'confirm' ? 'ask' : level === 'partial' ? 'part' : 'off'}`}
          key={engine}
        >
          <Icon name={engine} />
          {level === 'confirm'
            ? AGENT_UI.compat.confirm
            : level === 'partial'
              ? AGENT_UI.compat.partial
              : AGENT_UI.compat.off}
        </span>,
      )
    }
  }
  return tags.length === 0 ? undefined : <>{tags}</>
}

export function SkillsPanel(ctx: AgentPanelContext): ReactNode {
  const [briefEngine, setBriefEngine] = useState<EngineName>(AGENT_PLUGINS[0]!.id)
  const globalScope = isGlobalScope(ctx.scope)

  const skillSourcesCount = ctx.config.skillSources?.length ?? 0
  const sourcesRow: ItemListRow = {
    id: SKILL_SOURCES_SPECIAL_ID,
    name: AGENT_UI.skills.sourcesEntryTitle,
    description: AGENT_UI.skills.sourcesEntryDesc,
    tags:
      skillSourcesCount > 0 ? (
        <span className="ovtag sys">{skillSourcesCount}</span>
      ) : (
        <span className="ovtag">Git</span>
      ),
    off: false,
  }

  const builtinRows: ItemListRow[] = SYSTEM_SKILLS.map(skill => {
    const state = builtinSkillStateInScope(ctx.config, ctx.scope, skill.id)
    const activePlugins = AGENT_PLUGINS.filter(p => state.enabled && state.engines[p.id]).length
    return {
      id: `${SYSTEM_SKILL_PREFIX}${skill.id}`,
      name: skill.name,
      description: skill.description,
      tags: (
        <>
          <span className="ovtag sys">{AGENT_UI.skills.builtinTag}</span>
          {activePlugins < AGENT_PLUGINS.length ? (
            <span className="ovtag">
              {activePlugins}/{AGENT_PLUGINS.length}
            </span>
          ) : null}
        </>
      ),
      off: !state.enabled || activePlugins === 0,
    }
  })

  const subscribedSkills: Skill[] = []
  const unsubscribedSkills: Skill[] = []
  for (const skill of ctx.config.skills) {
    if (globalScope || isSkillSubscribedOnDevice(ctx.config, skill, ctx.scope)) {
      subscribedSkills.push(skill)
    } else {
      unsubscribedSkills.push(skill)
    }
  }

  const skillToRow = (skill: Skill, subscribed: boolean, group?: string): ItemListRow => ({
    id: skill.id,
    name: skill.name,
    description: skill.description,
    tags: buildSkillTags(ctx, skill, subscribed),
    off: subscribed && itemMode(ctx, skill, `skill:${skill.id}`) === 'off',
    unsubscribed: !globalScope && !subscribed,
    ...(group !== undefined ? { group } : {}),
  })

  const skillRows: ItemListRow[] = globalScope
    ? subscribedSkills.map(s => skillToRow(s, true))
    : [
        ...subscribedSkills.map(s => skillToRow(s, true, AGENT_UI.skills.groupSubscribed)),
        ...unsubscribedSkills.map(s => skillToRow(s, false, AGENT_UI.skills.groupUnsubscribed)),
      ]

  const prependRows: ItemListRow[] = [sourcesRow, ...builtinRows]
  const rows: ItemListRow[] = [...prependRows, ...skillRows]
  const allSkills = [...subscribedSkills, ...unsubscribedSkills]

  const rawSelection = ctx.selection.skill
  const specialSelected =
    rawSelection !== undefined && prependRows.some(row => row.id === rawSelection)
      ? rawSelection
      : undefined
  const selectedId =
    specialSelected ??
    allSkills.find(item => item.id === rawSelection)?.id ??
    allSkills[0]?.id ??
    prependRows[0]?.id
  const selectedSkill =
    selectedId === undefined ? undefined : allSkills.find(item => item.id === selectedId)

  const list = (
    <ItemList
      title={AGENT_UI.skills.title}
      newLabel={AGENT_UI.skills.newSkill}
      rows={rows}
      selectedId={selectedId}
      disabled={!ctx.canWrite}
      onSelect={id => ctx.onSelect('skill', id)}
      onNew={() => {
        const id = nextItemId(ctx.config, 'skill', 'new-skill')
        ctx.patch(draft => withNewItem(draft, 'skill', ctx.scope, id))
        ctx.onSelect('skill', id)
        ctx.onToast(
          globalScope ? '已新建，保存后同步到所有设备' : `已新建，只在 ${ctx.host} 上使用`,
        )
      }}
    />
  )

  if (selectedSkill === undefined) {
    if (selectedId === SKILL_SOURCES_SPECIAL_ID) {
      return (
        <>
          {list}
          <div className="ed-body">
            <SkillSourcesSection ctx={ctx} />
          </div>
        </>
      )
    }
    const builtinId = selectedId?.startsWith(SYSTEM_SKILL_PREFIX)
      ? selectedId.slice(SYSTEM_SKILL_PREFIX.length)
      : selectedId
    const builtinSkill = SYSTEM_SKILLS.find(item => item.id === builtinId)
    if (builtinSkill !== undefined) {
      const state = builtinSkillStateInScope(ctx.config, ctx.scope, builtinSkill.id)
      const editable = ctx.canWrite && (globalScope || state.overrideMode === 'custom')
      const briefPlugin = AGENT_PLUGINS.find(p => p.id === briefEngine) ?? AGENT_PLUGINS[0]!
      return (
        <>
          {list}
          <div className="ed-body">
            <div className="plugin-head-row">
              <h2>
                <Icon name="flask" />
                {builtinSkill.name}
                <span className="ovtag sys">{AGENT_UI.skills.builtinTag}</span>
              </h2>
              <span className="grow" />
              {globalScope ? (
                <SegControl
                  value={state.enabled ? 'on' : 'off'}
                  options={[
                    ['on', '全局启用'],
                    ['off', '全局停用'],
                  ]}
                  disabled={!ctx.canWrite}
                  label={`${builtinSkill.name} 全局开关`}
                  onChange={choice =>
                    ctx.patch(draft =>
                      withBuiltinSkillToggle(draft, 'global', builtinSkill.id, {
                        enabled: choice === 'on',
                      }),
                    )
                  }
                />
              ) : null}
            </div>

            {!globalScope ? (
              <OverrideBar
                title={builtinSkill.name}
                host={ctx.host}
                mode={state.overrideMode}
                disabled={!ctx.canWrite}
                onChange={next =>
                  ctx.patch(draft =>
                    withBuiltinSkillDeviceMode(draft, ctx.scope, builtinSkill.id, next),
                  )
                }
              />
            ) : null}

            <div className="ovbar sys-skill-note" role="note">
              <div className="l">
                {AGENT_UI.skills.builtinBannerTitle}
                <small>
                  正文随 Starhive 版本托管维护（只读），可按全局、设备或单个 Agent 插件独立启停；各插件依自身声明自动选择目录落盘或内联注入统一指令流。
                </small>
              </div>
            </div>

            <div className="sect">
              各 Agent 插件投递与启停
              <span className="grow" />
            </div>
            <div className="grp">
              {AGENT_PLUGINS.map(plugin => {
                const on = state.enabled && state.engines[plugin.id]
                const isDir = plugin.capabilities.skills.delivery === 'directory'
                return (
                  <div className="gi" key={plugin.id}>
                    <Icon name={plugin.id} />
                    <div className="l">
                      {plugin.label}
                      <small>
                        投递方式：
                        {isDir
                          ? `落盘 ${plugin.capabilities.skills.targetDisplay} + 指令引导`
                          : plugin.capabilities.skills.targetDisplay}
                      </small>
                    </div>
                    <span className={`pill ${isDir ? 'na' : 'sys'}`}>
                      {isDir ? '目录 + 引导' : '指令内联'}
                    </span>
                    <SegControl
                      value={on ? 'on' : 'off'}
                      options={[
                        ['on', '启用'],
                        ['off', '停用'],
                      ]}
                      disabled={!editable || !state.enabled}
                      label={`${builtinSkill.name} 在 ${plugin.label} 的开关`}
                      onChange={choice =>
                        ctx.patch(draft =>
                          withBuiltinSkillToggle(draft, ctx.scope, builtinSkill.id, {
                            engine: plugin.id,
                            engineEnabled: choice === 'on',
                          }),
                        )
                      }
                    />
                  </div>
                )
              })}
            </div>

            <div className="sect">
              按插件生成的指令引导预览
              <span className="grow" />
              <select
                className="sel"
                style={{ width: 160, height: 27 }}
                aria-label="选择内置 Skill 引导预览插件"
                value={briefPlugin.id}
                onChange={event => setBriefEngine(event.target.value as EngineName)}
              >
                {AGENT_PLUGINS.map(plugin => (
                  <option key={plugin.id} value={plugin.id}>
                    {plugin.label}
                  </option>
                ))}
              </select>
            </div>
            <pre className="preview-box">
              {renderSystemSkillBrief(builtinSkill, briefPlugin) ||
                '（按需静默挂载：不注入常驻指令，仅通过 SKILL.md 按需触发）'}
            </pre>

            <div className="sect">
              基本信息
              <span className="grow" />
            </div>
            <FieldRow label={AGENT_UI.skills.name}>
              <input className="inp mono" aria-label={AGENT_UI.skills.name} value={builtinSkill.name} disabled />
            </FieldRow>
            <FieldRow label={AGENT_UI.skills.description}>
              <input
                className="inp"
                aria-label={AGENT_UI.skills.description}
                value={builtinSkill.description}
                disabled
              />
            </FieldRow>
            <div className="sect">
              {AGENT_UI.skills.body}（托管只读）
              <span className="grow" />
            </div>
            <MarkdownField
              label={AGENT_UI.skills.body}
              value={builtinSkill.body}
              disabled
              placeholder=""
              defaultPreview
              onChange={() => undefined}
            />
          </div>
        </>
      )
    }

    return (
      <>
        {list}
        <div className="pempty">
          <Icon name="flask" />
          <b>{AGENT_UI.skills.emptyTitle}</b>
          <p className="small" style={{ margin: 0, maxWidth: 320 }}>
            {AGENT_UI.skills.emptyBody}
          </p>
        </div>
      </>
    )
  }

  const item = selectedSkill
  const key = `skill:${item.id}`
  const override = overrideOf(ctx, key)
  const mode = itemMode(ctx, item, key)
  const subscribed = globalScope || isSkillSubscribedOnDevice(ctx.config, item, ctx.scope)
  const editable = itemEditable(ctx, item, key)
  const repoSource = item.source
  const linkedRepoSource =
    repoSource !== undefined
      ? ctx.config.skillSources?.find(s => s.id === repoSource.sourceId)
      : undefined
  const repoManaged = repoSource !== undefined
  const repoSourceMissing = repoSource !== undefined && linkedRepoSource === undefined
  const contentEditable = editable && !repoManaged && subscribed
  const repoSourceName = linkedRepoSource?.name ?? repoSource?.sourceId ?? ''
  const name = fieldValue(item, override, 'name')
  const description = fieldValue(item, override, 'description')
  const body = textValue(fieldValue(item, override, 'body'))
  const files = fieldValue(item, override, 'files')
  const error = nameError('skill', name, listFor(ctx.config, 'skill'), item.id, {
    empty: AGENT_UI.skills.nameErrorEmpty,
    format: AGENT_UI.skills.nameErrorFormat,
    duplicate: AGENT_UI.skills.nameErrorDuplicate,
  })
  const attachmentsEditable =
    contentEditable && (globalScope || item.onlyDevice === ctx.scope)
  const envDisabled = !ctx.canWrite || !subscribed || mode === 'off'

  return (
    <>
      {list}
      <div className="ed-body">
        <h2>
          <Icon name="flask" />
          {item.name}
        </h2>

        {!subscribed ? (
          <SkillUnsubscribedBanner ctx={ctx} skill={item} linkedRepoSource={linkedRepoSource} />
        ) : !globalScope && item.onlyDevice === undefined ? (
          <OverrideBar
            title={item.name}
            host={ctx.host}
            mode={mode}
            disabled={!ctx.canWrite}
            onChange={next => ctx.patch(draft => withOverrideMode(draft, ctx.scope, key, next))}
          />
        ) : null}

        {mode === 'off' && subscribed ? (
          <div className="cc err">
            <div className="h">
              <Icon name="warn" />
              {AGENT_UI.override.offSub(item.name, ctx.host)}
            </div>
          </div>
        ) : (
          <>
            {repoManaged ? (
              <div className="ovbar sys-skill-note" role="note">
                <div className="l">
                  {AGENT_UI.skills.repoManagedBannerTitle(repoSourceName)}
                  <small>
                    {AGENT_UI.skills.repoManagedBannerBody(repoSource.relDir, repoSource.commit)}
                  </small>
                </div>
              </div>
            ) : null}

            <SkillScopeSection
              key={item.id}
              ctx={ctx}
              skill={item}
              linkedRepoSource={linkedRepoSource}
              onGoToSources={() => ctx.onSelect('skill', SKILL_SOURCES_SPECIAL_ID)}
            />

            {engineSection(subscribed ? ctx : { ...ctx, canWrite: false }, 'skill', item)}

            <SkillEnvSection ctx={ctx} skill={item} override={override} disabled={envDisabled} />

            <div className="sect">
              基本信息
              <span className="grow" />
            </div>
            <FieldRow
              label={AGENT_UI.skills.name}
              extra={error === '' ? null : <div className="ferr">{error}</div>}
              overridden={isFieldOverridden(override, 'name')}
              onReset={() => ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'name'))}
            >
              <input
                className={`inp mono${error === '' ? '' : ' bad'}`}
                aria-label={AGENT_UI.skills.name}
                value={name}
                disabled={!contentEditable}
                onChange={event => setItemField(ctx, key, 'name', event.target.value)}
              />
            </FieldRow>
            <FieldRow
              label={AGENT_UI.skills.description}
              hint={AGENT_UI.skills.descriptionHint}
              overridden={isFieldOverridden(override, 'description')}
              onReset={() =>
                ctx.patch(draft => withoutOverrideField(draft, ctx.scope, key, 'description'))
              }
            >
              <input
                className="inp"
                aria-label={AGENT_UI.skills.description}
                placeholder={AGENT_UI.skills.descriptionPlaceholder}
                value={description}
                disabled={!contentEditable}
                onChange={event => setItemField(ctx, key, 'description', event.target.value)}
              />
            </FieldRow>
            <div className="sect">
              {AGENT_UI.skills.body}
              <span className="grow" />
            </div>
            <MarkdownField
              label={AGENT_UI.skills.body}
              value={body}
              disabled={!contentEditable}
              placeholder={AGENT_UI.skills.bodyPlaceholder}
              onChange={value => setItemField(ctx, key, 'body', value)}
            />
            <div className="sect">
              {AGENT_UI.skills.attachments(files.length)}
              <span className="grow" />
            </div>
            <AttachmentList
              files={files}
              editable={attachmentsEditable}
              onAdd={incoming => {
                void (async () => {
                  for (const file of Array.from(incoming)) {
                    const relativePath = inferSkillRelativePath(file)
                    if (!isValidSkillRelativePath(relativePath) || relativePath === 'SKILL.md') {
                      continue
                    }
                    const dataBase64 = await fileToBase64(file)
                    const executable = isLikelyExecutableSkillFile(relativePath)
                    try {
                      const response = await ctx.api.uploadAgentConfigSkillFile(item.id, {
                        relativePath,
                        dataBase64,
                        executable,
                      })
                      ctx.patch(draft => {
                        const current = findItem(draft, key) as Skill | undefined
                        if (current === undefined) return
                        current.files = [
                          ...current.files.filter(entry => entry.path !== response.file.path),
                          response.file,
                        ]
                      })
                    } catch {
                      ctx.onToast('附件没有上传成功，请稍后再试')
                    }
                  }
                })()
              }}
              onRemove={index =>
                ctx.patch(draft => {
                  const current = findItem(draft, key) as Skill | undefined
                  if (current === undefined) return
                  current.files = current.files.filter((_, i) => i !== index)
                })
              }
              onToggleExecutable={index =>
                ctx.patch(draft => {
                  const current = findItem(draft, key) as Skill | undefined
                  if (current === undefined) return
                  current.files = current.files.map((file, i) =>
                    i === index ? { ...file, executable: !file.executable } : file,
                  )
                })
              }
              onRenamePath={(index, nextPath) => {
                if (!isValidSkillRelativePath(nextPath) || nextPath === 'SKILL.md') {
                  ctx.onToast(AGENT_UI.skills.invalidPath)
                  return
                }
                ctx.patch(draft => {
                  const current = findItem(draft, key) as Skill | undefined
                  if (current === undefined) return
                  current.files = current.files.map((file, i) =>
                    i === index
                      ? {
                          ...file,
                          path: nextPath,
                          executable: file.executable || isLikelyExecutableSkillFile(nextPath),
                        }
                      : file,
                  )
                })
              }}
            />

            <SkillOverriddenDevicesFooter ctx={ctx} skill={item} />

            {repoManaged && !repoSourceMissing ? null : deleteButton(ctx, 'skill', item)}
          </>
        )}
      </div>
    </>
  )
}
