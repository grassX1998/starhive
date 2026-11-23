import type { Skill } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { fileToBase64 } from '../../../api/client'
import { AGENT_UI } from '../../../copy'
import { AttachmentList, FieldRow, MarkdownField } from '../AgentConfigFields'
import {
  fieldValue,
  findItem,
  isFieldOverridden,
  isGlobalScope,
  listFor,
  nameError,
  textValue,
  withoutOverrideField,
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

export function SkillsPanel(ctx: AgentPanelContext): ReactNode {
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
      render={(raw, key) => {
        const item = raw as Skill
        const override = overrideOf(ctx, key)
        const editable = itemEditable(ctx, item, key)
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
          editable && (isGlobalScope(ctx.scope) || item.onlyDevice === ctx.scope)
        return (
          <>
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
                disabled={!editable}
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
                disabled={!editable}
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
              disabled={!editable}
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
                    const dataBase64 = await fileToBase64(file)
                    const executable = /\.(sh|py|mjs)$/i.test(file.name)
                    try {
                      const response = await ctx.api.uploadAgentConfigSkillFile(item.id, {
                        relativePath: file.name,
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
            />
            {deleteButton(ctx, 'skill', item)}
          </>
        )
      }}
    />
  )
}
