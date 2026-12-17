import {
  ENGINE_LOCK,
  ENGINE_NAMES,
  engineStatusOf as protocolEngineStatusOf,
  getAgentPlugin,
  isManagedEngine,
  type DeviceSummary,
  type EngineAutoUpdateStatusResponse,
  type EngineInstallPolicy,
  type EngineName,
  type EngineStatus,
  type EngineVersionCheckItem,
  type ProviderConfig,
  type SystemEngine,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import { isApiError } from '../../../api/transport'
import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import {
  engineAuthInScope,
  engineAutoUpdateSummary,
  isGlobalScope,
  providersOf,
  subagentsForPlugin,
  systemEngineEnabledIn,
  withProviderModelsSynced,
} from '../../../state/agent'
import { WEB_AGENT_PLUGINS } from '../plugins/registry'
import { EngineWebLoginModal } from '../EngineWebLoginModal'
import { AgentAutoUpdateCard } from './AgentAutoUpdateCard'
import { AgentPluginDetailView } from './AgentPluginDetailView'
import { AgentRuntimeOverview } from './AgentRuntimeStatus'
import { HostAgentDefaultModelCard } from './HostAgentDefaultModelCard'
import type { AgentPanelContext } from './shared'

const OVERVIEW_ID = '__overview__'

const POLICY_LABELS: Record<EngineInstallPolicy, string> = {
  auto: AGENT_UI.enginesV2.policyAuto,
  manual: AGENT_UI.enginesV2.policyManual,
  off: AGENT_UI.enginesV2.policyOff,
}

function formatEngineActionError(error: unknown): string | undefined {
  if (isApiError(error)) {
    const serverMsg = error.serverMessage?.trim()
    if (serverMsg !== undefined && serverMsg !== '') {
      return error.status > 0 ? `${serverMsg} (HTTP ${error.status})` : serverMsg
    }
    if (error.status > 0) {
      return error.code !== undefined ? `HTTP ${error.status} ${error.code}` : `HTTP ${error.status}`
    }
    const msg = error.message.trim()
    return msg !== '' ? msg : undefined
  }
  if (error instanceof Error && error.message.trim() !== '') {
    return error.message.trim()
  }
  return undefined
}

function appendActionError(base: string, error: unknown): string {
  const detail = formatEngineActionError(error)
  return detail !== undefined ? `${base}：${detail}` : base
}

export function EnginesPanel(ctx: AgentPanelContext): ReactNode {
  const [selectedId, setSelectedId] = useState<string>(OVERVIEW_ID)
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [probingDevice, setProbingDevice] = useState<Record<string, boolean>>({})
  const [probedEngines, setProbedEngines] = useState<
    Record<string, Partial<Record<EngineName, EngineStatus>>>
  >({})
  const [devicePolicies, setDevicePolicies] = useState<Record<string, EngineInstallPolicy>>({})
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({})
  const [updatingAll, setUpdatingAll] = useState<Partial<Record<EngineName, boolean>>>({})
  const [syncingModels, setSyncingModels] = useState(false)
  const [checkingUpdates, setCheckingUpdates] = useState(false)
  const [versionChecks, setVersionChecks] = useState<
    Partial<Record<EngineName, EngineVersionCheckItem>>
  >({})
  const [applyingVersion, setApplyingVersion] = useState(false)
  const [autoUpdateStatus, setAutoUpdateStatus] = useState<
    EngineAutoUpdateStatusResponse | undefined
  >(undefined)
  const [runningAutoUpdate, setRunningAutoUpdate] = useState(false)
  const [loginTarget, setLoginTarget] = useState<{
    device: DeviceSummary
    engine: EngineName
  } | null>(null)

  useEffect(() => {
    let cancelled = false
    if (ctx.api.getEngineAutoUpdateStatus === undefined) return
    void ctx.api
      .getEngineAutoUpdateStatus()
      .then(res => {
        if (!cancelled) setAutoUpdateStatus(res)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [ctx.api, ctx.config.rev])

  const devices = useMemo(
    () =>
      isGlobalScope(ctx.scope)
        ? ctx.devices
        : ctx.devices.filter(device => device.deviceId === ctx.scope),
    [ctx.devices, ctx.scope],
  )

  const deviceIdsKey = devices.map(device => device.deviceId).join(',')
  useEffect(() => {
    let cancelled = false
    if (devices.length === 0) return
    void Promise.all(
      devices.map(async device => {
        try {
          const res = await ctx.api.getDeviceEngines(device.deviceId)
          return [device.deviceId, res.policy] as const
        } catch {
          return null
        }
      }),
    ).then(entries => {
      if (cancelled) return
      const next: Record<string, EngineInstallPolicy> = {}
      for (const entry of entries) {
        if (entry !== null) next[entry[0]] = entry[1]
      }
      if (Object.keys(next).length > 0) {
        setDevicePolicies(prev => ({ ...prev, ...next }))
      }
    })
    return () => {
      cancelled = true
    }
  }, [ctx.api, deviceIdsKey])

  const targetVersions = useMemo(() => {
    const map = {} as Record<EngineName, string>
    for (const engine of ENGINE_NAMES) {
      map[engine] =
        ctx.config.engineVersions?.[engine]?.version ??
        ENGINE_LOCK[engine]?.['linux-x64'].version ??
        'system'
    }
    return map
  }, [ctx.config.engineVersions])

  const latestVersions = useMemo(() => {
    const map: Partial<Record<EngineName, string>> = {}
    for (const engine of ENGINE_NAMES) {
      const latest = versionChecks[engine]?.latestVersion
      if (latest !== undefined) map[engine] = latest
    }
    return map
  }, [versionChecks])

  const providers = providersOf(ctx.config)
  const autoUpdate = engineAutoUpdateSummary(ctx.config)

  const handleCheckEngineUpdates = async (): Promise<void> => {
    if (checkingUpdates) return
    setCheckingUpdates(true)
    try {
      const res = await ctx.api.checkEngineUpdates()
      const next: Partial<Record<EngineName, EngineVersionCheckItem>> = {}
      for (const item of res.engines) next[item.engine] = item
      setVersionChecks(next)
      const upgradable = res.engines.filter(
        item =>
          item.latestVersion !== undefined &&
          item.latestVersion.replace(/^v/i, '') !== item.configuredVersion.replace(/^v/i, ''),
      )
      if (upgradable.length > 0) {
        ctx.onToast(`检查完成，发现 ${upgradable.length} 个引擎有可用新版本`)
      } else {
        ctx.onToast('检查完成，当前所有引擎均已是最新官方版本')
      }
    } catch (error) {
      ctx.onToast(appendActionError(AGENT_UI.enginesV2.checkError, error))
    } finally {
      setCheckingUpdates(false)
    }
  }

  const handleApplyEngineVersion = async (
    engine: EngineName,
    version: string | null,
  ): Promise<void> => {
    if (applyingVersion) return
    const plugin = getAgentPlugin(engine)
    setApplyingVersion(true)
    try {
      const res = await ctx.api.updateEngineVersions({
        targets: { [engine]: version },
        applyOnline: true,
      })
      if (!ctx.dirty) await ctx.onReloadConfig()
      const finalVersion =
        res.engineVersions?.[engine]?.version ??
        ENGINE_LOCK[engine]?.['linux-x64'].version ??
        'system'
      ctx.onToast(
        version === null
          ? AGENT_UI.enginesV2.resetDone(plugin.label, finalVersion)
          : AGENT_UI.enginesV2.applyDone(plugin.label, finalVersion),
      )
    } catch (error) {
      ctx.onToast(appendActionError(AGENT_UI.enginesV2.applyFailed, error))
    } finally {
      setApplyingVersion(false)
    }
  }

  const handleRunAutoUpdate = async (engine?: EngineName): Promise<void> => {
    if (runningAutoUpdate || ctx.api.runEngineAutoUpdate === undefined) return
    setRunningAutoUpdate(true)
    try {
      const res = await ctx.api.runEngineAutoUpdate(engine === undefined ? {} : { engine })
      setAutoUpdateStatus(prev => ({
        running: false,
        lastCheckedAt: res.checkedAt,
        ...(prev?.nextCheckAt !== undefined ? { nextCheckAt: prev.nextCheckAt } : {}),
        items: res.items,
      }))
      const updated = res.items.filter(item => item.status === 'updated')
      const failed = res.items.filter(item => item.status === 'failed')
      if (updated.length > 0) {
        if (!ctx.dirty) await ctx.onReloadConfig()
        ctx.onToast(`已自动热更新并下发 ${updated.length} 个 Agent 插件`)
      } else if (failed.length > 0) {
        ctx.onToast(`自动热更新检查完成，${failed.length} 项失败`)
      } else {
        ctx.onToast('自动热更新检查完成，当前均已是最新')
      }
    } catch (error) {
      ctx.onToast(appendActionError('触发自动热更新失败', error))
    } finally {
      setRunningAutoUpdate(false)
    }
  }

  const handleUpdateAllSystem = async (engine: EngineName): Promise<void> => {
    if (updatingAll[engine] === true) return
    const plugin = getAgentPlugin(engine)
    setUpdatingAll(prev => ({ ...prev, [engine]: true }))
    try {
      const res = await ctx.api.updateSystemEngineAll({ engine })
      const failed = res.results.filter(item => item.status === 'failed').length
      if (res.dispatched.length === 0 && failed === 0) {
        ctx.onToast(AGENT_UI.enginesV2.noOnlineInstalled(plugin.label))
      } else if (failed > 0) {
        ctx.onToast(AGENT_UI.enginesV2.agyUpdateAllPartial(res.dispatched.length, failed))
      } else {
        ctx.onToast(AGENT_UI.enginesV2.updateAllDone(res.dispatched.length, plugin.label))
      }
    } catch (error) {
      ctx.onToast(appendActionError(`批量下发 ${plugin.label} 安装/同步失败`, error))
    } finally {
      setUpdatingAll(prev => ({ ...prev, [engine]: false }))
    }
  }

  const handleEnsureDeviceEngine = async (
    device: DeviceSummary,
    engine: EngineName,
  ): Promise<void> => {
    const key = `${device.deviceId}:${engine}`
    if (pending[key] === true) return
    const plugin = getAgentPlugin(engine)
    setPending(current => ({ ...current, [key]: true }))
    try {
      const res = await ctx.api.ensureDeviceEngine(device.deviceId, engine)
      ctx.onToast(AGENT_UI.engines.updateSystemToast(device.hostname, plugin.label, res.version))
    } catch (error) {
      ctx.onToast(
        appendActionError(AGENT_UI.engines.installFailedToast(device.hostname, plugin.label), error),
      )
    } finally {
      setPending(current => ({ ...current, [key]: false }))
    }
  }

  const handleUpdateDevicePolicy = async (
    device: DeviceSummary,
    policy: EngineInstallPolicy,
  ): Promise<void> => {
    const prev = devicePolicies[device.deviceId]
    setDevicePolicies(current => ({ ...current, [device.deviceId]: policy }))
    try {
      const res = await ctx.api.updateDeviceEnginePolicy(device.deviceId, policy)
      setDevicePolicies(current => ({ ...current, [device.deviceId]: res.policy }))
      ctx.onToast(AGENT_UI.enginesV2.policyUpdated(device.hostname, POLICY_LABELS[res.policy]))
    } catch (error) {
      setDevicePolicies(current => {
        const next = { ...current }
        if (prev === undefined) delete next[device.deviceId]
        else next[device.deviceId] = prev
        return next
      })
      ctx.onToast(appendActionError(AGENT_UI.enginesV2.policyUpdateFailed, error))
    }
  }

  const handleProbeAuth = async (device: DeviceSummary): Promise<void> => {
    setProbingDevice(prev => ({ ...prev, [device.deviceId]: true }))
    try {
      const res = await ctx.api.probeDeviceEngineAuth(device.deviceId)
      setProbedEngines(prev => ({ ...prev, [device.deviceId]: res.engines }))
      ctx.onToast(AGENT_UI.enginesV2.probeAuthDone(device.hostname))
    } catch {
      ctx.onToast(AGENT_UI.enginesV2.probeAuthFailed)
    } finally {
      setProbingDevice(prev => ({ ...prev, [device.deviceId]: false }))
    }
  }

  const handleSyncProviderModels = async (targetProvider?: ProviderConfig): Promise<void> => {
    if (syncingModels) return
    if (targetProvider !== undefined) {
      if (ctx.secrets[targetProvider.keySecret.secretId]?.set !== true) {
        ctx.onToast(AGENT_UI.model.testNoKey)
        return
      }
      if (!/^https?:\/\/\S+$/i.test(targetProvider.baseUrl.trim())) {
        ctx.onToast(AGENT_UI.model.testNoUrl)
        return
      }
    }
    setSyncingModels(true)
    try {
      const persist = !ctx.dirty
      const req =
        targetProvider !== undefined
          ? persist
            ? { providerId: targetProvider.id, persist: true }
            : {
                providerId: targetProvider.id,
                baseUrl: targetProvider.baseUrl,
                secretId: targetProvider.keySecret.secretId,
                persist: false,
              }
          : { persist }
      const res = await ctx.api.syncAgentConfigProviderModels(req)
      const results = [...res.results]
      if (!persist && targetProvider === undefined) {
        const covered = new Set(results.map(item => item.providerId))
        for (const extra of providers) {
          if (covered.has(extra.id) || !/^https?:\/\/\S+$/i.test(extra.baseUrl.trim())) continue
          const extraRes = await ctx.api.syncAgentConfigProviderModels({
            providerId: extra.id,
            baseUrl: extra.baseUrl,
            secretId: extra.keySecret.secretId,
            persist: false,
          })
          results.push(...extraRes.results)
        }
      }
      const okItems = results.filter(item => item.ok)
      const failItems = results.filter(item => !item.ok)
      if (okItems.length === 0) {
        ctx.onToast(AGENT_UI.providers.syncModelsFailed(failItems[0]?.error))
        return
      }
      const totalCount = okItems.reduce((sum, item) => sum + item.count, 0)
      if (persist) {
        if (res.changed) await ctx.onReloadConfig()
        ctx.onToast(
          res.changed
            ? AGENT_UI.providers.syncModelsOk(totalCount)
            : AGENT_UI.providers.syncModelsNoChange(totalCount),
        )
      } else {
        ctx.patch(draft => {
          let next = draft
          for (const item of okItems) {
            if (item.models !== undefined && item.models.length > 0) {
              next = withProviderModelsSynced(next, item.providerId, item.models)
            }
          }
          return next
        })
        ctx.onToast(AGENT_UI.providers.syncModelsOkDraft(totalCount))
      }
    } catch {
      ctx.onToast(AGENT_UI.providers.syncModelsFailed())
    } finally {
      setSyncingModels(false)
    }
  }

  const handleToggleLog = (rowKey: string): void => {
    setOpenLogs(prev => ({ ...prev, [rowKey]: prev[rowKey] !== true }))
  }

  const selectedPlugin =
    selectedId === OVERVIEW_ID
      ? undefined
      : WEB_AGENT_PLUGINS.find(item => item.descriptor.id === selectedId)

  const readyCountFor = (engine: EngineName): number =>
    devices.filter(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      return live !== undefined && protocolEngineStatusOf(live, engine)?.status === 'ready'
    }).length

  const failedCountFor = (engine: EngineName): number =>
    devices.filter(device => {
      const live = ctx.liveEngines[device.deviceId] ?? device.engines
      return live !== undefined && protocolEngineStatusOf(live, engine)?.status === 'failed'
    }).length

  const totalFailedCount = WEB_AGENT_PLUGINS.reduce(
    (sum, plugin) => sum + failedCountFor(plugin.descriptor.id),
    0,
  )

  return (
    <>
      <aside className="ilist" aria-label="Agent 插件列表">
        <div className="lh">
          <b>Agent 插件</b>
          <span className="muted small">{WEB_AGENT_PLUGINS.length}</span>
          <span className="grow" />
          {ctx.canWrite ? (
            <button
              type="button"
              className="btn sm"
              disabled={checkingUpdates}
              onClick={() => void handleCheckEngineUpdates()}
            >
              <Icon name="refresh" />
              {checkingUpdates ? '检查中…' : '查新版'}
            </button>
          ) : null}
        </div>
        <div className="lb">
          <button
            type="button"
            className={`it${selectedId === OVERVIEW_ID ? ' cur' : ''}`}
            aria-current={selectedId === OVERVIEW_ID}
            onClick={() => setSelectedId(OVERVIEW_ID)}
          >
            <div className="t">
              <Icon name="layers" />
              <span className="n">全部 Agent 与运行状态</span>
              {totalFailedCount > 0 ? (
                <span className="err-cnt">{`${totalFailedCount} 异常`}</span>
              ) : null}
            </div>
            <div className="d">
              {autoUpdate.globalEnabled
                ? `自动热更新已开启 · ${WEB_AGENT_PLUGINS.length} 插件`
                : `${WEB_AGENT_PLUGINS.length} 个插件 · ${devices.length} 台设备`}
            </div>
          </button>

          <div className="plugin-list-group">
            <span>已注册插件</span>
            <span>{WEB_AGENT_PLUGINS.length}</span>
          </div>

          {WEB_AGENT_PLUGINS.map(plugin => {
            const id = plugin.descriptor.id
            const enabled = isManagedEngine(id)
              ? engineAuthInScope(ctx.config, ctx.scope, id).enabled
              : systemEngineEnabledIn(ctx.config, id as SystemEngine, ctx.scope)
            const readyCount = readyCountFor(id)
            const failedCount = failedCountFor(id)
            const subCount = subagentsForPlugin(ctx.config, ctx.scope, id).length
            const autoEnabled = autoUpdate.effectiveFor(id)
            const descParts = [
              targetVersions[id] === 'system'
                ? '本机自管'
                : `v${targetVersions[id].replace(/^v/i, '')}`,
              `${readyCount}/${devices.length} 就绪`,
              `${subCount} Subagents`,
            ]
            return (
              <button
                key={id}
                type="button"
                className={`it${selectedId === id ? ' cur' : ''}${enabled ? '' : ' off'}`}
                aria-current={selectedId === id}
                onClick={() => setSelectedId(id)}
              >
                <div className="t">
                  <Icon name={plugin.icon} />
                  <span className="n">{plugin.descriptor.label}</span>
                  {failedCount > 0 ? (
                    <span className="err-cnt">{failedCount}</span>
                  ) : autoEnabled ? (
                    <span className="ovtag">自动</span>
                  ) : null}
                </div>
                <div className="d">{descParts.join(' · ')}</div>
              </button>
            )
          })}
        </div>
      </aside>

      <div className="ed-body">
        <div className="ed-in wide">
          {selectedPlugin === undefined ? (
            <>
              <h2>
                <Icon name="agent" />
                全部 Agent 插件与运行状态
              </h2>
              <p className="lead">
                {`当前已通过统一插件接口接入 ${WEB_AGENT_PLUGINS.length} 个 Agent（Broker 统一托管版本与安装）；可按插件或按设备一键安装、对齐版本、配置自动热更新并查看登录态。`}
              </p>

              {isGlobalScope(ctx.scope) ? (
                <>
                  <AgentAutoUpdateCard
                    ctx={ctx}
                    status={autoUpdateStatus}
                    running={runningAutoUpdate}
                    onRunNow={engine => void handleRunAutoUpdate(engine)}
                  />
                  <HostAgentDefaultModelCard ctx={ctx} />
                </>
              ) : null}

              <AgentRuntimeOverview
                ctx={ctx}
                devices={devices}
                targetVersions={targetVersions}
                latestVersions={latestVersions}
                devicePolicies={devicePolicies}
                probedEngines={probedEngines}
                pending={pending}
                probingDevice={probingDevice}
                updatingAll={updatingAll}
                openLogs={openLogs}
                onToggleLog={handleToggleLog}
                onUpdateAllSystem={engine => void handleUpdateAllSystem(engine)}
                onUpdateDeviceEngine={(device, engine) =>
                  void handleEnsureDeviceEngine(device, engine)
                }
                onUpdateDevicePolicy={(device, policy) =>
                  void handleUpdateDevicePolicy(device, policy)
                }
                onProbeAuth={device => void handleProbeAuth(device)}
                onWebLogin={(device, plugin) =>
                  setLoginTarget({ device, engine: plugin.descriptor.id })
                }
                onSelectPlugin={engine => setSelectedId(engine)}
              />
            </>
          ) : (
            <AgentPluginDetailView
              ctx={ctx}
              plugin={selectedPlugin}
              providers={providers}
              devices={devices}
              targetVersion={targetVersions[selectedPlugin.descriptor.id]}
              {...(versionChecks[selectedPlugin.descriptor.id] !== undefined
                ? { versionCheckItem: versionChecks[selectedPlugin.descriptor.id] }
                : {})}
              checkingUpdates={checkingUpdates}
              applyingVersion={applyingVersion}
              devicePolicies={devicePolicies}
              probedEngines={probedEngines}
              pending={pending}
              openLogs={openLogs}
              updatingAll={updatingAll}
              syncingModels={syncingModels}
              probingDevice={probingDevice}
              runningAutoUpdate={runningAutoUpdate}
              onToggleLog={handleToggleLog}
              onUpdateDeviceEngine={(device, engine) =>
                void handleEnsureDeviceEngine(device, engine)
              }
              onUpdateAllSystem={engine => void handleUpdateAllSystem(engine)}
              onCheckEngineUpdates={() => void handleCheckEngineUpdates()}
              onApplyEngineVersion={(engine, version) =>
                void handleApplyEngineVersion(engine, version)
              }
              onSyncProviderModels={provider => void handleSyncProviderModels(provider)}
              onProbeAuth={device => void handleProbeAuth(device)}
              onWebLogin={(device, plugin) =>
                setLoginTarget({ device, engine: plugin.descriptor.id })
              }
              onRunAutoUpdate={engine => void handleRunAutoUpdate(engine)}
            />
          )}
        </div>
      </div>

      {loginTarget !== null ? (
        <EngineWebLoginModal
          api={ctx.api}
          device={loginTarget.device}
          engine={loginTarget.engine}
          onClose={() => setLoginTarget(null)}
          onToast={ctx.onToast}
          onSucceeded={engines => {
            if (engines !== undefined) {
              setProbedEngines(prev => ({ ...prev, [loginTarget.device.deviceId]: engines }))
            } else {
              void handleProbeAuth(loginTarget.device)
            }
          }}
          {...(ctx.onOpenLoginTerminal !== undefined
            ? { onFallbackTerminal: ctx.onOpenLoginTerminal }
            : {})}
        />
      ) : null}
    </>
  )
}
