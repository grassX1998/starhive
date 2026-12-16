import type { AgentConfig, DeviceSummary } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { hostAgentDefaultModelOptions, withHostAgentDreamModel } from '../../state/agent'
import { MemoryDiagnosticsSection } from './MemoryDiagnosticsSection'

export interface SettingsAdvancedPaneProps {
  devices: DeviceSummary[]
  api?: ApiClient
  uiConnection?: UiConnection | null
  canWrite: boolean
  onToast?: (message: string) => void
}

export function SettingsAdvancedPane({
  devices,
  api,
  uiConnection,
  canWrite,
  onToast,
}: SettingsAdvancedPaneProps): ReactNode {
  const [agentConfig, setAgentConfig] = useState<AgentConfig | null>(null)
  const [loadingConfig, setLoadingConfig] = useState(false)
  const [savingDreamModel, setSavingDreamModel] = useState(false)

  useEffect(() => {
    if (!api) return
    let cancelled = false
    setLoadingConfig(true)
    api
      .getAgentConfig()
      .then(res => {
        if (!cancelled) setAgentConfig(res.config)
      })
      .catch(() => {
        if (!cancelled) setAgentConfig(null)
      })
      .finally(() => {
        if (!cancelled) setLoadingConfig(false)
      })
    return () => {
      cancelled = true
    }
  }, [api])

  const options = agentConfig !== null ? hostAgentDefaultModelOptions(agentConfig) : []
  const current = agentConfig?.hostAgent?.dreamModelSelection
  const currentValue =
    current?.providerId !== undefined && current?.model !== undefined
      ? `${current.providerId}::${current.model}`
      : current?.model !== undefined
        ? `::${current.model}`
        : ''
  const matchedOption = options.find(opt => `${opt.providerId}::${opt.model}` === currentValue)
  const outsideList = currentValue !== '' && matchedOption === undefined

  const handleDreamModelChange = async (raw: string): Promise<void> => {
    if (!api || agentConfig === null || !canWrite) return
    let nextSelection: { providerId?: string; model?: string } | undefined
    if (raw !== '') {
      const sep = raw.indexOf('::')
      const providerId = sep >= 0 ? raw.slice(0, sep) : ''
      const model = sep >= 0 ? raw.slice(sep + 2) : raw
      nextSelection = {
        ...(providerId !== '' ? { providerId } : {}),
        ...(model !== '' ? { model } : {}),
      }
    }
    const nextConfig = withHostAgentDreamModel(agentConfig, nextSelection)
    setSavingDreamModel(true)
    try {
      const saved = await api.putAgentConfig({ rev: agentConfig.rev, config: nextConfig })
      setAgentConfig({ ...nextConfig, rev: saved.rev, updatedAt: saved.updatedAt })
      onToast?.(
        nextSelection === undefined
          ? '后台记忆整理已恢复复用 Agent 自身模型路由'
          : '已更新后台记忆整理（Dreaming）专用模型覆盖项',
      )
    } catch (err) {
      onToast?.(`保存 Dreaming 模型配置失败：${(err as Error).message}`)
    } finally {
      setSavingDreamModel(false)
    }
  }

  return (
    <>
      <h3>高级</h3>
      <p className="muted small">
        低频后台运维与兜底选项；正常使用时无需手动干预。
      </p>

      <div className="grp">
        <div className="gi">
          <div className="l">
            后台记忆整理（Dreaming）模型覆盖
            <small>
              可选低成本模型覆盖项。留空时默认复用当前 HostAgent / Bot 自身模型路由，在设备空闲期静默整理分层记忆。
            </small>
          </div>
          <select
            className="sel"
            style={{ width: 260 }}
            aria-label="后台记忆整理模型覆盖"
            data-testid="dream-model-select"
            value={currentValue}
            disabled={!canWrite || !api || loadingConfig || savingDreamModel || agentConfig === null}
            onChange={event => void handleDreamModelChange(event.target.value)}
          >
            <option value="">复用 Agent 自身模型路由（默认）</option>
            {outsideList ? (
              <option value={currentValue}>
                {current?.providerId !== undefined
                  ? `${current.providerId} · ${current.model ?? ''}（未在当前目录）`
                  : `${current?.model ?? ''}（未在当前目录）`}
              </option>
            ) : null}
            {options.map(opt => {
              const label =
                opt.label !== undefined && opt.label.trim() !== '' && opt.label !== opt.model
                  ? `${opt.providerName} · ${opt.label} (${opt.model})`
                  : `${opt.providerName} · ${opt.model}`
              return (
                <option
                  key={`${opt.providerId}::${opt.model}`}
                  value={`${opt.providerId}::${opt.model}`}
                >
                  {label}
                </option>
              )
            })}
          </select>
        </div>
      </div>

      <MemoryDiagnosticsSection
        devices={devices}
        canWrite={canWrite}
        {...(uiConnection !== undefined ? { uiConnection } : {})}
        {...(onToast !== undefined ? { onToast } : {})}
      />
    </>
  )
}
