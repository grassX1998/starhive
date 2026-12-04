import {
  ENGINE_NAMES,
  isAllowedSkillRepoUrl,
  isSkillSourceSubscribedOnDevice,
  type EngineName,
  type SkillRepoSource,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import {
  DeviceMultiSelect,
  FieldRow,
  SecretField,
  SegControl,
  SyncDeviceSelect,
} from '../AgentConfigFields'
import {
  ENGINE_LABEL,
  isDeviceExclusiveSkillSource,
  isGlobalScope,
  isValidSkillRelativePath,
  skillSourceTokenSecretId,
  withNewSkillSource,
  withSkillSourceDevices,
  withSkillSourceDeviceSubscription,
  withSkillSourceSyncDevice,
  withUpdatedSkillSource,
  withoutSkillSource,
} from '../../../state/agent'
import { deviceHost, type AgentPanelContext } from './shared'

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
  const canAdd = ctx.canWrite
  const knownDeviceIds = ctx.devices.map(d => d.deviceId)

  const legacyOnlineHosts = ctx.devices
    .filter(d => {
      if (d.status !== 'online') return false
      const st = ctx.deviceStatus[d.deviceId]
      const supported = st?.supportsV8 ?? st?.supportsV6
      return supported === false
    })
    .map(d => d.hostname)

  const handleAddSource = (): void => {
    ctx.patch(draft =>
      withNewSkillSource(draft, globalScope ? undefined : { deviceId: ctx.scope }).config,
    )
    ctx.onToast(
      globalScope
        ? AGENT_UI.skills.sourcesAddedToastGlobal
        : AGENT_UI.skills.sourcesAddedToastDevice(ctx.host),
    )
  }

  const updateSource = (
    sourceId: string,
    updater: (source: SkillRepoSource) => SkillRepoSource,
  ): void => {
    ctx.patch(draft => withUpdatedSkillSource(draft, sourceId, updater))
  }

  const handleSync = async (source: SkillRepoSource): Promise<void> => {
    if (ctx.dirty) {
      ctx.onToast(AGENT_UI.skills.sourcesSaveBeforeSync, 'warn')
      return
    }
    if (ctx.api.syncAgentConfigSkillSource === undefined) {
      ctx.onToast(AGENT_UI.skills.sourcesSyncFailed('当前连接不支持仓库同步'), 'error')
      return
    }
    setSyncingIds(current => ({ ...current, [source.id]: true }))
    try {
      const result = await ctx.api.syncAgentConfigSkillSource(source.id)
      if (!result.ok) {
        ctx.onToast(AGENT_UI.skills.sourcesSyncFailed(result.error), 'error')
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
      ctx.onToast(AGENT_UI.skills.sourcesSyncFailed(msg), 'error')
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
          disabled={!canAdd}
          onClick={handleAddSource}
        >
          <Icon name="plus" />
          {AGENT_UI.skills.sourcesAdd}
        </button>
      </div>

      {!globalScope ? (
        <div className="ovbar" role="note">
          <div className="l">
            当前正在查看 <b>{ctx.host}</b> 的 Skill 仓库源
            <small>{AGENT_UI.skills.sourcesDeviceBannerBody}</small>
          </div>
          {ctx.onChangeScope !== undefined ? (
            <button
              type="button"
              className="btn sm"
              onClick={() => ctx.onChangeScope?.('global')}
            >
              {AGENT_UI.skills.sourcesSwitchGlobal}
            </button>
          ) : null}
        </div>
      ) : null}

      {legacyOnlineHosts.length > 0 ? (
        <div className="ovbar warn" role="note">
          <Icon name="warn" />
          <div className="l">
            {AGENT_UI.skills.sourcesV6UpgradeWarnTitle}
            <small>{AGENT_UI.skills.sourcesV6UpgradeWarnBody(legacyOnlineHosts)}</small>
          </div>
        </div>
      ) : null}

      {sources.length === 0 ? (
        <div className="pempty" style={{ minHeight: 220 }}>
          <Icon name="git" />
          <b>{AGENT_UI.skills.sourcesEmptyTitle}</b>
          <p className="small" style={{ margin: 0, maxWidth: 420 }}>
            {globalScope
              ? AGENT_UI.skills.sourcesEmptyBody
              : AGENT_UI.skills.sourcesEmptyBodyDevice(ctx.host)}
          </p>
          <button
            type="button"
            className="btn sm pri"
            disabled={!canAdd}
            onClick={handleAddSource}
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
          const devicesMode: 'all' | 'selected' = source.devices === undefined ? 'all' : 'selected'
          const isExclusiveToCurrentDevice =
            !globalScope && isDeviceExclusiveSkillSource(source, ctx.scope)
          const isSharedInDeviceScope = !globalScope && !isExclusiveToCurrentDevice
          const sourceEditable = ctx.canWrite && (globalScope || isExclusiveToCurrentDevice)
          const canSync = ctx.canWrite && !syncing && source.url.trim() !== ''
          const isDeviceSubscribed = !globalScope && isSkillSourceSubscribedOnDevice(source, ctx.scope)
          const syncedByHost =
            lastSync?.syncedByDeviceId !== undefined
              ? deviceHost(ctx, lastSync.syncedByDeviceId)
              : undefined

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
                {isExclusiveToCurrentDevice ? (
                  <span className="ovtag only">{AGENT_UI.skills.sourcesExclusiveTag}</span>
                ) : isSharedInDeviceScope ? (
                  <span className={`ovtag ${isDeviceSubscribed ? 'sub' : 'unsub'}`}>
                    {isDeviceSubscribed
                      ? AGENT_UI.skills.sourcesDeviceSubscribed
                      : AGENT_UI.skills.sourcesDeviceUnsubscribed}
                  </span>
                ) : null}
                {lastSync?.commit !== undefined ? (
                  <span className="ovtag mono">{lastSync.commit.slice(0, 8)}</span>
                ) : null}
                {lastSync !== undefined ? (
                  <span className="ovtag">{lastSync.skillIds.length} Skills</span>
                ) : null}
                <span className="grow" />
                {isSharedInDeviceScope ? (
                  <button
                    type="button"
                    className={`btn sm${isDeviceSubscribed ? '' : ' pri'}`}
                    disabled={!ctx.canWrite}
                    onClick={() =>
                      ctx.patch(draft =>
                        withSkillSourceDeviceSubscription(
                          draft,
                          source.id,
                          ctx.scope,
                          !isDeviceSubscribed,
                          knownDeviceIds,
                        ),
                      )
                    }
                  >
                    {isDeviceSubscribed
                      ? AGENT_UI.skills.sourcesUnsubscribeThisDevice
                      : AGENT_UI.skills.sourcesSubscribeThisDevice}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn sm"
                  disabled={!canSync}
                  onClick={() => void handleSync(source)}
                >
                  {syncing ? <span className="spin" /> : <Icon name="refresh" />}
                  {syncing ? AGENT_UI.skills.sourcesSyncing : AGENT_UI.skills.sourcesSyncNow}
                </button>
                {isSharedInDeviceScope && ctx.onChangeScope !== undefined ? (
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() => ctx.onChangeScope?.('global')}
                  >
                    {AGENT_UI.skills.sourcesSwitchGlobal}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="btn sm dang"
                  disabled={!sourceEditable || syncing}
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
                        {syncedByHost !== undefined
                          ? `（${AGENT_UI.skills.sourcesSyncedBy(syncedByHost)}）`
                          : ''}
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
                          {syncedByHost !== undefined
                            ? ` · ${AGENT_UI.skills.sourcesSyncedBy(syncedByHost)}`
                            : ''}
                        </small>
                      </>
                    )}
                  </div>
                </div>
              ) : null}

              <FieldRow
                label={AGENT_UI.skills.sourcesName}
                extra={source.name.trim() === '' ? <div className="ferr">名称不能为空</div> : null}
              >
                <input
                  className={`inp${source.name.trim() === '' ? ' bad' : ''}`}
                  aria-label={`${AGENT_UI.skills.sourcesName} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesNamePlaceholder}
                  value={source.name}
                  disabled={!sourceEditable}
                  onChange={event => {
                    const val = event.target.value
                    updateSource(source.id, item => ({ ...item, name: val }))
                  }}
                />
              </FieldRow>

              <FieldRow
                label={AGENT_UI.skills.sourcesUrl}
                extra={
                  source.url.trim() !== '' && !isAllowedSkillRepoUrl(source.url) ? (
                    <div className="ferr">
                      仓库地址须使用 https://、ssh:// 或 git@host:path 格式
                    </div>
                  ) : null
                }
              >
                <input
                  className={`inp mono${source.url.trim() !== '' && !isAllowedSkillRepoUrl(source.url) ? ' bad' : ''}`}
                  aria-label={`${AGENT_UI.skills.sourcesUrl} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesUrlPlaceholder}
                  value={source.url}
                  disabled={!sourceEditable}
                  onChange={event => {
                    const val = event.target.value.trim()
                    updateSource(source.id, item => ({ ...item, url: val }))
                  }}
                />
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesRef}>
                <input
                  className="inp mono"
                  aria-label={`${AGENT_UI.skills.sourcesRef} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesRefPlaceholder}
                  value={source.ref ?? ''}
                  disabled={!sourceEditable}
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

              <FieldRow
                label={AGENT_UI.skills.sourcesSubdir}
                extra={
                  source.subdir !== undefined && !isValidSkillRelativePath(source.subdir) ? (
                    <div className="ferr">
                      子目录须为相对路径（不能以 / 开头、不能包含 .. 或尾部 /）
                    </div>
                  ) : null
                }
              >
                <input
                  className={`inp mono${source.subdir !== undefined && !isValidSkillRelativePath(source.subdir) ? ' bad' : ''}`}
                  aria-label={`${AGENT_UI.skills.sourcesSubdir} ${source.id}`}
                  placeholder={AGENT_UI.skills.sourcesSubdirPlaceholder}
                  value={source.subdir ?? ''}
                  disabled={!sourceEditable}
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

              <FieldRow label={AGENT_UI.skills.sourcesDevicesLabel}>
                <SegControl
                  value={devicesMode}
                  options={[
                    ['all', AGENT_UI.skills.sourcesDevicesAll],
                    ['selected', AGENT_UI.skills.sourcesDevicesSelected],
                  ]}
                  disabled={!sourceEditable}
                  label={`${AGENT_UI.skills.sourcesDevicesLabel} ${source.id}`}
                  onChange={choice =>
                    ctx.patch(draft =>
                      withSkillSourceDevices(draft, source.id, choice === 'all' ? undefined : []),
                    )
                  }
                />
                {devicesMode === 'selected' ? (
                  <>
                    <DeviceMultiSelect
                      devices={ctx.devices}
                      selectedIds={source.devices ?? []}
                      disabled={!sourceEditable}
                      label={`${AGENT_UI.skills.sourcesDevicesLabel}选择 ${source.id}`}
                      {...(ctx.deviceRoles !== undefined ? { roles: ctx.deviceRoles } : {})}
                      onChange={nextIds =>
                        ctx.patch(draft => withSkillSourceDevices(draft, source.id, nextIds))
                      }
                    />
                    {(source.devices ?? []).length === 0 ? (
                      <div className="ovbar warn" role="note" style={{ marginTop: 8 }}>
                        <Icon name="warn" />
                        <div className="l">
                          {AGENT_UI.skills.sourcesDevicesPausedTitle}
                          <small>{AGENT_UI.skills.sourcesDevicesPausedBody}</small>
                        </div>
                      </div>
                    ) : null}
                  </>
                ) : null}
              </FieldRow>

              <FieldRow
                label={AGENT_UI.skills.sourcesSyncDeviceLabel}
                hint={AGENT_UI.skills.sourcesSyncDeviceHint}
              >
                <SyncDeviceSelect
                  devices={ctx.devices}
                  value={source.syncDeviceId}
                  disabled={!sourceEditable}
                  label={`${AGENT_UI.skills.sourcesSyncDeviceLabel} ${source.id}`}
                  {...(ctx.deviceRoles !== undefined ? { roles: ctx.deviceRoles } : {})}
                  onChange={nextId =>
                    ctx.patch(draft => withSkillSourceSyncDevice(draft, source.id, nextId))
                  }
                />
              </FieldRow>

              <FieldRow label={AGENT_UI.skills.sourcesAuth}>
                <SegControl
                  value={authType}
                  options={[
                    ['ssh', AGENT_UI.skills.sourcesAuthSsh],
                    ['token', AGENT_UI.skills.sourcesAuthToken],
                  ]}
                  disabled={!sourceEditable}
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
                    editable={sourceEditable}
                    required
                    onSave={ctx.saveSecret}
                    onDelete={ctx.deleteSecret}
                  />
                </FieldRow>
              ) : null}

              <FieldRow label={AGENT_UI.skills.sourcesDefaultEngines}>
                <div
                  className="engs"
                  role="group"
                  aria-label={`${AGENT_UI.skills.sourcesDefaultEngines} ${source.id}`}
                >
                  {ENGINE_NAMES.map((engine: EngineName) => {
                    const enabled = source.defaultEngines[engine]?.enabled ?? engine === 'agy'
                    return (
                      <button
                        key={engine}
                        type="button"
                        className={`ec${enabled ? '' : ' off'}`}
                        aria-pressed={enabled}
                        disabled={!sourceEditable}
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
                  disabled={!sourceEditable}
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
