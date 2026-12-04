import {
  validateSkillEnvKey,
  type DeviceOverride,
  type Skill,
  type SkillEnvOverrideValue,
  type SkillEnvValue,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import { SecretField } from '../AgentConfigFields'
import {
  buildDeviceSkillEnvRows,
  isGlobalScope,
  skillEnvSecretId,
  withDeviceSkillEnvKey,
  withGlobalSkillEnv,
  withRenamedDeviceSkillEnvKey,
  type MergedSkillEnvRow,
} from '../../../state/agent'
import type { AgentPanelContext } from './shared'

interface GlobalDraftRow {
  uid: number
  key: string
  kind: 'literal' | 'secret'
  literal: string
  secretId: string
}

function keyValidationMessage(key: string, duplicate: boolean): string {
  const trimmed = key.trim()
  if (trimmed === '') return ''
  const checked = validateSkillEnvKey(trimmed)
  if (!checked.ok) {
    return checked.reason === 'reserved'
      ? AGENT_UI.skills.envKeyErrorReserved
      : AGENT_UI.skills.envKeyErrorFormat
  }
  return duplicate ? AGENT_UI.skills.envKeyErrorDuplicate : ''
}

function skillEnvToGlobalRows(
  env: Record<string, SkillEnvValue> | undefined,
  skillId: string,
  nextUid: () => number,
): GlobalDraftRow[] {
  return Object.entries(env ?? {}).map(([key, value]) =>
    'secret' in value
      ? { uid: nextUid(), key, kind: 'secret', literal: '', secretId: value.secret.secretId }
      : {
          uid: nextUid(),
          key,
          kind: 'literal',
          literal: value.literal,
          secretId: skillEnvSecretId(skillId, key),
        },
  )
}

function globalRowsToRecord(rows: readonly GlobalDraftRow[]): Record<string, SkillEnvValue> | undefined {
  const out: Record<string, SkillEnvValue> = {}
  for (const row of rows) {
    const key = row.key.trim()
    if (key === '') continue
    out[key] = row.kind === 'secret' ? { secret: { secretId: row.secretId } } : { literal: row.literal }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function SkillEnvSection(props: {
  ctx: AgentPanelContext
  skill: Skill
  override: DeviceOverride | undefined
  disabled: boolean
}): ReactNode {
  const { ctx, skill, override, disabled } = props
  const globalScope = isGlobalScope(ctx.scope)

  return (
    <>
      <div className="sect">
        {AGENT_UI.skills.envSectionTitle}
        <span className="grow" />
      </div>
      <p className="lead" style={{ marginBottom: 10 }}>
        {AGENT_UI.skills.envSectionNote}
      </p>
      {globalScope ? (
        <GlobalSkillEnvTable ctx={ctx} skill={skill} disabled={disabled} />
      ) : (
        <DeviceSkillEnvTable ctx={ctx} skill={skill} override={override} disabled={disabled} />
      )}
    </>
  )
}

function GlobalSkillEnvTable(props: {
  ctx: AgentPanelContext
  skill: Skill
  disabled: boolean
}): ReactNode {
  const { ctx, skill, disabled } = props
  const [uidSeq, setUidSeq] = useState(1)
  const allocUid = (): number => {
    const next = uidSeq + 1
    setUidSeq(next)
    return next
  }
  const [rows, setRows] = useState<GlobalDraftRow[]>(() => {
    let seq = 1
    return skillEnvToGlobalRows(skill.env, skill.id, () => seq++)
  })

  // 当切换选中 Skill 或外部重载/放弃修改时同步本地行草稿。
  const envSig = JSON.stringify(skill.env ?? {})
  useEffect(() => {
    setRows(current => {
      const currentRecord = globalRowsToRecord(current)
      if (JSON.stringify(currentRecord ?? {}) === envSig && current.every(r => r.key.trim() !== '')) {
        return current
      }
      let seq = Date.now()
      return skillEnvToGlobalRows(skill.env, skill.id, () => seq++)
    })
  }, [skill.id, envSig])

  const commit = (nextRows: GlobalDraftRow[]): void => {
    setRows(nextRows)
    ctx.patch(draft => withGlobalSkillEnv(draft, skill.id, globalRowsToRecord(nextRows)))
  }

  const updateRow = (uid: number, patch: Partial<GlobalDraftRow>): void => {
    commit(rows.map(row => (row.uid === uid ? { ...row, ...patch } : row)))
  }

  const keyCounts = new Map<string, number>()
  for (const r of rows) {
    const k = r.key.trim()
    if (k !== '') keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1)
  }

  return (
    <div className="kv" role="group" aria-label={AGENT_UI.skills.envSectionTitle}>
      <div className="r h">
        <span>{AGENT_UI.mcp.name}</span>
        <span>值</span>
        <span>{AGENT_UI.mcp.type}</span>
        <span />
      </div>
      {rows.map((row, index) => {
        const trimmed = row.key.trim()
        const err = keyValidationMessage(row.key, (keyCounts.get(trimmed) ?? 0) > 1)
        return (
          <div className="r" key={row.uid}>
            <div>
              <input
                className={`inp${err === '' ? '' : ' bad'}`}
                aria-label={`Skill 环境变量名称 ${index + 1}`}
                placeholder={AGENT_UI.skills.envKeyPlaceholder}
                value={row.key}
                disabled={disabled}
                onChange={event => {
                  const key = event.target.value
                  const nextSecret =
                    row.kind === 'secret' && row.key.trim() === ''
                      ? skillEnvSecretId(skill.id, key)
                      : row.secretId
                  updateRow(row.uid, { key, secretId: nextSecret })
                }}
              />
              {err !== '' ? <div className="ferr">{err}</div> : null}
            </div>
            <div>
              {row.kind === 'secret' ? (
                <SecretField
                  secretId={row.secretId}
                  status={ctx.secrets[row.secretId]}
                  editable={!disabled}
                  required
                  onSave={ctx.saveSecret}
                  onDelete={ctx.deleteSecret}
                />
              ) : (
                <input
                  className="inp"
                  aria-label={`Skill 环境变量值 ${index + 1}`}
                  value={row.literal}
                  disabled={disabled}
                  onChange={event => updateRow(row.uid, { literal: event.target.value })}
                />
              )}
            </div>
            <select
              className="sel"
              aria-label={`Skill 环境变量类型 ${index + 1}`}
              value={row.kind}
              disabled={disabled}
              onChange={event => {
                const kind = event.target.value === 'secret' ? 'secret' : 'literal'
                updateRow(row.uid, {
                  kind,
                  literal: '',
                  secretId: skillEnvSecretId(skill.id, row.key),
                })
              }}
            >
              <option value="literal">{AGENT_UI.mcp.normal}</option>
              <option value="secret">{AGENT_UI.mcp.secret}</option>
            </select>
            <button
              type="button"
              className="ib"
              aria-label={`${AGENT_UI.skills.envActionDelete} ${row.key || index + 1}`}
              disabled={disabled}
              onClick={() => commit(rows.filter(item => item.uid !== row.uid))}
            >
              <Icon name="trash" />
            </button>
          </div>
        )
      })}
      <div className="add">
        <button
          type="button"
          className="btn sm ghost"
          disabled={disabled}
          onClick={() =>
            setRows(current => [
              ...current,
              {
                uid: allocUid(),
                key: '',
                kind: 'literal',
                literal: '',
                secretId: skillEnvSecretId(skill.id, ''),
              },
            ])
          }
        >
          <Icon name="plus" />
          {AGENT_UI.skills.envAddGlobal}
        </button>
      </div>
    </div>
  )
}

function DeviceSkillEnvTable(props: {
  ctx: AgentPanelContext
  skill: Skill
  override: DeviceOverride | undefined
  disabled: boolean
}): ReactNode {
  const { ctx, skill, override, disabled } = props
  const deviceId = ctx.scope
  const [draftAdded, setDraftAdded] = useState<{ key: string; literal: string } | null>(null)
  const overrideEnv =
    override?.mode === 'custom'
      ? (override.fields?.env as Record<string, SkillEnvOverrideValue> | undefined)
      : undefined
  const rows: MergedSkillEnvRow[] = buildDeviceSkillEnvRows(skill.env, overrideEnv)

  const setKey = (key: string, value: SkillEnvOverrideValue | undefined): void => {
    ctx.patch(draft => withDeviceSkillEnvKey(draft, deviceId, skill.id, key, value))
  }

  const stateBadge = (state: MergedSkillEnvRow['state']): ReactNode => {
    if (state === 'inherit') return <span className="ovtag">{AGENT_UI.skills.envStateInherit}</span>
    if (state === 'override') {
      return <span className="ovtag c">{AGENT_UI.skills.envStateOverride}</span>
    }
    if (state === 'masked') return <span className="ovtag x">{AGENT_UI.skills.envStateMasked}</span>
    return <span className="ovtag c">{AGENT_UI.skills.envStateAdded}</span>
  }

  const draftErr =
    draftAdded === null
      ? ''
      : keyValidationMessage(
          draftAdded.key,
          rows.some(r => r.key === draftAdded.key.trim()),
        )

  const commitDraftAdded = (): void => {
    if (draftAdded === null) return
    const cleanKey = draftAdded.key.trim()
    if (cleanKey === '' || draftErr !== '') return
    setKey(cleanKey, { literal: draftAdded.literal })
    setDraftAdded(null)
  }

  return (
    <div className="kv" role="group" aria-label={AGENT_UI.skills.envSectionTitle}>
      <div className="r h env-row">
        <span>{AGENT_UI.mcp.name}</span>
        <span>值</span>
        <span>{AGENT_UI.mcp.type}</span>
        <span>操作</span>
      </div>
      {rows.map(row => {
        const secretValue = 'secret' in row.value ? row.value.secret : undefined
        const literalValue = 'literal' in row.value ? row.value.literal : ''
        const isSecret = secretValue !== undefined
        const isMasked = row.state === 'masked'
        const isInherit = row.state === 'inherit'
        const isAdded = row.state === 'added'
        const showDot = row.state === 'override' || row.state === 'added'
        const rowClass = `r env-row${isInherit ? ' env-inherit' : ''}${isMasked ? ' env-masked' : ''}`
        const secretId = secretValue?.secretId ?? skillEnvSecretId(skill.id, row.key, deviceId)

        return (
          <div className={rowClass} key={row.key} data-env-state={row.state}>
            <div className="env-key-cell">
              {showDot ? <span className="env-dot" title={AGENT_UI.skills.envStateOverride} /> : null}
              {isAdded ? (
                <input
                  className="inp"
                  aria-label={`本机新增变量名 ${row.key}`}
                  defaultValue={row.key}
                  disabled={disabled}
                  onBlur={event => {
                    const nextKey = event.target.value.trim()
                    if (
                      nextKey !== '' &&
                      nextKey !== row.key &&
                      validateSkillEnvKey(nextKey).ok &&
                      !rows.some(r => r.key === nextKey)
                    ) {
                      ctx.patch(draft =>
                        withRenamedDeviceSkillEnvKey(draft, deviceId, skill.id, row.key, nextKey),
                      )
                    }
                  }}
                />
              ) : (
                <span className="env-key-text" title={row.key}>
                  {row.key}
                </span>
              )}
              {stateBadge(row.state)}
            </div>
            <div>
              {isMasked ? (
                <span className="small muted">{AGENT_UI.skills.envStateMasked}</span>
              ) : isSecret ? (
                <SecretField
                  secretId={
                    isInherit ? skillEnvSecretId(skill.id, row.key, deviceId) : secretId
                  }
                  status={ctx.secrets[secretId]}
                  editable={!disabled}
                  required
                  onSave={async (id, val) => {
                    const ok = await ctx.saveSecret(id, val)
                    if (ok && isInherit) {
                      setKey(row.key, { secret: { secretId: id } })
                    }
                    return ok
                  }}
                  onDelete={ctx.deleteSecret}
                />
              ) : (
                <input
                  className="inp"
                  aria-label={`环境变量值 ${row.key}`}
                  value={literalValue}
                  disabled={disabled}
                  onChange={event => setKey(row.key, { literal: event.target.value })}
                />
              )}
            </div>
            <select
              className="sel"
              aria-label={`环境变量类型 ${row.key}`}
              value={isSecret ? 'secret' : 'literal'}
              disabled={disabled || isMasked}
              onChange={event => {
                const nextKind = event.target.value === 'secret' ? 'secret' : 'literal'
                if (nextKind === 'secret') {
                  setKey(row.key, {
                    secret: { secretId: skillEnvSecretId(skill.id, row.key, deviceId) },
                  })
                } else {
                  setKey(row.key, { literal: '' })
                }
              }}
            >
              <option value="literal">{AGENT_UI.mcp.normal}</option>
              <option value="secret">{AGENT_UI.mcp.secret}</option>
            </select>
            <div className="env-actions">
              {row.state === 'inherit' ? (
                <button
                  type="button"
                  className="btn sm ghost"
                  disabled={disabled}
                  onClick={() => setKey(row.key, null)}
                >
                  {AGENT_UI.skills.envActionMask}
                </button>
              ) : null}
              {row.state === 'override' ? (
                <>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={disabled}
                    onClick={() => setKey(row.key, undefined)}
                  >
                    {AGENT_UI.skills.envActionRestore}
                  </button>
                  <button
                    type="button"
                    className="btn sm ghost"
                    disabled={disabled}
                    onClick={() => setKey(row.key, null)}
                  >
                    {AGENT_UI.skills.envActionMask}
                  </button>
                </>
              ) : null}
              {row.state === 'masked' ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={disabled}
                  onClick={() => setKey(row.key, undefined)}
                >
                  {AGENT_UI.skills.envActionUnmask}
                </button>
              ) : null}
              {row.state === 'added' ? (
                <button
                  type="button"
                  className="ib"
                  aria-label={`${AGENT_UI.skills.envActionDelete} ${row.key}`}
                  disabled={disabled}
                  onClick={() => setKey(row.key, undefined)}
                >
                  <Icon name="trash" />
                </button>
              ) : null}
            </div>
          </div>
        )
      })}
      {draftAdded !== null ? (
        <div className="r env-row">
          <div>
            <input
              className={`inp${draftErr === '' ? '' : ' bad'}`}
              aria-label="新增本机环境变量名称"
              placeholder={AGENT_UI.skills.envKeyPlaceholder}
              value={draftAdded.key}
              disabled={disabled}
              onChange={event => setDraftAdded({ ...draftAdded, key: event.target.value })}
              onKeyDown={event => {
                if (event.key === 'Enter') {
                  event.preventDefault()
                  commitDraftAdded()
                }
              }}
            />
            {draftErr !== '' ? <div className="ferr">{draftErr}</div> : null}
          </div>
          <input
            className="inp"
            aria-label="新增本机环境变量值"
            value={draftAdded.literal}
            disabled={disabled}
            onChange={event => setDraftAdded({ ...draftAdded, literal: event.target.value })}
            onKeyDown={event => {
              if (event.key === 'Enter') {
                event.preventDefault()
                commitDraftAdded()
              }
            }}
          />
          <span className="small muted">{AGENT_UI.mcp.normal}</span>
          <div className="env-actions">
            <button
              type="button"
              className="btn sm pri"
              disabled={disabled || draftAdded.key.trim() === '' || draftErr !== ''}
              onClick={commitDraftAdded}
            >
              确定
            </button>
            <button
              type="button"
              className="btn sm ghost"
              onClick={() => setDraftAdded(null)}
            >
              取消
            </button>
          </div>
        </div>
      ) : null}
      <div className="add">
        <button
          type="button"
          className="btn sm ghost"
          disabled={disabled || draftAdded !== null}
          onClick={() => setDraftAdded({ key: '', literal: '' })}
        >
          <Icon name="plus" />
          {AGENT_UI.skills.envAddDevice}
        </button>
      </div>
    </div>
  )
}
