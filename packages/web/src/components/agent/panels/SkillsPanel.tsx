import {
  AGENT_PLUGINS,
  SYSTEM_SKILLS,
  renderSystemSkillBrief,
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
  textValue,
  withBuiltinSkillDeviceMode,
  withBuiltinSkillToggle,
  withoutOverrideField,
} from '../../../state/agent'
import { SkillSourcesSection } from './SkillSourcesSection'
import {
  deleteButton,
  engineSection,
  itemEditable,
  ListPanel,
  overrideOf,
  setItemField,
  type AgentPanelContext,
} from './shared'

const SYSTEM_SKILL_PREFIX = 'system:'
const SKILL_SOURCES_SPECIAL_ID = '__skill_sources__'

export function SkillsPanel(ctx: AgentPanelContext): ReactNode {
  const [briefEngine, setBriefEngine] = useState<EngineName>(AGENT_PLUGINS[0]!.id)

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

  return (
    <ListPanel
      ctx={ctx}
      kind="skill"
      title={AGENT_UI.skills.title}
      newLabel={AGENT_UI.skills.newSkill}
      baseId="new-skill"
      icon="flask"
      emptyIcon="flask"
      emptyTitle={AGENT_UI.skills.emptyTitle}
      emptyBody={AGENT_UI.skills.emptyBody}
      description={item => (item as Skill).description}
      prependRows={[sourcesRow, ...builtinRows]}
      renderSpecial={selectedId => {
        if (selectedId === SKILL_SOURCES_SPECIAL_ID) {
          return <SkillSourcesSection ctx={ctx} />
        }
        const skillId = selectedId.startsWith(SYSTEM_SKILL_PREFIX)
          ? selectedId.slice(SYSTEM_SKILL_PREFIX.length)
          : selectedId
        const skill = SYSTEM_SKILLS.find(item => item.id === skillId)
        if (skill === undefined) return null
        const state = builtinSkillStateInScope(ctx.config, ctx.scope, skill.id)
        const globalScope = isGlobalScope(ctx.scope)
        const editable = ctx.canWrite && (globalScope || state.overrideMode === 'custom')
        const briefPlugin = AGENT_PLUGINS.find(p => p.id === briefEngine) ?? AGENT_PLUGINS[0]!
        return (
          <>
            <div className="plugin-head-row">
              <h2>
                <Icon name="flask" />
                {skill.name}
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
                  label={`${skill.name} 全局开关`}
                  onChange={choice =>
                    ctx.patch(draft =>
                      withBuiltinSkillToggle(draft, 'global', skill.id, {
                        enabled: choice === 'on',
                      }),
                    )
                  }
                />
              ) : null}
            </div>

            {!globalScope ? (
              <OverrideBar
                title={skill.name}
                host={ctx.host}
                mode={state.overrideMode}
                disabled={!ctx.canWrite}
                onChange={next =>
                  ctx.patch(draft => withBuiltinSkillDeviceMode(draft, ctx.scope, skill.id, next))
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
                      label={`${skill.name} 在 ${plugin.label} 的开关`}
                      onChange={choice =>
                        ctx.patch(draft =>
                          withBuiltinSkillToggle(draft, ctx.scope, skill.id, {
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
            <pre className="preview-box">{renderSystemSkillBrief(skill, briefPlugin)}</pre>

            <div className="sect">
              基本信息
              <span className="grow" />
            </div>
            <FieldRow label={AGENT_UI.skills.name}>
              <input
                className="inp mono"
                aria-label={AGENT_UI.skills.name}
                value={skill.name}
                disabled
              />
            </FieldRow>
            <FieldRow label={AGENT_UI.skills.description}>
              <input
                className="inp"
                aria-label={AGENT_UI.skills.description}
                value={skill.description}
                disabled
              />
            </FieldRow>
            <div className="sect">
              {AGENT_UI.skills.body}（托管只读）
              <span className="grow" />
            </div>
            <MarkdownField
              label={AGENT_UI.skills.body}
              value={skill.body}
              disabled
              placeholder=""
              defaultPreview
              onChange={() => undefined}
            />
          </>
        )
      }}
      render={(raw, key) => {
        const item = raw as Skill
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
        const repoSource = item.source
        const linkedRepoSource =
          repoSource !== undefined
            ? ctx.config.skillSources?.find(s => s.id === repoSource.sourceId)
            : undefined
        const repoManaged = repoSource !== undefined
        const repoSourceMissing = repoSource !== undefined && linkedRepoSource === undefined
        const contentEditable = editable && !repoManaged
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
          contentEditable && (isGlobalScope(ctx.scope) || item.onlyDevice === ctx.scope)
        return (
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
            {engineSection(ctx, 'skill', item)}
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
            {repoManaged && !repoSourceMissing ? null : deleteButton(ctx, 'skill', item)}
          </>
        )
      }}
    />
  )
}
