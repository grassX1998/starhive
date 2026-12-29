import {
  getAgentPlugin,
  type DeviceSummary,
  type EngineName,
  type EngineNpmDistTag,
  type EngineStatus,
  type ProviderConfig,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { isApiError } from '../../../api/transport'
import { AGENT_UI } from '../../../copy'
import { Icon } from '../../../icons'
import {
  engineAutoUpdateSummary,
  isGlobalScope,
  providersOf,
  withEngineAutoUpdateGlobal,
  withEngineAutoUpdatePluginDistTag,
  withProviderModelsSynced,
} from '../../../state/agent'
import { SegControl } from '../AgentConfigFields'
import { EngineWebLoginModal } from '../EngineWebLoginModal'
import { WEB_AGENT_PLUGINS } from '../plugins/registry'
import { EngineCard } from './EngineCard'
import type { AgentPanelContext } from './shared'

function formatActionError(error: unknown): string | undefined {
  if (isApiError(error)) {
    const serverMsg = error.serverMessage?.trim()
    if (serverMsg !== undefined && serverMsg !== '') {
      return error.status > 0 ? `${serverMsg} (HTTP ${error.status})` : serverMsg
    }
    if (error.status > 0) return `HTTP ${error.status}`
    return error.message.trim() || undefined
  }
  return error instanceof Error && error.message.trim() !== '' ? error.message.trim() : undefined
}

function appendError(base: string, error: unknown): string {
  const detail = formatActionError(error)
  return detail !== undefined ? `${base}：${detail}` : base
}

export function EnginesPanel(ctx: AgentPanelContext): ReactNode {
  const [pending, setPending] = useState<Record<string, boolean>>({})
  const [probingDevice, setProbingDevice] = useState<Record<string, boolean>>({})
  const [probedEngines, setProbedEngines] = useState<
    Record<string, Partial<Record<EngineName, EngineStatus>>>
  >({})
  const [openLogs, setOpenLogs] = useState<Record<string, boolean>>({})
  const [syncingModels, setSyncingModels] = useState(false)
  const [runningAutoUpdate, setRunningAutoUpdate] = useState(false)
  const [loginTarget, setLoginTarget] = useState<{
    device: DeviceSummary
    engine: EngineName
  } | null>(null)

  const isGlobal = isGlobalScope(ctx.scope)
  const devices = useMemo(
    () =>
      isGlobal ? ctx.devices : ctx.devices.filter(device => device.deviceId === ctx.scope),
    [ctx.devices, ctx.scope, isGlobal],
  )
  const providers = providersOf(ctx.config)
  const autoUpdate = engineAutoUpdateSummary(ctx.config)
  const dshSpec = getAgentPlugin('dsh').lifecycle.npmPackage
  const dshDistTag = autoUpdate.distTagFor('dsh')

  const handleRunAutoUpdate = async (): Promise<void> => {
    if (runningAutoUpdate || ctx.api.runEngineAutoUpdate === undefined) return
    setRunningAutoUpdate(true)
    try {
      const res = await ctx.api.runEngineAutoUpdate({})
      const updated = res.items.filter(item => item.status === 'updated').length
      const failed = res.items.filter(item => item.status === 'failed').length
      if (updated > 0) {
        if (!ctx.dirty) await ctx.onReloadConfig()
        ctx.onToast(`已自动热更新并下发 ${updated} 个引擎`)
      } else if (failed > 0) {
        ctx.onToast(`更新检查完成，${failed} 项失败`)
      } else {
        ctx.onToast('更新检查完成，当前均已是最新')
      }
    } catch (error) {
      ctx.onToast(appendError('触发自动更新检查失败', error))
    } finally {
      setRunningAutoUpdate(false)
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
        appendError(AGENT_UI.engines.installFailedToast(device.hostname, plugin.label), error),
      )
    } finally {
      setPending(current => ({ ...current, [key]: false }))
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

  const handleSyncProviderModels = async (targetProvider: ProviderConfig): Promise<void> => {
    if (syncingModels) return
    if (ctx.secrets[targetProvider.keySecret.secretId]?.set !== true) {
      ctx.onToast(AGENT_UI.model.testNoKey)
      return
    }
    if (!/^https?:\/\/\S+$/i.test(targetProvider.baseUrl.trim())) {
      ctx.onToast(AGENT_UI.model.testNoUrl)
      return
    }
    setSyncingModels(true)
    try {
      const persist = !ctx.dirty
      const res = await ctx.api.syncAgentConfigProviderModels(
        persist
          ? { providerId: targetProvider.id, persist: true }
          : {
              providerId: targetProvider.id,
              baseUrl: targetProvider.baseUrl,
              secretId: targetProvider.keySecret.secretId,
              persist: false,
            },
      )
      const item = res.results.find(r => r.providerId === targetProvider.id) ?? res.results[0]
      if (item === undefined || !item.ok) {
        ctx.onToast(AGENT_UI.providers.syncModelsFailed(item?.error))
        return
      }
      if (persist) {
        if (res.changed) await ctx.onReloadConfig()
        ctx.onToast(
          res.changed
            ? AGENT_UI.providers.syncModelsOk(item.count)
            : AGENT_UI.providers.syncModelsNoChange(item.count),
        )
      } else {
        ctx.patch(draft => withProviderModelsSynced(draft, targetProvider.id, item.models ?? []))
        ctx.onToast(AGENT_UI.providers.syncModelsOkDraft(item.count))
      }
    } catch {
      ctx.onToast(AGENT_UI.providers.syncModelsFailed())
    } finally {
      setSyncingModels(false)
    }
  }

  return (
    <div className="eng-v2">
      <h2>
        <Icon name="agent" />
        引擎
      </h2>
      <p className="lead">
        统一管理 Antigravity、Codex 与 DeepSeek Harness 的启用状态、认证方式及各节点运行状态。
      </p>

      {isGlobal ? (
        <div className="grp" data-testid="engine-auto-update-bar">
          <div className="gi">
            <div className="l">
              自动保持最新
              <small>
                开启后自动检查并平滑热更新至在线节点，进行中的对话不受影响。
              </small>
            </div>
            <SegControl
              value={autoUpdate.globalEnabled ? 'on' : 'off'}
              options={[
                ['on', '开启'],
                ['off', '关闭'],
              ]}
              disabled={!ctx.canWrite}
              label="自动保持最新"
              onChange={choice =>
                ctx.patch(draft =>
                  withEngineAutoUpdateGlobal(draft, { enabled: choice === 'on' }),
                )
              }
            />
            {ctx.canWrite && ctx.api.runEngineAutoUpdate !== undefined ? (
              <button
                type="button"
                className="btn sm"
                disabled={runningAutoUpdate}
                onClick={() => void handleRunAutoUpdate()}
              >
                <Icon name="refresh" />
                {runningAutoUpdate ? '检查中…' : '立即检查'}
              </button>
            ) : null}
          </div>

          {dshSpec !== undefined && dshSpec.distTags.length > 1 && dshDistTag !== undefined ? (
            <details className="eng-adv-fold" data-testid="dsh-channel-advanced">
              <summary className="muted small">高级更新通道（DSH distTag）</summary>
              <div className="gi" style={{ borderTop: 'none', paddingTop: 6 }}>
                <div className="l">
                  DSH 发布通道
                  <small>
                    控制 {dshSpec.packageName} 追踪的 npm 发布标签（默认 {dshSpec.defaultDistTag}）。
                  </small>
                </div>
                <select
                  className="sel"
                  style={{ width: 120 }}
                  aria-label="DSH 发布通道"
                  value={dshDistTag}
                  disabled={!ctx.canWrite}
                  onChange={event => {
                    const nextTag = event.target.value as EngineNpmDistTag
                    ctx.patch(draft => withEngineAutoUpdatePluginDistTag(draft, 'dsh', nextTag))
                  }}
                >
                  {dshSpec.distTags.map(tag => (
                    <option key={tag} value={tag}>
                      {tag}
                    </option>
                  ))}
                </select>
              </div>
            </details>
          ) : null}
        </div>
      ) : null}

      <div className="eng-cards">
        {WEB_AGENT_PLUGINS.map(plugin => (
          <EngineCard
            key={plugin.descriptor.id}
            ctx={ctx}
            plugin={plugin}
            devices={devices}
            providers={providers}
            pending={pending}
            probingDevice={probingDevice}
            probedEngines={probedEngines}
            openLogs={openLogs}
            syncingModels={syncingModels}
            onToggleLog={key => setOpenLogs(prev => ({ ...prev, [key]: prev[key] !== true }))}
            onEnsureDeviceEngine={(device, engine) => void handleEnsureDeviceEngine(device, engine)}
            onProbeAuth={device => void handleProbeAuth(device)}
            onSyncProviderModels={provider => void handleSyncProviderModels(provider)}
            onWebLogin={(device, engine) => setLoginTarget({ device, engine })}
          />
        ))}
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
    </div>
  )
}
