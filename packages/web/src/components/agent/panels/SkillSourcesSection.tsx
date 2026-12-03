import { ENGINE_NAMES, type EngineName, type SkillRepoSource } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { FieldRow, SecretField, SegControl } from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  isGlobalScope,
  skillSourceTokenSecretId,
  withNewSkillSource,
  withUpdatedSkillSource,
  withoutSkillSource,
} from '../../../state/agent'
import type { AgentPanelContext } from './shared'

const AUTO_SYNC_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ['', AGENT_UI.skills.sourcesAutoSyncOff],
  ['15', '每 15 分钟'],
  ['30', '每 30 分钟'],
  ['60', '每 1 小时'],
  ['360', '每 6 小时'],
  ['1440', '每 24 小时'],
]

export function SkillSourcesSection(props: { ctx: AgentPanelContext }): ReactNode {
  const { ctx } = props
  const sources = ctx.config.skillSources ?? []
  const [syncingIds, setSyncingIds] = useState<Record<string, boolean>>({})
  const globalScope = isGlobalScope(ctx.scope)
  const editable = ctx.canWrite && globalScope

  const updateSource = (
    sourceId: string,
    updater: (source: SkillRepoSource) => SkillRepoSource,
  ): void => {
    ctx.patch(draft => withUpdatedSkillSource(draft, sourceId, updater))
  }

  const handleSync = async (source: SkillRepoSource): Promise<void> => {
    if (ctx.dirty) {
      ctx.onToast(AGENT_UI.skills.sourcesSaveBeforeSync)
      return
    }
    if (ctx.api.syncAgentConfigSkillSource === undefined) {
      ctx.onToast(AGENT_UI.skills.sourcesSyncFailed('当前连接不支持仓库同步'))
      return
    }
    setSyncingIds(current => ({ ...current, [source.id]: true }))
    try {
      const result = await ctx.api.syncAgentConfigSkillSource(source.id)
      if (!result.ok) {
        ctx.onToast(AGENT_UI.skills.sourcesSyncFailed(result.error))
      } else if (result.changed) {
        ctx.onToast(
          AGENT_UI.skills.sourcesSyncOk(
            result.added,
            result.updated,
            result.removed,
            result.total,
          ),
        )
      } else {
        ctx.onToast(AGENT_UI.skills.sourcesSyncUnchanged(result.total))
      }
      await ctx.onReloadConfig()
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      ctx.onToast(AGENT_UI.skills.sourcesSyncFailed(msg))
    } finally {
      setSyncingIds(current => ({ ...current, [source.id]: false }))
    }
  }

  return (
    <>
      <div className="plugin-head-row">
        <h2>
          <Icon name="git" />
          {AGENT_UI.skills.sourcesEntryTitle}
          <span className="ovtag">{sources.length}</span>
        </h2>
        <span className="grow" />
        <button
          type="button"
          className="btn sm pri"
          disabled={!editable}
          onClick={() => {
            ctx.patch(draft => withNewSkillSource(draft).config)
            ctx.onToast('已添加仓库源，请填写仓库地址并保存后同步')
          }}
        >
          <Icon name="plus" />
          {AGENT_UI.skills.sourcesAdd}
        </button>
      </div>

      {!globalScope ? (
        <div className="ovbar" role="note">
          <div className="l">
            Git 仓库源在全局范围统一配置
            <small>切换到「全局 · 所有设备」可新增、编辑或同步仓库源；同步后的 Skills 可在单设备范围单独启停。</small>
          </div>
        </div>
      ) : null}

      {sources.length === 0 ? (
        <div className="pempty" style={{ minHeight: 220 }}>
          <Icon name="git" />
          <b>{AGENT_UI.skills.sourcesEmptyTitle}</b>
          <p className="small" style={{ margin: 0, maxWidth: 420 }}>
            {AGENT_UI.skills.sourcesEmptyBody}
          </p>
          <button
            type="button"
            className="btn sm pri"
            disabled={!editable}
            onClick={() => ctx.patch(draft => withNewSkillSource(draft).config)}
          >
            <Icon name="plus" />
            {AGENT_UI.skills.sourcesAdd}
          </button>
        </div>
      ) : (
        sources.map(source => {
          const authType = source.auth?.type ?? 'ssh'
          const secretId =
            source.auth?.type === 'token'
              ? source.auth.secret.secretId
              : skillSourceTokenSecretId(source.id)
          const syncing = syncingIds[source.id] === true
          const lastSync = source.lastSync

          return (
            <div
              key={source.id}
              style={{
                border: '1px solid var(--line)',
                borderRadius: 8,
                padding: 14,
                marginTop: 12,
              }}
            >
              <div className="plugin-head-row" style={{ marginBottom: 10 }}>
                <b className="mono">{source.name || source.id}</b>
                {lastSync?.commit !== undefined ? (
                  <span className="ovtag mono">{lastSync.commit.slice(0, 8)}</span>
                ) : null}
                {lastSync !== undefined ? (
                  <span className="ovtag">{lastSync.skillIds.length} Skills</span>
                ) : null}
                <span className="grow" />
                <button
                  type="button"
                  className="btn sm"
                  disabled={!editable || syncing || source.url.trim() === ''}
                  onClick={() => void handleSync(source)}
                >
                  {syncing ? <span className="spin" /> : <Icon name="refresh" />}
                  {syncing ? AGENT_UI.skills.sourcesSyncing : AGENT_UI.skills.sourcesSyncNow}
                </button>
                <button
                  type="button"
                  className="btn sm dang"
                  disabled={!editable || syncing}
                  aria-label={`${AGENT_UI.skills.sourcesDelete} ${source.name || source.id}`}
                  onClick={() => {
                    ctx.patch(draft => withoutSkillSource(draft, source.id))
                    ctx.onToast(`已移除仓库源「${source.name || source.id}」，保存后生效`)
                  }}
                >
                  <Icon name="trash" />
                </button>
              </div>

              {lastSync !== undefined ? (
                <div
                  className={`ovbar${lastSync.error !== undefined ? ' err' : ''}`}
                  style={{ marginBottom: 10 }}
                >
                  <div className="l">
                    {lastSync.error !== undefined ? (
                      <>
                        同步失败
                        <small>{lastSync.error}</small>
                      </>
                    ) : (
                      <>
                        最近同步：{relativeTime(lastSync.syncedAt)}
                        <small>
                          已同步 {lastSync.skillIds.length} 个 Skill
                          {lastSync.commit !== undefined
                            ? ` · commit ${lastSync.commit.slice(0, 8)}`
                            : ''}
                        </small>
                      </>
                    )}
                  </div>
                </div>
              ) : null}

              <FieldRow label={AGENT_UI.skills.sourcesName}>
                <input
                  className="inp"
                  aria-label={`${AGENT_UI.skills.sourcesName} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesNamePlaceholder}
                  value={source.name}
                  disabled={!editable}
                  onChange={event =>
                    updateSource(source.id, item => ({ ...item, name: event.target.value }))
                  }
                />
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesUrl}>
                <input
                  className="inp mono"
                  aria-label={`${AGENT_UI.skills.sourcesUrl} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesUrlPlaceholder}
                  value={source.url}
                  disabled={!editable}
                  onChange={event =>
                    updateSource(source.id, item => ({ ...item, url: event.target.value }))
                  }
                />
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesRef}>
                <input
                  className="inp mono"
                  aria-label={`${AGENT_UI.skills.sourcesRef} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesRefPlaceholder}
                  value={source.ref ?? ''}
                  disabled={!editable}
                  onChange={event => {
                    const val = event.target.value.trim()
                    updateSource(source.id, item => {
                      if (val === '') {
                        const { ref: _removed, ...rest } = item
                        return rest
                      }
                      return { ...item, ref: val }
                    })
                  }}
                />
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesSubdir}>
                <input
                  className="inp mono"
                  aria-label={`${AGENT_UI.skills.sourcesSubdir} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesSubdirPlaceholder}
                  value={source.subdir ?? ''}
                  disabled={!editable}
                  onChange={event => {
                    const val = event.target.value.trim()
                    updateSource(source.id, item => {
                      if (val === '') {
                        const { subdir: _removed, ...rest } = item
                        return rest
                      }
                      return { ...item, subdir: val }
                    })
                  }}
                />
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesAuth}>
                <SegControl
                  value={authType}
                  options={[
                    ['ssh', AGENT_UI.skills.sourcesAuthSsh],
                    ['token', AGENT_UI.skills.sourcesAuthToken],
                  ]}
                  disabled={!editable}
                  label={`${AGENT_UI.skills.sourcesAuth} ${source.id}`}
                  onChange={choice =>
                    updateSource(source.id, item => ({
                      ...item,
                      auth:
                        choice === 'ssh'
                          ? { type: 'ssh' }
                          : { type: 'token', secret: { secretId } },
                    }))
                  }
                />
              </FieldRow>

              {authType === 'token' ? (
                <FieldRow
                  label={AGENT_UI.skills.sourcesTokenLabel}
                  hint={AGENT_UI.skills.sourcesTokenHint}
                >
                  <SecretField
                    secretId={secretId}
                    status={ctx.secrets[secretId]}
                    editable={editable}
                    required
                    onSave={ctx.saveSecret}
                    onDelete={ctx.deleteSecret}
                  />
                </FieldRow>
              ) : null}

              <FieldRow label={AGENT_UI.skills.sourcesDefaultEngines}>
                <div className="engs" role="group" aria-label={`${AGENT_UI.skills.sourcesDefaultEngines} ${source.id}`}>
                  {ENGINE_NAMES.map((engine: EngineName) => {
                    const enabled =
                      source.defaultEngines[engine]?.enabled ?? (engine === 'agy')
                    return (
                      <button
                        key={engine}
                        type="button"
                        className={`ec${enabled ? '' : ' off'}`}
                        aria-pressed={enabled}
                        disabled={!editable}
                        onClick={() =>
                          updateSource(source.id, item => ({
                            ...item,
                            defaultEngines: {
                              ...item.defaultEngines,
                              [engine]: { enabled: !enabled },
                            },
                          }))
                        }
                      >
                        <Icon name={engine} />
                        {ENGINE_LABEL[engine]}
                        <span className="st">{enabled ? '启用' : '停用'}</span>
                      </button>
                    )
                  })}
                </div>
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesAutoSync}>
                <select
                  className="sel"
                  aria-label={`${AGENT_UI.skills.sourcesAutoSync} ${source.id}`}
                  value={
                    source.autoSyncIntervalMin === undefined
                      ? ''
                      : String(source.autoSyncIntervalMin)
                  }
                  disabled={!editable}
                  onChange={event => {
                    const val = event.target.value
                    updateSource(source.id, item => {
                      if (val === '') {
                        const { autoSyncIntervalMin: _removed, ...rest } = item
                        return rest
                      }
                      return { ...item, autoSyncIntervalMin: Number.parseInt(val, 10) }
                    })
                  }}
                >
                  {AUTO_SYNC_OPTIONS.map(([val, label]) => (
                    <option key={val || 'off'} value={val}>
                      {label}
                    </option>
                  ))}
                </select>
              </FieldRow>
            </div>
          )
        })
      )}
    </>
  )
}
