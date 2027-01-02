import {
  ENGINE_LOCK,
  engineStatusOf as protocolEngineStatusOf,
  isAccountSharedWithDevice,
  type AccountClusterStatus,
  type AccountPatchRequest,
  type DeviceSummary,
  type EngineName,
  type EngineStatus,
  type LocalAdoptableAccount,
  type ProviderConfig,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'
import { Fragment, type ReactNode } from 'react'

import { AGENT_UI, relativeTime } from '../../../copy'
import { Icon } from '../../../icons'
import { copyTextToClipboard } from '../../../lib/clipboard'
import {
  defaultModelOptionsFor,
  deviceEngineEnabled,
  engineAuthInScope,
  isGlobalScope,
  systemEngineDeviceChoice,
  systemEngineGlobalEnabled,
  withEngineAuthDeviceMode,
  withEngineAuthInScope,
  withSystemEngineDevice,
  withSystemEngineEnabled,
  type ConfigurableProviderEngine,
  type SystemEngineDeviceChoice,
} from '../../../state/agent'
import { SegControl } from '../AgentConfigFields'
import type { WebAgentPlugin } from '../plugins/registry'
import { AccountPoolSection } from './AccountPoolSection'
import type { AgentPanelContext } from './shared'

function extractErrorGist(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map(line => line.replace(/^npm error\s+/i, '').trim())
    .filter(line => line.length > 0)
  if (lines.length === 0) return '执行失败'
  const preferred =
    lines.find(line =>
      /error:\s+\S|permission denied|command not found|enoent|etimedout|econnrefused/i.test(line),
    ) ?? lines[0]!
  return preferred.length > 96 ? `${preferred.slice(0, 93)}…` : preferred
}

export interface EngineCardProps {
  ctx: AgentPanelContext
  plugin: WebAgentPlugin
  devices: readonly DeviceSummary[]
  providers: readonly ProviderConfig[]
  pending: Record<string, boolean>
  probingDevice: Record<string, boolean>
  probedEngines: Record<string, Partial<Record<EngineName, EngineStatus>>>
  openLogs: Record<string, boolean>
  syncingModels: boolean
  onToggleLog: (key: string) => void
  onEnsureDeviceEngine: (device: DeviceSummary, engine: EngineName) => void
  onProbeAuth: (device: DeviceSummary) => void
  onSyncProviderModels: (provider: ProviderConfig) => void
  onWebLogin: (device: DeviceSummary, engine: EngineName) => void
  accountPool?: {
    accounts: readonly AccountClusterStatus[]
    adoptable: readonly LocalAdoptableAccount[]
    refreshingIds: Readonly<Record<string, boolean>>
    adoptingKeys: Readonly<Record<string, boolean>>
    busyIds: Readonly<Record<string, boolean>>
    onAddAccount: (engine: SubscriptionAccountEngine) => void
    onReloginAccount: (account: SubscriptionAccountConfig) => void
    onAdoptLocal: (item: LocalAdoptableAccount) => void
    onToggleEnabled: (account: SubscriptionAccountConfig, enabled: boolean) => void
    onUpdateAccount: (accountId: string, patch: AccountPatchRequest) => Promise<boolean>
    onDeleteAccount: (account: SubscriptionAccountConfig) => Promise<boolean>
    onRefreshQuota: (accountId: string) => void
  }
}

export function EngineCard(props: EngineCardProps): ReactNode {
  const { ctx, plugin, devices, providers } = props
  const engine = plugin.descriptor.id
  const isGlobal = isGlobalScope(ctx.scope)
  const enabled = deviceEngineEnabled(ctx.config, ctx.scope, engine)
  const managedEngine: ConfigurableProviderEngine | null = engine === 'agy' ? null : engine
  const managedAuth =
    managedEngine !== null ? engineAuthInScope(ctx.config, ctx.scope, managedEngine) : undefined
  const managedGlobalAuth =
    managedEngine !== null ? engineAuthInScope(ctx.config, 'global', managedEngine) : undefined
  const selectedProvider =
    managedAuth !== undefined
      ? (providers.find(item => item.id === managedAuth.providerId) ?? providers[0])
      : undefined
  const selectValue =
    managedAuth === undefined
      ? ''
      : isGlobal
        ? (managedAuth.defaultModel ?? '')
        : (managedAuth.ownDefaultModel ?? '')
  const emptyModelLabel =
    managedAuth !== undefined &&
    managedGlobalAuth !== undefined &&
    !isGlobal &&
    managedAuth.mode === managedGlobalAuth.mode &&
    managedGlobalAuth.defaultModel !== undefined
      ? AGENT_UI.enginesV2.defaultModelInheritGlobal(managedGlobalAuth.defaultModel)
      : AGENT_UI.enginesV2.defaultModelPlaceholder
  const modelChoice =
    managedEngine !== null && managedAuth !== undefined
      ? defaultModelOptionsFor({
          mode: managedAuth.mode,
          engine: managedEngine,
          provider: selectedProvider,
          currentModel: selectValue === '' ? undefined : selectValue,
        })
      : undefined

  const targetVersion = ENGINE_LOCK[engine]?.['linux-x64'].version ?? 'system'
  const readyCount = devices.filter(device => {
    const live = ctx.liveEngines[device.deviceId] ?? device.engines
    return live !== undefined && protocolEngineStatusOf(live, engine)?.status === 'ready'
  }).length

  const renderHeaderToggle = (): ReactNode => {
    if (engine === 'agy') {
      const globalEnabled = systemEngineGlobalEnabled(ctx.config, 'agy')
      if (isGlobal) {
        return (
          <SegControl
            value={globalEnabled ? 'on' : 'off'}
            options={[
              ['on', AGENT_UI.engines.systemOn],
              ['off', AGENT_UI.engines.systemOff],
            ]}
            disabled={!ctx.canWrite}
            label={`${plugin.descriptor.label} 启用状态`}
            onChange={choice =>
              ctx.patch(draft => withSystemEngineEnabled(draft, 'agy', choice === 'on'))
            }
          />
        )
      }
      return (
        <SegControl<SystemEngineDeviceChoice>
          value={systemEngineDeviceChoice(ctx.config, 'agy', ctx.scope)}
          options={[
            ['inherit', AGENT_UI.engines.systemInherit(globalEnabled)],
            ['on', AGENT_UI.engines.systemOn],
            ['off', AGENT_UI.engines.systemOff],
          ]}
          disabled={!ctx.canWrite}
          label={`${plugin.descriptor.label} 在 ${ctx.host} 上`}
          onChange={choice =>
            ctx.patch(draft => withSystemEngineDevice(draft, 'agy', ctx.scope, choice))
          }
        />
      )
    }

    if (managedEngine === null || managedAuth === undefined || managedGlobalAuth === undefined) {
      return null
    }
    if (isGlobal) {
      return (
        <SegControl
          value={managedAuth.enabled ? 'on' : 'off'}
          options={[
            ['on', AGENT_UI.engines.systemOn],
            ['off', AGENT_UI.engines.systemOff],
          ]}
          disabled={!ctx.canWrite}
          label={`${plugin.descriptor.label} 启用状态`}
          onChange={choice =>
            ctx.patch(draft =>
              withEngineAuthInScope(draft, ctx.scope, managedEngine, {
                enabled: choice === 'on',
              }),
            )
          }
        />
      )
    }
    const globalProvider =
      providers.find(item => item.id === managedGlobalAuth.providerId) ?? providers[0]
    const globalSummary =
      managedGlobalAuth.mode === 'subscription'
        ? AGENT_UI.enginesV2.modeSubscription
        : (globalProvider?.name.trim() || managedGlobalAuth.providerId || 'Provider')
    return (
      <SegControl
        value={managedAuth.overrideMode}
        options={[
          ['inherit', AGENT_UI.enginesV2.deviceInherit(globalSummary)],
          ['custom', AGENT_UI.enginesV2.deviceCustom],
          ['off', AGENT_UI.enginesV2.deviceOff],
        ]}
        disabled={!ctx.canWrite}
        label={`${plugin.descriptor.label} 在 ${ctx.host} 上`}
        onChange={mode =>
          ctx.patch(draft => withEngineAuthDeviceMode(draft, ctx.scope, managedEngine, mode))
        }
      />
    )
  }

  return (
    <section
      className={`grp eng-card${enabled ? '' : ' is-off'}`}
      data-testid={`engine-card-${engine}`}
    >
      <div className="gi eng-card-hd">
        <div className="l">
          <span className="eng-card-title">
            <Icon name={plugin.icon} />
            <b>{plugin.descriptor.label}</b>
            <span className="pill na">{`${readyCount}/${devices.length} 就绪`}</span>
          </span>
          <small>{plugin.descriptor.description}</small>
        </div>
        {renderHeaderToggle()}
      </div>

      {managedEngine !== null && managedAuth !== undefined && modelChoice !== undefined ? (
        <div className="gi eng-auth-row">
          <div className="auth-fields">
            <div className="auth-field">
              <span className="muted small">认证方式</span>
              <SegControl
                value={managedAuth.mode}
                options={[
                  ['provider', AGENT_UI.enginesV2.modeProvider],
                  ['subscription', AGENT_UI.enginesV2.modeSubscription],
                ]}
                disabled={
                  !ctx.canWrite ||
                  !managedAuth.enabled ||
                  (!isGlobal && managedAuth.overrideMode !== 'custom')
                }
                label={`${plugin.descriptor.label} 鉴权方式`}
                onChange={mode =>
                  ctx.patch(draft =>
                    withEngineAuthInScope(draft, ctx.scope, managedEngine, { mode }),
                  )
                }
              />
            </div>

            {managedAuth.overrideMode !== 'off' &&
            managedAuth.enabled &&
            (isGlobal || managedAuth.overrideMode === 'custom') ? (
              <>
                {managedAuth.mode === 'provider' ? (
                  <label className="auth-field">
                    <span className="muted small">{AGENT_UI.enginesV2.providerSelect}</span>
                    <select
                      className="sel"
                      aria-label={`${plugin.descriptor.label} ${AGENT_UI.enginesV2.providerSelect}`}
                      value={selectedProvider?.id ?? ''}
                      disabled={!ctx.canWrite || providers.length === 0}
                      onChange={event =>
                        ctx.patch(draft =>
                          withEngineAuthInScope(draft, ctx.scope, managedEngine, {
                            providerId: event.target.value,
                          }),
                        )
                      }
                    >
                      {providers.length === 0 ? (
                        <option value="">请先添加模型服务</option>
                      ) : (
                        providers.map(p => (
                          <option key={p.id} value={p.id}>
                            {p.name.trim() === '' ? p.id : p.name}
                          </option>
                        ))
                      )}
                    </select>
                  </label>
                ) : null}

                <label className="auth-field">
                  <span className="muted small">{AGENT_UI.enginesV2.defaultModelSelect}</span>
                  <select
                    className="sel mono"
                    aria-label={`${plugin.descriptor.label} ${AGENT_UI.enginesV2.defaultModelSelect}`}
                    value={selectValue}
                    disabled={!ctx.canWrite}
                    onChange={event => {
                      const v = event.target.value
                      ctx.patch(draft =>
                        withEngineAuthInScope(draft, ctx.scope, managedEngine, {
                          defaultModel: v === '' ? undefined : v,
                        }),
                      )
                    }}
                  >
                    <option value="">{emptyModelLabel}</option>
                    {modelChoice.currentOutsideList && selectValue !== '' ? (
                      <option value={selectValue}>
                        {modelChoice.hasCatalog
                          ? AGENT_UI.enginesV2.defaultModelOutsideCatalog(selectValue)
                          : selectValue}
                      </option>
                    ) : null}
                    {modelChoice.options.map(opt => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                  {managedAuth.mode === 'provider' && !modelChoice.hasCatalog ? (
                    <span className="auth-field-hint muted small">
                      {ctx.canWrite && selectedProvider !== undefined ? (
                        <button
                          type="button"
                          className="lnk"
                          disabled={props.syncingModels}
                          onClick={() => props.onSyncProviderModels(selectedProvider)}
                        >
                          {AGENT_UI.enginesV2.syncModelsNow}
                        </button>
                      ) : null}
                      {ctx.onGoProviders !== undefined ? (
                        <>
                          {ctx.canWrite && selectedProvider !== undefined ? ' · ' : ''}
                          <button
                            type="button"
                            className="lnk"
                            onClick={() => ctx.onGoProviders?.()}
                          >
                            前往模型服务配置
                          </button>
                        </>
                      ) : null}
                    </span>
                  ) : null}
                </label>
              </>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="gi">
          <div className="l">
            <span className="auth-title-row">
              Google 订阅登录
              <span className="ovtag only">支持跨机共享</span>
            </span>
            <small>{AGENT_UI.enginesV2.agyAuthHint}</small>
          </div>
        </div>
      )}

      {props.accountPool !== undefined &&
      (engine === 'agy' ||
        (engine === 'codex' &&
          (managedAuth?.mode === 'subscription' ||
            props.accountPool.accounts.some(item => item.account.engine === 'codex') ||
            props.accountPool.adoptable.some(item => item.engine === 'codex')))) ? (
        <AccountPoolSection
          engine={engine}
          accounts={props.accountPool.accounts}
          adoptable={props.accountPool.adoptable}
          devices={ctx.devices}
          canWrite={ctx.canWrite}
          refreshingIds={props.accountPool.refreshingIds}
          adoptingKeys={props.accountPool.adoptingKeys}
          busyIds={props.accountPool.busyIds}
          onAddAccount={() => props.accountPool!.onAddAccount(engine)}
          onReloginAccount={props.accountPool.onReloginAccount}
          onAdoptLocal={props.accountPool.onAdoptLocal}
          onToggleEnabled={props.accountPool.onToggleEnabled}
          onUpdateAccount={props.accountPool.onUpdateAccount}
          onDeleteAccount={props.accountPool.onDeleteAccount}
          onRefreshQuota={props.accountPool.onRefreshQuota}
        />
      ) : null}

      <div className="eng-nodes">
        {devices.length === 0 ? (
          <div className="gi">
            <span className="muted small">暂无节点</span>
          </div>
        ) : (
          devices.map(device => {
            const live = ctx.liveEngines[device.deviceId] ?? device.engines
            const hasEngines = live !== undefined
            const status: EngineStatus =
              live === undefined
                ? { status: 'missing' }
                : (protocolEngineStatusOf(live, engine) ?? { status: 'missing' })
            const effective = props.probedEngines[device.deviceId]?.[engine] ?? status
            const auth = effective.auth
            const isOnline = device.status === 'online'
            const modeOnDevice =
              engine === 'agy'
                ? 'subscription'
                : engineAuthInScope(ctx.config, device.deviceId, engine).mode
            const pendingKey = `${device.deviceId}:${engine}`
            const isUpdating = props.pending[pendingKey] === true
            const logOpen = props.openLogs[pendingKey] === true
            const versionAligned =
              status.status === 'ready' &&
              status.activeVersion !== undefined &&
              status.activeVersion.replace(/^v/i, '') === targetVersion.replace(/^v/i, '')
            const loginCmd = plugin.descriptor.auth.loginCommand
            const sharedAccountForDevice =
              engine === 'agy' || (engine === 'codex' && modeOnDevice === 'subscription')
                ? props.accountPool?.accounts.find(
                    item =>
                      item.account.engine === engine &&
                      item.account.enabled &&
                      item.authState !== 'expired' &&
                      item.authState !== 'missing' &&
                      isAccountSharedWithDevice(item.account, device.deviceId),
                  )
                : undefined
            const showLogin =
              hasEngines &&
              isOnline &&
              loginCmd !== undefined &&
              sharedAccountForDevice === undefined &&
              (auth?.loggedIn === false ||
                (auth === undefined && modeOnDevice === 'subscription'))

            return (
              <Fragment key={pendingKey}>
                <div className="gi eng-node-row" data-testid={`engine-node-${engine}-${device.deviceId}`}>
                  <div className="eng-node-id">
                    <span className={`dot${isOnline ? '' : ' off'}`} />
                    <span className="eng-node-name">{device.hostname}</span>
                    <span className="muted small">
                      {isOnline ? device.os : `${relativeTime(device.lastSeenAt)}在线`}
                    </span>
                  </div>

                  <div className="eng-node-status">
                    {!hasEngines ? (
                      <span className="pill na">{AGENT_UI.engines.deviceOutdated}</span>
                    ) : status.status === 'installing' ? (
                      <span className="pill run">
                        <span className="spin" />
                        {status.progress !== undefined
                          ? AGENT_UI.engines.statusInstalling(status.progress)
                          : AGENT_UI.engines.statusSystemUpdating}
                      </span>
                    ) : status.status === 'ready' ? (
                      <span className={`pill ${versionAligned ? 'ok' : 'need'}`}>
                        <Icon name={versionAligned ? 'check' : 'up'} />
                        {AGENT_UI.engines.statusSystem(status.activeVersion)}
                      </span>
                    ) : status.status === 'failed' ? (
                      <span className="pill fail" title={status.error}>
                        <Icon name="warn" />
                        {AGENT_UI.engines.statusSystemFailed}
                      </span>
                    ) : (
                      <span className="pill na">{AGENT_UI.engines.statusSystemMissing}</span>
                    )}

                    {hasEngines ? (
                      auth?.loggedIn === true ? (
                        <span className="pill ok">
                          {AGENT_UI.enginesV2.authLoggedIn(auth.account ?? auth.source)}
                        </span>
                      ) : sharedAccountForDevice !== undefined ? (
                        <span className="pill ok" data-testid={`engine-shared-auth-${engine}-${device.deviceId}`}>
                          {`已通过 ${sharedAccountForDevice.hostHostname} 共享账号可用`}
                        </span>
                      ) : auth?.loggedIn === false ? (
                        <span className="pill need">{AGENT_UI.enginesV2.authLoggedOut}</span>
                      ) : modeOnDevice === 'subscription' ? (
                        <span className="pill need">{AGENT_UI.enginesV2.authUnknown}</span>
                      ) : status.status !== 'missing' ? (
                        <span className="pill na">{AGENT_UI.engines.authFollowProvider}</span>
                      ) : null
                    ) : null}

                    {status.status === 'failed' && status.error !== undefined ? (
                      <span className="rt-err-gist" title={status.error}>
                        {extractErrorGist(status.error)}
                      </span>
                    ) : null}
                  </div>

                  <div className="eng-node-ops">
                    {hasEngines && ctx.canWrite && isOnline && status.status === 'missing' ? (
                      <button
                        type="button"
                        className="btn sm pri"
                        aria-label={`安装 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        disabled={isUpdating}
                        onClick={() => props.onEnsureDeviceEngine(device, engine)}
                      >
                        {isUpdating ? AGENT_UI.engines.updatingSystem : AGENT_UI.engines.install}
                      </button>
                    ) : null}

                    {hasEngines &&
                    ctx.canWrite &&
                    isOnline &&
                    status.status === 'ready' &&
                    !versionAligned ? (
                      <button
                        type="button"
                        className="btn sm pri"
                        aria-label={`同步 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        disabled={isUpdating}
                        onClick={() => props.onEnsureDeviceEngine(device, engine)}
                      >
                        {isUpdating ? AGENT_UI.engines.updatingSystem : '一键同步'}
                      </button>
                    ) : null}

                    {hasEngines && ctx.canWrite && isOnline && status.status === 'failed' ? (
                      <button
                        type="button"
                        className="btn sm"
                        aria-label={`重试安装 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        disabled={isUpdating}
                        onClick={() => props.onEnsureDeviceEngine(device, engine)}
                      >
                        {isUpdating ? AGENT_UI.engines.updatingSystem : AGENT_UI.engines.retry}
                      </button>
                    ) : null}

                    {hasEngines &&
                    (status.status === 'failed' || status.status === 'missing') &&
                    status.error !== undefined ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        onClick={() => props.onToggleLog(pendingKey)}
                      >
                        {logOpen ? AGENT_UI.common.collapse : AGENT_UI.engines.viewReason}
                      </button>
                    ) : null}

                    {showLogin ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        aria-label={`登录 ${device.hostname} 上的 ${plugin.descriptor.label}`}
                        onClick={() => props.onWebLogin(device, engine)}
                      >
                        <Icon name="globe" />
                        {AGENT_UI.enginesV2.loginAction}
                      </button>
                    ) : null}

                    {isOnline && hasEngines ? (
                      <button
                        type="button"
                        className="btn sm ghost"
                        aria-label={`刷新 ${device.hostname} 登录态`}
                        title={`刷新 ${device.hostname} 登录态`}
                        disabled={props.probingDevice[device.deviceId] === true}
                        onClick={() => props.onProbeAuth(device)}
                      >
                        {props.probingDevice[device.deviceId] === true ? (
                          <span className="spin" />
                        ) : (
                          <Icon name="refresh" />
                        )}
                      </button>
                    ) : null}
                  </div>
                </div>

                {logOpen && status.error !== undefined ? (
                  <div className="rt-err-drawer" style={{ margin: '0 12px 10px' }}>
                    <div className="rt-err-drawer-hd">
                      <Icon name="warn" />
                      <b>
                        {device.hostname} · {plugin.descriptor.label}
                      </b>
                      <span className="grow" />
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() =>
                          void copyTextToClipboard(status.error ?? '').then(ok =>
                            ctx.onToast(
                              ok
                                ? AGENT_UI.engines.errorCopied(
                                    device.hostname,
                                    plugin.descriptor.label,
                                  )
                                : '复制失败，请手动复制',
                            ),
                          )
                        }
                      >
                        <Icon name="copy" />
                        {AGENT_UI.engines.copyError}
                      </button>
                    </div>
                    <pre className="rt-err-pre">{status.error}</pre>
                  </div>
                ) : null}
              </Fragment>
            )
          })
        )}
      </div>
    </section>
  )
}
